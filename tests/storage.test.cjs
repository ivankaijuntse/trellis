'use strict';
const assert = require('node:assert/strict');
const Model = require('../public/js/model.js');
const Oplog = require('../public/js/oplog.js');
const Storage = require('../public/js/storage.js');
const { createFakeIndexedDB, createFakeLocalStorage } = require('./fake-indexeddb.cjs');

let checks = 0;
async function check(name, fn) {
  await fn();
  checks += 1;
  console.log('ok -', name);
}

function opFactory(spaceId, deviceId = 'device-a') {
  const clock = Oplog.createClock(deviceId);
  return (type, payload) =>
    Oplog.createOp({ spaceId, deviceId, clock, type, payload });
}

async function main() {
  const indexedDB = createFakeIndexedDB();
  const localStorage = createFakeLocalStorage();
  const store = await Storage.openStore({ indexedDB, localStorage });

  await check('space CRUD + summaries', async () => {
    const space = Model.createSpace({ id: 'space-1', name: 'First' });
    space.notes.n1 = Model.createNote({ id: 'n1', title: 'One' });
    await store.putSpace(space);
    const loaded = await store.getSpace('space-1');
    assert.equal(loaded.notes.n1.title, 'One');
    assert.equal(await store.getSpace('missing'), null);
    const summaries = await store.listSpaces();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].noteCount, 1);
    assert.ok(summaries[0].bytes > 0);
  });

  await check('>5MiB space saves and reloads (board #612 case)', async () => {
    const space = Model.createSpace({ id: 'space-big', name: 'Big' });
    const body = 'x'.repeat(6 * 1024 * 1024); // 6MiB of body text
    space.notes.big = Model.createNote({ id: 'big', title: 'Big note', body });
    const bytes = Storage.spaceBytes(space);
    assert.ok(bytes > 5 * 1024 * 1024, `space is ${bytes} bytes`);
    await store.putSpace(space);
    // Simulate reload: a fresh connection over the same database.
    const reopened = await Storage.openStore({ indexedDB, localStorage });
    const loaded = await reopened.getSpace('space-big');
    assert.equal(loaded.notes.big.body.length, body.length);
    assert.equal(loaded.notes.big.body, body);
    const summary = (await reopened.listSpaces()).find((s) => s.id === 'space-big');
    assert.ok(summary.bytes > 5 * 1024 * 1024);
  });

  await check('localEdit applies + enqueues + marks applied atomically', async () => {
    const op = opFactory('space-1');
    const create = op('note.create', { noteId: 'n2', title: 'Two' });
    const result = await store.localEdit(create);
    assert.equal(result.applied, true);
    assert.equal(result.space.notes.n2.title, 'Two');
    assert.equal((await store.getSpace('space-1')).notes.n2.title, 'Two');
    assert.equal(await store.hasApplied(create.opId), true);
    const outbox = await store.listOutbox('space-1');
    assert.deepEqual(outbox.map((o) => o.opId), [create.opId]);
    await assert.rejects(
      () => store.localEdit(opFactory('no-such-space')('note.create', { noteId: 'x' })),
      /no such space/
    );
  });

  await check('outbox is HLC-ordered, capped, and ack drains it', async () => {
    const op = opFactory('space-1');
    const ops = [
      op('note.setTitle', { noteId: 'n1', title: 't1' }),
      op('note.setTitle', { noteId: 'n1', title: 't2' }),
      op('note.setTitle', { noteId: 'n1', title: 't3' }),
    ];
    for (const o of ops) await store.enqueueOp(o);
    const all = await store.listOutbox('space-1');
    assert.equal(all.length, 4); // includes the localEdit op above
    const tail = all.slice(1).map((o) => o.payload.title);
    assert.deepEqual(tail, ['t1', 't2', 't3']);
    assert.equal((await store.listOutbox('space-1', 2)).length, 2);
    await store.ackOps(all.map((o) => o.opId));
    assert.equal((await store.listOutbox('space-1')).length, 0);
    await assert.rejects(() => store.enqueueOp({ nope: true }), /invalid op/);
  });

  await check('cursor is monotonic unless forced', async () => {
    assert.equal(await store.getCursor('space-1'), 0);
    assert.equal(await store.setCursor('space-1', 10), 10);
    assert.equal(await store.setCursor('space-1', 4), 10); // no rewind
    assert.equal(await store.setCursor('space-1', 4, true), 4); // snapshot restore
    await store.setCursor('space-1', 10, true);
  });

  await check('applyRemote dedupes, orders by seq, advances cursor, persists', async () => {
    const remote = opFactory('space-1', 'device-b');
    const ops = [
      { ...remote('note.create', { noteId: 'r1', title: 'Remote' }), seq: 12 },
      { ...remote('note.setTitle', { noteId: 'r1', title: 'Remote 2' }), seq: 13 },
      { ...remote('note.create', { noteId: 'r2', title: 'Later seq, sent first' }), seq: 11 },
    ];
    // Delivered out of order; applyRemote must sort by seq. Note the
    // seq-11 create lands before seq-12/13 regardless of send order.
    const first = await store.applyRemote('space-1', ops);
    assert.equal(first.cursor, 13);
    assert.ok(first.results.every((r) => r.applied));
    assert.equal(first.space.notes.r1.title, 'Remote 2');
    assert.equal(await store.getCursor('space-1'), 13);

    // Re-delivery (subscription + pull overlap) is a deduped no-op.
    const second = await store.applyRemote('space-1', ops);
    assert.ok(second.results.every((r) => !r.applied && r.reason === 'duplicate'));
    assert.equal(second.cursor, 13);

    // Own echoed op: already applied via localEdit, deduped on pull.
    const own = opFactory('space-1');
    const ownOp = own('note.create', { noteId: 'own1', title: 'Mine' });
    await store.localEdit(ownOp);
    const echo = await store.applyRemote('space-1', [{ ...ownOp, seq: 14 }]);
    assert.equal(echo.results[0].reason, 'duplicate');
    assert.equal(echo.cursor, 14);
    assert.equal((await store.getSpace('space-1')).notes.own1.title, 'Mine');
  });

  await check('outbox + cursor survive a reload (fresh connection)', async () => {
    const op = opFactory('space-1');
    const pending = op('note.setTitle', { noteId: 'n1', title: 'unsynced' });
    await store.enqueueOp(pending);
    const reopened = await Storage.openStore({ indexedDB, localStorage });
    const outbox = await reopened.listOutbox('space-1');
    assert.ok(outbox.some((o) => o.opId === pending.opId));
    assert.equal(await reopened.getCursor('space-1'), 14);
    assert.equal(await reopened.hasApplied(pending.opId), false);
  });

  await check('deviceId is stable; meta round-trips', async () => {
    const first = await store.deviceId();
    assert.match(first, /^device-/);
    assert.equal(await store.deviceId(), first);
    const reopened = await Storage.openStore({ indexedDB, localStorage });
    assert.equal(await reopened.deviceId(), first);
    await store.setMeta('k', { nested: [1, 2] });
    assert.deepEqual(await store.getMeta('k'), { nested: [1, 2] });
    assert.equal(await store.getMeta('absent'), null);
  });

  await check('prefs are tiny-only: oversized values refused', async () => {
    assert.equal(store.setPref('theme', 'dark'), true);
    assert.equal(store.getPref('theme'), 'dark');
    const huge = 'y'.repeat(Storage.PREF_MAX_BYTES + 1);
    assert.equal(store.setPref('space-data', huge), false);
    assert.equal(store.getPref('space-data'), null);
    assert.equal(store.getPref('absent'), null);
  });

  await check('deleteSpace removes space, outbox, cursor and applied rows', async () => {
    const op = opFactory('space-big');
    const pending = op('note.setTitle', { noteId: 'big', title: 'x' });
    await store.enqueueOp(pending);
    await store.setCursor('space-big', 7);
    await store.deleteSpace('space-big');
    assert.equal(await store.getSpace('space-big'), null);
    assert.equal((await store.listOutbox('space-big')).length, 0);
    assert.equal(await store.getCursor('space-big'), 0);
    // Other spaces untouched.
    assert.ok(await store.getSpace('space-1'));
  });

  await check('openStore without IndexedDB rejects clearly', async () => {
    await assert.rejects(
      () => Storage.openStore({ indexedDB: null, localStorage: null }),
      /IndexedDB is not available/
    );
  });

  console.log(`storage.test.cjs: ${checks} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
