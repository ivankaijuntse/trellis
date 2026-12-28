'use strict';
/*
 * P2 gardens backend tests (board #720). Exercises the pure
 * service in amplify/functions/shared/gardens-core.mjs — the same
 * code the gardens Lambda runs — against an in-memory store with
 * the same interface as the DynamoDB adapter in
 * amplify/functions/gardens/handler.ts. Guest-leak, publish/
 * unpublish, search ranking, report auto-hide and quota rules
 * are pinned here; live AppSync/IAM wiring is verified at owner
 * redeploy (amplify/README.md).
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

function makeStore() {
  const gardens = new Map();
  const notes = new Map();
  const edges = new Map();
  const tokens = new Map(); // token|postingKey -> posting
  const reports = new Map(); // gardenId|reporterKey -> report
  const quotas = new Map(); // ownerId|day -> count
  const bans = new Set();
  const clone = (v) => JSON.parse(JSON.stringify(v));
  return {
    _gardens: gardens,
    _notes: notes,
    _tokens: tokens,
    _reports: reports,
    async getGarden(id) {
      return gardens.has(id) ? clone(gardens.get(id)) : null;
    },
    async createGarden(garden) {
      if (gardens.has(garden.id)) return false;
      gardens.set(garden.id, clone(garden));
      return true;
    },
    async putGardenIfUnchanged(garden, expected) {
      const row = gardens.get(garden.id);
      if (
        !row ||
        row.ownerId !== expected.ownerId ||
        row.status !== expected.status ||
        row.updatedAt !== expected.updatedAt
      ) {
        return false;
      }
      gardens.set(garden.id, clone(garden));
      return true;
    },
    async updateGardenStatus(id, status, updatedAt, expectedStatus) {
      const row = gardens.get(id);
      if (!row) return false;
      if (expectedStatus !== undefined && row.status !== expectedStatus) return false;
      row.status = status;
      row.browseKey = status === 'published' ? 'published' : 'hidden';
      row.updatedAt = updatedAt;
      return true;
    },
    async updateGardenPendingTokens(id, pendingJson) {
      const row = gardens.get(id);
      if (!row) return false;
      row.pendingTokenDeltaJson = pendingJson;
      return true;
    },
    async deleteGarden(id) {
      gardens.delete(id);
    },
    async listPublished(limit) {
      return [...gardens.values()]
        .filter((g) => g.browseKey === 'published')
        .slice(0, limit)
        .map(clone);
    },
    async listByOwner(ownerId) {
      return [...gardens.values()].filter((g) => g.ownerId === ownerId).map(clone);
    },
    async listAllGardens(limit, startKey) {
      // One scan page in insertion (scan) order; startKey is the
      // offset the previous page returned as nextKey.
      const all = [...gardens.values()];
      const offset = startKey || 0;
      const items = all.slice(offset, offset + limit).map(clone);
      const next = offset + items.length;
      return { items, nextKey: next < all.length ? next : null };
    },
    async replaceNotes(gardenId, rows) {
      notes.set(gardenId, clone(rows));
    },
    async listNotes(gardenId) {
      return clone(notes.get(gardenId) || []);
    },
    async deleteNotes(gardenId) {
      notes.delete(gardenId);
    },
    async replaceEdges(gardenId, rows) {
      edges.set(gardenId, clone(rows));
    },
    async listEdges(gardenId) {
      return clone(edges.get(gardenId) || []);
    },
    async deleteEdges(gardenId) {
      edges.delete(gardenId);
    },
    async replaceTokens(gardenId, postings, oldPostings) {
      const keep = new Set(postings.map((p) => p.token + '|' + p.postingKey));
      for (const old of oldPostings || []) {
        const key = old.token + '|' + old.postingKey;
        if (!keep.has(key)) tokens.delete(key);
      }
      for (const p of postings) tokens.set(p.token + '|' + p.postingKey, clone(p));
    },
    async deleteTokens(postings) {
      for (const p of postings || []) tokens.delete(p.token + '|' + p.postingKey);
    },
    async queryToken(token, limit) {
      return [...tokens.values()].filter((p) => p.token === token).slice(0, limit).map(clone);
    },
    async addReport(report) {
      const key = report.gardenId + '|' + report.reporterKey;
      if (reports.has(key)) return false;
      reports.set(key, clone(report));
      return true;
    },
    async listReports(gardenId) {
      return [...reports.values()].filter((r) => r.gardenId === gardenId).map(clone);
    },
    async deleteReports(gardenId) {
      for (const key of [...reports.keys()]) {
        if (key.startsWith(gardenId + '|')) reports.delete(key);
      }
    },
    async countReportsByReporter(reporterKey, sinceIso) {
      return [...reports.values()].filter(
        (r) => r.reporterKey === reporterKey && r.createdAt >= sinceIso
      ).length;
    },
    async incrementPublishQuota(ownerId, day, limit) {
      const key = ownerId + '|' + day;
      const count = quotas.get(key) || 0;
      if (count >= limit) return false;
      quotas.set(key, count + 1);
      return true;
    },
    async isBanned(ownerId) {
      return bans.has(ownerId);
    },
    async setBanned(ownerId, banned) {
      if (banned) bans.add(ownerId);
      else bans.delete(ownerId);
    },
  };
}

const OWNER = { userId: 'sub-owner', emailVerified: true, groups: [] };
const OTHER = { userId: 'sub-other', emailVerified: true, groups: [] };
const ADMIN = { userId: 'sub-admin', emailVerified: true, groups: ['Admins'] };
const GUEST = { userId: null, emailVerified: false, groups: [], ip: '203.0.113.7' };

function snapshot(overrides) {
  return Object.assign(
    {
      v: 1,
      id: 'space-1',
      name: 'Private name',
      rootId: 'note-1',
      ownerEmail: 'owner@example.com',
      notes: {
        'note-1': {
          id: 'note-1', title: 'Fermentation basics', body: 'Salt and time.',
          x: 1, y: 2, color: 'leaf', pinned: true, collapsed: false,
          createdAt: 1, updatedAt: 2, secretField: 'do-not-publish',
        },
        'note-2': {
          id: 'note-2', title: 'Brine ratios', body: 'Two percent salt by weight.',
          x: 3, y: 4, color: 'bogus', pinned: false, collapsed: false,
        },
      },
      links: {
        'branch:note-1:note-2': {
          id: 'branch:note-1:note-2', kind: 'branch',
          fromId: 'note-1', toId: 'note-2', tieNote: 'needs brine',
        },
      },
      tombstones: { 'note-9': { deletedAt: 1, opId: 'op-1' } },
    },
    overrides || {}
  );
}

function publishArgs(overrides) {
  return Object.assign(
    {
      spaceId: 'space-1',
      slug: 'fermentation-garden',
      title: 'Fermentation Garden',
      blurb: 'Notes on kraut and brine',
      tags: ['Food', 'fermentation'],
      displayName: 'Kai',
      snapshot: snapshot(),
    },
    overrides || {}
  );
}

async function main() {
  const core = await import('../amplify/functions/shared/gardens-core.mjs');

  function makeService(extra) {
    const store = makeStore();
    const spaces = {
      'space-1': { id: 'space-1', owner: 'sub-owner' },
      'space-2': { id: 'space-2', owner: 'sub-other' },
    };
    let headSeq = 42;
    const service = core.createGardenService(
      Object.assign(
        {
          store,
          getSpace: async (id) => spaces[id] || null,
          getHeadSeq: async () => headSeq,
          now: () => new Date('2026-12-28T12:00:00.000Z'),
          blocklist: ['blockedterm'],
        },
        extra || {}
      )
    );
    return { store, service, setHeadSeq: (v) => { headSeq = v; } };
  }

  await check('publish copies a whitelisted snapshot; guest projection leaks nothing private', async () => {
    const { service } = makeService();
    const garden = await service.publishGarden(OWNER, publishArgs());
    assert.strictEqual(garden.slug, 'fermentation-garden');
    assert.strictEqual(garden.status, 'published');
    assert.strictEqual(garden.publishedSeq, 42);
    assert.strictEqual(garden.noteCount, 2);
    assert.deepStrictEqual(garden.tags, ['food', 'fermentation']);
    for (const field of ['ownerId', 'spaceId', 'ownerEmail', 'browseKey', 'tokenPostingsJson', 'pendingTokenDeltaJson']) {
      assert.ok(!(field in garden), field + ' must not be guest-readable');
    }
    const page = await service.getGarden(GUEST, { slug: 'fermentation-garden' });
    assert.strictEqual(page.notes.length, 2);
    assert.strictEqual(page.edges.length, 1);
    const note = page.notes.find((n) => n.id === 'note-1');
    assert.ok(!('secretField' in note) && !('createdAt' in note), 'note extras stripped');
    assert.strictEqual(page.notes.find((n) => n.id === 'note-2').color, null);
    const browse = await service.browseGardens({});
    assert.strictEqual(browse.length, 1);
    assert.ok(!JSON.stringify(browse).includes('sub-owner'));
    assert.ok(!JSON.stringify(page).includes('owner@example.com'));
  });

  await check('publish authz: guest, unverified, non-owner, banned, slug rules', async () => {
    const { service, store } = makeService();
    await assert.rejects(service.publishGarden(GUEST, publishArgs()), /sign-in required/);
    await assert.rejects(
      service.publishGarden({ ...OWNER, emailVerified: false }, publishArgs()),
      /verified email/
    );
    await assert.rejects(service.publishGarden(OTHER, publishArgs()), /does not own/);
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ slug: 'Bad Slug' })),
      /slug must be/
    );
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ slug: 'admin' })),
      /reserved/
    );
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ displayName: 'kai@example.com' })),
      /displayName/
    );
    await service.publishGarden(OWNER, publishArgs());
    // Slug is first-come: another owner cannot take or overwrite it.
    await assert.rejects(
      service.publishGarden(OTHER, publishArgs({ spaceId: 'space-2' })),
      /SLUG_TAKEN|already in use/
    );
    await store.setBanned('sub-owner', true);
    await assert.rejects(service.publishGarden(OWNER, publishArgs()), /may not publish/);
  });

  await check('publish caps and blocklist refuse the whole snapshot', async () => {
    const { service } = makeService();
    const bigBody = snapshot();
    bigBody.notes['note-1'].body = 'x'.repeat(core.MAX_NOTE_BODY + 1);
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ snapshot: bigBody })),
      /note body exceeds/
    );
    const many = { notes: {}, links: {} };
    for (let i = 0; i <= core.MAX_GARDEN_NOTES; i += 1) {
      many.notes['n' + i] = { id: 'n' + i, title: 't', body: '' };
    }
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ snapshot: many })),
      /at most 500 notes/
    );
    const blocked = snapshot();
    blocked.notes['note-1'].body = 'this has BlockedTerm inside';
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ snapshot: blocked })),
      /blocked term/
    );
    const dangling = snapshot({
      links: [{ kind: 'branch', fromId: 'note-1', toId: 'note-404', tieNote: '' }],
    });
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ snapshot: dangling })),
      /endpoints/
    );
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ tags: ['ok', 'not a tag'] })),
      /not a valid tag/
    );
  });

  await check('quotas: gardens per account and publishes per day', async () => {
    const { service } = makeService({
      quotas: { gardensPerAccount: 1, publishesPerDay: 2 },
    });
    await service.publishGarden(OWNER, publishArgs());
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ slug: 'second-garden' })),
      /at most 1 published gardens/
    );
    await service.publishGarden(OWNER, publishArgs()); // re-publish: day count 2
    await assert.rejects(service.publishGarden(OWNER, publishArgs()), /publish limit/);
  });

  await check('slug claim is conditional; quota refusal frees the claim', async () => {
    const { service, store } = makeService({ quotas: { publishesPerDay: 0 } });
    await assert.rejects(service.publishGarden(OWNER, publishArgs()), /publish limit/);
    assert.strictEqual(store._gardens.size, 0, 'failed publish leaves no slug claim');
    const { service: service2, store: store2 } = makeService();
    await service2.publishGarden(OWNER, publishArgs());
    assert.strictEqual(
      await store2.createGarden({ id: 'fermentation-garden' }),
      false,
      'second conditional claim loses the race'
    );
  });

  await check('re-publish updates snapshot + publishedSeq and replaces search tokens', async () => {
    const { service, setHeadSeq } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    assert.strictEqual((await service.searchGardens({ q: 'kraut' })).length, 1);
    setHeadSeq(57);
    const updated = snapshot();
    updated.notes['note-1'].title = 'Pickling basics';
    await service.publishGarden(
      OWNER,
      publishArgs({ title: 'Pickling Garden', blurb: 'Vinegar notes', snapshot: updated })
    );
    const page = await service.getGarden(GUEST, { slug: 'fermentation-garden' });
    assert.strictEqual(page.garden.publishedSeq, 57);
    assert.strictEqual(page.garden.title, 'Pickling Garden');
    assert.strictEqual((await service.searchGardens({ q: 'kraut' })).length, 0, 'old tokens gone');
    assert.strictEqual((await service.searchGardens({ q: 'vinegar' })).length, 1);
  });

  await check('unpublish deletes public records only; slug frees up', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    await assert.rejects(
      service.unpublishGarden(OTHER, { slug: 'fermentation-garden' }),
      /only the owner/
    );
    const result = await service.unpublishGarden(OWNER, { slug: 'fermentation-garden' });
    assert.strictEqual(result.deleted, true);
    assert.strictEqual(store._gardens.size, 0);
    assert.strictEqual(store._notes.size, 0);
    assert.strictEqual(store._tokens.size, 0);
    await assert.rejects(
      service.getGarden(GUEST, { slug: 'fermentation-garden' }),
      /no such garden/
    );
    // Another owner may now claim the freed slug with their space.
    const garden = await service.publishGarden(
      OTHER,
      publishArgs({ spaceId: 'space-2', displayName: 'Rin' })
    );
    assert.strictEqual(garden.displayName, 'Rin');
  });

  await check('search ranks title over body, intersects tokens, drops stopwords', async () => {
    const { service } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    await service.publishGarden(
      OTHER,
      publishArgs({
        spaceId: 'space-2',
        slug: 'quiet-corner',
        title: 'Quiet Corner',
        blurb: 'Slow mornings',
        tags: ['calm'],
        displayName: 'Rin',
        snapshot: snapshot({
          notes: {
            'note-1': { id: 'note-1', title: 'Tea', body: 'fermentation mentioned once' },
          },
          links: {},
          rootId: 'note-1',
        }),
      })
    );
    const results = await service.searchGardens({ q: 'the fermentation' });
    assert.strictEqual(results.length, 2);
    assert.strictEqual(results[0].garden.slug, 'fermentation-garden', 'title match ranks first');
    assert.ok(results[0].score > results[1].score);
    assert.ok(results[0].matchedNoteIds.includes('note-1'));
    // Intersection: both tokens must match.
    assert.strictEqual((await service.searchGardens({ q: 'fermentation vinegar' })).length, 0);
    assert.deepStrictEqual(await service.searchGardens({ q: 'the and of' }), []);
    assert.strictEqual((await service.browseGardens({ tag: 'calm' })).length, 1);
    assert.strictEqual((await service.browseGardens({ tag: 'food' })).length, 1);
  });

  await check('report auto-hide at 3 distinct reporters; admin restore clears', async () => {
    const { service } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    let result = await service.reportGarden(GUEST, {
      slug, reason: 'spam', reporterToken: 'device-token-1',
    });
    assert.strictEqual(result.reportCount, 1);
    // Same guest device reporting again is not a distinct reporter.
    result = await service.reportGarden(GUEST, {
      slug, reason: 'spam', reporterToken: 'device-token-1',
    });
    assert.strictEqual(result.reportCount, 1);
    assert.strictEqual(result.autoHidden, false);
    result = await service.reportGarden(
      { ...GUEST, ip: '203.0.113.8' },
      { slug, reason: 'abuse', reporterToken: 'device-token-2' }
    );
    assert.strictEqual(result.reportCount, 2);
    result = await service.reportGarden(OTHER, { slug, reason: 'other' });
    assert.strictEqual(result.reportCount, 3);
    assert.strictEqual(result.autoHidden, true);
    assert.strictEqual(result.status, 'hidden-auto');
    // Hidden gardens vanish from every guest path.
    assert.strictEqual((await service.browseGardens({})).length, 0);
    assert.strictEqual((await service.searchGardens({ q: 'fermentation' })).length, 0);
    await assert.rejects(service.getGarden(GUEST, { slug }), /no such garden/);
    // Owner and admin can still see it, with its status.
    assert.strictEqual((await service.getGarden(OWNER, { slug })).garden.status, 'hidden-auto');
    // Re-publishing does not unhide.
    const republished = await service.publishGarden(OWNER, publishArgs());
    assert.strictEqual(republished.status, 'hidden-auto');
    // Non-admin cannot restore; admin restore clears reports.
    await assert.rejects(service.adminRestoreGarden(OWNER, { slug }), /admin group/);
    const restored = await service.adminRestoreGarden(ADMIN, { slug });
    assert.strictEqual(restored.status, 'published');
    assert.strictEqual(restored.reportCount, 0);
    assert.strictEqual((await service.browseGardens({})).length, 1);
    result = await service.reportGarden(GUEST, {
      slug, reason: 'spam', reporterToken: 'device-token-1',
    });
    assert.strictEqual(result.reportCount, 1, 'restore cleared prior reports');
  });

  await check('admin hide/list/ban; myGardens is owner-scoped', async () => {
    const { service } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    assert.strictEqual((await service.myGardens(OWNER)).length, 1);
    assert.strictEqual((await service.myGardens(OWNER))[0].spaceId, 'space-1');
    assert.strictEqual((await service.myGardens(OTHER)).length, 0);
    await assert.rejects(service.myGardens(GUEST), /sign-in required/);
    await assert.rejects(service.adminListGardens(OWNER, {}), /admin group/);
    const listed = await service.adminListGardens(ADMIN, {});
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].ownerId, 'sub-owner', 'admin view carries ownerId');
    const hidden = await service.adminHideGarden(ADMIN, { slug: 'fermentation-garden' });
    assert.strictEqual(hidden.status, 'hidden-admin');
    assert.strictEqual((await service.browseGardens({})).length, 0);
    await service.adminRestoreGarden(ADMIN, { slug: 'fermentation-garden' });
    const banned = await service.adminSetPublisherBan(ADMIN, {
      slug: 'fermentation-garden', banned: true,
    });
    assert.strictEqual(banned.status, 'hidden-admin', 'ban hides the garden');
    await assert.rejects(service.publishGarden(OWNER, publishArgs()), /may not publish/);
  });

  await check('report validation and daily rate limit', async () => {
    const { service } = makeService({ quotas: { reportsPerDay: 1 } });
    await service.publishGarden(OWNER, publishArgs());
    await service.publishGarden(
      OTHER,
      publishArgs({ spaceId: 'space-2', slug: 'quiet-corner', displayName: 'Rin' })
    );
    await assert.rejects(
      service.reportGarden(GUEST, {
        slug: 'fermentation-garden', reason: 'rude', reporterToken: 'device-token-1',
      }),
      /reason must be/
    );
    // reporterToken is accepted for frontend compatibility but
    // never required and never identity: a guest report without
    // one counts by source IP.
    const counted = await service.reportGarden(GUEST, {
      slug: 'fermentation-garden', reason: 'spam',
    });
    assert.strictEqual(counted.reportCount, 1);
    // Rotating the token does not reset the daily limit either:
    // the limit keys on the same source-IP reporter.
    await assert.rejects(
      service.reportGarden(GUEST, {
        slug: 'quiet-corner', reason: 'spam', reporterToken: 'rotated-token-2',
      }),
      /report limit/
    );
  });

  await check('tokenize/postings caps and weights', () => {
    assert.deepStrictEqual(core.tokenize('The Quick, quick BROWN!'), ['quick', 'brown']);
    const garden = {
      id: 'g1', title: 'Alpha', blurb: '', displayName: 'Kai', tags: ['beta'],
    };
    const postings = core.buildPostings(garden, [
      { id: 'n1', title: 'Gamma', body: 'delta delta epsilon' },
    ]);
    const byToken = Object.fromEntries(postings.map((p) => [p.token, p.weight]));
    assert.deepStrictEqual(byToken, { alpha: 10, beta: 8, kai: 2, gamma: 5, delta: 1, epsilon: 1 });
    assert.ok(postings.length <= core.MAX_POSTINGS_PER_GARDEN);
    // Pending-delta bound: postings already in the base manifest
    // cost no delta bytes; new postings past the delta budget are
    // trimmed, so manifest + delta stay within the item budget.
    const many = [];
    for (let i = 0; i < 50; i += 1) {
      many.push({ token: 'tok' + i, postingKey: 'g#noteBody#note-' + i });
    }
    const base = new Set(['tok0|g#noteBody#note-0', 'tok1|g#noteBody#note-1']);
    const bounded = core.boundPostingsForPublish(many, 100000, base, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded.pending), 'utf8') <= 200);
    assert.ok(bounded.kept.length < many.length, 'delta budget trims new postings');
    assert.ok(
      bounded.kept.some((p) => p.token === 'tok0') &&
        !bounded.pending.some((p) => p.token === 'tok0'),
      'base postings are kept at no delta cost'
    );
    assert.ok(core.MAX_TOKEN_MANIFEST_BYTES + core.MAX_PENDING_TOKEN_DELTA_BYTES < 400 * 1024);
  });

  await check('concurrent hide/ban during re-publish is not overwritten to published', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    // Admin hide lands while the re-publish snapshot copy is
    // being replaced (after the status was captured).
    const replaceNotes = store.replaceNotes.bind(store);
    store.replaceNotes = async (gardenId, rows) => {
      const row = store._gardens.get(gardenId);
      row.status = 'hidden-admin';
      row.browseKey = 'hidden';
      return replaceNotes(gardenId, rows);
    };
    const republished = await service.publishGarden(OWNER, publishArgs());
    assert.strictEqual(republished.status, 'hidden-admin', 'hide survives re-publish');
    assert.strictEqual((await service.browseGardens({})).length, 0);
    await assert.rejects(
      service.getGarden(GUEST, { slug: 'fermentation-garden' }),
      /no such garden/
    );
    // Ban landing mid-publish (row not yet published, so the ban
    // itself hid nothing) also ends hidden, not published.
    const { service: service2, store: store2 } = makeService();
    const replaceEdges = store2.replaceEdges.bind(store2);
    store2.replaceEdges = async (gardenId, rows) => {
      await store2.setBanned('sub-owner', true);
      return replaceEdges(gardenId, rows);
    };
    const bannedPublish = await service2.publishGarden(OWNER, publishArgs());
    assert.strictEqual(bannedPublish.status, 'hidden-admin', 'ban during publish hides');
    assert.strictEqual((await service2.browseGardens({})).length, 0);
  });

  await check("crashed 'publishing' claim completes to published on retry", async () => {
    const { service, store } = makeService();
    // Leftover claim row from a crashed first publish.
    await store.createGarden({
      id: 'fermentation-garden',
      slug: 'fermentation-garden',
      ownerId: 'sub-owner',
      spaceId: 'space-1',
      status: 'publishing',
      browseKey: 'hidden',
      publishedAt: '2026-12-28T11:00:00.000Z',
      tokenPostingsJson: '[]',
    });
    const garden = await service.publishGarden(OWNER, publishArgs());
    assert.strictEqual(garden.status, 'published', 'retry does not stay hidden forever');
    assert.strictEqual((await service.browseGardens({})).length, 1);
  });

  await check('browse rechecks candidates: stale GSI row cannot surface a hidden garden', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const stale = JSON.parse(JSON.stringify(store._gardens.get('fermentation-garden')));
    await service.adminHideGarden(ADMIN, { slug: 'fermentation-garden' });
    // Eventually-consistent browse index still returns the
    // pre-hide summary row.
    store.listPublished = async () => [stale];
    assert.deepStrictEqual(await service.browseGardens({}), []);
    // And a stale summary of a still-published garden projects
    // the current row, not the stale fields.
    await service.adminRestoreGarden(ADMIN, { slug: 'fermentation-garden' });
    store._gardens.get('fermentation-garden').title = 'Current Title';
    const browse = await service.browseGardens({});
    assert.strictEqual(browse.length, 1);
    assert.strictEqual(browse[0].title, 'Current Title');
  });

  await check('token manifest byte bound: in-caps snapshot cannot exceed item limit', async () => {
    const { service, store } = makeService();
    // Long note ids make postingKeys long: 3000 postings would
    // serialize far past DynamoDB's 400KiB item limit.
    const notes = {};
    for (let i = 0; i < 200; i += 1) {
      const id = 'note-' + i + '-' + 'x'.repeat(180);
      const tokens = [];
      for (let j = 0; j < 15; j += 1) tokens.push('tok' + i + 'x' + j);
      notes[id] = { id, title: 'Title ' + i, body: tokens.join(' ') };
    }
    const garden = await service.publishGarden(
      OWNER,
      publishArgs({ snapshot: snapshot({ notes, links: {}, rootId: Object.keys(notes)[0] }) })
    );
    assert.strictEqual(garden.status, 'published');
    const row = store._gardens.get('fermentation-garden');
    const manifestBytes = Buffer.byteLength(row.tokenPostingsJson, 'utf8');
    assert.ok(
      manifestBytes <= core.MAX_TOKEN_MANIFEST_BYTES,
      'manifest ' + manifestBytes + ' bytes within bound'
    );
    assert.ok(manifestBytes < 400 * 1024, 'garden row stays under DynamoDB item limit');
    // Manifest matches the SearchToken rows actually written:
    // trimmed postings are dropped, not orphaned.
    assert.strictEqual(JSON.parse(row.tokenPostingsJson).length, store._tokens.size);
    assert.ok(store._tokens.size < core.MAX_POSTINGS_PER_GARDEN, 'postings were trimmed');
    // Highest-signal postings survive the trim.
    assert.strictEqual((await service.searchGardens({ q: 'fermentation' })).length, 1);
  });

  await check('moderation landing between publish re-read and final put survives (conditional write)', async () => {
    for (const landed of ['hidden-admin', 'hidden-auto']) {
      const { service, store } = makeService();
      await service.publishGarden(OWNER, publishArgs());
      // Hide/auto-hide lands after publish's final re-read but
      // before its put: the conditional put must fail, retry,
      // and preserve the landed status with the new snapshot.
      const put = store.putGardenIfUnchanged.bind(store);
      let landedOnce = false;
      store.putGardenIfUnchanged = async (garden, expected) => {
        if (!landedOnce) {
          landedOnce = true;
          const row = store._gardens.get(garden.id);
          row.status = landed;
          row.browseKey = 'hidden';
          row.updatedAt = '2026-12-28T12:00:01.000Z';
        }
        return put(garden, expected);
      };
      const republished = await service.publishGarden(
        OWNER, publishArgs({ title: 'Republished Title' })
      );
      assert.strictEqual(republished.status, landed, landed + ' survives the final put');
      const row = store._gardens.get('fermentation-garden');
      assert.strictEqual(row.status, landed);
      assert.strictEqual(row.browseKey, 'hidden');
      assert.strictEqual(row.title, 'Republished Title', 'new snapshot still commits');
      assert.strictEqual((await service.browseGardens({})).length, 0);
    }
  });

  await check('republish between report read and auto-hide is not reverted to the stale row', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    await service.reportGarden(GUEST, { slug, reason: 'spam', reporterToken: 'device-token-1' });
    await service.reportGarden(
      { ...GUEST, ip: '203.0.113.8' },
      { slug, reason: 'spam', reporterToken: 'device-token-2' }
    );
    // Third report crosses the threshold; a republish with a new
    // title/manifest lands after reportGarden read the row but
    // before its auto-hide write.
    const listReports = store.listReports.bind(store);
    let republished = false;
    store.listReports = async (gardenId) => {
      if (!republished) {
        republished = true;
        const updated = snapshot();
        updated.notes['note-1'].title = 'Vinegar basics';
        await service.publishGarden(
          OWNER,
          publishArgs({ title: 'Pickling Garden', blurb: 'Vinegar notes', snapshot: updated })
        );
      }
      return listReports(gardenId);
    };
    const result = await service.reportGarden(OTHER, { slug, reason: 'other' });
    assert.strictEqual(result.autoHidden, true);
    assert.strictEqual(result.status, 'hidden-auto');
    const row = store._gardens.get(slug);
    assert.strictEqual(row.status, 'hidden-auto');
    assert.strictEqual(row.title, 'Pickling Garden', 'republish title not reverted');
    assert.ok(
      row.tokenPostingsJson.includes('vinegar'),
      'republish manifest not reverted to the stale row'
    );
    assert.strictEqual((await service.browseGardens({})).length, 0);
  });

  await check('admin transition touches only moderation fields; stale expected status loses', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    // Republish lands between adminSetStatus's read and write.
    const update = store.updateGardenStatus.bind(store);
    let landed = false;
    store.updateGardenStatus = async (id, status, updatedAt, expectedStatus) => {
      if (!landed) {
        landed = true;
        const row = store._gardens.get(id);
        row.title = 'Concurrent Republish';
        row.tokenPostingsJson = '[{"token":"vinegar","postingKey":"x"}]';
      }
      return update(id, status, updatedAt, expectedStatus);
    };
    const hidden = await service.adminHideGarden(ADMIN, { slug });
    assert.strictEqual(hidden.status, 'hidden-admin');
    assert.strictEqual(hidden.title, 'Concurrent Republish', 'manifest/title survive admin hide');
    // Conditional transition with a stale expected status is a
    // no-op, and a deleted row is never resurrected.
    assert.strictEqual(
      await store.updateGardenStatus(slug, 'hidden-auto', '2026-12-28T12:00:02.000Z', 'published'),
      false
    );
    assert.strictEqual(store._gardens.get(slug).status, 'hidden-admin');
    await store.deleteGarden(slug);
    assert.strictEqual(
      await store.updateGardenStatus(slug, 'published', '2026-12-28T12:00:03.000Z'),
      false
    );
    assert.strictEqual(store._gardens.size, 0);
  });

  await check('derived edge key over 1024 UTF-8 bytes is refused before any writes', async () => {
    const { service, store } = makeService();
    // Two 200-char 3-byte note ids: the JSON-tuple key is ~1216 bytes.
    const fromId = '€'.repeat(200);
    const toId = '€'.repeat(199) + 'x';
    const bad = snapshot({
      notes: {
        [fromId]: { id: fromId, title: 'A', body: '' },
        [toId]: { id: toId, title: 'B', body: '' },
      },
      links: [{ kind: 'branch', fromId, toId, tieNote: '' }],
      rootId: fromId,
    });
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ snapshot: bad })),
      /edge key exceeds 1024/
    );
    assert.strictEqual(store._gardens.size, 0, 'no slug claim written');
    assert.strictEqual(store._notes.size, 0, 'no notes written');
    assert.strictEqual(store._tokens.size, 0, 'no tokens written');
    // Boundary: exactly 1024 bytes passes, one more byte fails.
    // JSON tuple overhead '["branch","",""]' = 16; 200x3-byte = 600;
    // 136x3-byte = 408. 16 + 600 + 408 = 1024.
    const exactTo = '€'.repeat(136);
    const exact = snapshot({
      notes: {
        [fromId]: { id: fromId, title: 'A', body: '' },
        [exactTo]: { id: exactTo, title: 'B', body: '' },
      },
      links: [{ kind: 'branch', fromId, toId: exactTo, tieNote: '' }],
      rootId: fromId,
    });
    assert.strictEqual(core.sanitizeSnapshot(exact).edges.length, 1);
    const overTo = exactTo + 'x';
    const over = snapshot({
      notes: {
        [fromId]: { id: fromId, title: 'A', body: '' },
        [overTo]: { id: overTo, title: 'B', body: '' },
      },
      links: [{ kind: 'branch', fromId, toId: overTo, tieNote: '' }],
      rootId: fromId,
    });
    assert.throws(() => core.sanitizeSnapshot(over), /edge key exceeds 1024/);
  });

  await check('colon note ids do not collide in derived edge keys', async () => {
    const { service, store } = makeService();
    // a:b->c and a->b:c both colon-join to branch:a:b:c; the
    // JSON-tuple edgeId keeps them distinct, so publish writes
    // two PublicEdge rows with distinct sort keys.
    const snap = snapshot({
      notes: {
        'a:b': { id: 'a:b', title: 'AB', body: '' },
        c: { id: 'c', title: 'C', body: '' },
        a: { id: 'a', title: 'A', body: '' },
        'b:c': { id: 'b:c', title: 'BC', body: '' },
      },
      links: [
        { kind: 'branch', fromId: 'a:b', toId: 'c', tieNote: '' },
        { kind: 'branch', fromId: 'a', toId: 'b:c', tieNote: '' },
      ],
      rootId: 'a',
    });
    const clean = core.sanitizeSnapshot(snap);
    assert.strictEqual(clean.edges.length, 2);
    assert.notStrictEqual(clean.edges[0].id, clean.edges[1].id);
    await service.publishGarden(OWNER, publishArgs({ snapshot: snap }));
    const rows = await store.listEdges([...store._gardens.keys()][0]);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(new Set(rows.map((r) => r.id)).size, 2);
    assert.deepStrictEqual(
      rows.map((r) => r.fromId + '->' + r.toId).sort(),
      ['a->b:c', 'a:b->c']
    );
  });

  await check('ban starting during publishing hides even when setBanned lands after publish', async () => {
    const { service, store } = makeService();
    const slug = 'fermentation-garden';
    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      return { promise, resolve };
    };
    // Gate publish at its final put (row still 'publishing',
    // pre-put isBanned already read false) and gate the ban's
    // setBanned until publish has fully returned, so the exact
    // losing interleaving is forced: ban reads 'publishing',
    // publish's post-put isBanned reads not-yet-banned, publish
    // returns 'published', only then does the flag land.
    const putEntered = deferred();
    const putRelease = deferred();
    const put = store.putGardenIfUnchanged.bind(store);
    store.putGardenIfUnchanged = async (garden, expected) => {
      putEntered.resolve();
      await putRelease.promise;
      return put(garden, expected);
    };
    const banEntered = deferred();
    const banRelease = deferred();
    const setBanned = store.setBanned.bind(store);
    store.setBanned = async (ownerId, banned) => {
      banEntered.resolve();
      await banRelease.promise;
      return setBanned(ownerId, banned);
    };
    const publishing = service.publishGarden(OWNER, publishArgs());
    await putEntered.promise;
    assert.strictEqual(store._gardens.get(slug).status, 'publishing');
    const banning = service.adminSetPublisherBan(ADMIN, { slug, banned: true });
    await banEntered.promise;
    putRelease.resolve();
    const published = await publishing;
    assert.strictEqual(published.status, 'published', 'publish wins its side of the race');
    banRelease.resolve();
    const banned = await banning;
    assert.strictEqual(banned.status, 'hidden-admin', 'ban hides after setBanned, not from its stale read');
    const row = store._gardens.get(slug);
    assert.strictEqual(row.status, 'hidden-admin');
    assert.strictEqual(row.browseKey, 'hidden');
    assert.deepStrictEqual(await service.browseGardens({}), []);
    await assert.rejects(service.publishGarden(OWNER, publishArgs()), /may not publish/);

    // The conditional hide never overwrites another moderation
    // state and never resurrects a row deleted mid-ban.
    const { service: service2, store: store2 } = makeService();
    await service2.publishGarden(OWNER, publishArgs());
    const autoHidden = store2._gardens.get(slug);
    autoHidden.status = 'hidden-auto';
    autoHidden.browseKey = 'hidden';
    const bannedAuto = await service2.adminSetPublisherBan(ADMIN, { slug, banned: true });
    assert.strictEqual(bannedAuto.status, 'hidden-auto', 'already-hidden row is untouched');
    const { service: service3, store: store3 } = makeService();
    await service3.publishGarden(OWNER, publishArgs());
    const setBanned3 = store3.setBanned.bind(store3);
    store3.setBanned = async (ownerId, bannedFlag) => {
      await store3.deleteGarden(slug);
      return setBanned3(ownerId, bannedFlag);
    };
    await assert.rejects(
      service3.adminSetPublisherBan(ADMIN, { slug, banned: true }),
      /no such garden/
    );
    assert.strictEqual(store3._gardens.size, 0, 'deleted row is not resurrected');
  });

  await check('guest reporter keys on source IP only: rotating tokens cannot auto-hide, 3 IPs can', async () => {
    const { service } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    // One signed-out caller rotating arbitrary reporterTokens
    // from one IP is one distinct reporter, however many
    // tokens it mints: no auto-hide.
    let result;
    for (const reporterToken of ['token-a', 'token-b', 'token-c', 'token-d']) {
      result = await service.reportGarden(GUEST, { slug, reason: 'spam', reporterToken });
      assert.strictEqual(result.reportCount, 1, 'same IP + rotated token dedupes');
      assert.strictEqual(result.autoHidden, false);
      assert.strictEqual(result.status, 'published');
    }
    assert.strictEqual((await service.browseGardens({})).length, 1, 'still public');
    // Distinct source IPs are distinct reporters even with the
    // same token, and the third auto-hides.
    result = await service.reportGarden(
      { ...GUEST, ip: '203.0.113.8' },
      { slug, reason: 'spam', reporterToken: 'token-a' }
    );
    assert.strictEqual(result.reportCount, 2);
    result = await service.reportGarden(
      { ...GUEST, ip: '203.0.113.9' },
      { slug, reason: 'spam' }
    );
    assert.strictEqual(result.reportCount, 3);
    assert.strictEqual(result.autoHidden, true);
    assert.strictEqual(result.status, 'hidden-auto');
    // Missing IP is one shared bucket, never distinct reporters.
    const { service: service2 } = makeService();
    await service2.publishGarden(OWNER, publishArgs());
    result = await service2.reportGarden(
      { ...GUEST, ip: '' },
      { slug, reason: 'spam', reporterToken: 'token-a' }
    );
    assert.strictEqual(result.reportCount, 1);
    result = await service2.reportGarden(
      { userId: null, emailVerified: false, groups: [] },
      { slug, reason: 'spam', reporterToken: 'token-b' }
    );
    assert.strictEqual(result.reportCount, 1, 'no-IP guests share one bucket');
    assert.strictEqual(result.autoHidden, false);
  });

  await check('unpublish goes non-public before deleting children; mid-delete failure retries clean', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    // First child delete fails: the garden must already be
    // non-public, with its snapshot records still present.
    const deleteNotes = store.deleteNotes.bind(store);
    let failOnce = true;
    store.deleteNotes = async (gardenId) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated mid-unpublish failure');
      }
      return deleteNotes(gardenId);
    };
    await assert.rejects(
      service.unpublishGarden(OWNER, { slug }),
      /simulated mid-unpublish failure/
    );
    const row = store._gardens.get(slug);
    assert.strictEqual(row.status, 'unpublishing');
    assert.strictEqual(row.browseKey, 'hidden');
    assert.ok(store._notes.has(slug), 'snapshot records not yet deleted');
    assert.ok(store._tokens.size > 0, 'search postings not yet deleted');
    // Excluded from every guest path from the first step, even
    // though browse/search records still exist.
    assert.deepStrictEqual(await service.browseGardens({}), []);
    assert.deepStrictEqual(await service.searchGardens({ q: 'fermentation' }), []);
    await assert.rejects(service.getGarden(GUEST, { slug }), /no such garden/);
    // A retry after the failure completes the unpublish.
    const result = await service.unpublishGarden(OWNER, { slug });
    assert.strictEqual(result.deleted, true);
    assert.strictEqual(store._gardens.size, 0);
    assert.strictEqual(store._notes.size, 0);
    assert.strictEqual(store._tokens.size, 0);
    await assert.rejects(service.getGarden(GUEST, { slug }), /no such garden/);
  });

  await check('array sourceIp guest report keys on the last entry only and dedupes', async () => {
    const { service } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    // Identity-pool IAM guest identity: sourceIp is the forwarded
    // chain array. Earlier entries are client-controllable, so
    // rotating them must not mint a new reporter; only the final
    // observed IP counts (and hashing the raw array must not throw).
    let result = await service.reportGarden(
      { ...GUEST, ip: ['198.51.100.1', '203.0.113.7'] },
      { slug, reason: 'spam' }
    );
    assert.strictEqual(result.reportCount, 1);
    result = await service.reportGarden(
      { ...GUEST, ip: ['10.0.0.9', '192.0.2.55', '203.0.113.7'] },
      { slug, reason: 'spam' }
    );
    assert.strictEqual(result.reportCount, 1, 'same last sourceIp dedupes');
    // The plain-string form of the same IP is the same reporter.
    result = await service.reportGarden(GUEST, { slug, reason: 'spam' });
    assert.strictEqual(result.reportCount, 1, 'string form matches array form');
    // A different final entry is a different reporter.
    result = await service.reportGarden(
      { ...GUEST, ip: ['203.0.113.7', '203.0.113.8'] },
      { slug, reason: 'spam' }
    );
    assert.strictEqual(result.reportCount, 2);
    assert.strictEqual(result.autoHidden, false);
    // Empty/non-string arrays are the shared no-IP bucket.
    const { service: service2 } = makeService();
    await service2.publishGarden(OWNER, publishArgs());
    result = await service2.reportGarden({ ...GUEST, ip: [] }, { slug, reason: 'spam' });
    assert.strictEqual(result.reportCount, 1);
    result = await service2.reportGarden({ ...GUEST, ip: [null] }, { slug, reason: 'spam' });
    assert.strictEqual(result.reportCount, 1, 'empty sourceIp shares the no-IP bucket');
    result = await service2.reportGarden({ ...GUEST, ip: '' }, { slug, reason: 'spam' });
    assert.strictEqual(result.reportCount, 1);
  });

  await check('admin restore rejects transitional/published rows, incl. a mid-restore flip', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    // Already published: nothing to restore.
    await assert.rejects(service.adminRestoreGarden(ADMIN, { slug }), /only a hidden/);
    assert.strictEqual(store._gardens.get(slug).status, 'published');
    for (const transitional of ['publishing', 'unpublishing']) {
      const row = store._gardens.get(slug);
      row.status = transitional;
      row.browseKey = 'hidden';
      await assert.rejects(
        service.adminRestoreGarden(ADMIN, { slug }),
        /only a hidden/,
        transitional + ' must not be restored'
      );
      assert.strictEqual(
        store._gardens.get(slug).status, transitional,
        transitional + ' row is left untouched'
      );
      assert.deepStrictEqual(await service.browseGardens({}), []);
    }
    // Race: restore reads 'hidden-auto', then an unpublish flips
    // the row to 'unpublishing' before the restore write. The
    // conditional write must lose instead of re-publishing a
    // partially deleted snapshot.
    const row = store._gardens.get(slug);
    row.status = 'hidden-auto';
    row.browseKey = 'hidden';
    const update = store.updateGardenStatus.bind(store);
    let flipped = false;
    store.updateGardenStatus = async (id, status, updatedAt, expectedStatus) => {
      if (!flipped) {
        flipped = true;
        store._gardens.get(id).status = 'unpublishing';
      }
      return update(id, status, updatedAt, expectedStatus);
    };
    await assert.rejects(service.adminRestoreGarden(ADMIN, { slug }), /status changed/);
    assert.strictEqual(store._gardens.get(slug).status, 'unpublishing');
    assert.deepStrictEqual(await service.browseGardens({}), []);
    // A genuinely hidden garden still restores.
    store.updateGardenStatus = update;
    store._gardens.get(slug).status = 'hidden-admin';
    const restored = await service.adminRestoreGarden(ADMIN, { slug });
    assert.strictEqual(restored.status, 'published');
  });

  await check('admin hide rejects transitional rows; failed unpublish stays unrestorable', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    const slug = 'fermentation-garden';
    // Failed unpublish leaves a transitional row holding a
    // partially deleted snapshot.
    const deleteNotes = store.deleteNotes.bind(store);
    let failOnce = true;
    store.deleteNotes = async (gardenId) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated mid-unpublish failure');
      }
      return deleteNotes(gardenId);
    };
    await assert.rejects(
      service.unpublishGarden(OWNER, { slug }),
      /simulated mid-unpublish failure/
    );
    assert.strictEqual(store._gardens.get(slug).status, 'unpublishing');
    // Hiding it must not convert it to restorable 'hidden-admin'.
    await assert.rejects(
      service.adminHideGarden(ADMIN, { slug }),
      /only a published or hidden/
    );
    assert.strictEqual(store._gardens.get(slug).status, 'unpublishing');
    await assert.rejects(
      service.adminRestoreGarden(ADMIN, { slug }),
      /only a hidden/,
      'restore still rejected after the refused hide'
    );
    assert.deepStrictEqual(await service.browseGardens({}), []);
    // The owner's unpublish retry still completes cleanly.
    const result = await service.unpublishGarden(OWNER, { slug });
    assert.strictEqual(result.deleted, true);
    // 'publishing' is likewise refused; settled states still hide.
    const { service: service2, store: store2 } = makeService();
    await service2.publishGarden(OWNER, publishArgs());
    const row = store2._gardens.get(slug);
    row.status = 'publishing';
    row.browseKey = 'hidden';
    await assert.rejects(
      service2.adminHideGarden(ADMIN, { slug }),
      /only a published or hidden/
    );
    assert.strictEqual(store2._gardens.get(slug).status, 'publishing');
    row.status = 'published';
    row.browseKey = 'published';
    let hidden = await service2.adminHideGarden(ADMIN, { slug });
    assert.strictEqual(hidden.status, 'hidden-admin');
    // Re-hiding a hidden garden stays allowed (auto and admin).
    store2._gardens.get(slug).status = 'hidden-auto';
    hidden = await service2.adminHideGarden(ADMIN, { slug });
    assert.strictEqual(hidden.status, 'hidden-admin');
    hidden = await service2.adminHideGarden(ADMIN, { slug });
    assert.strictEqual(hidden.status, 'hidden-admin');
  });

  await check('admin list pages the whole scan: match beyond first 200, limit stays newest-first', async () => {
    const { service, store } = makeService();
    const seed = (id, status, updatedAt) => store._gardens.set(id, {
      id, slug: id, spaceId: 'space-1', ownerId: 'sub-owner',
      title: id, blurb: '', displayName: 'Kai', tags: [], rootId: null,
      noteCount: 1, edgeCount: 0, publishedSeq: 1,
      publishedAt: updatedAt, updatedAt, status,
      browseKey: status === 'published' ? 'published' : 'hidden',
      tokenPostingsJson: '[]',
    });
    // 205 published rows fill the first scan page(s); the
    // moderation matches sit beyond them in scan order.
    for (let i = 0; i < 205; i += 1) {
      seed('filler-' + String(i).padStart(3, '0'), 'published',
        '2026-12-28T10:' + String(i % 60).padStart(2, '0') + ':00.000Z');
    }
    seed('hidden-old', 'hidden-auto', '2026-12-28T11:00:00.000Z');
    seed('hidden-new', 'hidden-auto', '2026-12-28T11:02:00.000Z');
    seed('hidden-mid', 'hidden-auto', '2026-12-28T11:01:00.000Z');
    const listed = await service.adminListGardens(ADMIN, { status: 'hidden-auto' });
    assert.deepStrictEqual(
      listed.map((g) => g.slug),
      ['hidden-new', 'hidden-mid', 'hidden-old'],
      'every hidden-auto garden reaches the queue, newest first'
    );
    // Existing limit semantics survive pagination.
    const limited = await service.adminListGardens(ADMIN, { status: 'hidden-auto', limit: 2 });
    assert.deepStrictEqual(limited.map((g) => g.slug), ['hidden-new', 'hidden-mid']);
    const all = await service.adminListGardens(ADMIN, { limit: 3 });
    assert.deepStrictEqual(all.map((g) => g.slug), ['hidden-new', 'hidden-mid', 'hidden-old']);
  });


  await check('publisher ban hides every published garden of the owner, not only the named one', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    await service.publishGarden(
      OWNER,
      publishArgs({ slug: 'second-garden', title: 'Second Garden', blurb: 'More kraut' })
    );
    await service.publishGarden(
      OTHER,
      publishArgs({ spaceId: 'space-2', slug: 'quiet-corner', displayName: 'Rin' })
    );
    // An already auto-hidden garden of the owner keeps its state.
    await service.publishGarden(
      OWNER,
      publishArgs({ slug: 'third-garden', title: 'Third Garden' })
    );
    const autoRow = store._gardens.get('third-garden');
    autoRow.status = 'hidden-auto';
    autoRow.browseKey = 'hidden';
    assert.strictEqual((await service.browseGardens({})).length, 3);
    const banned = await service.adminSetPublisherBan(ADMIN, {
      slug: 'fermentation-garden', banned: true,
    });
    assert.strictEqual(banned.status, 'hidden-admin');
    for (const slug of ['fermentation-garden', 'second-garden']) {
      const row = store._gardens.get(slug);
      assert.strictEqual(row.status, 'hidden-admin', slug + ' hidden by the ban');
      assert.strictEqual(row.browseKey, 'hidden');
      await assert.rejects(service.getGarden(GUEST, { slug }), /no such garden/);
    }
    assert.strictEqual(
      store._gardens.get('third-garden').status, 'hidden-auto',
      'already-hidden garden keeps its moderation state'
    );
    assert.strictEqual(
      store._gardens.get('quiet-corner').status, 'published',
      "another owner's garden is untouched"
    );
    // Only the other owner's garden remains guest-visible/searchable.
    assert.deepStrictEqual(
      (await service.browseGardens({})).map((g) => g.slug), ['quiet-corner']
    );
    assert.deepStrictEqual(
      (await service.searchGardens({ q: 'kraut' })).map((r) => r.garden.slug),
      ['quiet-corner']
    );
    await assert.rejects(
      service.publishGarden(OWNER, publishArgs({ slug: 'fourth-garden' })),
      /may not publish/
    );
    // Unbanning does not unhide: restore stays an explicit admin act.
    await service.adminSetPublisherBan(ADMIN, {
      slug: 'fermentation-garden', banned: false,
    });
    assert.strictEqual(store._gardens.get('second-garden').status, 'hidden-admin');
    assert.strictEqual((await service.browseGardens({})).length, 1);
  });

  await check('crash after replaceTokens: pending manifest cleans orphans on retry/unpublish, search ignores them', async () => {
    const { service, store } = makeService();
    const slug = 'fermentation-garden';
    await service.publishGarden(OWNER, publishArgs());
    assert.strictEqual((await service.searchGardens({ q: 'kraut' })).length, 1);
    // Republish B writes its tokens, then crashes before the
    // final garden put commits B's manifest.
    const replaceTokens = store.replaceTokens.bind(store);
    let crashOnce = true;
    store.replaceTokens = async (gardenId, postings, oldPostings) => {
      await replaceTokens(gardenId, postings, oldPostings);
      if (crashOnce) {
        crashOnce = false;
        throw new Error('simulated crash after replaceTokens');
      }
    };
    const snapshotB = snapshot();
    snapshotB.notes['note-1'].title = 'Pickling basics';
    await assert.rejects(
      service.publishGarden(
        OWNER,
        publishArgs({ title: 'Pickling Garden', blurb: 'Vinegar notes', snapshot: snapshotB })
      ),
      /simulated crash after replaceTokens/
    );
    const crashedRow = store._gardens.get(slug);
    assert.ok(
      !crashedRow.tokenPostingsJson.includes('vinegar'),
      'committed manifest is still the pre-crash snapshot'
    );
    assert.ok(
      crashedRow.pendingTokenDeltaJson.includes('vinegar'),
      'pending delta names the crashed attempt'
    );
    assert.ok(
      [...store._tokens.values()].some((p) => p.token === 'vinegar'),
      'crashed postings physically exist'
    );
    // ...but they are not searchable: search reconciles against
    // the committed manifest.
    assert.deepStrictEqual(await service.searchGardens({ q: 'vinegar' }), []);
    // Retry with a third, different snapshot: cleanup deletes
    // the crashed attempt's postings, not only the old manifest's.
    const snapshotC = snapshot();
    snapshotC.notes['note-1'].title = 'Miso basics';
    await service.publishGarden(
      OWNER,
      publishArgs({ title: 'Miso Garden', blurb: 'Miso notes', snapshot: snapshotC })
    );
    assert.deepStrictEqual(await service.searchGardens({ q: 'vinegar' }), []);
    assert.deepStrictEqual(await service.searchGardens({ q: 'kraut' }), []);
    assert.strictEqual((await service.searchGardens({ q: 'miso' })).length, 1);
    const row = store._gardens.get(slug);
    assert.strictEqual(row.pendingTokenDeltaJson, '[]', 'pending cleared on commit');
    const manifestKeys = new Set(
      JSON.parse(row.tokenPostingsJson).map((p) => p.token + '|' + p.postingKey)
    );
    for (const key of store._tokens.keys()) {
      assert.ok(manifestKeys.has(key), 'no orphan posting remains: ' + key);
    }
    assert.strictEqual(store._tokens.size, manifestKeys.size);
    // A directly injected orphan (no pending record) is likewise
    // unsearchable through manifest reconciliation.
    store._tokens.set('orphantoken|' + slug + '#title#', {
      token: 'orphantoken', postingKey: slug + '#title#',
      gardenId: slug, noteId: '', field: 'title', weight: 10,
    });
    assert.deepStrictEqual(await service.searchGardens({ q: 'orphantoken' }), []);
    assert.deepStrictEqual(
      await service.searchGardens({ q: 'miso orphantoken' }), [],
      'orphan cannot satisfy one leg of an intersection search'
    );
    store._tokens.delete('orphantoken|' + slug + '#title#');
    // Unpublish after a crash deletes committed + pending postings.
    const { service: service2, store: store2 } = makeService();
    await service2.publishGarden(OWNER, publishArgs());
    const replaceTokens2 = store2.replaceTokens.bind(store2);
    store2.replaceTokens = async (gardenId, postings, oldPostings) => {
      await replaceTokens2(gardenId, postings, oldPostings);
      throw new Error('simulated crash after replaceTokens');
    };
    await assert.rejects(
      service2.publishGarden(
        OWNER,
        publishArgs({ title: 'Pickling Garden', blurb: 'Vinegar notes', snapshot: snapshotB })
      ),
      /simulated crash after replaceTokens/
    );
    assert.ok(store2._tokens.size > 0);
    const result = await service2.unpublishGarden(OWNER, { slug });
    assert.strictEqual(result.deleted, true);
    assert.strictEqual(store2._tokens.size, 0, 'no crashed postings survive unpublish');
    assert.strictEqual(store2._gardens.size, 0);
  });

  await check('crash on retry after pending store: prior pending-only postings are pre-deleted, not orphaned', async () => {
    // Board #766 sequence, for both cleanup paths: publish A,
    // republish B crashes after replaceTokens (B's postings
    // written, named only by the pending delta), then retry C
    // crashes after storing its own pending delta but before
    // replaceTokens deletes anything. Overwriting B's delta
    // without pre-deleting B's stale pending-only postings
    // would orphan them: no later retry/unpublish could name
    // them. The fix pre-deletes them before the store.
    async function crashedRetry() {
      const { service, store } = makeService();
      const slug = 'fermentation-garden';
      await service.publishGarden(OWNER, publishArgs());
      const replaceTokens = store.replaceTokens.bind(store);
      let mode = 'crash-after';
      store.replaceTokens = async (gardenId, postings, oldPostings) => {
        if (mode === 'crash-before') {
          throw new Error('simulated crash before replaceTokens');
        }
        await replaceTokens(gardenId, postings, oldPostings);
        if (mode === 'crash-after') {
          throw new Error('simulated crash after replaceTokens');
        }
      };
      const snapshotB = snapshot();
      snapshotB.notes['note-1'].title = 'Pickling basics';
      await assert.rejects(
        service.publishGarden(
          OWNER,
          publishArgs({ title: 'Pickling Garden', blurb: 'Vinegar notes', snapshot: snapshotB })
        ),
        /simulated crash after replaceTokens/
      );
      assert.ok(
        [...store._tokens.values()].some((p) => p.token === 'vinegar'),
        'crashed attempt B postings physically exist'
      );
      mode = 'crash-before';
      const snapshotC = snapshot();
      snapshotC.notes['note-1'].title = 'Miso basics';
      await assert.rejects(
        service.publishGarden(
          OWNER,
          publishArgs({ title: 'Miso Garden', blurb: 'Miso notes', snapshot: snapshotC })
        ),
        /simulated crash before replaceTokens/
      );
      const row = store._gardens.get(slug);
      assert.ok(
        row.pendingTokenDeltaJson.includes('miso'),
        'retry C pending delta was stored before the crash'
      );
      assert.ok(
        !row.pendingTokenDeltaJson.includes('vinegar'),
        'prior pending delta was overwritten'
      );
      assert.ok(
        ![...store._tokens.values()].some(
          (p) => p.token === 'vinegar' || p.token === 'pickling'
        ),
        'prior pending-only postings were pre-deleted, not orphaned'
      );
      mode = 'ok';
      return { service, store, slug };
    }
    // Retry with a fourth snapshot completes with no orphans.
    {
      const { service, store, slug } = await crashedRetry();
      const snapshotD = snapshot();
      snapshotD.notes['note-1'].title = 'Tempeh basics';
      await service.publishGarden(
        OWNER,
        publishArgs({ title: 'Tempeh Garden', blurb: 'Tempeh notes', snapshot: snapshotD })
      );
      const row = store._gardens.get(slug);
      assert.strictEqual(row.pendingTokenDeltaJson, '[]', 'pending cleared on commit');
      const manifestKeys = new Set(
        JSON.parse(row.tokenPostingsJson).map((p) => p.token + '|' + p.postingKey)
      );
      for (const key of store._tokens.keys()) {
        assert.ok(manifestKeys.has(key), 'no orphan posting remains: ' + key);
      }
      assert.strictEqual(store._tokens.size, manifestKeys.size);
      assert.strictEqual((await service.searchGardens({ q: 'tempeh' })).length, 1);
      for (const q of ['vinegar', 'pickling', 'miso', 'kraut']) {
        assert.deepStrictEqual(await service.searchGardens({ q }), [], q);
      }
    }
    // Unpublish after the same double crash deletes everything.
    {
      const { service, store, slug } = await crashedRetry();
      const result = await service.unpublishGarden(OWNER, { slug });
      assert.strictEqual(result.deleted, true);
      assert.strictEqual(store._tokens.size, 0, 'no crashed postings survive unpublish');
      assert.strictEqual(store._gardens.size, 0);
    }
  });

  await check('publisher ban enumerates by scan, not the eventually-consistent owner GSI', async () => {
    const { service, store } = makeService();
    await service.publishGarden(OWNER, publishArgs());
    await service.publishGarden(
      OWNER,
      publishArgs({ slug: 'second-garden', title: 'Second Garden' })
    );
    // Simulate owner-index GSI lag/cap: it lists nothing, as if
    // the second garden was just published. Ban enumeration
    // must still hide it (board #766 advisory P2).
    store.listByOwner = async () => [];
    const banned = await service.adminSetPublisherBan(ADMIN, {
      slug: 'fermentation-garden', banned: true,
    });
    assert.strictEqual(banned.status, 'hidden-admin');
    for (const slug of ['fermentation-garden', 'second-garden']) {
      assert.strictEqual(
        store._gardens.get(slug).status, 'hidden-admin',
        slug + ' hidden despite empty owner GSI'
      );
    }
    assert.deepStrictEqual(await service.browseGardens({}), []);
  });

  await check('dispatch: real AppSync event shape reaches every gardens operation (board #787)', async () => {
    // Live failure at f43d3cb: the deployed AppSync custom
    // resolver supplies event.fieldName, but the handler read
    // event.info.fieldName, so every operation threw "unknown
    // gardens operation". Pin the real shape for all 11 ops.
    const ops = [
      'publishGarden', 'unpublishGarden', 'browseGardens',
      'searchGardens', 'getGarden', 'myGardens', 'reportGarden',
      'adminListGardens', 'adminHideGarden', 'adminRestoreGarden',
      'adminSetPublisherBan',
    ];
    const caller = { userId: 'sub-owner', emailVerified: true, groups: [], ip: '203.0.113.7' };
    const calls = [];
    const service = {};
    for (const op of ops) {
      service[op] = (...argv) => { calls.push([op, argv]); return op + '-result'; };
    }
    const parseSnapshot = (v) => JSON.parse(v);
    for (const op of ops) {
      const args = op === 'publishGarden'
        ? { slug: 'g1', snapshot: '{"notes":[]}' }
        : { slug: 'g1' };
      const event = {
        fieldName: op,
        arguments: args,
        identity: { sub: 'sub-owner', claims: {}, sourceIp: '203.0.113.7' },
      };
      assert.strictEqual(
        core.dispatchGardenOperation(service, caller, event, parseSnapshot),
        op + '-result', op + ' dispatched from event.fieldName'
      );
    }
    assert.deepStrictEqual(calls.map((c) => c[0]), ops, 'every op reached exactly once');
    const byOp = Object.fromEntries(calls);
    assert.deepStrictEqual(byOp.publishGarden, [caller, { slug: 'g1', snapshot: { notes: [] } }],
      'publish snapshot is parsed before the service');
    assert.deepStrictEqual(byOp.browseGardens, [{ slug: 'g1' }], 'browse takes args only');
    assert.deepStrictEqual(byOp.searchGardens, [{ slug: 'g1' }], 'search takes args only');
    assert.deepStrictEqual(byOp.myGardens, [caller], 'myGardens takes caller only');
    assert.deepStrictEqual(byOp.adminHideGarden, [caller, { slug: 'g1' }]);

    // Legacy/defensive shape still works; top-level wins ties.
    assert.strictEqual(core.gardensFieldName({ info: { fieldName: 'browseGardens' } }), 'browseGardens');
    assert.strictEqual(
      core.dispatchGardenOperation(service, caller,
        { info: { fieldName: 'searchGardens' }, arguments: {} }, parseSnapshot),
      'searchGardens-result', 'event.info.fieldName still accepted');
    assert.strictEqual(
      core.gardensFieldName({ fieldName: 'getGarden', info: { fieldName: 'browseGardens' } }),
      'getGarden', 'real AppSync fieldName wins over nested info');

    // Unknown / missing / malformed operation names still reject.
    for (const event of [
      { fieldName: 'deleteEverything', arguments: {} },
      { info: { fieldName: 'deleteEverything' }, arguments: {} },
      { arguments: {} },
      { fieldName: 42, arguments: {} },
      null,
    ]) {
      assert.throws(
        () => core.dispatchGardenOperation(service, caller, event, parseSnapshot),
        /unknown gardens operation/);
    }

    // Handler wiring + sync audit: gardens handler must route
    // through the tested dispatch (never event.info directly),
    // and appendOps/opsSince stay single-operation handlers with
    // no fieldName dispatch — why sync passed live (board #787).
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const handler = read('amplify/functions/gardens/handler.ts');
    assert.ok(handler.includes('dispatchGardenOperation(service, callerFromEvent(event), event, parseJsonArg)'),
      'gardens handler uses the tested dispatch');
    assert.ok(!handler.includes('event.info &&'), 'no direct event.info dispatch remains');
    for (const rel of ['amplify/functions/appendOps/handler.ts', 'amplify/functions/opsSince/handler.ts']) {
      assert.ok(!read(rel).includes('fieldName'), rel + ' has no fieldName dispatch to break');
    }
  });

  await check('schema pins: guest only on public garden ops, no API key, Admins group', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const data = read('amplify/data/resource.ts');
    assert.ok(!data.includes('allow.publicApiKey('), 'no API-key mode');
    assert.strictEqual((data.match(/allow\.guest\(\)/g) || []).length, 4);
    assert.strictEqual((data.match(/allow\.groups\(\['Admins'\]\)/g) || []).length, 4);
    // appendOps/opsSince + publish/unpublish/myGardens + 4 guest ops
    // + 9 collab ops + onOp (board #793).
    assert.strictEqual((data.match(/allow\.authenticated\(\)/g) || []).length, 19);
    assert.strictEqual((data.match(/allow\.owner\(\)\.identityClaim\('sub'\)/g) || []).length, 1);
    const backend = read('amplify/backend.ts');
    for (const table of ['PublicGarden', 'PublicNote', 'PublicEdge', 'SearchToken', 'Report', 'GardenQuota']) {
      assert.ok(backend.includes("gardenTable('" + table + "'"), table + ' raw internal table');
    }
    const handler = read('amplify/functions/gardens/handler.ts');
    assert.ok(handler.includes('createGardenService'), 'handler runs the tested core');
    assert.ok(handler.includes('putGardenIfUnchanged'), 'publish put is conditional');
    assert.ok(handler.includes('updateGardenStatus'), 'moderation writes are field-only updates');
    assert.ok(
      handler.includes('updateGardenPendingTokens') &&
        handler.includes('pendingTokenDeltaJson'),
      'pending token delta is persisted before replaceTokens'
    );
    assert.ok(handler.includes('identity.sourceIp'), 'guest IP is the AppSync-observed sourceIp');
    assert.ok(
      handler.includes('Array.isArray(sourceIp)'),
      'array sourceIp (guest IAM) is normalized to its last entry'
    );
    assert.ok(!handler.includes("headers['x-forwarded-for']"), 'spoofable forwarded header is never consulted');
    assert.ok(!handler.includes('X-Forwarded-For'), 'spoofable forwarded header is never consulted');
    assert.ok(!handler.includes('async putGarden('), 'no unconditional full-row garden put');
    // TOKEN is a DynamoDB reserved word: the SearchToken key
    // condition must alias it (in-memory tests bypass DynamoDB
    // expression parsing, so pin the handler source directly).
    assert.ok(
      handler.includes("KeyConditionExpression: '#token = :token'"),
      'queryToken aliases the reserved word token'
    );
    assert.ok(
      handler.includes("ExpressionAttributeNames: { '#token': 'token' }"),
      'queryToken defines the #token alias'
    );
    assert.ok(
      !handler.includes("KeyConditionExpression: 'token = :token'"),
      'no unaliased reserved-word token key condition'
    );
    // Ban enumeration pages this scan (board #766): it must be
    // strongly consistent, or a just-published garden the
    // owner-index GSI has not caught up with could stay
    // guest-visible after its publisher is banned.
    assert.ok(
      /ScanCommand\(\{[^}]*ConsistentRead: true/.test(handler),
      'garden scan is strongly consistent for ban enumeration'
    );
    assert.ok(!handler.includes('publicApiKey'));
  });

  console.log('\ngardens-backend: ' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
