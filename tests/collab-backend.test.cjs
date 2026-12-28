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
// with the same updatedAt (absent updatedAt matches absent).
function matchesExpectation(current, expected) {
  if (!expected) return true;
  if (!expected.exists) return !current;
  if (!current) return false;
  if (expected.updatedAt === undefined || expected.updatedAt === null) {
    return current.updatedAt === undefined || current.updatedAt === null;
  }
  return current.updatedAt === expected.updatedAt;
}

function makeStore() {
  const members = new Map(); // spaceId|userId -> row
  const invites = new Map(); // tokenHash -> row
  const presence = new Map(); // spaceId|userId -> row
  const clone = (v) => JSON.parse(JSON.stringify(v));
  return {
    _members: members,
    _invites: invites,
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
    async deleteMember(spaceId, userId) {
      members.delete(spaceId + '|' + userId);
    },
    async createInvite(row) {
      if (invites.has(row.tokenHash)) return false;
      invites.set(row.tokenHash, clone(row));
      return true;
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
    async deleteInvite(tokenHash) {
      invites.delete(tokenHash);
    },
    async acceptInvite({ tokenHash, nowEpoch, member, expectedMember }) {
      // Transaction semantics: both conditions are checked
      // before either write, so a member-condition cancel
      // leaves the invite intact for the core's retry.
      const row = invites.get(tokenHash);
      if (!row || row.expiresAtEpoch <= nowEpoch) return false;
      const key = member.spaceId + '|' + member.userId;
      if (!matchesExpectation(members.get(key) || null, expectedMember)) {
        return false;
      }
      invites.delete(tokenHash);
      members.set(key, clone(member));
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
    async putPresence(row) {
      presence.set(row.spaceId + '|' + row.userId, clone(row));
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
      ['space-1', { id: 'space-1', owner: OWNER.userId, createdAt: '2026-12-20T00:00:00Z' }],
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
    assert.ok(handler.includes('...memberCondition(expectedMember)'));
    assert.ok(handler.includes('...(expected ? memberCondition(expected) : {})'));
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
