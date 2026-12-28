'use strict';
/*
 * Gardens frontend suite (board #721, live wiring #762):
 * rendering/escaping, publish-form validation, search ranking,
 * stub transport rules, owner myList view + plant marker
 * (board #770), #722 snapshot conformance (validated by
 * garden-import and the backend sanitizeSnapshot), and the live
 * AppSync transport against a mock fetch (guest SigV4 signing,
 * signed-in publish, error mapping).
 */
const assert = require('node:assert');
const Gardens = require('../public/js/gardens.js');
const GardenImport = require('../public/js/garden-import.js');
const Model = require('../public/js/model.js');
const Oplog = require('../public/js/oplog.js');
const Storage = require('../public/js/storage.js');
const { createFakeIndexedDB, createFakeLocalStorage } =
  require('./fake-indexeddb.cjs');

let checks = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    checks += 1;
    console.log('ok - ' + name);
  });
}

async function main() {
  await check('escapeHtml neutralizes markup', () => {
    assert.strictEqual(
      Gardens.escapeHtml('<img src=x onerror="pwn"> & \'q\''),
      '&lt;img src=x onerror=&quot;pwn&quot;&gt; &amp; &#39;q&#39;'
    );
  });

  await check('normalizeGarden drops owner email/id and caps fields', () => {
    const g = Gardens.normalizeGarden({
      slug: 'ok-garden', title: 'T'.repeat(500),
      displayName: 'Wren', ownerEmail: 'secret@example.com',
      ownerId: 'user-123', status: 'published',
      notes: [{ id: 'n1', title: '<b>x</b>', body: 'y'.repeat(200000) }],
      edges: [{ kind: 'branch', fromId: 'n1', toId: 'ghost' }],
    });
    assert.strictEqual(g.ownerEmail, undefined);
    assert.strictEqual(g.ownerId, undefined);
    assert.strictEqual(g.title.length, 120);
    assert.strictEqual(g.notes[0].body.length, 100000);
    assert.strictEqual(g.edges.length, 0, 'dangling edge dropped');
    assert.ok(!JSON.stringify(g).includes('secret@example.com'));
  });

  await check('normalizeGarden refuses bad slugs, defaults display name', () => {
    assert.strictEqual(Gardens.normalizeGarden({ slug: 'Bad Slug!' }), null);
    assert.strictEqual(Gardens.normalizeGarden(null), null);
    const g = Gardens.normalizeGarden({ slug: 'fine-slug' });
    assert.strictEqual(g.displayName, 'Anonymous gardener');
    assert.strictEqual(g.status, 'published');
  });

  await check('garden links are inert text, https or not', () => {
    const segs = Gardens.inertTextSegments(
      'see https://example.com and javascript:alert(1)'
    );
    assert.strictEqual(segs.length, 1);
    assert.strictEqual(segs[0].href, null);
  });

  await check('publish form validation: slug, name, licence', () => {
    const bad = Gardens.validatePublishForm({
      slug: 'No!', title: '', displayName: '', licenceAccepted: false,
    });
    assert.strictEqual(bad.errors.length, 4);
    const good = Gardens.validatePublishForm({
      slug: 'My-Garden', title: 'Mine', blurb: 'b',
      tags: 'Nature, nature, Field Notes', displayName: 'Wren',
      licenceAccepted: true,
    });
    assert.deepStrictEqual(good.errors, []);
    assert.strictEqual(good.form.slug, 'my-garden');
    assert.deepStrictEqual(good.form.tags, ['nature', 'field-notes']);
    assert.ok(good.form.licence.includes('provisional'));
  });

  await check('search ranks title/tag hits and hides hidden gardens', () => {
    const gardens = [
      { slug: 'a-garden', title: 'Tidepools', blurb: '', tags: [],
        displayName: 'Wren', status: 'published', notes: [] },
      { slug: 'b-garden', title: 'Other', blurb: 'tidepools mentioned',
        tags: [], displayName: 'Moss', status: 'published', notes: [] },
      { slug: 'c-garden', title: 'Tidepools hidden', blurb: '', tags: [],
        displayName: 'Wren', status: 'hidden', notes: [] },
    ];
    const found = Gardens.searchGardens(gardens, 'tidepools');
    assert.deepStrictEqual(found.map((g) => g.slug), ['a-garden', 'b-garden']);
    assert.strictEqual(Gardens.searchGardens(gardens, '').length, 2);
    assert.strictEqual(Gardens.searchGardens(gardens, 'zzz').length, 0);
  });

  await check('snapshotFromSpace: #722 shape, no private fields', async () => {
    const form = Gardens.validatePublishForm({
      slug: 'snap-garden', title: 'Snap', displayName: 'Wren',
      licenceAccepted: true,
    }).form;
    const snap = Gardens.snapshotFromSpace({
      id: 'space-1', name: 'Private name', rootId: 'n1', theme: 'dark',
      tombstones: { gone: { deletedAt: 1, opId: 'op-1' } },
      notes: {
        n1: { id: 'n1', title: 'A', body: 'B', x: 1, y: 2, color: 'leaf',
          pinned: true, collapsed: false, createdAt: 3, updatedAt: 4 },
        n2: { id: 'n2', title: 'C', body: 'D', x: 5, y: 6, color: null,
          pinned: false, collapsed: false, createdAt: 3, updatedAt: 4 },
      },
      links: {
        'opposition:n2:n1': { id: 'opposition:n2:n1', kind: 'opposition',
          fromId: 'n2', toId: 'n1', tieNote: 't' },
      },
    }, form);
    assert.strictEqual(snap.kind, 'trellis-garden');
    assert.strictEqual(snap.gardenId, 'snap-garden');
    assert.strictEqual(Object.keys(snap.notes).length, 2);
    assert.ok(snap.links['["opposition","n1","n2"]'], 'opposition canonicalized');
    assert.strictEqual(snap.author.id, null);
    assert.ok(!JSON.stringify(snap).includes('space-1'));
    assert.ok(!JSON.stringify(snap).includes('tombstones'));
    // Conformance both ways: #722 import validates/plants it and
    // the #720 backend sanitizeSnapshot accepts it.
    assert.deepStrictEqual(GardenImport.validateSnapshot(snap), []);
    const core = await import(
      '../amplify/functions/shared/gardens-core.mjs');
    const clean = core.sanitizeSnapshot(snap);
    assert.strictEqual(clean.notes.length, 2);
    assert.strictEqual(clean.edges[0].id, '["opposition","n1","n2"]');
    assert.strictEqual(clean.rootId, 'n1');
    assert.ok(!JSON.stringify(clean).includes('createdAt'));
  });

  await check('form/slug conform to backend: reserved, 63 cap, email name', () => {
    assert.strictEqual(Gardens.isValidSlug('admin'), false);
    assert.strictEqual(Gardens.isValidSlug('a'.repeat(63)), true);
    assert.strictEqual(Gardens.isValidSlug('a'.repeat(64)), false);
    const bad = Gardens.validatePublishForm({
      slug: 'ok-slug', title: 'T', displayName: 'wren@example.com',
      licenceAccepted: true,
    });
    assert.strictEqual(bad.errors.length, 1);
    assert.match(bad.errors[0], /email/);
  });

  await check('normalizeGarden: backend statuses + ISO publishedAt', () => {
    const g = Gardens.normalizeGarden({
      slug: 'ok-garden', title: 'T', displayName: 'Wren',
      status: 'hidden-auto', publishedAt: '2026-12-28T00:00:00.000Z',
      ownerId: 'sub-123', spaceId: 'space-9', reportCount: 3,
      rootId: 'n1',
      notes: [{ id: 'n1', title: 'A', body: 'B', x: 7, y: 8 }],
      edges: [],
    });
    assert.strictEqual(g.status, 'hidden');
    assert.strictEqual(g.rawStatus, 'hidden-auto');
    assert.strictEqual(g.publishedAt, Date.parse('2026-12-28T00:00:00.000Z'));
    assert.strictEqual(g.ownerId, undefined);
    assert.strictEqual(g.spaceId, undefined);
    assert.strictEqual(g.rootId, 'n1');
    assert.strictEqual(g.notes[0].x, 7);
  });

  await check('gardenToSnapshot plants via #722 plantCopy', () => {
    const g = Gardens.normalizeGarden({
      slug: 'plant-me', title: 'Plant Me', blurb: 'b', tags: ['x'],
      displayName: 'Wren', status: 'published', rootId: 'n1',
      notes: [
        { id: 'n1', title: 'Root', body: '', x: 0, y: 0 },
        { id: 'n2', title: 'Leaf', body: '', x: 9, y: 9 },
      ],
      edges: [{ kind: 'branch', fromId: 'n1', toId: 'n2', tieNote: '' }],
    });
    const snap = Gardens.gardenToSnapshot(g);
    assert.deepStrictEqual(GardenImport.validateSnapshot(snap), []);
    const planted = GardenImport.plantCopy(snap, {});
    assert.strictEqual(planted.ok, true);
    assert.strictEqual(Object.keys(planted.space.notes).length, 3,
      'two notes + attribution note');
    assert.ok(planted.attribution.includes('Wren'));
    assert.ok(!planted.space.notes.n1, 'ids remapped');
  });

  await check('gardenToSnapshot keeps colliding colon-id edges (board #774)', () => {
    // API-published garden whose note ids contain colons:
    // a:b->c and a->b:c colon-join to the same key, so the old
    // gardenToSnapshot silently dropped one edge on plant-a-copy.
    const g = Gardens.normalizeGarden({
      slug: 'colon-garden', title: 'Colon Garden', blurb: 'b', tags: ['x'],
      displayName: 'Wren', status: 'published', rootId: 'a',
      notes: [
        { id: 'a:b', title: 'AB', body: '', x: 0, y: 0 },
        { id: 'c', title: 'C', body: '', x: 9, y: 0 },
        { id: 'a', title: 'A', body: '', x: 0, y: 9 },
        { id: 'b:c', title: 'BC', body: '', x: 9, y: 9 },
      ],
      edges: [
        { kind: 'branch', fromId: 'a:b', toId: 'c', tieNote: 'one' },
        { kind: 'branch', fromId: 'a', toId: 'b:c', tieNote: 'two' },
      ],
    });
    const snap = Gardens.gardenToSnapshot(g);
    assert.strictEqual(Object.keys(snap.links).length, 2);
    assert.deepStrictEqual(GardenImport.validateSnapshot(snap), []);
    const planted = GardenImport.plantCopy(snap, {});
    assert.strictEqual(planted.ok, true, JSON.stringify(planted.problems));
    assert.deepStrictEqual(Model.validateSpace(planted.space), []);
    // Both garden edges plus the attribution edge survive.
    assert.strictEqual(Object.keys(planted.space.links).length, 3);
    assert.deepStrictEqual(
      Model.listLinks(planted.space).map((l) => l.tieNote).sort(),
      ['attribution', 'one', 'two']);
    // snapshotFromSpace re-keys the same pair distinctly too.
    const form = Gardens.validatePublishForm({
      slug: 'colon-garden', title: 'Colon Garden', displayName: 'Wren',
      licenceAccepted: true,
    }).form;
    const republished = Gardens.snapshotFromSpace(planted.space, form);
    assert.strictEqual(
      Object.values(republished.links)
        .filter((l) => l.tieNote === 'one' || l.tieNote === 'two').length, 2);
  });

  await check('planted copy queues outbox ops for its contents', async () => {
    const g = Gardens.normalizeGarden({
      slug: 'plant-me', title: 'Plant Me', blurb: 'b', tags: ['x'],
      displayName: 'Wren', status: 'published', rootId: 'n1',
      notes: [
        { id: 'n1', title: 'Root', body: 'r', x: 0, y: 0 },
        { id: 'n2', title: 'Leaf', body: 'l', x: 9, y: 9 },
      ],
      edges: [
        { kind: 'branch', fromId: 'n1', toId: 'n2', tieNote: 'grows' },
        { kind: 'opposition', fromId: 'n2', toId: 'n1', tieNote: '' },
      ],
    });
    const planted = GardenImport.plantCopy(
      Gardens.gardenToSnapshot(g), {});
    assert.strictEqual(planted.ok, true);
    const store = await Storage.openStore({
      indexedDB: createFakeIndexedDB(),
      localStorage: createFakeLocalStorage(),
    });
    const stored = await Gardens.queuePlantedSpace(
      store, planted.space, Model, Oplog);
    // Local copy is whole: both notes, attribution note, the
    // garden edges plus the attribution edge, and the root.
    assert.strictEqual(Object.keys(stored.notes).length, 3);
    assert.strictEqual(Object.keys(stored.links).length, 3);
    assert.strictEqual(stored.rootId, planted.space.rootId);
    assert.strictEqual(
      stored.notes[planted.attributionNoteId].body,
      planted.attribution);
    // And every piece of it is in the outbox for sync (board
    // #765: putSpace alone queued nothing).
    const outbox = await store.listOutbox(planted.space.id);
    assert.deepStrictEqual(outbox.map((op) => op.type), [
      'note.create', 'note.create', 'note.create',
      'edge.add', 'edge.add', 'edge.add',
      'space.setRoot',
    ]);
    const created = outbox
      .filter((op) => op.type === 'note.create')
      .map((op) => op.payload.title).sort();
    assert.deepStrictEqual(
      created, ['About this garden', 'Leaf', 'Root']);
    const rootOp = outbox[outbox.length - 1];
    assert.strictEqual(rootOp.payload.rootId, planted.space.rootId);
    // A second device that only discovers the shell metadata
    // converges to the planted contents by replaying the ops.
    const shell = Model.createSpace({
      id: planted.space.id, name: planted.space.name,
    });
    const results = Oplog.applyOps(shell, outbox);
    assert.ok(results.every((r) => r.applied),
      'every planted op applies on a fresh shell');
    assert.deepStrictEqual(
      Object.keys(shell.notes).sort(),
      Object.keys(stored.notes).sort());
    assert.deepStrictEqual(
      Object.keys(shell.links).sort(),
      Object.keys(stored.links).sort());
    assert.strictEqual(shell.rootId, stored.rootId);
    assert.strictEqual(
      shell.notes[planted.attributionNoteId].body,
      planted.attribution);
  });

  await check('plant marker: set before shell, held mid-chain, cleared after', async () => {
    const planted = GardenImport.plantCopy(
      Gardens.gardenToSnapshot(Gardens.normalizeGarden({
        slug: 'plant-me', title: 'Plant Me', displayName: 'Wren',
        status: 'published', rootId: 'n1',
        notes: [{ id: 'n1', title: 'Root', body: '', x: 0, y: 0 }],
        edges: [],
      })), {});
    assert.strictEqual(planted.ok, true);
    const markerStorage = createFakeLocalStorage();
    const store = await Storage.openStore({
      indexedDB: createFakeIndexedDB(),
      localStorage: createFakeLocalStorage(),
    });
    const seen = [];
    const wrapped = Object.assign({}, store, {
      putSpace: (space) => {
        seen.push(['putSpace', Gardens.isPlanting(space.id, markerStorage)]);
        return store.putSpace(space);
      },
      localEdit: (op) => {
        seen.push(['localEdit', Gardens.isPlanting(op.spaceId, markerStorage)]);
        return store.localEdit(op);
      },
    });
    await Gardens.queuePlantedSpace(
      wrapped, planted.space, Model, Oplog, { markerStorage });
    assert.ok(seen.length > 1, 'shell + ops observed');
    assert.ok(seen.every(([, marked]) => marked),
      'marked from shell putSpace through every queued op: ' +
        JSON.stringify(seen));
    assert.strictEqual(
      Gardens.isPlanting(planted.space.id, markerStorage), false,
      'marker cleared once the chain completed');
    assert.strictEqual(markerStorage.getItem(Gardens.PLANTING_KEY), null);
  });

  await check('plant marker: failure deletes copy and clears marker', async () => {
    const markerStorage = createFakeLocalStorage();
    const store = await Storage.openStore({
      indexedDB: createFakeIndexedDB(),
      localStorage: createFakeLocalStorage(),
    });
    const space = Model.createSpace({ name: 'Doomed plant' });
    space.notes.n1 = {
      id: 'n1', title: 'Root', body: '', x: 0, y: 0, color: null,
      pinned: false, collapsed: false, createdAt: 1, updatedAt: 1,
    };
    space.rootId = 'n1';
    const failing = Object.assign({}, store, {
      localEdit: () => Promise.resolve({ applied: false, reason: 'nope' }),
    });
    await assert.rejects(
      Gardens.queuePlantedSpace(
        failing, space, Model, Oplog, { markerStorage }),
      /rejected: nope/);
    assert.strictEqual(await store.getSpace(space.id), null,
      'half-planted space deleted');
    assert.strictEqual(Gardens.isPlanting(space.id, markerStorage), false,
      'marker cleared after cleanup, space not stranded marked');
  });

  await check('plant marker: retained when cleanup deleteSpace fails', async () => {
    // Double failure (board #776): the plant chain fails AND
    // deleting the half-planted copy fails. The partial space
    // still exists, so clearing the marker would make it
    // sync-eligible; it must stay marked (local-only, delete
    // locally to discard) and the plant error must surface.
    const markerStorage = createFakeLocalStorage();
    const store = await Storage.openStore({
      indexedDB: createFakeIndexedDB(),
      localStorage: createFakeLocalStorage(),
    });
    const space = Model.createSpace({ name: 'Stuck plant' });
    space.notes.n1 = {
      id: 'n1', title: 'Root', body: '', x: 0, y: 0, color: null,
      pinned: false, collapsed: false, createdAt: 1, updatedAt: 1,
    };
    space.rootId = 'n1';
    let deletes = 0;
    const failing = Object.assign({}, store, {
      localEdit: () => Promise.resolve({ applied: false, reason: 'nope' }),
      deleteSpace: () => {
        deletes += 1;
        return Promise.reject(new Error('delete failed'));
      },
    });
    await assert.rejects(
      Gardens.queuePlantedSpace(
        failing, space, Model, Oplog, { markerStorage }),
      /rejected: nope/);
    assert.ok(deletes >= 1, 'cleanup delete attempted');
    assert.notStrictEqual(await store.getSpace(space.id), null,
      'partial space still exists locally');
    assert.strictEqual(Gardens.isPlanting(space.id, markerStorage), true,
      'marker retained while the partial copy exists');
    Gardens.unmarkPlanting(space.id, markerStorage);
  });

  await check('plant marker: retained when deviceId and deleteSpace fail', async () => {
    // The outer handler (deviceId() failed before the chain
    // existed) follows the same rule: no successful delete, no
    // unmark (board #776).
    const markerStorage = createFakeLocalStorage();
    const store = await Storage.openStore({
      indexedDB: createFakeIndexedDB(),
      localStorage: createFakeLocalStorage(),
    });
    const space = Model.createSpace({ name: 'No device plant' });
    const failing = Object.assign({}, store, {
      deviceId: () => Promise.reject(new Error('no device id')),
      deleteSpace: () => Promise.reject(new Error('delete failed')),
    });
    await assert.rejects(
      Gardens.queuePlantedSpace(
        failing, space, Model, Oplog, { markerStorage }),
      /no device id/);
    assert.strictEqual(Gardens.isPlanting(space.id, markerStorage), true,
      'marker retained when cleanup delete failed');
    Gardens.unmarkPlanting(space.id, markerStorage);
  });

  await check('plant marker: persisted ids survive a reload read', () => {
    const markerStorage = createFakeLocalStorage();
    Gardens.markPlanting('space-half', markerStorage);
    // A fresh read of the same storage (tab closed mid-plant,
    // reopened) still excludes the partial copy from sync.
    assert.strictEqual(Gardens.isPlanting('space-half', markerStorage), true);
    assert.deepStrictEqual(
      Gardens.plantingSpaceIds(markerStorage), ['space-half']);
    Gardens.unmarkPlanting('space-half', markerStorage);
    assert.strictEqual(Gardens.isPlanting('space-half', markerStorage), false);
  });

  await check('plant marker: failed storage write keeps in-memory fallback', () => {
    // localStorage readable but setItem throws (quota/private
    // mode): the persisted list stays empty, so reads must use
    // the in-memory copy or the sync poll pushes a partial copy.
    const backing = createFakeLocalStorage();
    const unwritable = {
      getItem: (k) => backing.getItem(k),
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('quota'); },
    };
    Gardens.markPlanting('space-unwritable', unwritable);
    assert.strictEqual(
      Gardens.isPlanting('space-unwritable', unwritable), true);
    Gardens.unmarkPlanting('space-unwritable', unwritable);
    assert.strictEqual(
      Gardens.isPlanting('space-unwritable', unwritable), false);
  });

  await check('normalizeGarden: re-normalizing keeps rawStatus', () => {
    // showMine re-normalizes myList rows; hidden-auto must not
    // flatten to plain 'hidden' in the owner view.
    const once = Gardens.normalizeGarden({
      slug: 'hidden-one', title: 'Hidden', status: 'hidden-auto',
    });
    const twice = Gardens.normalizeGarden(once);
    assert.strictEqual(twice.status, 'hidden');
    assert.strictEqual(twice.rawStatus, 'hidden-auto');
  });

  const stub = Gardens.createStubTransport();
  await check('stub: browse/search/get demo gardens', async () => {
    const all = await stub.list();
    assert.strictEqual(all.length, 3);
    const found = await stub.search('sourdough');
    assert.deepStrictEqual(found.map((g) => g.slug), ['sourdough-log']);
    assert.strictEqual((await stub.get('tidepool-notes')).title, 'Tidepool Notes');
    assert.strictEqual(await stub.get('nope-nope'), null);
  });

  await check('stub: publish is slug first-come, unpublish removes copy', async () => {
    const form = {
      slug: 'new-garden', title: 'New', blurb: '', tags: [],
      displayName: 'Wren', licenceAccepted: true,
    };
    const snap = Gardens.snapshotFromSpace({
      id: 'space-2', rootId: 'n1',
      notes: { n1: { id: 'n1', title: 'A', body: 'B', x: 0, y: 0 } },
      links: {},
    }, Gardens.validatePublishForm(form).form);
    const published = await stub.publish(form, snap, 'space-2');
    assert.strictEqual(published.status, 'published');
    assert.strictEqual(published.notes.length, 1);
    await assert.rejects(
      stub.publish(form, snap, 'space-2'), /already taken/);
    await assert.rejects(
      stub.publish({ ...form, slug: 'empty-garden' },
        { notes: {}, links: {} }, 'space-2'), /no notes/);
    await stub.unpublish('new-garden');
    assert.strictEqual(await stub.get('new-garden'), null);
    await assert.rejects(stub.unpublish('new-garden'), /No such garden/);
  });

  await check('stub: report auto-hides at 3 distinct, admin restores', async () => {
    // sourdough-log is seeded with 2 distinct reports.
    const same = await stub.report('sourdough-log', 'seed-reporter-0');
    assert.strictEqual(same.reportCount, 2, 'duplicate reporter not counted');
    const third = await stub.report('sourdough-log', 'fresh-reporter');
    assert.strictEqual(third.status, 'hidden');
    assert.strictEqual(await stub.get('sourdough-log'), null);
    assert.strictEqual((await stub.list()).length, 2);
    const admin = await stub.adminList();
    assert.strictEqual(
      admin.find((g) => g.slug === 'sourdough-log').status, 'hidden');
    const restored = await stub.adminRestore('sourdough-log');
    assert.strictEqual(restored.status, 'published');
    assert.strictEqual(restored.reportCount, 0);
    await stub.adminHide('chess-endings');
    assert.strictEqual(await stub.get('chess-endings'), null);
    await stub.adminRestore('chess-endings');
  });

  await check('stub: myList owner view includes hidden, unpublish frees it', async () => {
    const own = Gardens.createStubTransport();
    await own.adminHide('chess-endings');
    assert.strictEqual(await own.get('chess-endings'), null,
      'hidden garden unreachable via get/browse');
    assert.ok(!(await own.list()).some((g) => g.slug === 'chess-endings'));
    const mine = await own.myList();
    const hidden = mine.find((g) => g.slug === 'chess-endings');
    assert.ok(hidden, 'myList still lists the hidden garden');
    assert.strictEqual(hidden.status, 'hidden');
    assert.strictEqual(mine.length, 3, 'published and hidden both listed');
    await own.unpublish('chess-endings');
    assert.ok(!(await own.myList()).some((g) => g.slug === 'chess-endings'),
      'unpublish from owner view removes it (quota freed)');
  });

  await check('stub: returned gardens are copies, not live objects', async () => {
    const g = await stub.get('tidepool-notes');
    g.title = 'mutated';
    g.notes[0].title = 'mutated';
    const again = await stub.get('tidepool-notes');
    assert.strictEqual(again.title, 'Tidepool Notes');
    assert.notStrictEqual(again.notes[0].title, 'mutated');
  });

  /* ---- live transport (board #762) against a mock fetch ---- */

  const outputs = {
    auth: {
      aws_region: 'us-east-2',
      user_pool_id: 'us-east-2_Example',
      user_pool_client_id: 'client123456',
      identity_pool_id: 'us-east-2:11111111-2222-3333-4444-555555555555',
    },
    data: {
      url: 'https://example.appsync-api.us-east-2.amazonaws.com/graphql',
      aws_region: 'us-east-2',
    },
  };

  function mockFetch(handler) {
    const calls = [];
    const fetchImpl = (url, init) => {
      calls.push({ url, init });
      const result = handler(url, init, calls);
      return Promise.resolve({
        ok: result.status >= 200 && result.status < 300,
        status: result.status,
        json: () => Promise.resolve(result.body),
      });
    };
    fetchImpl.calls = calls;
    return fetchImpl;
  }

  const summary = {
    id: 'tidepool-notes', slug: 'tidepool-notes', title: 'Tidepool Notes',
    blurb: 'b', tags: ['nature'], displayName: 'Wren', rootId: 'n1',
    noteCount: 1, edgeCount: 0, publishedSeq: 4,
    publishedAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z', status: 'published',
  };

  await check('parseGardenOutputs validates config, rejects junk', () => {
    const config = Gardens.parseGardenOutputs(outputs);
    assert.strictEqual(config.region, 'us-east-2');
    assert.strictEqual(config.identityPoolId, outputs.auth.identity_pool_id);
    assert.strictEqual(Gardens.parseGardenOutputs(null), null);
    assert.strictEqual(Gardens.parseGardenOutputs({ data: {} }), null);
    assert.strictEqual(Gardens.parseGardenOutputs({
      auth: { aws_region: 'us-east-2', identity_pool_id: 'eu-west-1:x' },
      data: { url: 'https://x.example/graphql' },
    }), null, 'identity pool region must match');
  });

  await check('live: signed-out browse signs guest IAM request', async () => {
    const fetchImpl = mockFetch((url, init) => {
      if (url.includes('cognito-identity')) {
        const target = init.headers['X-Amz-Target'];
        if (target.endsWith('GetId')) {
          assert.deepStrictEqual(JSON.parse(init.body), {
            IdentityPoolId: outputs.auth.identity_pool_id,
          });
          return { status: 200, body: { IdentityId: 'us-east-2:guest-1' } };
        }
        return {
          status: 200,
          body: {
            IdentityId: 'us-east-2:guest-1',
            Credentials: {
              AccessKeyId: 'AKIDEXAMPLE', SecretKey: 'secret',
              SessionToken: 'token-1',
              Expiration: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        };
      }
      return { status: 200, body: { data: { browseGardens: [summary] } } };
    });
    const live = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: fetchImpl,
      getIdToken: () => Promise.resolve(null),
      now: () => new Date('2026-12-28T03:30:00Z'),
    });
    const gardens = await live.list();
    assert.strictEqual(gardens[0].slug, 'tidepool-notes');
    assert.strictEqual(fetchImpl.calls.length, 3, 'GetId, credentials, GraphQL');
    const gql = fetchImpl.calls[2];
    assert.match(gql.init.headers.Authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261228\/us-east-2\/appsync\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    assert.strictEqual(gql.init.headers['X-Amz-Security-Token'], 'token-1');
    assert.strictEqual(gql.init.headers['X-Amz-Date'], '20261228T033000Z');
    // Second call reuses cached guest credentials.
    await live.list();
    assert.strictEqual(fetchImpl.calls.length, 4);
  });

  await check('live: search keeps server order, get parses AWSJSON', async () => {
    const fetchImpl = mockFetch((url, init) => {
      const body = JSON.parse(init.body);
      if (body.query.includes('searchGardens')) {
        return {
          status: 200,
          body: {
            data: {
              searchGardens: [
                { garden: { ...summary, slug: 'b-garden', title: 'B' },
                  score: 9, matchedNoteIds: ['n1'] },
                { garden: { ...summary, slug: 'a-garden', title: 'A' },
                  score: 3, matchedNoteIds: [] },
              ],
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          data: {
            getGarden: {
              garden: summary,
              notes: [JSON.stringify(
                { id: 'n1', title: 'Low tide', body: 'x', x: 1, y: 2 })],
              edges: [],
            },
          },
        },
      };
    });
    const live = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: fetchImpl,
      getIdToken: () => Promise.resolve('id-token-1'),
    });
    const found = await live.search('tide');
    assert.deepStrictEqual(found.map((g) => g.slug), ['b-garden', 'a-garden']);
    assert.strictEqual(
      fetchImpl.calls[0].init.headers.Authorization, 'id-token-1');
    const page = await live.get('tidepool-notes');
    assert.strictEqual(page.notes[0].title, 'Low tide');
    assert.strictEqual(page.rootId, 'n1');
  });

  await check('live: get hidden/missing is null, other errors throw', async () => {
    const notFound = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: mockFetch(() => ({
        status: 200,
        body: { errors: [{ errorType: 'NOT_FOUND', message: 'no such garden' }] },
      })),
      getIdToken: () => Promise.resolve('id-token-1'),
    });
    assert.strictEqual(await notFound.get('gone-garden'), null);
    const broken = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: mockFetch(() => ({
        status: 500,
        body: { errors: [{ errorType: 'Internal', message: 'boom' }] },
      })),
      getIdToken: () => Promise.resolve('id-token-1'),
    });
    await assert.rejects(broken.get('tidepool-notes'), /boom/);
  });

  await check('live: publish sends spaceId + AWSJSON snapshot, needs sign-in', async () => {
    const form = {
      slug: 'new-garden', title: 'New', blurb: '', tags: ['x'],
      displayName: 'Wren', licenceAccepted: true,
    };
    const snap = Gardens.snapshotFromSpace({
      id: 'space-9', rootId: 'n1',
      notes: { n1: { id: 'n1', title: 'A', body: 'B', x: 0, y: 0 } },
      links: {},
    }, Gardens.validatePublishForm(form).form);
    const fetchImpl = mockFetch(() => ({
      status: 200,
      body: { data: { publishGarden: { ...summary, slug: 'new-garden' } } },
    }));
    const live = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: fetchImpl,
      getIdToken: () => Promise.resolve('id-token-1'),
    });
    const published = await live.publish(form, snap, 'space-9');
    assert.strictEqual(published.slug, 'new-garden');
    const vars = JSON.parse(fetchImpl.calls[0].init.body).variables;
    assert.strictEqual(vars.spaceId, 'space-9');
    assert.strictEqual(typeof vars.snapshot, 'string', 'AWSJSON string');
    assert.strictEqual(JSON.parse(vars.snapshot).gardenId, 'new-garden');

    const signedOut = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: fetchImpl,
      getIdToken: () => Promise.resolve(null),
    });
    await assert.rejects(
      signedOut.publish(form, snap, 'space-9'), /Sign in/);
    assert.strictEqual(fetchImpl.calls.length, 1, 'no request sent signed-out');
    await assert.rejects(live.publish(form, snap, null), /Choose a space/);
    const longSnap = Gardens.snapshotFromSpace({
      id: 'space-9', rootId: 'n1',
      notes: { n1: { id: 'n1', title: 'Long', body: 'x'.repeat(20001),
        x: 0, y: 0 } },
      links: {},
    }, Gardens.validatePublishForm(form).form);
    await assert.rejects(live.publish(form, longSnap, 'space-9'),
      /publish limit/);
  });

  await check('live: report maps hidden-auto, admin drops owner fields', async () => {
    const fetchImpl = mockFetch((url, init) => {
      const body = JSON.parse(init.body);
      if (body.query.includes('reportGarden')) {
        assert.strictEqual(body.variables.reason, 'other');
        return {
          status: 200,
          body: {
            data: {
              reportGarden: {
                slug: 'tidepool-notes', status: 'hidden-auto',
                reportCount: 3, autoHidden: true,
              },
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          data: {
            adminListGardens: [{
              ...summary, status: 'hidden-admin',
              spaceId: 'space-9', ownerId: 'sub-123', reportCount: 3,
            }],
          },
        },
      };
    });
    const live = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: fetchImpl,
      getIdToken: () => Promise.resolve('id-token-1'),
    });
    const reported = await live.report('tidepool-notes', 'reporter-1');
    assert.strictEqual(reported.status, 'hidden');
    assert.strictEqual(reported.rawStatus, 'hidden-auto');
    const admin = await live.adminList();
    assert.strictEqual(admin[0].status, 'hidden');
    assert.strictEqual(admin[0].rawStatus, 'hidden-admin');
    assert.strictEqual(admin[0].ownerId, undefined);
    assert.strictEqual(admin[0].spaceId, undefined);
    assert.strictEqual(admin[0].reportCount, 3);
  });

  await check('live: myList keeps hidden statuses for owner view', async () => {
    const fetchImpl = mockFetch(() => ({
      status: 200,
      body: {
        data: {
          myGardens: [
            summary,
            { ...summary, slug: 'hidden-one', status: 'hidden-auto',
              spaceId: 'space-9', reportCount: 3 },
          ],
        },
      },
    }));
    const live = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: fetchImpl,
      getIdToken: () => Promise.resolve('id-token-1'),
    });
    const mine = await live.myList();
    assert.deepStrictEqual(mine.map((g) => g.slug),
      ['tidepool-notes', 'hidden-one']);
    assert.strictEqual(mine[1].status, 'hidden');
    assert.strictEqual(mine[1].rawStatus, 'hidden-auto');
    assert.strictEqual(mine[1].spaceId, undefined, 'spaceId not rendered');
    assert.match(JSON.parse(fetchImpl.calls[0].init.body).query, /myGardens/);
    const signedOut = Gardens.createLiveTransport({
      config: Gardens.parseGardenOutputs(outputs),
      fetch: fetchImpl,
      getIdToken: () => Promise.resolve(null),
    });
    await assert.rejects(signedOut.myList(), /Sign in/);
  });

  await check('detectTransport: live with outputs, stub without', async () => {
    const live = await Gardens.detectTransport({
      fetch: mockFetch(() => ({ status: 200, body: outputs })),
      getIdToken: () => Promise.resolve(null),
    });
    assert.strictEqual(live.live, true);
    const stub = await Gardens.detectTransport({
      fetch: mockFetch(() => ({ status: 404, body: {} })),
    });
    assert.strictEqual(stub.stub, true);
  });

  console.log(checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
