/*
 * Trellis P3 collaboration backend core (board #793, design #617
 * Phase 3). Pure rules shared by the collab Lambda handler:
 * SpaceMember roles, email invites, presence. No AWS SDK imports,
 * so tests/collab-backend.test.cjs exercises every rule against an
 * in-memory store with the same interface as the DynamoDB adapter
 * in amplify/functions/collab/handler.ts.
 *
 * Security shape (Tier B):
 * - Private spaces are owner/member only. The owner is Space.owner
 *   (Cognito sub); SpaceMember rows key userId by sub as well.
 *   appendOps already role-checks (owner/editor write), opsSince
 *   is owner/editor/viewer read, and onOp subscription auth is a
 *   membership-checked AppSync JS pipeline resolver (see
 *   amplify/data/on-op-*.js) — never a spaceId-only filter.
 * - Only the owner manages members/invites. A member may edit
 *   their own displayName/color and may leave; nobody can grant
 *   or become 'owner' through an invite or a role update.
 * - Invites are email-bound, expiring, single-use bearer tokens:
 *   32 random bytes, only the SHA-256 hash is stored, the
 *   plaintext is returned exactly once from createSpaceInvite for
 *   the owner to share manually (no email/SMS service, no cost).
 *   Accept requires a signed-in caller whose verified email claim
 *   matches the invited address. Re-inviting the same address
 *   rotates the token atomically (board #803): a canonical
 *   current-invite row per (spaceId, email) is written in the
 *   same transaction as the new invite, and acceptance is
 *   conditioned on the canonical row still pointing at the
 *   presented token (accept/revoke leave a consumed/revoked
 *   tombstone in that row, board #810, so a GSI-lagged
 *   superseded token cannot pass as a pre-#803 legacy invite
 *   once the replacement is spent) — never on enumerating
 *   pending invites
 *   through the eventually consistent space-index GSI, which can
 *   miss a just-created invite and leave a rotated-away (e.g.
 *   editor) token redeemable after a downgrade to viewer.
 * - The member cap is atomic (board #814): a per-space counter
 *   row in the SpaceMember table (userId MEMBER_COUNT_USER_ID,
 *   never a real member) is incremented inside the accept
 *   transaction, conditioned on memberCount < MAX, and
 *   decremented inside the remove transaction. The counter is
 *   seeded from the strongly consistent member list on first
 *   use; concurrent first accepts linearize on that one row,
 *   so two accepts at 99 non-owner members cannot both pass.
 *   A removal racing the seed can only overcount by one (cap
 *   reached one early), never undercount.
 * - Presence is ephemeral: heartbeat throttled server-side to at
 *   most one write per 2s per member, rows expire after 30s
 *   (DynamoDB TTL plus a read-time heartbeat filter, since TTL
 *   deletion lags), members only, never in the op log.
 */

import { createHash, randomBytes } from 'node:crypto';
import { codedError, roleFor, canRead } from './ops-core.mjs';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PRESENCE_TTL_MS = 30 * 1000;
export const PRESENCE_MIN_INTERVAL_MS = 2 * 1000;
export const MAX_MEMBERS_PER_SPACE = 100;
// Sentinel userId of the per-space member-count counter row
// (board #814). Never a Cognito sub, never listed as a member,
// never updatable/removable through the member operations.
export const MEMBER_COUNT_USER_ID = '__member_count__';
export const MAX_PENDING_INVITES_PER_SPACE = 50;
export const MEMBER_ROLES = ['owner', 'editor', 'viewer'];
export const INVITABLE_ROLES = ['editor', 'viewer'];

const MEMBER_COLORS = ['leaf', 'dew', 'petal', 'butter', 'lilac', 'clay'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function normalizeEmail(email) {
  if (typeof email !== 'string') return null;
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !EMAIL_RE.test(normalized)) {
    return null;
  }
  return normalized;
}

export function hashInviteToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function validateSpaceId(spaceId) {
  if (typeof spaceId !== 'string' || !spaceId || spaceId.length > 200) {
    throw codedError('BAD_REQUEST', 'spaceId is required');
  }
  return spaceId;
}

function validateDisplayName(displayName) {
  if (displayName === undefined || displayName === null) return null;
  if (typeof displayName !== 'string' || displayName.length > 80) {
    throw codedError('BAD_REQUEST', 'displayName must be at most 80 characters');
  }
  const trimmed = displayName.trim();
  return trimmed || null;
}

function validateColor(color) {
  if (color === undefined || color === null) return null;
  if (typeof color !== 'string' ||
      !(MEMBER_COLORS.includes(color) || HEX_COLOR_RE.test(color))) {
    throw codedError('BAD_REQUEST', 'color must be a palette name or #rrggbb');
  }
  return color;
}

function validateInvitableRole(role) {
  if (!INVITABLE_ROLES.includes(role)) {
    throw codedError('BAD_REQUEST', 'role must be editor or viewer');
  }
  return role;
}

function requireCaller(caller) {
  if (!caller || !caller.userId) {
    throw codedError('FORBIDDEN', 'sign-in required');
  }
  return caller;
}

/*
 * Subscription authorization rule, mirrored by the AppSync JS
 * pipeline resolver in amplify/data/on-op-*.js (which cannot
 * import this module): owner/editor/viewer may subscribe, anyone
 * else is rejected at subscribe time, and delivery is filtered
 * to exactly this spaceId. The payload is AppendOpsResult
 * ({spaceId, headSeq, results:[{opId, seq}]}) — a wake-up hint
 * only; op content still requires the role-checked opsSince
 * pull, which is the correctness path.
 */
export function authorizeOnOp({ space, member, userId }) {
  const role = roleFor({ space, member, userId });
  if (!canRead(role)) {
    throw codedError('FORBIDDEN', 'caller may not subscribe to this space');
  }
  return { role, filter: { spaceId: { eq: space.id } } };
}

export function memberProjection(row) {
  return {
    spaceId: row.spaceId,
    userId: row.userId,
    role: row.role,
    displayName: row.displayName ?? null,
    color: row.color ?? null,
    joinedAt: row.joinedAt ?? null,
  };
}

/*
 * acceptSpaceInvite result (board #823): the new member plus
 * the space's server-side name/theme. This is the one
 * membership-authorized disclosure of that metadata to an
 * invitee: it is returned only after the email-bound,
 * single-use invite has been redeemed (or to the owner
 * redeeming their own invite), never to a non-member, and
 * listSpaces stays owner-only. The initial name/theme live
 * only in the Space row — no space.rename op need exist — so
 * polling the op log cannot recover them; without this the
 * invitee materialises a permanent 'Shared garden' shell.
 * Blank/non-string row values become null so the client
 * fallback applies and a malformed row cannot fail the
 * GraphQL string fields after the invite is spent.
 */
export function acceptedInviteProjection(memberRow, space) {
  const meta = (value) =>
    typeof value === 'string' && value.trim() ? value : null;
  return {
    ...memberProjection(memberRow),
    spaceName: meta(space && space.name),
    spaceTheme: meta(space && space.theme),
  };
}

export function inviteProjection(row) {
  // Never the token or its hash: list/revoke responses must not
  // become a second copy of the bearer credential.
  return {
    inviteId: row.inviteId,
    spaceId: row.spaceId,
    email: row.email,
    role: row.role,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
  };
}

export function presenceProjection(row) {
  return {
    spaceId: row.spaceId,
    userId: row.userId,
    displayName: row.displayName ?? null,
    color: row.color ?? null,
    cursorX: row.cursorX ?? null,
    cursorY: row.cursorY ?? null,
    selectedNoteId: row.selectedNoteId ?? null,
    heartbeatAt: row.heartbeatAt,
  };
}

/*
 * Optimistic-concurrency expectation for a member-row write,
 * derived from the row just read (board #801): the adapter
 * conditions the Put on the row still being in exactly this
 * state — attribute_not_exists(spaceId) when no row was read
 * (owner-profile creation, first join), otherwise
 * attribute_exists(spaceId) plus updatedAt and revision still
 * equal to the read values (attribute_not_exists(...) for
 * legacy rows without them). Revision is re-minted on every
 * successful member write (board #810): updatedAt alone is a
 * millisecond timestamp, so a same-ms demotion left it
 * unchanged and a stale write still passed. A concurrent
 * delete or role change therefore
 * fails the write instead of being overwritten by a stale full
 * row: a removed member cannot be resurrected by an in-flight
 * profile update, and a demotion cannot be reverted by an
 * in-flight invite accept. Callers re-read and retry on a
 * failed condition.
 */
export function memberExpectation(existing) {
  return existing
    ? {
        exists: true,
        updatedAt: existing.updatedAt ?? null,
        revision: existing.revision ?? null,
      }
    : { exists: false, updatedAt: null, revision: null };
}

/*
 * Whether the canonical current-invite row blocks presenting
 * tokenHash (boards #803/#810): a row pointing at a different
 * token means this one was superseded, and a consumed/revoked
 * tombstone means the current token was already spent — in
 * both cases a GSI-lagged superseded row must not fall back
 * to the pre-#803 legacy path (canonical absent). Rows written
 * before #810 have no status and count as current.
 */
function canonicalBlocks(canonical, tokenHash) {
  return Boolean(canonical) &&
    (canonical.currentTokenHash !== tokenHash ||
      (canonical.status && canonical.status !== 'current'));
}

export function createCollabService({ store, getSpace, now, randomToken, randomId }) {
  const clock = now || (() => Date.now());
  const mintToken = randomToken || (() => randomBytes(32).toString('base64url'));
  const mintId = randomId || (() => randomBytes(16).toString('hex'));

  async function loadSpaceAndRole(spaceId, userId) {
    const [space, member] = await Promise.all([
      getSpace(spaceId),
      store.getMember(spaceId, userId),
    ]);
    return { space, member, role: roleFor({ space, member, userId }) };
  }

  async function requireMember(spaceId, userId) {
    const loaded = await loadSpaceAndRole(spaceId, userId);
    if (!canRead(loaded.role)) {
      throw codedError('FORBIDDEN', 'caller is not a member of this space');
    }
    return loaded;
  }

  async function requireOwner(spaceId, userId) {
    const loaded = await loadSpaceAndRole(spaceId, userId);
    if (loaded.role !== 'owner') {
      throw codedError('FORBIDDEN', 'only the space owner may do this');
    }
    return loaded;
  }

  async function listSpaceMembers(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    const { space } = await requireMember(spaceId, caller.userId);
    const rows = await store.listMembers(spaceId);
    const ownerRow = rows.find((row) => row.userId === space.owner);
    const owner = memberProjection({
      spaceId,
      userId: space.owner,
      role: 'owner',
      displayName: ownerRow ? ownerRow.displayName : null,
      color: ownerRow ? ownerRow.color : null,
      joinedAt: ownerRow ? ownerRow.joinedAt : space.createdAt ?? null,
    });
    const members = rows
      .filter((row) => row.userId !== space.owner &&
        row.userId !== MEMBER_COUNT_USER_ID)
      .sort((a, b) =>
        String(a.joinedAt || '').localeCompare(String(b.joinedAt || '')) ||
        a.userId.localeCompare(b.userId))
      .map(memberProjection);
    return [owner, ...members];
  }

  async function createSpaceInvite(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    await requireOwner(spaceId, caller.userId);
    const email = normalizeEmail(args.email);
    if (!email) throw codedError('BAD_REQUEST', 'a valid email is required');
    if (normalizeEmail(caller.email) === email) {
      throw codedError('BAD_REQUEST', 'you cannot invite your own email');
    }
    const role = validateInvitableRole(args.role);
    const nowMs = clock();
    const pending = (await store.listInvites(spaceId))
      .filter((row) => row.expiresAtEpoch * 1000 > nowMs);
    const remaining = pending.filter((r) => r.email !== email);
    if (remaining.length >= MAX_PENDING_INVITES_PER_SPACE) {
      throw codedError('QUOTA', 'too many pending invites for this space');
    }
    // Cleanup only: delete GSI-visible pending invites for this
    // address. This enumeration is eventually consistent and is
    // NOT what makes rotation safe — a just-created invite may
    // be invisible here and survive as a row. Rotation safety
    // comes from the canonical current-invite row written
    // atomically with the new invite below (board #803):
    // acceptance requires the canonical row to still point at
    // the presented token, so any superseded token is dead the
    // moment the rotation transaction lands, visible or not.
    for (const row of pending.filter((r) => r.email === email)) {
      await store.deleteInvite(row.tokenHash);
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = mintToken();
      const row = {
        __typename: 'SpaceInvite',
        tokenHash: hashInviteToken(token),
        inviteId: mintId(),
        spaceId,
        email,
        role,
        createdBy: caller.userId,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + INVITE_TTL_MS).toISOString(),
        expiresAtEpoch: Math.floor((nowMs + INVITE_TTL_MS) / 1000),
      };
      // Atomic in the adapter: put the invite (conditioned on
      // its hash being unused) and point the canonical
      // (spaceId, email) row at it in one transaction. A
      // concurrent create for the same address linearizes at
      // this transaction: the last one to land is the only
      // redeemable token, earlier ones fail the canonical check
      // at acceptance even if their rows were never enumerated.
      const canonical = {
        __typename: 'SpaceInviteCurrent',
        spaceId,
        email,
        currentTokenHash: row.tokenHash,
        status: 'current',
        inviteId: row.inviteId,
        role,
        createdBy: caller.userId,
        updatedAt: new Date(nowMs).toISOString(),
        expiresAtEpoch: row.expiresAtEpoch,
      };
      if (await store.createInvite(row, canonical)) {
        // The plaintext token leaves the server exactly here, once.
        return { ...inviteProjection(row), token };
      }
      // Token-hash collision: mint a fresh token and retry; the
      // cancelled transaction left the canonical row untouched.
    }
    throw codedError('TRANSIENT', 'invite token collision; retry');
  }

  async function listSpaceInvites(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    await requireOwner(spaceId, caller.userId);
    const nowMs = clock();
    return (await store.listInvites(spaceId))
      .filter((row) => row.expiresAtEpoch * 1000 > nowMs)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map(inviteProjection);
  }

  async function revokeSpaceInvite(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    await requireOwner(spaceId, caller.userId);
    if (typeof args.inviteId !== 'string' || !args.inviteId) {
      throw codedError('BAD_REQUEST', 'inviteId is required');
    }
    const row = (await store.listInvites(spaceId))
      .find((r) => r.inviteId === args.inviteId);
    if (!row) throw codedError('NOT_FOUND', 'no such invite');
    // Delete the invite and, if the canonical row still points
    // at it, replace that row with a revoked tombstone (one
    // transaction in the adapter, board #810): deleting the
    // canonical row would let a GSI-lagged superseded token
    // read as a pre-#803 legacy invite and redeem after the
    // replacement was revoked. The tombstone outlives every
    // superseded token (all minted before the revoke).
    await store.deleteInvite(row.tokenHash, {
      spaceId,
      email: row.email,
      status: 'revoked',
      updatedAt: new Date(clock()).toISOString(),
      expiresAtEpoch: Math.floor(clock() / 1000) + INVITE_TTL_MS / 1000,
    });
    return { ...inviteProjection(row), revoked: true };
  }

  async function acceptSpaceInvite(caller, args) {
    requireCaller(caller);
    if (!caller.emailVerified || !normalizeEmail(caller.email)) {
      throw codedError(
        'FORBIDDEN',
        'a verified email address is required to accept an invite'
      );
    }
    const token = args.token;
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
      throw codedError('INVITE_INVALID', 'invite link is invalid or expired');
    }
    const displayName = validateDisplayName(args.displayName);
    const color = validateColor(args.color);
    const tokenHash = hashInviteToken(token);
    const invite = await store.getInviteByHash(tokenHash);
    const nowMs = clock();
    // Unknown, expired and already-used tokens are deliberately
    // indistinguishable.
    if (!invite || invite.expiresAtEpoch * 1000 <= nowMs) {
      throw codedError('INVITE_INVALID', 'invite link is invalid or expired');
    }
    if (normalizeEmail(caller.email) !== invite.email) {
      throw codedError(
        'FORBIDDEN',
        'this invite was issued to a different email address'
      );
    }
    const space = await getSpace(invite.spaceId);
    if (!space) {
      throw codedError('INVITE_INVALID', 'invite link is invalid or expired');
    }
    if (space.owner === caller.userId) {
      // Owner invited their own address (only possible before an
      // email change): consume the token, stay owner. A rotated-
      // away token is already dead, canonical check first.
      const canonical = await store.getCanonicalInvite(
        invite.spaceId, invite.email);
      if (canonicalBlocks(canonical, tokenHash)) {
        throw codedError('INVITE_INVALID', 'invite link is invalid or expired');
      }
      await store.deleteInvite(tokenHash, {
        spaceId: invite.spaceId,
        email: invite.email,
        status: 'consumed',
        updatedAt: new Date(clock()).toISOString(),
        expiresAtEpoch: Math.floor(clock() / 1000) + INVITE_TTL_MS / 1000,
      });
      const ownerRow = await store.getMember(invite.spaceId, caller.userId);
      return acceptedInviteProjection({
        spaceId: invite.spaceId,
        userId: caller.userId,
        role: 'owner',
        displayName: displayName ?? (ownerRow && ownerRow.displayName) ?? null,
        color: color ?? (ownerRow && ownerRow.color) ?? null,
        joinedAt: (ownerRow && ownerRow.joinedAt) ?? space.createdAt ?? null,
      }, space);
    }
    // The member Put is conditioned on the member row still
    // being in the state just read (memberExpectation), so a
    // concurrent demotion/removal cancels the transaction
    // instead of being overwritten from the stale read; the
    // invite survives a cancel, so re-read and retry against
    // the fresh row (board #801).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const attemptMs = clock();
      // Canonical rotation check (board #803), strongly
      // consistent and re-read per attempt: if a newer invite
      // for this (spaceId, email) has superseded the presented
      // token, it is dead even if its row still exists because
      // the rotating create never saw it through the GSI. A
      // missing canonical row means a pre-#803 legacy invite;
      // the transaction then conditions on it still being
      // absent, so a rotation landing mid-accept cancels and
      // the retry sees the mismatch above.
      const canonical = await store.getCanonicalInvite(
        invite.spaceId, invite.email);
      if (canonicalBlocks(canonical, tokenHash)) {
        throw codedError('INVITE_INVALID', 'invite link is invalid or expired');
      }
      const existing = await store.getMember(invite.spaceId, caller.userId);
      // Member cap (board #814): this list read is only the
      // fast-path QUOTA check and the counter seed. The cap
      // itself is enforced atomically in the accept
      // transaction, which increments the per-space counter
      // row conditioned on memberCount < MAX (memberCap
      // below): two concurrent accepts at 99 non-owner
      // members both pass this read, but only one's
      // transaction can take the counter 99 -> 100; the other
      // cancels, retries, sees the full count here and
      // reports QUOTA with its invite unspent. The effective
      // count is max(actual, counter) so a counter seeded
      // high by a racing removal still reports QUOTA instead
      // of retrying to TRANSIENT. Existing members re-accept
      // without touching the counter (no new seat).
      let memberCap = null;
      if (!existing) {
        const members = await store.listMembers(invite.spaceId);
        const count = members.filter((r) =>
          r.userId !== space.owner &&
          r.userId !== MEMBER_COUNT_USER_ID).length;
        const counter = members.find(
          (r) => r.userId === MEMBER_COUNT_USER_ID);
        const effective = Math.max(
          count,
          counter && typeof counter.memberCount === 'number'
            ? counter.memberCount : count);
        if (effective >= MAX_MEMBERS_PER_SPACE) {
          throw codedError('QUOTA', 'this space has too many members');
        }
        memberCap = {
          spaceId: invite.spaceId,
          userId: MEMBER_COUNT_USER_ID,
          max: MAX_MEMBERS_PER_SPACE,
          seed: count,
        };
      }
      // Accepting never downgrades an existing membership.
      const role = existing && existing.role === 'editor' ? 'editor' : invite.role;
      const member = {
        __typename: 'SpaceMember',
        spaceId: invite.spaceId,
        userId: caller.userId,
        role,
        displayName: displayName ?? (existing && existing.displayName) ?? null,
        color: color ?? (existing && existing.color) ?? null,
        joinedAt: (existing && existing.joinedAt) ?? new Date(attemptMs).toISOString(),
        updatedAt: new Date(attemptMs).toISOString(),
        revision: mintId(),
      };
      // Atomic in the adapter: delete the invite (conditioned on
      // it still existing and being unexpired), tombstone/
      // condition the canonical row (it must still point at this
      // token and is left as a consumed tombstone, board #810,
      // or still be absent for a legacy invite), and put the member
      // row (conditioned on the state read above) in one
      // transaction, so a token can never be spent twice, a
      // rotation landing mid-accept cancels instead of letting
      // the superseded role through, and a concurrent member
      // change is never overwritten.
      const accepted = await store.acceptInvite({
        tokenHash,
        nowEpoch: Math.floor(attemptMs / 1000),
        member,
        expectedMember: memberExpectation(existing),
        memberCap,
        canonical: {
          spaceId: invite.spaceId,
          email: invite.email,
          expectedTokenHash: canonical ? tokenHash : null,
          updatedAt: new Date(attemptMs).toISOString(),
          expiresAtEpoch:
            Math.floor(attemptMs / 1000) + INVITE_TTL_MS / 1000,
        },
      });
      if (accepted) return acceptedInviteProjection(member, space);
      // Cancelled: either the invite was spent/revoked/rotated/
      // expired concurrently (terminal, indistinguishable — the
      // canonical re-check at the top of the next attempt
      // reports rotation) or the member row changed under us
      // (retry on the fresh row).
      const current = await store.getInviteByHash(tokenHash);
      if (!current || current.expiresAtEpoch * 1000 <= clock()) {
        throw codedError('INVITE_INVALID', 'invite link is invalid or expired');
      }
    }
    throw codedError('TRANSIENT', 'membership changed concurrently; retry');
  }

  async function updateSpaceMember(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    if (typeof args.userId !== 'string' || !args.userId) {
      throw codedError('BAD_REQUEST', 'userId is required');
    }
    if (args.userId === MEMBER_COUNT_USER_ID) {
      throw codedError('NOT_FOUND', 'no such member');
    }
    const { space, role: callerRole } = await requireMember(spaceId, caller.userId);
    const isOwner = callerRole === 'owner';
    const isSelf = args.userId === caller.userId;
    if (!isOwner && !isSelf) {
      throw codedError('FORBIDDEN', 'only the space owner may update members');
    }
    const targetIsOwner = args.userId === space.owner;
    if (args.role !== undefined && args.role !== null) {
      if (!isOwner) {
        throw codedError('FORBIDDEN', 'only the space owner may change roles');
      }
      if (targetIsOwner) {
        throw codedError('BAD_REQUEST', 'the owner role cannot be changed');
      }
      validateInvitableRole(args.role);
    }
    const displayName = validateDisplayName(args.displayName);
    const color = validateColor(args.color);
    // Conditional put on the row state just read
    // (memberExpectation): an in-flight profile/role update can
    // never resurrect a member the owner just removed, nor
    // revert a concurrent role change from a stale read. On a
    // failed condition, re-read: a deleted row is NOT_FOUND, a
    // changed row is updated from its fresh state (board #801).
    // The owner-profile row is the one creation case
    // (attribute_not_exists when no row was read).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await store.getMember(spaceId, args.userId);
      if (!existing && !targetIsOwner) {
        throw codedError('NOT_FOUND', 'no such member');
      }
      const nowIso = new Date(clock()).toISOString();
      const row = {
        __typename: 'SpaceMember',
        spaceId,
        userId: args.userId,
        role: targetIsOwner ? 'owner' : (args.role ?? existing.role),
        displayName: displayName ?? (existing && existing.displayName) ?? null,
        color: color ?? (existing && existing.color) ?? null,
        joinedAt: (existing && existing.joinedAt) ?? space.createdAt ?? nowIso,
        updatedAt: nowIso,
        revision: mintId(),
      };
      if (await store.putMember(row, memberExpectation(existing))) {
        return memberProjection(row);
      }
    }
    throw codedError('TRANSIENT', 'member changed concurrently; retry');
  }

  async function removeSpaceMember(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    if (typeof args.userId !== 'string' || !args.userId) {
      throw codedError('BAD_REQUEST', 'userId is required');
    }
    const { space, role: callerRole } = await requireMember(spaceId, caller.userId);
    if (args.userId === MEMBER_COUNT_USER_ID) {
      throw codedError('NOT_FOUND', 'no such member');
    }
    if (args.userId === space.owner) {
      throw codedError('BAD_REQUEST', 'the owner cannot be removed');
    }
    if (callerRole !== 'owner' && args.userId !== caller.userId) {
      throw codedError('FORBIDDEN', 'only the space owner may remove members');
    }
    const existing = await store.getMember(spaceId, args.userId);
    if (!existing) throw codedError('NOT_FOUND', 'no such member');
    // Delete + counter decrement land in one transaction in
    // the adapter (board #814), conditioned on the member row
    // still existing, so a double-remove cannot decrement
    // twice and free a phantom seat.
    const deleted = await store.deleteMember(spaceId, args.userId, {
      decrementMemberCount: true,
      memberCountUserId: MEMBER_COUNT_USER_ID,
    });
    if (deleted === false) {
      throw codedError('NOT_FOUND', 'no such member');
    }
    await store.deletePresence(spaceId, args.userId);
    return { spaceId, userId: args.userId, removed: true };
  }

  function activePresence(rows, nowMs) {
    return rows
      .filter((row) => nowMs - row.heartbeatAt < PRESENCE_TTL_MS)
      .sort((a, b) => a.userId.localeCompare(b.userId))
      .map(presenceProjection);
  }

  async function listPresence(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    await requireMember(spaceId, caller.userId);
    return activePresence(await store.listPresence(spaceId), clock());
  }

  async function heartbeatPresence(caller, args) {
    requireCaller(caller);
    const spaceId = validateSpaceId(args.spaceId);
    const { member } = await requireMember(spaceId, caller.userId);
    for (const field of ['cursorX', 'cursorY']) {
      const value = args[field];
      if (value !== undefined && value !== null &&
          (typeof value !== 'number' || !Number.isFinite(value) ||
           Math.abs(value) > 1e7)) {
        throw codedError('BAD_REQUEST', field + ' must be a finite number');
      }
    }
    if (args.selectedNoteId !== undefined && args.selectedNoteId !== null &&
        (typeof args.selectedNoteId !== 'string' ||
         args.selectedNoteId.length > 200)) {
      throw codedError('BAD_REQUEST', 'selectedNoteId is too long');
    }
    const displayName = validateDisplayName(args.displayName);
    const color = validateColor(args.color);
    const nowMs = clock();
    const existing = await store.getPresence(spaceId, caller.userId);
    if (existing && nowMs - existing.heartbeatAt < PRESENCE_MIN_INTERVAL_MS) {
      // Server-side throttle: at most one presence write per 2s
      // per member, however fast the client heartbeats. The
      // caller still gets the current presence list back.
      return {
        throttled: true,
        presence: activePresence(await store.listPresence(spaceId), nowMs),
      };
    }
    const row = {
      __typename: 'SpacePresence',
      spaceId,
      userId: caller.userId,
      displayName: displayName ??
        (existing && existing.displayName) ??
        (member && member.displayName) ?? null,
      color: color ??
        (existing && existing.color) ??
        (member && member.color) ?? null,
      cursorX: args.cursorX ?? null,
      cursorY: args.cursorY ?? null,
      selectedNoteId: args.selectedNoteId ?? null,
      heartbeatAt: nowMs,
      expiresAtEpoch: Math.floor((nowMs + PRESENCE_TTL_MS) / 1000),
    };
    // Conditional in the adapter on no newer heartbeat having
    // landed since the read above (board #803): a concurrent
    // heartbeat that already wrote a fresher row wins, and this
    // stale write reports as throttled instead of overwriting it.
    const written = await store.putPresence(row);
    return {
      throttled: written === false,
      presence: activePresence(await store.listPresence(spaceId), nowMs),
    };
  }

  return {
    listSpaceMembers,
    createSpaceInvite,
    listSpaceInvites,
    revokeSpaceInvite,
    acceptSpaceInvite,
    updateSpaceMember,
    removeSpaceMember,
    listPresence,
    heartbeatPresence,
  };
}

/*
 * Dispatch (board #787 lesson): the deployed AppSync Lambda
 * resolver supplies event.fieldName at the top level, not
 * event.info.fieldName; accept both, top level wins. Every new
 * operation gets a real-AppSync-shape regression test.
 */
export function collabFieldName(event) {
  if (event && typeof event.fieldName === 'string' && event.fieldName) {
    return event.fieldName;
  }
  const info = event && event.info;
  if (info && typeof info.fieldName === 'string' && info.fieldName) {
    return info.fieldName;
  }
  return undefined;
}

export function dispatchCollabOperation(service, caller, event) {
  const args = (event && event.arguments) || {};
  switch (collabFieldName(event)) {
    case 'listSpaceMembers':
      return service.listSpaceMembers(caller, args);
    case 'createSpaceInvite':
      return service.createSpaceInvite(caller, args);
    case 'listSpaceInvites':
      return service.listSpaceInvites(caller, args);
    case 'revokeSpaceInvite':
      return service.revokeSpaceInvite(caller, args);
    case 'acceptSpaceInvite':
      return service.acceptSpaceInvite(caller, args);
    case 'updateSpaceMember':
      return service.updateSpaceMember(caller, args);
    case 'removeSpaceMember':
      return service.removeSpaceMember(caller, args);
    case 'listPresence':
      return service.listPresence(caller, args);
    case 'heartbeatPresence':
      return service.heartbeatPresence(caller, args);
    default:
      throw new Error('unknown collab operation');
  }
}
