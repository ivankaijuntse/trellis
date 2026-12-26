'use strict';
const assert = require('node:assert/strict');
const Model = require('../public/js/model.js');
const Oplog = require('../public/js/oplog.js');

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log('ok -', name);
}

function setup() {
  const space = Model.createSpace({ id: 'space-1', name: 'Test' });
  const clock = Oplog.createClock('device-a', () => 1000);
  const op = (type, payload) =>
    Oplog.createOp({ spaceId: space.id, deviceId: 'device-a', clock, type, payload });
  return { space, clock, op };
}

check('HLC ticks monotonically even when wall clock stalls/regresses', () => {
  let now = 5000;
  const clock = Oplog.createClock('dev', () => now);
  const a = clock.tick();
  const b = clock.tick();
  now = 4000; // wall goes backwards
  const c = clock.tick();
  assert.ok(Oplog.compareHlc(a, b) < 0);
  assert.ok(Oplog.compareHlc(b, c) < 0);
  assert.equal(c.wall, 5000);
  now = 6000;
  const d = clock.tick();
  assert.deepEqual([d.wall, d.counter], [6000, 0]);
});

check('HLC receive sorts later local ticks after remote', () => {
  const clock = Oplog.createClock('dev-a', () => 1000);
  const remote = { wall: 9000, counter: 3, deviceId: 'dev-b' };
  const merged = clock.receive(remote);
  assert.ok(Oplog.compareHlc(remote, merged) < 0);
  const next = clock.tick();
  assert.ok(Oplog.compareHlc(merged, next) < 0);
});

check('HLC string form round-trips and sorts', () => {
  const a = { wall: 123, counter: 2, deviceId: 'dev-a' };
  const b = { wall: 123, counter: 10, deviceId: 'dev-a' };
  assert.deepEqual(Oplog.parseHlc(Oplog.formatHlc(a)), a);
  assert.ok(Oplog.formatHlc(a) < Oplog.formatHlc(b));
  assert.equal(Oplog.parseHlc('nonsense'), null);
});

check('createOp stamps envelope; unknown type throws', () => {
  const { op } = setup();
  const created = op('note.create', { noteId: 'n1', title: 'One' });
  assert.equal(created.v, 1);
  assert.match(created.opId, /^op-/);
  assert.equal(created.spaceId, 'space-1');
  assert.equal(created.hlc.deviceId, 'device-a');
  assert.deepEqual(Oplog.validateOp(created), []);
  assert.throws(() => op('note.explode', {}), /unknown op type/);
});

check('validateOp rejects bad version/type/payload/seq', () => {
  const { op } = setup();
  const good = op('note.setTitle', { noteId: 'n1', title: 'x' });
  assert.ok(Oplog.validateOp({ ...good, v: 2 }).length > 0);
  assert.ok(Oplog.validateOp({ ...good, type: 'nope' }).length > 0);
  assert.ok(Oplog.validateOp({ ...good, payload: {} }).length > 0);
  assert.ok(Oplog.validateOp({ ...good, seq: -1 }).length > 0);
  assert.ok(Oplog.validateOp(op('note.move', { noteId: 'n1', x: NaN, y: 1 })).length > 0);
  assert.ok(Oplog.validateOp(op('edge.add', { kind: 'sideways', fromId: 'a', toId: 'b' })).length > 0);
});

check('every op type applies; replaying the log is idempotent', () => {
  const { space, op } = setup();
  const ops = [
    op('note.create', { noteId: 'a', title: 'Alpha', x: 1, y: 2 }),
    op('note.create', { noteId: 'b', title: 'Beta' }),
    op('note.setTitle', { noteId: 'a', title: 'Alpha 2' }),
    op('note.setBody', { noteId: 'a', body: 'body text' }),
    op('note.move', { noteId: 'a', x: 10, y: 20 }),
    op('note.setColor', { noteId: 'a', color: 'petal' }),
    op('note.setPinned', { noteId: 'a', pinned: true }),
    op('note.setCollapsed', { noteId: 'b', collapsed: true }),
    op('edge.add', { kind: 'branch', fromId: 'a', toId: 'b', tieNote: 'grows' }),
    op('edge.add', { kind: 'opposition', fromId: 'a', toId: 'b' }),
    op('space.rename', { name: 'Renamed' }),
    op('space.setRoot', { rootId: 'a' }),
    op('space.setTheme', { theme: 'dark' }),
    op('space.setAutoTidy', { autoTidy: true }),
  ];
  const results = Oplog.applyOps(space, ops);
  assert.ok(results.every((r) => r.applied));
  assert.equal(space.notes.a.title, 'Alpha 2');
  assert.equal(space.notes.a.color, 'petal');
  assert.equal(space.notes.a.pinned, true);
  assert.equal(space.name, 'Renamed');
  assert.equal(space.rootId, 'a');
  assert.equal(space.theme, 'dark');
  assert.equal(space.autoTidy, true);
  assert.equal(Model.listLinks(space).length, 2);

  const snapshot = JSON.stringify(space);
  Oplog.applyOps(space, ops); // full replay
  assert.equal(JSON.stringify(space), snapshot);

  const removed = op('edge.remove', { kind: 'opposition', fromId: 'b', toId: 'a' });
  assert.equal(Oplog.applyOp(space, removed).applied, true);
  assert.equal(Oplog.applyOp(space, removed).applied, true); // no-op, still fine
  assert.equal(Model.listLinks(space).length, 1);
  assert.deepEqual(Model.validateSpace(space), []);
});

check('conflict rules: tombstone drops edits, cycle add rejected, LWW by order', () => {
  const { space, op } = setup();
  Oplog.applyOps(space, [
    op('note.create', { noteId: 'a' }),
    op('note.create', { noteId: 'b' }),
    op('edge.add', { kind: 'branch', fromId: 'a', toId: 'b' }),
  ]);
  const cycle = Oplog.applyOp(space, op('edge.add', { kind: 'branch', fromId: 'b', toId: 'a' }));
  assert.deepEqual([cycle.applied, cycle.reason], [false, 'cycle']);

  // Later op in seq order wins the field.
  Oplog.applyOp(space, op('note.setTitle', { noteId: 'a', title: 'first' }));
  Oplog.applyOp(space, op('note.setTitle', { noteId: 'a', title: 'second' }));
  assert.equal(space.notes.a.title, 'second');

  Oplog.applyOp(space, op('note.delete', { noteId: 'b' }));
  const edit = Oplog.applyOp(space, op('note.setTitle', { noteId: 'b', title: 'zombie' }));
  assert.deepEqual([edit.applied, edit.reason], [false, 'tombstoned']);
  const recreate = Oplog.applyOp(space, op('note.create', { noteId: 'b' }));
  assert.deepEqual([recreate.applied, recreate.reason], [false, 'tombstoned']);
  const missing = Oplog.applyOp(space, op('note.setTitle', { noteId: 'ghost', title: 'x' }));
  assert.deepEqual([missing.applied, missing.reason], [false, 'missing-note']);
});

check('wrong-space and invalid ops never mutate', () => {
  const { space, op } = setup();
  const foreign = { ...op('note.create', { noteId: 'x' }), spaceId: 'other' };
  assert.equal(Oplog.applyOp(space, foreign).reason, 'wrong-space');
  assert.equal(Oplog.applyOp(space, { nope: true }).reason, 'invalid');
  assert.deepEqual(space.notes, {});
});

check('two devices applying the same seq order converge', () => {
  const clockA = Oplog.createClock('device-a', () => 1000);
  const clockB = Oplog.createClock('device-b', () => 1000);
  const mk = (clock, deviceId) => (type, payload) =>
    Oplog.createOp({ spaceId: 'space-1', deviceId, clock, type, payload });
  const a = mk(clockA, 'device-a');
  const b = mk(clockB, 'device-b');
  // Both edit offline; server seq order is the array order here.
  const log = [
    a('note.create', { noteId: 'n1', title: 'from A' }),
    b('note.create', { noteId: 'n2', title: 'from B' }),
    a('note.setTitle', { noteId: 'n1', title: 'A edit' }),
    b('note.setTitle', { noteId: 'n1', title: 'B edit' }),
    b('edge.add', { kind: 'branch', fromId: 'n1', toId: 'n2' }),
    a('edge.add', { kind: 'branch', fromId: 'n2', toId: 'n1' }), // cycle, rejected everywhere
  ].map((op, i) => ({ ...op, seq: i + 1 }));
  const spaceA = Model.createSpace({ id: 'space-1', createdAt: 1000 });
  const spaceB = Model.createSpace({ id: 'space-1', createdAt: 1000 });
  Oplog.applyOps(spaceA, log);
  Oplog.applyOps(spaceB, log.slice().reverse().sort((x, y) => x.seq - y.seq));
  assert.equal(JSON.stringify(spaceA), JSON.stringify(spaceB));
  assert.equal(spaceA.notes.n1.title, 'B edit');
  assert.equal(Model.listLinks(spaceA).length, 1);
});

check('note.create without createdAt derives it from op.hlc.wall deterministically', () => {
  const { op } = setup(); // clock wall is fixed at 1000
  const create = op('note.create', { noteId: 'n1', title: 'One' });
  const realNow = Date.now;
  try {
    // Same op applied at two different wall times (two devices, or
    // originator vs its echo) must yield identical timestamps.
    Date.now = () => 111111;
    const spaceA = Model.createSpace({ id: 'space-1', createdAt: 1000 });
    assert.equal(Oplog.applyOp(spaceA, create).applied, true);
    Date.now = () => 999999;
    const spaceB = Model.createSpace({ id: 'space-1', createdAt: 1000 });
    assert.equal(Oplog.applyOp(spaceB, create).applied, true);
    assert.equal(spaceA.notes.n1.createdAt, create.hlc.wall);
    assert.equal(spaceA.notes.n1.updatedAt, create.hlc.wall);
    assert.equal(spaceB.notes.n1.createdAt, spaceA.notes.n1.createdAt);
    assert.equal(spaceB.notes.n1.updatedAt, spaceA.notes.n1.updatedAt);
  } finally {
    Date.now = realNow;
  }
  // An explicit payload createdAt is still honoured as-is.
  const explicit = op('note.create', { noteId: 'n2', createdAt: 4242 });
  const spaceC = Model.createSpace({ id: 'space-1', createdAt: 1000 });
  assert.equal(Oplog.applyOp(spaceC, explicit).applied, true);
  assert.deepEqual(
    [spaceC.notes.n2.createdAt, spaceC.notes.n2.updatedAt], [4242, 4242]);
});

check('prototype-colliding note ids apply, edit and tombstone normally', () => {
  const { space, op } = setup();
  for (const noteId of ['toString', '__proto__']) {
    assert.equal(Oplog.applyOp(space, op('note.create', { noteId, title: noteId })).applied, true);
    assert.equal(Oplog.applyOp(space, op('note.setTitle', { noteId, title: 'edited' })).applied, true);
    assert.equal(space.notes[noteId].title, 'edited');
  }
  assert.equal(Oplog.applyOp(space, op('note.delete', { noteId: '__proto__' })).applied, true);
  assert.equal(
    Oplog.applyOp(space, op('note.create', { noteId: '__proto__' })).reason, 'tombstoned');
  assert.deepEqual(Model.validateSpace(space), []);
});

console.log(`oplog.test.cjs: ${checks} checks passed`);
