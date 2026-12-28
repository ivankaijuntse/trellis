'use strict';
const assert = require('node:assert/strict');
const Model = require('../public/js/model.js');

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log('ok -', name);
}

function spaceWithNotes(ids) {
  const space = Model.createSpace({ id: 'space-1', name: 'Test' });
  for (const id of ids) {
    space.notes[id] = Model.createNote({ id, title: id });
  }
  return space;
}

check('createSpace/createNote defaults are contract-shaped', () => {
  const space = Model.createSpace({ name: 'Garden' });
  assert.equal(space.v, 1);
  assert.match(space.id, /^space-/);
  assert.deepEqual(space.notes, {});
  assert.deepEqual(space.links, {});
  assert.deepEqual(space.tombstones, {});
  const note = Model.createNote({ title: 'Hi', color: 'bogus', x: NaN });
  assert.match(note.id, /^note-/);
  assert.equal(note.color, null);
  assert.equal(note.x, 0);
  assert.equal(note.pinned, false);
  assert.deepEqual(Model.validateSpace(space), []);
});

check('branch links are directed, multi-parent allowed, cycles refused', () => {
  const space = spaceWithNotes(['a', 'b', 'c', 'd']);
  assert.equal(Model.addLink(space, 'branch', 'a', 'c').ok, true);
  assert.equal(Model.addLink(space, 'branch', 'b', 'c').ok, true); // 2 parents
  assert.deepEqual(Model.parentsOf(space, 'c'), ['a', 'b']);
  assert.equal(Model.addLink(space, 'branch', 'c', 'd').ok, true);
  const cycle = Model.addLink(space, 'branch', 'd', 'a');
  assert.equal(cycle.ok, false);
  assert.equal(cycle.reason, 'cycle');
  assert.equal(Model.addLink(space, 'branch', 'a', 'a').reason, 'self');
  assert.equal(Model.addLink(space, 'branch', 'a', 'nope').reason, 'missing-note');
  assert.equal(Model.addLink(space, 'bogus', 'a', 'b').reason, 'bad-kind');
});

check('opposition is undirected and coexists with a branch', () => {
  const space = spaceWithNotes(['a', 'b']);
  assert.equal(Model.addLink(space, 'branch', 'a', 'b').ok, true);
  const opp = Model.addLink(space, 'opposition', 'b', 'a', 'versus');
  assert.equal(opp.ok, true);
  assert.equal(opp.link.id, '["opposition","a","b"]');
  assert.equal(opp.link.fromId, 'a');
  // Same pair from the other side is the same link, tieNote updates.
  const again = Model.addLink(space, 'opposition', 'a', 'b', 'still versus');
  assert.equal(again.existed, true);
  assert.equal(again.link.tieNote, 'still versus');
  assert.equal(Model.listLinks(space).length, 2);
  assert.equal(Model.removeLink(space, 'opposition', 'b', 'a'), true);
  assert.equal(Model.listLinks(space).length, 1);
});

check('deleteNote tombstones and re-parents children onto all parents', () => {
  const space = spaceWithNotes(['p1', 'p2', 'mid', 'kid']);
  Model.addLink(space, 'branch', 'p1', 'mid');
  Model.addLink(space, 'branch', 'p2', 'mid');
  Model.addLink(space, 'branch', 'mid', 'kid');
  Model.addLink(space, 'opposition', 'mid', 'kid');
  space.rootId = 'mid';
  assert.equal(Model.deleteNote(space, 'mid', { opId: 'op-1' }), true);
  assert.equal(space.notes.mid, undefined);
  assert.equal(space.tombstones.mid.opId, 'op-1');
  assert.equal(space.rootId, null);
  assert.deepEqual(Model.parentsOf(space, 'kid'), ['p1', 'p2']);
  assert.equal(Model.listLinks(space, 'opposition').length, 0);
  // Idempotent, and tombstoned notes cannot be re-linked.
  assert.equal(Model.deleteNote(space, 'mid'), false);
  assert.equal(Model.addLink(space, 'branch', 'p1', 'mid').reason, 'tombstoned');
  assert.deepEqual(Model.validateSpace(space), []);
});

check('normalizeSpace drops dangling/self/duplicate/tombstoned data', () => {
  const raw = {
    v: 1, id: 'space-x', name: 'Messy', rootId: 'ghost',
    notes: {
      a: { id: 'a', title: 'A' },
      b: { id: 'b', title: 'B' },
      dead: { id: 'dead', title: 'Dead' },
      junk: 'not a note',
    },
    links: {
      'branch:a:b': { id: 'branch:a:b', kind: 'branch', fromId: 'a', toId: 'b' },
      'branch:b:a': { id: 'branch:b:a', kind: 'branch', fromId: 'b', toId: 'a' },
      'branch:a:a': { id: 'branch:a:a', kind: 'branch', fromId: 'a', toId: 'a' },
      'branch:a:ghost': { id: 'branch:a:ghost', kind: 'branch', fromId: 'a', toId: 'ghost' },
      'branch:a:dead': { id: 'branch:a:dead', kind: 'branch', fromId: 'a', toId: 'dead' },
    },
    tombstones: { dead: { deletedAt: 5, opId: null } },
  };
  const space = Model.normalizeSpace(raw);
  assert.deepEqual(Object.keys(space.notes).sort(), ['a', 'b']);
  // Legacy colon keys migrate to JSON-tuple ids; cycle loser dropped.
  assert.deepEqual(Object.keys(space.links), ['["branch","a","b"]']);
  assert.equal(space.rootId, null);
  assert.deepEqual(Model.validateSpace(space), []);
  assert.deepEqual(Model.normalizeSpace(null).notes, {});
});

check('deep chains do not overflow (iterative traversal)', () => {
  const depth = 5000;
  const space = Model.createSpace({ id: 'deep' });
  for (let i = 0; i < depth; i += 1) {
    space.notes['n' + i] = Model.createNote({ id: 'n' + i });
    if (i > 0) Model.addLink(space, 'branch', 'n' + (i - 1), 'n' + i);
  }
  assert.equal(Model.reaches(space, 'n0', 'n' + (depth - 1)), true);
  assert.equal(Model.wouldCycle(space, 'n' + (depth - 1), 'n0'), true);
});

check('deleteNote re-parenting preserves a pre-existing link tieNote', () => {
  const space = spaceWithNotes(['p', 'mid', 'kid']);
  Model.addLink(space, 'branch', 'p', 'kid', 'KEEP-ME');
  Model.addLink(space, 'branch', 'p', 'mid');
  Model.addLink(space, 'branch', 'mid', 'kid');
  Model.deleteNote(space, 'mid');
  assert.deepEqual(Model.parentsOf(space, 'kid'), ['p']);
  assert.equal(space.links[Model.linkId('branch', 'p', 'kid')].tieNote, 'KEEP-ME');
});

check('prototype-colliding ids are ordinary ids', () => {
  const space = Model.createSpace({ id: 'space-proto' });
  for (const id of ['toString', '__proto__', 'constructor']) {
    Model.setOwn(space.notes, id, Model.createNote({ id, title: id }));
  }
  assert.equal(Model.addLink(space, 'branch', 'toString', '__proto__').ok, true);
  assert.equal(Model.deleteNote(space, '__proto__'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(space.tombstones, '__proto__'), true);
  assert.equal(Model.addLink(space, 'branch', 'constructor', '__proto__').reason, 'tombstoned');
  assert.deepEqual(Model.validateSpace(space), []);
  const roundTripped = Model.normalizeSpace(JSON.parse(JSON.stringify(space)));
  assert.deepEqual(Object.keys(roundTripped.notes).sort(), ['constructor', 'toString']);
  assert.deepEqual(Model.validateSpace(roundTripped), []);
});

check('colon note ids do not collide in link ids (board #774)', () => {
  // a:b->c and a->b:c both colon-joined to 'branch:a:b:c'.
  const space = spaceWithNotes(['a:b', 'c', 'a', 'b:c']);
  assert.equal(Model.addLink(space, 'branch', 'a:b', 'c').ok, true);
  assert.equal(Model.addLink(space, 'branch', 'a', 'b:c').ok, true);
  assert.equal(Model.listLinks(space).length, 2);
  assert.notEqual(
    Model.linkId('branch', 'a:b', 'c'), Model.linkId('branch', 'a', 'b:c'));
  assert.deepEqual(Model.validateSpace(space), []);
  // A stored space in the legacy colon form migrates on normalize.
  const legacy = JSON.parse(JSON.stringify(space));
  legacy.links = {
    'branch:a:b:c': {
      id: 'branch:a:b:c', kind: 'branch', fromId: 'a:b', toId: 'c', tieNote: '',
    },
  };
  const migrated = Model.normalizeSpace(legacy);
  assert.deepEqual(
    Object.keys(migrated.links), [Model.linkId('branch', 'a:b', 'c')]);
  assert.deepEqual(Model.validateSpace(migrated), []);
});

console.log(`model.test.cjs: ${checks} checks passed`);
