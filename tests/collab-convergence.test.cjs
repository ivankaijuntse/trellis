'use strict';
/*
 * Collab convergence suite (board #795).
 *
 * Multi-actor simulation over the real client stack: each actor is
 * an independent Storage store (own fake IndexedDB) + Sync client,
 * sharing one mock transport that reproduces the server contract
 * (per-space monotonic seq = total order, opId dedupe, cursor
 * pages; board #617 conflict rules). "Offline" = the actor edits
 * (optimistic localEdit, queued in its outbox) without syncing
 * while peers push/pull; reconnect = syncSpace, which pushes the
 * queued ops into seq order then pulls to head, echoes included.
 *
 * The contract under test: after every actor has pushed and pulled
 * to the same headSeq, all replicas hold byte-identical canonical
 * state, equal to a from-scratch replay of the seq-ordered log.
 * Field conflicts resolve last-writer-wins by seq (not HLC, not
 * device), tombstones drop later edits, and cycle-creating branch
 * adds are rejected identically everywhere -- including on the
 * optimistic originator, whose losing op must disappear on rebase.
 */
const assert = require('node:assert/strict');
const Model = require('../public/js/model.js');
const Oplog = require('../public/js/oplog.js');
const Storage = require('../public/js/storage.js');
const Sync = require('../public/js/sync.js');
const { createFakeIndexedDB, createFakeLocalStorage } =
  require('./fake-indexeddb.cjs');

const SPACE_ID = 'space-collab';
let checks = 0;
async function check(name, fn) {
  await fn();
  checks += 1;
  console.log('ok -', name);
}

// Canonical form: recursively key-sorted JSON, so replica equality
// is exact state equality, not insertion-order luck.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}
const canon = (space) => JSON.stringify(canonical(Model.normalizeSpace(space)));

async function makeWorld(names) {
  const transport = Sync.createMockTransport();
  const actors = {};
  for (const [index, name] of names.entries()) {
    const store = await Storage.openStore({
      indexedDB: createFakeIndexedDB(),
      localStorage: createFakeLocalStorage(),
      dbName: 'trellis-' + name,
    });
    await store.putSpace(Model.createSpace({
      id: SPACE_ID, name: 'Collab', createdAt: 100, updatedAt: 100,
    }));
    // Distinct, skewed wall clocks: seq order, never HLC, must win.
    let wall = 10000 * (index + 1);
    const clock = Oplog.createClock('device-' + name, () => (wall += 10));
    actors[name] = {
      name,
      store,
      transport,
      client: Sync.createSyncClient({ store, transport }),
      op: (type, payload) => Oplog.createOp({
        spaceId: SPACE_ID, deviceId: 'device-' + name,
        actorId: 'actor-' + name, clock, type, payload,
      }),
      async edit(type, payload) {
        const result = await store.localEdit(this.op(type, payload));
        assert.equal(result.applied, true,
          `${name} localEdit ${type} rejected: ${result.reason}`);
        return result;
      },
      sync: () => actors[name].client.syncSpace(SPACE_ID),
      space: () => store.getSpace(SPACE_ID),
    };
  }
  return { transport, actors };
}

// Sync everyone (twice: push round, then pull-to-head round) and
// assert exact convergence + drained outboxes + cursor at head.
async function converge(world, label) {
  const names = Object.keys(world.actors);
  for (const name of names) await world.actors[name].sync();
  for (const name of names) await world.actors[name].sync();
  const head = world.transport.headSeq(SPACE_ID);
  const states = {};
  for (const name of names) {
    const actor = world.actors[name];
    states[name] = canon(await actor.space());
    assert.equal(await actor.store.getCursor(SPACE_ID), head,
      `${label}: ${name} cursor not at head ${head}`);
    assert.equal((await actor.store.listOutbox(SPACE_ID)).length, 0,
      `${label}: ${name} outbox not drained`);
    assert.deepEqual(Model.validateSpace(await actor.space()), [],
      `${label}: ${name} space invalid`);
  }
  for (const name of names.slice(1)) {
    assert.equal(states[name], states[names[0]],
      `${label}: ${name} diverged from ${names[0]}`);
  }
  // From-scratch replay of the seq-ordered log must land identically.
  const replay = Model.createSpace({
    id: SPACE_ID, name: 'Collab', createdAt: 100, updatedAt: 100,
  });
  Oplog.applyOps(replay, world.transport.ops(SPACE_ID));
  assert.equal(canon(replay), states[names[0]],
    `${label}: log replay diverged from replicas`);
  return world.actors[names[0]].space();
}

async function seed(world, notes) {
  const first = Object.values(world.actors)[0];
  for (const note of notes) {
    await first.edit('note.create', { createdAt: 1000, ...note });
  }
  await converge(world, 'seed');
}

async function main() {
  await check('same-field + move-vs-move: later seq wins, other fields merge', async () => {
    const world = await makeWorld(['a', 'b']);
    const { a, b } = world.actors;
    await seed(world, [{ noteId: 'n1', title: 'Seed', body: 'seed', x: 0, y: 0 }]);
    // Both offline-edit the same fields; b also touches body only,
    // a touches color only -- disjoint fields must both survive.
    await a.edit('note.setTitle', { noteId: 'n1', title: 'A title' });
    await a.edit('note.move', { noteId: 'n1', x: 10, y: 10 });
    await a.edit('note.setColor', { noteId: 'n1', color: 'leaf' });
    await b.edit('note.setTitle', { noteId: 'n1', title: 'B title' });
    await b.edit('note.move', { noteId: 'n1', x: 99, y: 99 });
    await b.edit('note.setBody', { noteId: 'n1', body: 'B body' });
    await a.sync(); // a takes the earlier seqs
    const space = await converge(world, 'same-field a-first');
    assert.equal(space.notes.n1.title, 'B title'); // b pushed later
    assert.deepEqual([space.notes.n1.x, space.notes.n1.y], [99, 99]);
    assert.equal(space.notes.n1.body, 'B body');
    assert.equal(space.notes.n1.color, 'leaf');
  });

  await check('push order flips the winner: seq arbitrates, not HLC/device', async () => {
    const world = await makeWorld(['a', 'b']);
    const { a, b } = world.actors;
    await seed(world, [{ noteId: 'n1', title: 'Seed' }]);
    // b's wall clock runs far ahead of a's, but b pushes first, so
    // a's lower-HLC edit holds the later seq and must win.
    await a.edit('note.setTitle', { noteId: 'n1', title: 'A title' });
    await b.edit('note.setTitle', { noteId: 'n1', title: 'B title' });
    await b.sync();
    const space = await converge(world, 'same-field b-first');
    assert.equal(space.notes.n1.title, 'A title');
  });

  await check('concurrent create of same noteId: first seq wins, no duplicate', async () => {
    const world = await makeWorld(['a', 'b']);
    const { a, b } = world.actors;
    await a.edit('note.create', { noteId: 'shared', title: 'From A', createdAt: 1000 });
    await b.edit('note.create', { noteId: 'shared', title: 'From B', createdAt: 1000 });
    await a.sync();
    const space = await converge(world, 'same-id create');
    assert.equal(space.notes.shared.title, 'From A');
    assert.equal(Object.keys(space.notes).length, 1);
  });

  await check('delete-vs-edit, delete sequenced first: edit drops on tombstone', async () => {
    const world = await makeWorld(['a', 'b']);
    const { a, b } = world.actors;
    await seed(world, [
      { noteId: 'root', title: 'Root' },
      { noteId: 'mid', title: 'Mid' },
      { noteId: 'leaf', title: 'Leaf' },
    ]);
    await a.edit('edge.add', { kind: 'branch', fromId: 'root', toId: 'mid' });
    await a.edit('edge.add', { kind: 'branch', fromId: 'mid', toId: 'leaf' });
    await converge(world, 'delete seed links');
    await a.edit('note.delete', { noteId: 'mid' });
    await b.edit('note.setTitle', { noteId: 'mid', title: 'Edited offline' });
    await b.edit('note.create', { noteId: 'new', title: 'New', createdAt: 1000 });
    await b.edit('edge.add', { kind: 'branch', fromId: 'mid', toId: 'new' });
    await a.sync(); // delete lands before b's edit/branch
    const space = await converge(world, 'delete-first');
    assert.equal(space.notes.mid, undefined);
    assert.ok(space.tombstones.mid);
    assert.ok(space.notes.new); // the create itself survives
    // leaf re-parented onto root by the delete; new has no parent
    // (its branch into the tombstone was rejected everywhere).
    assert.deepEqual(Model.parentsOf(space, 'leaf'), ['root']);
    assert.deepEqual(Model.parentsOf(space, 'new'), []);
  });

  await check('delete-vs-edit, edit sequenced first: delete still wins, children re-parent', async () => {
    const world = await makeWorld(['a', 'b']);
    const { a, b } = world.actors;
    await seed(world, [
      { noteId: 'root', title: 'Root' },
      { noteId: 'mid', title: 'Mid' },
      { noteId: 'leaf', title: 'Leaf' },
    ]);
    await a.edit('edge.add', { kind: 'branch', fromId: 'root', toId: 'mid' });
    await a.edit('edge.add', { kind: 'branch', fromId: 'mid', toId: 'leaf' });
    await converge(world, 'edit-first seed links');
    await a.edit('note.delete', { noteId: 'mid' });
    await b.edit('note.setTitle', { noteId: 'mid', title: 'Edited offline' });
    await b.edit('note.create', { noteId: 'new', title: 'New', createdAt: 1000 });
    await b.edit('edge.add', { kind: 'branch', fromId: 'mid', toId: 'new' });
    await b.sync(); // edit + branch land before the delete
    const space = await converge(world, 'edit-first');
    assert.equal(space.notes.mid, undefined);
    assert.ok(space.tombstones.mid);
    // Both children re-parent onto root: seq order decides which
    // structural outcome happens, replicas still agree exactly.
    assert.deepEqual(Model.parentsOf(space, 'leaf'), ['root']);
    assert.deepEqual(Model.parentsOf(space, 'new'), ['root']);
  });

  await check('cycle edge race: earlier seq survives, optimistic loser rebases away', async () => {
    for (const first of ['a', 'b']) {
      const world = await makeWorld(['a', 'b']);
      const { a, b } = world.actors;
      await seed(world, [
        { noteId: 'x', title: 'X' },
        { noteId: 'y', title: 'Y' },
        { noteId: 'z', title: 'Z' },
      ]);
      await a.edit('edge.add', { kind: 'branch', fromId: 'x', toId: 'y' });
      await converge(world, 'cycle seed');
      // Offline: a closes x->y->z, b tries z->x (would cycle once
      // a's edge lands) -- and the mirror race in the other order.
      await a.edit('edge.add', { kind: 'branch', fromId: 'y', toId: 'z' });
      await b.edit('edge.add', { kind: 'branch', fromId: 'z', toId: 'x' });
      await world.actors[first].sync();
      const space = await converge(world, 'cycle ' + first + '-first');
      const branches = Model.listLinks(space, 'branch')
        .map((l) => l.fromId + '->' + l.toId).sort();
      assert.equal(branches.length, 2, branches.join(','));
      assert.ok(branches.includes('x->y'));
      assert.ok(branches.includes(first === 'a' ? 'y->z' : 'z->x'));
    }
  });

  await check('duplicate push dedupes by opId; duplicate delivery is a no-op', async () => {
    const world = await makeWorld(['a', 'b']);
    const { a } = world.actors;
    await seed(world, [{ noteId: 'n1', title: 'Seed' }]);
    const op = a.op('note.setTitle', { noteId: 'n1', title: 'Once' });
    const first = await world.transport.appendOps(SPACE_ID, [op]);
    const again = await world.transport.appendOps(SPACE_ID, [op]);
    assert.equal(again.results[0].seq, first.results[0].seq);
    assert.equal(again.results[0].deduped, true);
    assert.equal(again.headSeq, first.headSeq);
    const space = await converge(world, 'duplicate push');
    assert.equal(space.notes.n1.title, 'Once');
    // Re-delivering the whole log to a caught-up replica changes
    // nothing (subscription + pull overlap).
    const before = canon(await a.space());
    const redelivered = await a.store.applyRemote(
      SPACE_ID, world.transport.ops(SPACE_ID));
    assert.ok(redelivered.results.every((r) => !r.applied));
    assert.equal(canon(await a.space()), before);
  });

  await check('out-of-order and gapped delivery: gap holds cursor, refill converges', async () => {
    const world = await makeWorld(['a', 'b', 'late']);
    const { a, b, late } = world.actors;
    await seed(world, [{ noteId: 'n1', title: 'Seed' }]);
    await a.edit('note.setTitle', { noteId: 'n1', title: 'A1' });
    await b.edit('note.setBody', { noteId: 'n1', body: 'B1' });
    await a.sync();
    await b.sync();
    await a.sync();
    const log = world.transport.ops(SPACE_ID);
    const head = world.transport.headSeq(SPACE_ID);
    // 'late' never synced past the seed. Deliver the tail first:
    // a seq gap must apply nothing past it and hold the cursor.
    const cursorBefore = await late.store.getCursor(SPACE_ID);
    const tail = log.filter((op) => op.seq > cursorBefore + 1);
    const gapped = await late.store.applyRemote(SPACE_ID, tail);
    assert.ok(gapped.gap, 'expected a gap report');
    assert.equal(gapped.gap.expectedSeq, cursorBefore + 1);
    assert.equal(await late.store.getCursor(SPACE_ID), cursorBefore);
    // Now the missing ops, shuffled and duplicated: applyRemote
    // sorts by seq and dedupes, landing exactly on the replicas.
    const missing = log.filter((op) => op.seq > cursorBefore);
    const shuffled = [...missing].reverse().concat(missing[0]);
    await late.store.applyRemote(SPACE_ID, shuffled);
    assert.equal(await late.store.getCursor(SPACE_ID), head);
    assert.equal(canon(await late.space()), canon(await a.space()));
    await converge(world, 'gap refill');
  });

  await check('three actors, mixed online/offline interleavings converge', async () => {
    const world = await makeWorld(['a', 'b', 'c']);
    const { a, b, c } = world.actors;
    await seed(world, [
      { noteId: 'root', title: 'Root' },
      { noteId: 'n1', title: 'One' },
      { noteId: 'n2', title: 'Two' },
    ]);
    await a.edit('edge.add', { kind: 'branch', fromId: 'root', toId: 'n1' });
    await a.sync(); // a online
    await b.edit('note.setTitle', { noteId: 'n1', title: 'B was here' }); // b offline
    await c.edit('note.create', { noteId: 'n3', title: 'Three', createdAt: 1000 });
    await c.edit('edge.add', { kind: 'opposition', fromId: 'n1', toId: 'n3' });
    await c.sync(); // c online, b still offline
    await a.edit('note.move', { noteId: 'n2', x: 5, y: 6 });
    await a.edit('space.rename', { name: 'Renamed by A' });
    await b.edit('note.setPinned', { noteId: 'n2', pinned: true });
    await b.edit('space.rename', { name: 'Renamed by B' });
    await a.sync();
    // b reconnects last: its rename takes the later seq and wins;
    // a's move and b's pin (disjoint fields) both survive.
    const space = await converge(world, 'three actors');
    assert.equal(space.name, 'Renamed by B');
    assert.equal(space.notes.n1.title, 'B was here');
    assert.deepEqual([space.notes.n2.x, space.notes.n2.y], [5, 6]);
    assert.equal(space.notes.n2.pinned, true);
    assert.equal(Model.listLinks(space, 'opposition').length, 1);
  });

  await check('long offline queue (>1 push batch) drains and converges', async () => {
    const world = await makeWorld(['a', 'b']);
    const { a, b } = world.actors;
    await seed(world, [{ noteId: 'n1', title: 'Seed' }]);
    for (let i = 0; i < 120; i += 1) {
      await b.edit('note.setTitle', { noteId: 'n1', title: 'B ' + i });
    }
    await a.edit('note.setBody', { noteId: 'n1', body: 'A body' });
    await a.sync();
    const space = await converge(world, 'long queue');
    assert.equal(space.notes.n1.title, 'B 119');
    assert.equal(space.notes.n1.body, 'A body');
  });

  console.log(`\n${checks} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
