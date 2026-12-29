'use strict';
/*
 * P3 collab backend tests (board #793). Exercises the pure service
 * in amplify/functions/shared/collab-core.mjs — the same code the
 * collab Lambda runs — against an in-memory store with the same
 * interface as the DynamoDB adapter in
 * amplify/functions/collab/handler.ts. Role matrix, invite abuse
 * (hashed/single-use/expiring/email-bound), presence TTL/throttle
 * and real-AppSync event-shape dispatch are pinned here; live
 * AppSync/IAM wiring is verified at owner redeploy
 * (amplify/README.md).
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

let checks = 0;
async function check(name, fn) {
  await fn();
  checks += 1;
  console.log('ok -', name);
}

// Same rule as memberCondition in the collab handler: no row
// read -> row must still not exist; row read -> still exists
// with the same updatedAt and revision (absent matches absent;
// revision is re-minted per write, board #810, so a same-ms
// demotion still mismatches).
function matchesExpectation(current, expected) {
  if (!expected) return true;
  if (!expected.exists) return !current;
  if (!current) return false;
  const updatedAtMatches =
    expected.updatedAt === undefined || expected.updatedAt === null
      ? current.updatedAt === undefined || current.updatedAt === null
      : current.updatedAt === expected.updatedAt;
  const revisionMatches =
    expected.revision === undefined || expected.revision === null
      ? current.revision === undefined || current.revision === null
      : current.revision === expected.revision;
  return updatedAtMatches && revisionMatches;
}

function makeStore() {
  const members = new Map(); // spaceId|userId -> row
  const invites = new Map(); // tokenHash -> row
  const inviteCurrent = new Map(); // spaceId|email -> canonical row (board #803)
  const presence = new Map(); // spaceId|userId -> row
  const clone = (v) => JSON.parse(JSON.stringify(v));
  return {
    _members: members,
    _invites: invites,
    _inviteCurrent: inviteCurrent,
    _presence: presence,
    async getMember(spaceId, userId) {
      const row = members.get(spaceId + '|' + userId);
      return row ? clone(row) : null;
    },
    async listMembers(spaceId) {
      return [...members.values()]
        .filter((r) => r.spaceId === spaceId)
        .map(clone);
    },
    // Mirrors the DynamoDB adapter's conditional Put (board
    // #801): with an expectation, the write lands only if the
    // current row is still in the state that was read; returns
    // whether it landed. No expectation = unconditional (seeding).
    async putMember(row, expected) {
      const key = row.spaceId + '|' + row.userId;
      if (!matchesExpectation(members.get(key) || null, expected)) {
        return false;
      }
      members.set(key, clone(row));
      return true;
    },
    // Mirrors the adapter (board #814): with decrementMemberCount,
    // the member delete (conditioned on the row still existing,
    // so a double-remove cannot decrement twice) and the
    // counter decrement land together; false = already gone.
    async deleteMember(spaceId, userId, options) {
      const key = spaceId + '|' + userId;
      if (options && options.decrementMemberCount) {
        if (!members.has(key)) return false;
        members.delete(key);
        const counterKey = spaceId + '|' + options.memberCountUserId;
        const counter = members.get(counterKey);
        if (counter) counter.memberCount -= 1;
        return true;
      }
      members.delete(key);
      return true;
    },
    // Transaction semantics (board #803): the invite row and
    // the canonical (spaceId, email) pointer land together or
    // not at all; a token-hash collision leaves the canonical
    // row untouched.
    async createInvite(row, canonical) {
      if (invites.has(row.tokenHash)) return false;
      invites.set(row.tokenHash, clone(row));
      inviteCurrent.set(
        canonical.spaceId + '|' + canonical.email, clone(canonical));
      return true;
    },
    async getCanonicalInvite(spaceId, email) {
      const row = inviteCurrent.get(spaceId + '|' + email);
      return row ? clone(row) : null;
    },
    async getInviteByHash(tokenHash) {
      const row = invites.get(tokenHash);
      return row ? clone(row) : null;
    },
    async listInvites(spaceId) {
      return [...invites.values()]
        .filter((r) => r.spaceId === spaceId)
        .map(clone);
    },
    // With a canonical key (revoke/consume): if the canonical
    // row still points at this token it becomes a consumed/
    // revoked tombstone (board #810), never a deletion — a
    // GSI-lagged superseded token must not read as legacy. A
    // newer pointer is never touched by an older revoke.
    async deleteInvite(tokenHash, canonical) {
      invites.delete(tokenHash);
      if (canonical) {
        const key = canonical.spaceId + '|' + canonical.email;
        const current = inviteCurrent.get(key);
        if (current && current.currentTokenHash === tokenHash) {
          inviteCurrent.set(key, {
            __typename: 'SpaceInviteCurrent',
            spaceId: canonical.spaceId,
            email: canonical.email,
            currentTokenHash: tokenHash,
            status: canonical.status || 'revoked',
            updatedAt: canonical.updatedAt,
            expiresAtEpoch: canonical.expiresAtEpoch,
          });
        }
      }
    },
    async acceptInvite({ tokenHash, nowEpoch, member, expectedMember, memberCap, canonical }) {
      // Transaction semantics: every condition is checked before
      // any write, so a cancel leaves the invite intact for the
      // core's retry. Canonical condition (board #803): the
      // current-invite row must still point at this token, or
      // still be absent for a legacy invite.
      const row = invites.get(tokenHash);
      if (!row || row.expiresAtEpoch <= nowEpoch) return false;
      const canonicalKey = canonical.spaceId + '|' + canonical.email;
      const current = inviteCurrent.get(canonicalKey);
      if (canonical.expectedTokenHash) {
        if (!current || current.currentTokenHash !== tokenHash ||
            (current.status && current.status !== 'current')) return false;
      } else if (current) {
        return false;
      }
      const key = member.spaceId + '|' + member.userId;
      if (!matchesExpectation(members.get(key) || null, expectedMember)) {
        return false;
      }
      // Atomic member cap (board #814): the counter row is
      // incremented in the same transaction, conditioned on
      // memberCount < cap, seeded from the core's member list
      // on first use — concurrent accepts at 99 cannot both
      // take the last seat.
      let counterKey = null;
      let counterValue = null;
      if (memberCap) {
        counterKey = memberCap.spaceId + '|' + memberCap.userId;
        const counter = members.get(counterKey);
        counterValue = counter ? counter.memberCount : memberCap.seed;
        if (counterValue >= memberCap.max) return false;
      }
      invites.delete(tokenHash);
      if (canonical.expectedTokenHash) {
        // Consumed tombstone retained (board #810).
        inviteCurrent.set(canonicalKey, {
          __typename: 'SpaceInviteCurrent',
          spaceId: canonical.spaceId,
          email: canonical.email,
          currentTokenHash: tokenHash,
          status: 'consumed',
          updatedAt: canonical.updatedAt,
          expiresAtEpoch: canonical.expiresAtEpoch,
        });
      }
      members.set(key, clone(member));
      if (memberCap) {
        members.set(counterKey, {
          __typename: 'SpaceMemberCount',
          spaceId: memberCap.spaceId,
          userId: memberCap.userId,
          memberCount: counterValue + 1,
        });
      }
      return true;
    },
    async getPresence(spaceId, userId) {
      const row = presence.get(spaceId + '|' + userId);
      return row ? clone(row) : null;
    },
    async listPresence(spaceId) {
      return [...presence.values()]
        .filter((r) => r.spaceId === spaceId)
        .map(clone);
    },
    // Conditional heartbeat (board #803): a stale write cannot
    // overwrite a fresher presence row.
    async putPresence(row) {
      const key = row.spaceId + '|' + row.userId;
      const current = presence.get(key);
      if (current && current.heartbeatAt >= row.heartbeatAt) return false;
      presence.set(key, clone(row));
      return true;
    },
    async deletePresence(spaceId, userId) {
      presence.delete(spaceId + '|' + userId);
    },
  };
}

const OWNER = { userId: 'user-owner', email: 'owner@example.com', emailVerified: true };
const EDITOR = { userId: 'user-editor', email: 'editor@example.com', emailVerified: true };
const VIEWER = { userId: 'user-viewer', email: 'viewer@example.com', emailVerified: true };
const STRANGER = { userId: 'user-stranger', email: 'stranger@example.com', emailVerified: true };

async function main() {
  const core = await import('../amplify/functions/shared/collab-core.mjs');
  const opsCore = await import('../amplify/functions/shared/ops-core.mjs');

  let nowMs = Date.parse('2026-12-28T20:00:00Z');
  let tokenCounter = 0;
  function makeService(store) {
    const spaces = new Map([
      ['space-1', { id: 'space-1', owner: OWNER.userId, name: 'Fern Hollow', theme: 'dark', createdAt: '2026-12-20T00:00:00Z' }],
    ]);
    return core.createCollabService({
      store,
      getSpace: async (id) => spaces.get(id) || null,
      now: () => nowMs,
      randomToken: () => 'test-token-' + (++tokenCounter) + '-0123456789abcdef0123456789',
      randomId: () => 'invite-' + (++tokenCounter),
    });
  }
  async function seededStore() {
    const store = makeStore();
    await store.putMember({
      spaceId: 'space-1', userId: EDITOR.userId, role: 'editor',
      displayName: 'Ed', color: 'leaf', joinedAt: '2026-12-21T00:00:00Z',
    });
    await store.putMember({
      spaceId: 'space-1', userId: VIEWER.userId, role: 'viewer',
      displayName: 'Vi', color: 'dew', joinedAt: '2026-12-22T00:00:00Z',
    });
    return store;
  }
  async function rejects(promise, pattern) {
    await assert.rejects(promise, pattern);
  }

  await check('role matrix: read/subscribe/append per role, stranger none', async () => {
    const space = { id: 'space-1', owner: OWNER.userId };
    const rows = {
      [OWNER.userId]: null,
      [EDITOR.userId]: { userId: EDITOR.userId, role: 'editor' },
      [VIEWER.userId]: { userId: VIEWER.userId, role: 'viewer' },
      [STRANGER.userId]: null,
    };
    const expected = {
      [OWNER.userId]: { role: 'owner', read: true, append: true },
      [EDITOR.userId]: { role: 'editor', read: true, append: true },
      [VIEWER.userId]: { role: 'viewer', read: true, append: false },
      [STRANGER.userId]: { role: null, read: false, append: false },
    };
    for (const userId of Object.keys(expected)) {
      const role = opsCore.roleFor({ space, member: rows[userId], userId });
      assert.strictEqual(role, expected[userId].role, userId);
      assert.strictEqual(opsCore.canRead(role), expected[userId].read, userId);
      assert.strictEqual(opsCore.canAppend(role), expected[userId].append, userId);
      if (expected[userId].read) {
        const auth = core.authorizeOnOp({ space, member: rows[userId], userId });
        assert.deepStrictEqual(auth.filter, { spaceId: { eq: 'space-1' } });
      } else {
        assert.throws(
          () => core.authorizeOnOp({ space, member: rows[userId], userId }),
          /may not subscribe/
        );
      }
    }
    assert.throws(
      () => core.authorizeOnOp({ space: null, member: null, userId: OWNER.userId }),
      /may not subscribe/
    );
    assert.throws(
      () => core.authorizeOnOp({ space, member: null, userId: null }),
      /may not subscribe/
    );
  });

  await check('listSpaceMembers: members only, owner first, no emails', async () => {
    const service = makeService(await seededStore());
    const members = await service.listSpaceMembers(VIEWER, { spaceId: 'space-1' });
    assert.deepStrictEqual(
      members.map((m) => [m.userId, m.role]),
      [[OWNER.userId, 'owner'], [EDITOR.userId, 'editor'], [VIEWER.userId, 'viewer']]
    );
    assert.ok(!JSON.stringify(members).includes('@example.com'));
    await rejects(service.listSpaceMembers(STRANGER, { spaceId: 'space-1' }), /FORBIDDEN/);
    await rejects(service.listSpaceMembers(OWNER, { spaceId: 'space-nope' }), /FORBIDDEN/);
    await rejects(
      service.listSpaceMembers({ userId: null }, { spaceId: 'space-1' }),
      /sign-in required/
    );
  });

  await check('invite lifecycle: hashed at rest, email-bound, single-use', async () => {
    const store = await seededStore();
    const service = makeService(store);
    const created = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: '  New@Example.COM ', role: 'editor',
    });
    assert.strictEqual(created.email, 'new@example.com');
    assert.ok(created.token.length >= 32);
    // Only the hash is stored; the plaintext appears nowhere at rest.
    const stored = [...store._invites.values()];
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].tokenHash, core.hashInviteToken(created.token));
    assert.ok(!JSON.stringify(stored).includes(created.token));
    // Listed invites carry neither token nor hash.
    const listed = await service.listSpaceInvites(OWNER, { spaceId: 'space-1' });
    assert.strictEqual(listed.length, 1);
    assert.ok(!('token' in listed[0]) && !('tokenHash' in listed[0]));

    const invitee = { userId: 'user-new', email: 'new@example.com', emailVerified: true };
    // Wrong email cannot spend it, and the attempt does not consume it.
    await rejects(
      service.acceptSpaceInvite(STRANGER, { token: created.token }),
      /different email/
    );
    // Unverified email cannot spend it either.
    await rejects(
      service.acceptSpaceInvite(
        { ...invitee, emailVerified: false },
        { token: created.token }
      ),
      /verified email/
    );
    const member = await service.acceptSpaceInvite(invitee, {
      token: created.token, displayName: 'New Person', color: '#3366ff',
    });
    assert.strictEqual(member.role, 'editor');
    assert.strictEqual(member.displayName, 'New Person');
    // Board #823: accept carries the Space row's name/theme to
    // the new member (only on redeem; wrong-email/unverified
    // attempts above got no result at all), so the local shell
    // is not stuck as 'Shared garden'.
    assert.strictEqual(member.spaceName, 'Fern Hollow');
    assert.strictEqual(member.spaceTheme, 'dark');
    // Blank/malformed row metadata -> null (client fallback),
    // never a GraphQL string-field failure after redeem.
    const bare = core.acceptedInviteProjection(
      { spaceId: 'space-1', userId: 'u', role: 'viewer' },
      { name: '  ', theme: 42 });
    assert.strictEqual(bare.spaceName, null);
    assert.strictEqual(bare.spaceTheme, null);
    assert.strictEqual(store._invites.size, 0, 'invite consumed');
    // Single-use: replaying the same token is indistinguishable
    // from a bogus one.
    await rejects(
      service.acceptSpaceInvite(invitee, { token: created.token }),
      /INVITE_INVALID/
    );
    await rejects(
      service.acceptSpaceInvite(invitee, { token: 'x'.repeat(43) }),
      /INVITE_INVALID/
    );
    await rejects(
      service.acceptSpaceInvite(invitee, { token: 'short' }),
      /INVITE_INVALID/
    );
  });

  await check('invite abuse: owner-only, no owner role, rotation, revoke, expiry', async () => {
    const store = await seededStore();
    const service = makeService(store);
    await rejects(
      service.createSpaceInvite(EDITOR, {
        spaceId: 'space-1', email: 'a@example.com', role: 'viewer',
      }),
      /only the space owner/
    );
    await rejects(
      service.createSpaceInvite(STRANGER, {
        spaceId: 'space-1', email: 'a@example.com', role: 'viewer',
      }),
      /only the space owner/
    );
    await rejects(
      service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'a@example.com', role: 'owner',
      }),
      /editor or viewer/
    );
    await rejects(
      service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: OWNER.email, role: 'viewer',
      }),
      /your own email/
    );
    await rejects(
      service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'not-an-email', role: 'viewer',
      }),
      /valid email/
    );
    // Re-inviting rotates: the first token dies when the second issues.
    const first = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: 'a@example.com', role: 'viewer',
    });
    const second = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: 'a@example.com', role: 'editor',
    });
    assert.strictEqual(store._invites.size, 1);
    const a = { userId: 'user-a', email: 'a@example.com', emailVerified: true };
    await rejects(service.acceptSpaceInvite(a, { token: first.token }), /INVITE_INVALID/);
    // Revoke kills the live token.
    await rejects(
      service.revokeSpaceInvite(EDITOR, { spaceId: 'space-1', inviteId: second.inviteId }),
      /only the space owner/
    );
    const revoked = await service.revokeSpaceInvite(OWNER, {
      spaceId: 'space-1', inviteId: second.inviteId,
    });
    assert.strictEqual(revoked.revoked, true);
    await rejects(service.acceptSpaceInvite(a, { token: second.token }), /INVITE_INVALID/);
    await rejects(
      service.revokeSpaceInvite(OWNER, { spaceId: 'space-1', inviteId: second.inviteId }),
      /NOT_FOUND/
    );
    // Expiry: 7 days later the token is dead and unlisted.
    const third = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: 'b@example.com', role: 'viewer',
    });
    nowMs += core.INVITE_TTL_MS + 1000;
    try {
      const b = { userId: 'user-b', email: 'b@example.com', emailVerified: true };
      await rejects(service.acceptSpaceInvite(b, { token: third.token }), /INVITE_INVALID/);
      assert.deepStrictEqual(
        await service.listSpaceInvites(OWNER, { spaceId: 'space-1' }),
        []
      );
    } finally {
      nowMs -= core.INVITE_TTL_MS + 1000;
    }
  });

  await check('accept never downgrades an existing editor', async () => {
    const store = await seededStore();
    const service = makeService(store);
    const created = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: EDITOR.email, role: 'viewer',
    });
    const member = await service.acceptSpaceInvite(EDITOR, { token: created.token });
    assert.strictEqual(member.role, 'editor');
    assert.strictEqual(member.displayName, 'Ed', 'profile preserved');
  });

  await check('member management: owner roles, self profile/leave, owner pinned', async () => {
    const store = await seededStore();
    const service = makeService(store);
    // Editor cannot change roles or remove others.
    await rejects(
      service.updateSpaceMember(EDITOR, {
        spaceId: 'space-1', userId: VIEWER.userId, role: 'editor',
      }),
      /only the space owner/
    );
    await rejects(
      service.updateSpaceMember(VIEWER, {
        spaceId: 'space-1', userId: VIEWER.userId, role: 'editor',
      }),
      /only the space owner may change roles/
    );
    await rejects(
      service.removeSpaceMember(EDITOR, { spaceId: 'space-1', userId: VIEWER.userId }),
      /only the space owner/
    );
    // Owner promotes viewer, cannot touch the owner role.
    const promoted = await service.updateSpaceMember(OWNER, {
      spaceId: 'space-1', userId: VIEWER.userId, role: 'editor',
    });
    assert.strictEqual(promoted.role, 'editor');
    await rejects(
      service.updateSpaceMember(OWNER, {
        spaceId: 'space-1', userId: OWNER.userId, role: 'viewer',
      }),
      /owner role cannot be changed/
    );
    await rejects(
      service.removeSpaceMember(OWNER, { spaceId: 'space-1', userId: OWNER.userId }),
      /owner cannot be removed/
    );
    // Self profile update works for member and owner.
    const profile = await service.updateSpaceMember(EDITOR, {
      spaceId: 'space-1', userId: EDITOR.userId, displayName: 'Eddie', color: 'petal',
    });
    assert.strictEqual(profile.displayName, 'Eddie');
    assert.strictEqual(profile.role, 'editor');
    const ownerProfile = await service.updateSpaceMember(OWNER, {
      spaceId: 'space-1', userId: OWNER.userId, displayName: 'Boss', color: 'clay',
    });
    assert.strictEqual(ownerProfile.role, 'owner');
    const members = await service.listSpaceMembers(OWNER, { spaceId: 'space-1' });
    assert.strictEqual(members[0].displayName, 'Boss');
    // Invalid profile values rejected.
    await rejects(
      service.updateSpaceMember(EDITOR, {
        spaceId: 'space-1', userId: EDITOR.userId, color: 'red;evil',
      }),
      /palette name or #rrggbb/
    );
    // Leave: member removes self (presence goes too); then no access.
    await service.heartbeatPresence(VIEWER, { spaceId: 'space-1', cursorX: 1, cursorY: 2 });
    const left = await service.removeSpaceMember(VIEWER, {
      spaceId: 'space-1', userId: VIEWER.userId,
    });
    assert.strictEqual(left.removed, true);
    assert.strictEqual(store._presence.size, 0);
    await rejects(service.listSpaceMembers(VIEWER, { spaceId: 'space-1' }), /FORBIDDEN/);
    await rejects(
      service.removeSpaceMember(OWNER, { spaceId: 'space-1', userId: VIEWER.userId }),
      /NOT_FOUND/
    );
  });

  await check('presence: members only, 2s throttle, 30s TTL, never op log', async () => {
    const store = await seededStore();
    const service = makeService(store);
    await rejects(
      service.heartbeatPresence(STRANGER, { spaceId: 'space-1', cursorX: 0, cursorY: 0 }),
      /FORBIDDEN/
    );
    await rejects(service.listPresence(STRANGER, { spaceId: 'space-1' }), /FORBIDDEN/);
    const first = await service.heartbeatPresence(EDITOR, {
      spaceId: 'space-1', cursorX: 10, cursorY: 20, selectedNoteId: 'note-1',
    });
    assert.strictEqual(first.throttled, false);
    assert.strictEqual(first.presence.length, 1);
    assert.strictEqual(first.presence[0].displayName, 'Ed', 'member profile default');
    assert.strictEqual(first.presence[0].selectedNoteId, 'note-1');
    // Inside 2s: throttled, stored cursor unchanged.
    nowMs += 1000;
    const fast = await service.heartbeatPresence(EDITOR, {
      spaceId: 'space-1', cursorX: 99, cursorY: 99,
    });
    assert.strictEqual(fast.throttled, true);
    assert.strictEqual(fast.presence[0].cursorX, 10);
    // After 2s the write lands; viewer presence joins.
    nowMs += 1500;
    const second = await service.heartbeatPresence(EDITOR, {
      spaceId: 'space-1', cursorX: 30, cursorY: 40,
    });
    assert.strictEqual(second.throttled, false);
    assert.strictEqual(second.presence[0].cursorX, 30);
    await service.heartbeatPresence(VIEWER, { spaceId: 'space-1' });
    assert.strictEqual(
      (await service.listPresence(OWNER, { spaceId: 'space-1' })).length,
      2
    );
    // 30s TTL: stale rows vanish from reads even before DynamoDB
    // TTL deletion would remove them.
    nowMs += core.PRESENCE_TTL_MS + 1000;
    try {
      assert.deepStrictEqual(
        await service.listPresence(OWNER, { spaceId: 'space-1' }),
        []
      );
    } finally {
      nowMs -= core.PRESENCE_TTL_MS + 1000 + 2500;
    }
    // Malformed presence rejected.
    await rejects(
      service.heartbeatPresence(EDITOR, { spaceId: 'space-1', cursorX: NaN }),
      /finite number/
    );
    await rejects(
      service.heartbeatPresence(EDITOR, {
        spaceId: 'space-1', selectedNoteId: 'x'.repeat(201),
      }),
      /too long/
    );
  });

  await check('member write races: no resurrection, no demotion revert (board #801)', async () => {
    // Delete between read and put: an in-flight self profile
    // update must not resurrect a member the owner just removed.
    {
      const store = await seededStore();
      store._members.get('space-1|' + EDITOR.userId).updatedAt =
        '2026-12-28T19:59:00Z';
      const service = makeService(store);
      const realPut = store.putMember.bind(store);
      let raced = false;
      store.putMember = async (row, expected) => {
        if (!raced) {
          raced = true;
          store._members.delete('space-1|' + EDITOR.userId);
        }
        return realPut(row, expected);
      };
      await rejects(
        service.updateSpaceMember(EDITOR, {
          spaceId: 'space-1', userId: EDITOR.userId, displayName: 'Ghost',
        }),
        /NOT_FOUND/
      );
      assert.ok(
        !store._members.has('space-1|' + EDITOR.userId),
        'removed member not resurrected'
      );
      const members = await service.listSpaceMembers(OWNER, { spaceId: 'space-1' });
      assert.deepStrictEqual(
        members.map((m) => m.userId),
        [OWNER.userId, VIEWER.userId]
      );
    }
    // Demote between read and put: a self profile update retries
    // on the fresh row and preserves the demoted role.
    {
      const store = await seededStore();
      store._members.get('space-1|' + EDITOR.userId).updatedAt =
        '2026-12-28T19:59:00Z';
      const service = makeService(store);
      const realPut = store.putMember.bind(store);
      let raced = false;
      store.putMember = async (row, expected) => {
        if (!raced) {
          raced = true;
          const current = store._members.get('space-1|' + EDITOR.userId);
          current.role = 'viewer';
          current.updatedAt = '2026-12-28T20:00:01Z';
        }
        return realPut(row, expected);
      };
      const profile = await service.updateSpaceMember(EDITOR, {
        spaceId: 'space-1', userId: EDITOR.userId, displayName: 'Eddie',
      });
      assert.strictEqual(profile.role, 'viewer', 'demotion preserved');
      assert.strictEqual(profile.displayName, 'Eddie');
      assert.strictEqual(
        store._members.get('space-1|' + EDITOR.userId).role, 'viewer'
      );
    }
    // Demote between read and accept: accepting a viewer invite
    // as a (stale-read) editor must not revert the owner's
    // concurrent demotion; the cancelled transaction leaves the
    // invite intact and the retry lands as viewer.
    {
      const store = await seededStore();
      store._members.get('space-1|' + EDITOR.userId).updatedAt =
        '2026-12-28T19:59:00Z';
      const service = makeService(store);
      const created = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: EDITOR.email, role: 'viewer',
      });
      const realAccept = store.acceptInvite.bind(store);
      let attempts = 0;
      store.acceptInvite = async (args) => {
        attempts += 1;
        if (attempts === 1) {
          const current = store._members.get('space-1|' + EDITOR.userId);
          current.role = 'viewer';
          current.updatedAt = '2026-12-28T20:00:01Z';
        }
        return realAccept(args);
      };
      const member = await service.acceptSpaceInvite(EDITOR, {
        token: created.token,
      });
      assert.strictEqual(attempts, 2, 'cancelled accept retried');
      assert.strictEqual(member.role, 'viewer', 'demotion not reverted');
      assert.strictEqual(
        store._members.get('space-1|' + EDITOR.userId).role, 'viewer'
      );
      assert.strictEqual(store._invites.size, 0, 'invite consumed once');
    }
    // Owner-profile creation race: a row appearing between the
    // read and the attribute_not_exists put is updated from its
    // fresh state, not overwritten blindly or duplicated.
    {
      const store = await seededStore();
      const service = makeService(store);
      const realPut = store.putMember.bind(store);
      let raced = false;
      store.putMember = async (row, expected) => {
        if (!raced) {
          raced = true;
          store._members.set('space-1|' + OWNER.userId, {
            spaceId: 'space-1', userId: OWNER.userId, role: 'owner',
            displayName: 'First', color: 'leaf',
            joinedAt: '2026-12-20T00:00:00Z',
            updatedAt: '2026-12-28T20:00:01Z',
          });
        }
        return realPut(row, expected);
      };
      const profile = await service.updateSpaceMember(OWNER, {
        spaceId: 'space-1', userId: OWNER.userId, displayName: 'Boss',
      });
      assert.strictEqual(profile.role, 'owner');
      assert.strictEqual(profile.displayName, 'Boss');
      assert.strictEqual(profile.color, 'leaf', 'fresh row fields preserved');
    }
  });

  await check('invite rotation atomicity: canonical row, no GSI reliance (board #803)', async () => {
    // Rotation before GSI visibility: the first invite is
    // invisible to the rotating create's listInvites (eventually
    // consistent space-index), so its row survives cleanup — but
    // the canonical row already points at the replacement, so
    // the old editor token is dead and only the viewer token
    // redeems, as viewer.
    {
      const store = await seededStore();
      const service = makeService(store);
      const first = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'rot@example.com', role: 'editor',
      });
      const realList = store.listInvites.bind(store);
      store.listInvites = async () => []; // GSI has not caught up
      const second = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'rot@example.com', role: 'viewer',
      });
      store.listInvites = realList;
      assert.strictEqual(store._invites.size, 2, 'old row survived GSI-blind cleanup');
      const canonical = await store.getCanonicalInvite('space-1', 'rot@example.com');
      assert.strictEqual(
        canonical.currentTokenHash, core.hashInviteToken(second.token),
        'canonical row points at the replacement');
      const invitee = {
        userId: 'user-rot', email: 'rot@example.com', emailVerified: true,
      };
      await rejects(
        service.acceptSpaceInvite(invitee, { token: first.token }),
        /INVITE_INVALID/);
      const member = await service.acceptSpaceInvite(invitee, { token: second.token });
      assert.strictEqual(member.role, 'viewer', 'downgraded role is what redeems');
      assert.strictEqual(
        [...store._inviteCurrent.values()][0].status, 'consumed',
        'canonical left as consumed tombstone (board #810)');
    }
    // Concurrent creates for one address: neither sees the other
    // through the GSI; the last transaction to land is the only
    // redeemable token.
    {
      const store = await seededStore();
      const service = makeService(store);
      store.listInvites = async () => [];
      const a = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'race@example.com', role: 'editor',
      });
      const b = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'race@example.com', role: 'viewer',
      });
      const invitee = {
        userId: 'user-race', email: 'race@example.com', emailVerified: true,
      };
      await rejects(
        service.acceptSpaceInvite(invitee, { token: a.token }), /INVITE_INVALID/);
      const member = await service.acceptSpaceInvite(invitee, { token: b.token });
      assert.strictEqual(member.role, 'viewer');
    }
    // Rotation landing mid-accept: the accept transaction's
    // canonical condition cancels, the retry sees the mismatch,
    // and the superseded editor role never lands.
    {
      const store = await seededStore();
      const service = makeService(store);
      const first = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'mid@example.com', role: 'editor',
      });
      const realAccept = store.acceptInvite.bind(store);
      let replacement = null;
      store.acceptInvite = async (args) => {
        if (!replacement) {
          replacement = await service.createSpaceInvite(OWNER, {
            spaceId: 'space-1', email: 'mid@example.com', role: 'viewer',
          });
        }
        return realAccept(args);
      };
      const invitee = {
        userId: 'user-mid', email: 'mid@example.com', emailVerified: true,
      };
      await rejects(
        service.acceptSpaceInvite(invitee, { token: first.token }),
        /INVITE_INVALID/);
      assert.ok(
        !store._members.has('space-1|user-mid'),
        'superseded accept wrote no member row');
      store.acceptInvite = realAccept;
      const member = await service.acceptSpaceInvite(
        invitee, { token: replacement.token });
      assert.strictEqual(member.role, 'viewer');
    }
    // Legacy invite with no canonical row (pre-#803): still
    // redeemable, but a rotation kills it even when the legacy
    // row was never enumerated.
    {
      const store = await seededStore();
      const service = makeService(store);
      const legacyToken = 'legacy-token-0123456789abcdef0123456789ab';
      store._invites.set(core.hashInviteToken(legacyToken), {
        __typename: 'SpaceInvite',
        tokenHash: core.hashInviteToken(legacyToken),
        inviteId: 'legacy-1',
        spaceId: 'space-1',
        email: 'legacy@example.com',
        role: 'editor',
        createdBy: OWNER.userId,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + core.INVITE_TTL_MS).toISOString(),
        expiresAtEpoch: Math.floor((nowMs + core.INVITE_TTL_MS) / 1000),
      });
      store.listInvites = async () => [];
      const rotated = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'legacy@example.com', role: 'viewer',
      });
      const invitee = {
        userId: 'user-legacy', email: 'legacy@example.com', emailVerified: true,
      };
      await rejects(
        service.acceptSpaceInvite(invitee, { token: legacyToken }),
        /INVITE_INVALID/);
      const member = await service.acceptSpaceInvite(
        invitee, { token: rotated.token });
      assert.strictEqual(member.role, 'viewer');
    }
    // Revoke clears the canonical pointer; re-inviting the same
    // address afterwards issues a fresh redeemable token.
    {
      const store = await seededStore();
      const service = makeService(store);
      const created = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'rev@example.com', role: 'editor',
      });
      await service.revokeSpaceInvite(OWNER, {
        spaceId: 'space-1', inviteId: created.inviteId,
      });
      assert.strictEqual(
        [...store._inviteCurrent.values()][0].status, 'revoked',
        'canonical left as revoked tombstone (board #810)');
      const again = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'rev@example.com', role: 'viewer',
      });
      const invitee = {
        userId: 'user-rev', email: 'rev@example.com', emailVerified: true,
      };
      await rejects(
        service.acceptSpaceInvite(invitee, { token: created.token }),
        /INVITE_INVALID/);
      const member = await service.acceptSpaceInvite(invitee, { token: again.token });
      assert.strictEqual(member.role, 'viewer');
    }
    // Presence: a fresher heartbeat landing between the throttle
    // read and the write wins; the stale write reports throttled
    // and does not overwrite it (board #803).
    {
      const store = await seededStore();
      const service = makeService(store);
      const realPut = store.putPresence.bind(store);
      let raced = false;
      store.putPresence = async (row) => {
        if (!raced) {
          raced = true;
          await realPut({ ...row, cursorX: 77, heartbeatAt: row.heartbeatAt + 1000 });
        }
        return realPut(row);
      };
      const result = await service.heartbeatPresence(EDITOR, {
        spaceId: 'space-1', cursorX: 10, cursorY: 20,
      });
      assert.strictEqual(result.throttled, true, 'stale heartbeat throttled');
      assert.strictEqual(
        store._presence.get('space-1|' + EDITOR.userId).cursorX, 77,
        'fresher presence row preserved');
    }
  });

  await check('canonical tombstone + member revision (board #810, Codex P1x2)', async () => {
    // Accept variant: editor invite hidden by GSI lag, rotated
    // to viewer, viewer accepted — the superseded editor token
    // must still fail afterwards (before #810 the canonical row
    // was deleted on accept, so it read as legacy and redeemed
    // as editor).
    {
      const store = await seededStore();
      const service = makeService(store);
      const first = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'tomb@example.com', role: 'editor',
      });
      const realList = store.listInvites.bind(store);
      store.listInvites = async () => []; // GSI has not caught up
      const second = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'tomb@example.com', role: 'viewer',
      });
      store.listInvites = realList;
      const invitee = {
        userId: 'user-tomb', email: 'tomb@example.com', emailVerified: true,
      };
      const member = await service.acceptSpaceInvite(invitee, { token: second.token });
      assert.strictEqual(member.role, 'viewer');
      const tombstone = await store.getCanonicalInvite('space-1', 'tomb@example.com');
      assert.strictEqual(tombstone.status, 'consumed', 'tombstone retained');
      assert.strictEqual(
        tombstone.currentTokenHash, core.hashInviteToken(second.token));
      assert.ok(
        tombstone.expiresAtEpoch * 1000 > nowMs + core.INVITE_TTL_MS - 1000,
        'tombstone outlives superseded tokens');
      await rejects(
        service.acceptSpaceInvite(invitee, { token: first.token }),
        /INVITE_INVALID/);
      assert.strictEqual(
        store._members.get('space-1|user-tomb').role, 'viewer',
        'superseded editor token did not upgrade the member');
    }
    // Revoke variant: same setup, replacement revoked instead
    // of accepted — the superseded editor token must still fail.
    {
      const store = await seededStore();
      const service = makeService(store);
      const first = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'tomb2@example.com', role: 'editor',
      });
      const realList = store.listInvites.bind(store);
      store.listInvites = async () => [];
      const second = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'tomb2@example.com', role: 'viewer',
      });
      store.listInvites = realList;
      await service.revokeSpaceInvite(OWNER, {
        spaceId: 'space-1', inviteId: second.inviteId,
      });
      const tombstone = await store.getCanonicalInvite('space-1', 'tomb2@example.com');
      assert.strictEqual(tombstone.status, 'revoked', 'tombstone retained');
      const invitee = {
        userId: 'user-tomb2', email: 'tomb2@example.com', emailVerified: true,
      };
      await rejects(
        service.acceptSpaceInvite(invitee, { token: first.token }),
        /INVITE_INVALID/);
      await rejects(
        service.acceptSpaceInvite(invitee, { token: second.token }),
        /INVITE_INVALID/);
      assert.ok(!store._members.has('space-1|user-tomb2'), 'no member written');
      // Re-inviting after the tombstone issues a fresh token.
      const third = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: 'tomb2@example.com', role: 'viewer',
      });
      const member = await service.acceptSpaceInvite(invitee, { token: third.token });
      assert.strictEqual(member.role, 'viewer');
    }
    // Frozen clock: revision changes on every successful member
    // write even though updatedAt cannot.
    {
      const store = await seededStore();
      const service = makeService(store);
      await service.updateSpaceMember(EDITOR, {
        spaceId: 'space-1', userId: EDITOR.userId, displayName: 'One',
      });
      const firstRow = { ...store._members.get('space-1|' + EDITOR.userId) };
      await service.updateSpaceMember(EDITOR, {
        spaceId: 'space-1', userId: EDITOR.userId, displayName: 'Two',
      });
      const secondRow = store._members.get('space-1|' + EDITOR.userId);
      assert.strictEqual(secondRow.updatedAt, firstRow.updatedAt, 'clock frozen');
      assert.ok(firstRow.revision, 'revision minted');
      assert.notStrictEqual(
        secondRow.revision, firstRow.revision, 'revision changes per write');
    }
    // Same-ms demotion vs stale self-profile put: updatedAt is
    // unchanged by the demotion, only revision moves — the
    // stale put must fail its condition and retry as viewer
    // (before #810 it passed and restored editor).
    {
      const store = await seededStore();
      const row = store._members.get('space-1|' + EDITOR.userId);
      row.updatedAt = new Date(nowMs).toISOString();
      row.revision = 'rev-1';
      const service = makeService(store);
      const realPut = store.putMember.bind(store);
      let raced = false;
      store.putMember = async (putRow, expected) => {
        if (!raced) {
          raced = true;
          const current = store._members.get('space-1|' + EDITOR.userId);
          current.role = 'viewer'; // demoted in the same millisecond
          current.revision = 'rev-2';
          assert.strictEqual(current.updatedAt, row.updatedAt);
        }
        return realPut(putRow, expected);
      };
      const profile = await service.updateSpaceMember(EDITOR, {
        spaceId: 'space-1', userId: EDITOR.userId, displayName: 'Eddie',
      });
      assert.strictEqual(profile.role, 'viewer', 'same-ms demotion preserved');
      const finalRow = store._members.get('space-1|' + EDITOR.userId);
      assert.strictEqual(finalRow.role, 'viewer');
      assert.notStrictEqual(finalRow.revision, 'rev-2', 'retry re-minted revision');
    }
    // Same-ms demotion vs stale invite accept: accepting as a
    // stale-read editor must not revert the demotion.
    {
      const store = await seededStore();
      const row = store._members.get('space-1|' + EDITOR.userId);
      row.updatedAt = new Date(nowMs).toISOString();
      row.revision = 'rev-1';
      const service = makeService(store);
      const created = await service.createSpaceInvite(OWNER, {
        spaceId: 'space-1', email: EDITOR.email, role: 'viewer',
      });
      const realAccept = store.acceptInvite.bind(store);
      let attempts = 0;
      store.acceptInvite = async (args) => {
        attempts += 1;
        if (attempts === 1) {
          const current = store._members.get('space-1|' + EDITOR.userId);
          current.role = 'viewer';
          current.revision = 'rev-2';
        }
        return realAccept(args);
      };
      const member = await service.acceptSpaceInvite(EDITOR, {
        token: created.token,
      });
      assert.strictEqual(attempts, 2, 'cancelled accept retried');
      assert.strictEqual(member.role, 'viewer', 'same-ms demotion not reverted');
    }
  });


  await check('atomic member cap: concurrent accepts at 99 (board #814)', async () => {
    const store = makeStore();
    const service = makeService(store);
    // 99 non-owner members, no counter row yet (pre-#814 space).
    for (let i = 0; i < 99; i += 1) {
      await store.putMember({
        spaceId: 'space-1', userId: 'user-seed-' + i, role: 'viewer',
        displayName: null, color: null, joinedAt: '2026-12-21T00:00:00Z',
      });
    }
    const inviteA = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: 'a@example.com', role: 'viewer',
    });
    const inviteB = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: 'b@example.com', role: 'editor',
    });
    const callerA = { userId: 'user-a', email: 'a@example.com', emailVerified: true };
    const callerB = { userId: 'user-b', email: 'b@example.com', emailVerified: true };
    // Both pass the core's list read at 99; only one transaction
    // may take the counter 99 -> 100.
    const results = await Promise.allSettled([
      service.acceptSpaceInvite(callerA, { token: inviteA.token }),
      service.acceptSpaceInvite(callerB, { token: inviteB.token }),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    assert.strictEqual(won.length, 1, 'exactly one accept takes the last seat');
    assert.strictEqual(lost.length, 1);
    assert.match(lost[0].reason.message, /too many members/);
    const loser = results[0].status === 'rejected'
      ? { caller: callerA, token: inviteA.token }
      : { caller: callerB, token: inviteB.token };
    const nonOwner = [...store._members.values()].filter(
      (r) => r.userId !== OWNER.userId &&
        r.userId !== core.MEMBER_COUNT_USER_ID);
    assert.strictEqual(nonOwner.length, 100, 'cap never exceeded');
    const counter = () =>
      store._members.get('space-1|' + core.MEMBER_COUNT_USER_ID);
    assert.strictEqual(counter().memberCount, 100);
    // Counter row is never listed as a member (owner + 100).
    const listed = await service.listSpaceMembers(OWNER, { spaceId: 'space-1' });
    assert.strictEqual(listed.length, 101);
    assert.ok(!listed.some((m) => m.userId === core.MEMBER_COUNT_USER_ID));
    // The loser's invite was not spent by the cancelled accept:
    // after a removal frees a seat (counter decremented in the
    // same transaction), the same token redeems.
    await service.removeSpaceMember(OWNER, {
      spaceId: 'space-1', userId: 'user-seed-0',
    });
    assert.strictEqual(counter().memberCount, 99);
    const joined = await service.acceptSpaceInvite(loser.caller, {
      token: loser.token,
    });
    assert.strictEqual(joined.userId, loser.caller.userId);
    assert.strictEqual(counter().memberCount, 100);
    // Existing-member re-accept at the cap takes no new seat.
    const again = await service.createSpaceInvite(OWNER, {
      spaceId: 'space-1', email: loser.caller.email, role: 'viewer',
    });
    await service.acceptSpaceInvite(loser.caller, { token: again.token });
    assert.strictEqual(counter().memberCount, 100);
    // The counter row itself is not updatable/removable.
    await rejects(service.removeSpaceMember(OWNER, {
      spaceId: 'space-1', userId: core.MEMBER_COUNT_USER_ID,
    }), /no such member/);
    await rejects(service.updateSpaceMember(OWNER, {
      spaceId: 'space-1', userId: core.MEMBER_COUNT_USER_ID, role: 'viewer',
    }), /no such member/);
    assert.strictEqual(counter().memberCount, 100);
  });

  await check('dispatch: real AppSync event.fieldName shape for every op (board #787)', async () => {
    const store = await seededStore();
    const service = makeService(store);
    const ops = [
      ['listSpaceMembers', OWNER, { spaceId: 'space-1' }],
      ['createSpaceInvite', OWNER, { spaceId: 'space-1', email: 'c@example.com', role: 'viewer' }],
      ['listSpaceInvites', OWNER, { spaceId: 'space-1' }],
      ['revokeSpaceInvite', OWNER, { spaceId: 'space-1', inviteId: 'missing' }],
      ['acceptSpaceInvite', STRANGER, { token: 'x'.repeat(43) }],
      ['updateSpaceMember', OWNER, { spaceId: 'space-1', userId: EDITOR.userId, role: 'viewer' }],
      ['removeSpaceMember', OWNER, { spaceId: 'space-1', userId: 'missing' }],
      ['listPresence', OWNER, { spaceId: 'space-1' }],
      ['heartbeatPresence', OWNER, { spaceId: 'space-1', cursorX: 1, cursorY: 1 }],
    ];
    for (const [fieldName, caller, args] of ops) {
      // Real deployed shape: top-level fieldName, no info nesting.
      // Some ops reject on domain rules (missing invite/member,
      // bogus token) — dispatch is proven by the error not being
      // 'unknown collab operation'.
      try {
        await core.dispatchCollabOperation(service, caller, {
          fieldName,
          arguments: args,
          identity: { sub: caller.userId },
        });
      } catch (err) {
        assert.ok(
          !/unknown collab operation/.test(err.message),
          fieldName + ' dispatched: ' + err.message
        );
      }
      // Legacy nested shape still accepted.
      try {
        await core.dispatchCollabOperation(service, caller, {
          info: { fieldName },
          arguments: args,
          identity: { sub: caller.userId },
        });
      } catch (err) {
        assert.ok(!/unknown collab operation/.test(err.message), fieldName);
      }
    }
    assert.throws(
      () => core.dispatchCollabOperation(service, OWNER, { arguments: {} }),
      /unknown collab operation/
    );
    // Top-level fieldName wins over a conflicting nested one.
    const members = await core.dispatchCollabOperation(service, OWNER, {
      fieldName: 'listSpaceMembers',
      info: { fieldName: 'listPresence' },
      arguments: { spaceId: 'space-1' },
    });
    assert.strictEqual(members[0].role, 'owner');
  });

  await check('schema/backend wiring: membership-checked onOp, no guest collab', () => {
    const root = path.join(__dirname, '..');
    const data = fs.readFileSync(path.join(root, 'amplify/data/resource.ts'), 'utf8');
    const backend = fs.readFileSync(path.join(root, 'amplify/backend.ts'), 'utf8');
    // Subscription exists only with the JS pipeline auth handlers.
    assert.ok(data.includes('onOp: a'), 'onOp subscription present');
    assert.ok(data.includes("entry: './on-op-space.js'"), 'owner-check handler');
    assert.ok(data.includes("entry: './on-op-member.js'"), 'member-check handler');
    assert.ok(data.includes("dataSource: 'SpaceMemberDS'"), 'member data source named');
    assert.ok(backend.includes("name: 'SpaceMemberDS'"), 'data source created');
    assert.ok(backend.includes('readOnlyAccess: true'), 'data source read-only');
    // Resolver files reject non-members and filter by spaceId.
    const spaceResolver = fs.readFileSync(
      path.join(root, 'amplify/data/on-op-space.js'), 'utf8');
    const memberResolver = fs.readFileSync(
      path.join(root, 'amplify/data/on-op-member.js'), 'utf8');
    assert.ok(spaceResolver.includes('util.unauthorized()'));
    assert.ok(spaceResolver.includes('consistentRead: true'));
    assert.ok(memberResolver.includes('util.unauthorized()'));
    assert.ok(memberResolver.includes('extensions.setSubscriptionFilter'));
    assert.ok(memberResolver.includes('spaceId: { eq: ctx.args.spaceId }'));
    // Collab ops are authenticated-only: no guest rule on the
    // collab block (guest rules exist only for gardens).
    const collabBlock = data.slice(data.indexOf('// ---- P3 collab'));
    assert.ok(!collabBlock.includes('allow.guest()'), 'no guest collab access');
    // Board #823: accept returns AcceptedSpaceInvite (member +
    // spaceName/spaceTheme), authenticated-only like the rest.
    assert.ok(data.includes('AcceptedSpaceInvite: a.customType({'));
    assert.ok(data.includes('spaceName: a.string()'));
    assert.ok(data.includes('spaceTheme: a.string()'));
    assert.ok(data.includes(".returns(a.ref('AcceptedSpaceInvite'))"));
    // Invite/presence tables are internal with TTL, no GraphQL models.
    assert.ok(backend.includes("gardenTable('SpaceInvite', 'tokenHash'"));
    assert.ok(backend.includes("gardenTable('SpacePresence', 'spaceId', 'userId'"));
    assert.ok(backend.includes("'expiresAtEpoch'"), 'TTL attribute wired');
    // Member writes are conditional in the DynamoDB adapter
    // (board #801): update put and accept-transaction put both
    // pin the row state the core read.
    const handler = fs.readFileSync(
      path.join(root, 'amplify/functions/collab/handler.ts'), 'utf8');
    assert.ok(handler.includes('attribute_not_exists(spaceId)'));
    assert.ok(handler.includes('attribute_exists(spaceId)'));
    assert.ok(handler.includes('updatedAt = :expectedUpdatedAt'));
    // Revision condition (board #810): every member write
    // re-mints revision, so same-ms writes still mismatch.
    assert.ok(handler.includes('revision = :expectedRevision'));
    assert.ok(handler.includes('attribute_not_exists(revision)'));
    // Canonical tombstone (board #810): accept/revoke retain the
    // row as consumed/revoked instead of deleting it.
    assert.ok(handler.includes("canonicalTombstone(canonical, tokenHash, 'consumed')"));
    assert.ok(handler.includes("canonical.status || 'revoked'"));
    assert.ok(handler.includes('...memberCondition(expectedMember)'));
    assert.ok(handler.includes('...(expected ? memberCondition(expected) : {})'));
    // Invite rotation is canonical-row atomic in the adapter
    // (board #803): create writes invite + canonical pointer in
    // one transaction, accept conditions on the pointer still
    // naming the presented token, presence writes are
    // conditional on no fresher heartbeat.
    assert.ok(backend.includes("gardenTable(\n    'SpaceInviteCurrent', 'spaceId', 'email'"));
    assert.ok(backend.includes('INVITE_CURRENT_TABLE'));
    assert.ok(handler.includes('tables.inviteCurrent'));
    assert.ok(handler.includes('currentTokenHash = :tokenHash'));
    assert.ok(handler.includes('heartbeatAt < :heartbeatAt'));
    // Atomic member cap (board #814): accept transaction
    // increments the counter row conditioned on memberCount <
    // cap (seeded via if_not_exists); remove decrements it in
    // the same transaction as the conditioned member delete.
    assert.ok(handler.includes(
      'memberCount = if_not_exists(memberCount, :seed) + :one'));
    assert.ok(handler.includes(
      'attribute_not_exists(memberCount) OR memberCount < :cap'));
    assert.ok(handler.includes('SET memberCount = memberCount - :one'));
    assert.ok(handler.includes('SpaceMemberCount'));
    // Remove conflict retry (board #819): deleteMember must not
    // treat every TransactionCanceledException as already-gone
    // (concurrent removes / remove-vs-accept conflict on the
    // shared counter row while the member still exists). It
    // inspects CancellationReasons, bounded-retries
    // TransactionConflict, and reserves false for the member
    // delete's own ConditionalCheckFailed (item 0).
    const deleteMember = handler.slice(
      handler.indexOf('async deleteMember'),
      handler.indexOf('async createInvite'));
    assert.ok(deleteMember.includes('err.CancellationReasons'));
    assert.ok(deleteMember.includes("reason.Code === 'TransactionConflict'"));
    assert.ok(deleteMember.includes('attempt < 2'), 'bounded conflict retry');
    assert.ok(deleteMember.includes(
      "reasons[0].Code === 'ConditionalCheckFailed'"));
    assert.ok(!deleteMember.includes(
      "name === 'TransactionCanceledException') return false"),
      'no blanket cancel-as-not-found in deleteMember');
    assert.doesNotMatch(
      data,
      /\b(?:SpaceInvite|SpacePresence|SpaceMember)\s*:\s*a\s*\.model\s*\(/,
      'collab tables must not expose GraphQL models'
    );
  });

  console.log('\ncollab-backend: ' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
