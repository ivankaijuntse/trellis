'use strict';
/*
 * Garden snapshot + plant-a-copy import (board #722): round-trip
 * through snapshotFromSpace/plantCopy, id remapping, attribution,
 * caps, malformed snapshots refused whole, and the seed gardens.
 */
const assert = require('node:assert/strict');
const Model = require('../public/js/model.js');
const Gardens = require('../public/js/garden-import.js');
const Seeds = require('../public/js/garden-seeds.js');

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log('ok -', name);
}

function sampleSpace() {
  const space = Model.createSpace({
    id: 'space-source', name: 'Source garden', theme: 'dark',
    createdAt: 100, updatedAt: 200,
  });
  const notes = [
    ['root', 'Root note', 'the trunk', 'leaf', 0, 0, true],
    ['a', 'Alpha', 'first child', 'dew', -200, 220, false],
    ['b', 'Beta', 'second child', 'petal', 200, 220, false],
    ['c', 'Gamma', 'shared child', 'butter', 0, 440, false],
  ];
  for (const [id, title, body, color, x, y, pinned] of notes) {
    space.notes[id] = Model.createNote({
      id, title, body, color, x, y, pinned, createdAt: 100, updatedAt: 200,
    });
  }
  space.rootId = 'root';
  Model.addLink(space, 'branch', 'root', 'a', 'why alpha');
  Model.addLink(space, 'branch', 'root', 'b');
  Model.addLink(space, 'branch', 'a', 'c', 'alpha feeds gamma');
  Model.addLink(space, 'branch', 'b', 'c');
  Model.addLink(space, 'opposition', 'a', 'b', 'alpha versus beta');
  return space;
}

function sampleSnapshot() {
  const built = Gardens.snapshotFromSpace(sampleSpace(), {
    gardenId: 'garden-sample',
    description: 'A sample garden for tests',
    tags: ['sample', 'testing'],
    author: { id: 'user-1', displayName: 'Sample Gardener' },
    publishedAt: 123456,
  });
  assert.equal(built.ok, true, JSON.stringify(built.problems));
  return built.snapshot;
}

function counterIds() {
  let n = 0;
  return (prefix) => prefix + '-planted-' + (n += 1);
}

check('snapshotFromSpace copies live data, strips tombstones', () => {
  const space = sampleSpace();
  space.notes.dead = Model.createNote({ id: 'dead', title: 'gone' });
  Model.deleteNote(space, 'dead');
  const built = Gardens.snapshotFromSpace(space, {
    author: { displayName: 'Sample Gardener' },
  });
  assert.equal(built.ok, true);
  const snap = built.snapshot;
  assert.equal(snap.kind, 'trellis-garden');
  assert.match(snap.gardenId, /^garden-/);
  assert.equal(snap.title, 'Source garden');
  assert.equal(snap.notes.dead, undefined);
  assert.equal(snap.tombstones, undefined);
  assert.equal(Object.keys(snap.notes).length, 4);
  assert.match(snap.attribution, /Source garden/);
  assert.match(snap.attribution, /Sample Gardener/);
  // Mutating the snapshot must not reach back into the private space.
  snap.notes.root.title = 'changed';
  assert.equal(space.notes.root.title, 'Root note');
  assert.equal(Gardens.snapshotFromSpace(null, {}).ok, false);
  assert.equal(
    Gardens.snapshotFromSpace(sampleSpace(), { author: {} }).ok, false
  );
});

check('plantCopy round-trips structure, colours and tie notes', () => {
  const snap = sampleSnapshot();
  const before = JSON.stringify(snap);
  const planted = Gardens.plantCopy(snap, { now: 9999, idFactory: counterIds() });
  assert.equal(planted.ok, true, JSON.stringify(planted.problems));
  assert.equal(JSON.stringify(snap), before, 'snapshot not mutated');
  const space = planted.space;
  assert.deepEqual(Model.validateSpace(space), []);
  assert.equal(space.name, 'Source garden');
  assert.equal(space.theme, 'dark');
  assert.equal(space.createdAt, 9999);
  // 4 source notes + the attribution note.
  assert.equal(Object.keys(space.notes).length, 5);
  const byTitle = {};
  for (const note of Object.values(space.notes)) byTitle[note.title] = note;
  assert.equal(byTitle.Alpha.color, 'dew');
  assert.equal(byTitle.Alpha.body, 'first child');
  assert.equal(byTitle.Alpha.x, -200);
  assert.equal(byTitle['Root note'].pinned, true);
  assert.equal(byTitle.Alpha.createdAt, 9999);
  assert.equal(space.rootId, byTitle['Root note'].id);
  // Multi-parent structure and tie notes survive the remap.
  assert.deepEqual(
    Model.parentsOf(space, byTitle.Gamma.id).sort(),
    [byTitle.Alpha.id, byTitle.Beta.id].sort()
  );
  const tieNotes = Model.listLinks(space).map((l) => l.tieNote).sort();
  assert.deepEqual(tieNotes, [
    '', '', 'alpha feeds gamma', 'alpha versus beta', 'attribution', 'why alpha',
  ]);
  const opp = Model.listLinks(space, 'opposition');
  assert.equal(opp.length, 1);
  assert.equal(
    opp[0].id,
    Model.linkId('opposition', byTitle.Alpha.id, byTitle.Beta.id)
  );
});

check('every planted id is fresh and links point at remapped ids', () => {
  const snap = sampleSnapshot();
  const planted = Gardens.plantCopy(snap); // default id factory
  assert.equal(planted.ok, true);
  const space = planted.space;
  assert.notEqual(space.id, 'space-source');
  assert.notEqual(space.id, snap.gardenId);
  for (const oldId of Object.keys(snap.notes)) {
    assert.equal(space.notes[oldId], undefined, 'old note id reused: ' + oldId);
    assert.ok(space.notes[planted.noteIdMap[oldId]]);
  }
  for (const link of Model.listLinks(space)) {
    assert.ok(space.notes[link.fromId], 'link fromId remapped');
    assert.ok(space.notes[link.toId], 'link toId remapped');
    assert.equal(link.id, Model.linkId(link.kind, link.fromId, link.toId));
  }
  // Planting twice mints disjoint ids.
  const again = Gardens.plantCopy(snap);
  assert.notEqual(again.space.id, space.id);
  for (const id of Object.keys(again.space.notes)) {
    assert.equal(space.notes[id], undefined);
  }
});

check('attribution line is kept as a durable note', () => {
  const snap = sampleSnapshot();
  snap.attribution = 'Originally grown by Sample Gardener; plant freely.';
  const planted = Gardens.plantCopy(snap, { idFactory: counterIds() });
  assert.equal(planted.ok, true);
  assert.equal(
    planted.attribution,
    'Originally grown by Sample Gardener; plant freely.'
  );
  assert.equal(planted.space.attribution, planted.attribution);
  const note = planted.space.notes[planted.attributionNoteId];
  assert.equal(note.title, 'About this garden');
  assert.equal(note.body, planted.attribution);
  assert.deepEqual(Model.parentsOf(planted.space, note.id), [planted.space.rootId]);
  // Durable: storage normalize drops unknown space fields, but the
  // attribution note survives it.
  const normalized = Model.normalizeSpace(
    JSON.parse(JSON.stringify(planted.space))
  );
  assert.equal(normalized.notes[note.id].body, planted.attribution);
  // Missing attribution derives one from title + author.
  delete snap.attribution;
  const derived = Gardens.plantCopy(snap, { idFactory: counterIds() });
  assert.match(derived.attribution, /Source garden/);
  assert.match(derived.attribution, /Sample Gardener/);
});

check('malformed snapshots are refused whole, never partial', () => {
  const good = sampleSnapshot();
  const cases = [
    null,
    'a string',
    [],
    Object.assign({}, good, { v: 2 }),
    Object.assign({}, good, { kind: 'something-else' }),
    Object.assign({}, good, { title: '' }),
    Object.assign({}, good, { title: 42 }),
    Object.assign({}, good, { tags: 'sample' }),
    Object.assign({}, good, { author: { displayName: '' } }),
    Object.assign({}, good, { notes: [] }),
    Object.assign({}, good, { notes: {} }),
    Object.assign({}, good, { rootId: 'ghost' }),
    Object.assign({}, good, { theme: 'sepia' }),
  ];
  const badNote = JSON.parse(JSON.stringify(good));
  badNote.notes.a.body = { not: 'text' };
  cases.push(badNote);
  const badColor = JSON.parse(JSON.stringify(good));
  badColor.notes.a.color = 'mauve';
  cases.push(badColor);
  const idMismatch = JSON.parse(JSON.stringify(good));
  idMismatch.notes.a.id = 'other';
  cases.push(idMismatch);
  const dangling = JSON.parse(JSON.stringify(good));
  dangling.links['branch:root:ghost'] = {
    id: 'branch:root:ghost', kind: 'branch',
    fromId: 'root', toId: 'ghost', tieNote: '',
  };
  cases.push(dangling);
  const cyclic = JSON.parse(JSON.stringify(good));
  cyclic.links['branch:c:root'] = {
    id: 'branch:c:root', kind: 'branch', fromId: 'c', toId: 'root', tieNote: '',
  };
  cases.push(cyclic);
  const selfLink = JSON.parse(JSON.stringify(good));
  selfLink.links['branch:a:a'] = {
    id: 'branch:a:a', kind: 'branch', fromId: 'a', toId: 'a', tieNote: '',
  };
  cases.push(selfLink);
  const reversedOpp = JSON.parse(JSON.stringify(good));
  delete reversedOpp.links['opposition:a:b'];
  reversedOpp.links['opposition:b:a'] = {
    id: 'opposition:b:a', kind: 'opposition', fromId: 'b', toId: 'a', tieNote: '',
  };
  cases.push(reversedOpp);

  for (const bad of cases) {
    const result = Gardens.plantCopy(bad);
    assert.equal(result.ok, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(result.space, undefined, 'no partial space');
    assert.ok(result.problems.length > 0);
  }
  assert.deepEqual(Gardens.validateSnapshot(good), []);
});

check('size caps refuse oversized gardens', () => {
  const limits = Gardens.LIMITS;
  const base = sampleSnapshot();

  const manyNotes = JSON.parse(JSON.stringify(base));
  for (let i = 0; i <= limits.maxNotes; i += 1) {
    const id = 'extra-' + i;
    manyNotes.notes[id] = {
      id, title: 'x', body: '', x: 0, y: 0, color: null,
      pinned: false, collapsed: false, createdAt: 0, updatedAt: 0,
    };
  }
  assert.equal(Gardens.plantCopy(manyNotes).ok, false);

  const bigBody = JSON.parse(JSON.stringify(base));
  bigBody.notes.a.body = 'x'.repeat(limits.maxBodyChars + 1);
  assert.equal(Gardens.plantCopy(bigBody).ok, false);

  const bigTitle = JSON.parse(JSON.stringify(base));
  bigTitle.notes.a.title = 'x'.repeat(limits.maxTitleChars + 1);
  assert.equal(Gardens.plantCopy(bigTitle).ok, false);

  const manyTags = JSON.parse(JSON.stringify(base));
  manyTags.tags = Array.from({ length: limits.maxTags + 1 }, (_, i) => 't' + i);
  assert.equal(Gardens.plantCopy(manyTags).ok, false);

  // Each body is legal alone; together they bust the total-text cap.
  const heavy = JSON.parse(JSON.stringify(base));
  for (const id of ['root', 'a', 'b', 'c']) {
    heavy.notes[id].body = 'x'.repeat(limits.maxBodyChars);
  }
  heavy.notes.extra = {
    id: 'extra', title: 'x', body: 'x'.repeat(limits.maxBodyChars),
    x: 0, y: 0, color: null, pinned: false, collapsed: false,
    createdAt: 0, updatedAt: 0,
  };
  heavy.notes.extra2 = Object.assign({}, heavy.notes.extra, { id: 'extra2' });
  assert.ok(
    Gardens.validateSnapshot(heavy).some((p) => /text exceeds/.test(p)),
    Gardens.validateSnapshot(heavy).join('; ')
  );

  // Links cap: a dense opposition web over 64 notes.
  const dense = JSON.parse(JSON.stringify(base));
  dense.notes = {};
  dense.links = {};
  dense.rootId = 'n0';
  for (let i = 0; i < 64; i += 1) {
    dense.notes['n' + i] = {
      id: 'n' + i, title: 'n' + i, body: '', x: i, y: 0, color: null,
      pinned: false, collapsed: false, createdAt: 0, updatedAt: 0,
    };
  }
  for (let i = 0; i < 64; i += 1) {
    for (let j = i + 1; j < 64; j += 1) {
      const id = Model.linkId('opposition', 'n' + i, 'n' + j);
      const link = Model.makeLink('opposition', 'n' + i, 'n' + j, '');
      dense.links[id] = link;
    }
  }
  assert.ok(Object.keys(dense.links).length > limits.maxLinks);
  assert.equal(Gardens.plantCopy(dense).ok, false);
});

check('id factory collisions refuse the plant', () => {
  const snap = sampleSnapshot();
  const sourceId = Gardens.plantCopy(snap, { idFactory: () => 'root' });
  assert.equal(sourceId.ok, false);
  assert.equal(sourceId.reason, 'id-collision');
  let first = true;
  const duplicate = Gardens.plantCopy(snap, {
    idFactory: (prefix) => {
      if (first) { first = false; return 'space-fresh'; }
      return 'note-same';
    },
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'id-collision');
});

check('prototype-colliding note ids plant safely', () => {
  const snap = JSON.parse(JSON.stringify(sampleSnapshot()));
  snap.notes = JSON.parse(
    '{"__proto__":{"id":"__proto__","title":"Proto","body":"b","x":0,"y":0,' +
    '"color":"leaf","pinned":true,"collapsed":false,"createdAt":0,' +
    '"updatedAt":0},"toString":{"id":"toString","title":"Stringy",' +
    '"body":"b","x":0,"y":220,"color":null,"pinned":false,' +
    '"collapsed":false,"createdAt":0,"updatedAt":0}}'
  );
  snap.links = {
    'branch:__proto__:toString': {
      id: 'branch:__proto__:toString', kind: 'branch',
      fromId: '__proto__', toId: 'toString', tieNote: 'proto tie',
    },
  };
  snap.rootId = '__proto__';
  const planted = Gardens.plantCopy(snap, { idFactory: counterIds() });
  assert.equal(planted.ok, true, JSON.stringify(planted.problems));
  assert.deepEqual(Model.validateSpace(planted.space), []);
  assert.equal({}.polluted, undefined);
  const titles = Object.values(planted.space.notes).map((n) => n.title).sort();
  assert.deepEqual(titles, ['About this garden', 'Proto', 'Stringy']);
});

check('seed gardens are valid, varied and plantable', () => {
  assert.equal(Seeds.SEED_GARDENS.length, 3);
  const gardenIds = new Set();
  const titles = new Set();
  for (const seed of Seeds.SEED_GARDENS) {
    assert.deepEqual(Gardens.validateSnapshot(seed), [], seed.gardenId);
    assert.ok(!gardenIds.has(seed.gardenId), 'unique gardenId');
    gardenIds.add(seed.gardenId);
    titles.add(seed.title);
    assert.ok(seed.description.length > 40);
    assert.ok(seed.tags.length >= 3);
    assert.ok(Object.keys(seed.notes).length >= 8, seed.gardenId);
    assert.ok(
      Model.listLinks({ links: seed.links }, 'opposition').length >= 1,
      seed.gardenId + ' shows an opposition link'
    );
    const planted = Gardens.plantCopy(seed, { idFactory: counterIds() });
    assert.equal(planted.ok, true, seed.gardenId);
    assert.deepEqual(Model.validateSpace(planted.space), []);
    assert.match(planted.attribution, /seed collection/);
    // Searchable: title, tags and body words are all in the haystack.
    const haystack = Gardens.snapshotSearchText(seed);
    assert.ok(haystack.includes(seed.title.toLowerCase()));
    for (const tag of seed.tags) assert.ok(haystack.includes(tag));
  }
  assert.equal(titles.size, 3);
  const allText = Seeds.SEED_GARDENS
    .map((seed) => Gardens.snapshotSearchText(seed))
    .join('\n');
  for (const keyword of ['canopy', 'constellation', 'sourdough']) {
    assert.ok(allText.includes(keyword), 'seed keyword: ' + keyword);
  }
});

check('re-publishing a planted copy keeps the attribution chain', () => {
  const seed = Seeds.SEED_GARDENS[0];
  const planted = Gardens.plantCopy(seed, { idFactory: counterIds() });
  assert.equal(planted.ok, true);
  const republished = Gardens.snapshotFromSpace(planted.space, {
    gardenId: 'garden-republished',
    author: { displayName: 'Second Gardener' },
  });
  assert.equal(republished.ok, true);
  const bodies = Object.values(republished.snapshot.notes)
    .map((note) => note.body);
  assert.ok(bodies.some((body) => /seed collection/.test(body)));
});

check('derived attribution stays within cap for long valid titles (board #735)', () => {
  const space = sampleSpace();
  space.name = 'x'.repeat(500);
  const built = Gardens.snapshotFromSpace(space, {
    author: { displayName: 'Alice' },
  });
  assert.equal(built.ok, true, JSON.stringify(built.problems));
  assert.ok(built.snapshot.attribution.length <= Gardens.LIMITS.maxAttributionChars);
  assert.match(built.snapshot.attribution, /Alice/);
  assert.deepEqual(Gardens.validateSnapshot(built.snapshot), []);
  // Even max title + max author derives a valid line.
  const line = Gardens.attributionLine({
    title: 'y'.repeat(Gardens.LIMITS.maxTitleChars),
    author: { displayName: 'z'.repeat(Gardens.LIMITS.maxAuthorChars) },
  });
  assert.ok(line.length <= Gardens.LIMITS.maxAttributionChars, line.length);
});

check('non-string rootId is refused whole, never throws (board #735)', () => {
  const snap = sampleSnapshot();
  for (const rootId of [{ toString: 'bad' }, 42, true, ['root']]) {
    const bad = Object.assign({}, snap, { rootId });
    let problems;
    assert.doesNotThrow(() => { problems = Gardens.validateSnapshot(bad); });
    assert.ok(problems.some((p) => /rootId/.test(p)), JSON.stringify(problems));
    const result = Gardens.plantCopy(bad);
    assert.equal(result.ok, false);
    assert.equal(result.space, undefined, 'no partial space');
  }
});

check('legacy colon link ids still plant, duplicates refused (board #774)', () => {
  const snap = sampleSnapshot();
  const legacyLinks = {};
  for (const link of Object.values(snap.links)) {
    const id = Model.legacyLinkId(link.kind, link.fromId, link.toId);
    legacyLinks[id] = Object.assign({}, link, { id });
  }
  const legacy = Object.assign({}, snap, { links: legacyLinks });
  assert.deepEqual(Gardens.validateSnapshot(legacy), []);
  const planted = Gardens.plantCopy(legacy, { idFactory: counterIds() });
  assert.equal(planted.ok, true, JSON.stringify(planted.problems));
  assert.deepEqual(Model.validateSpace(planted.space), []);
  // The same edge named in both forms is a duplicate, not two links.
  const both = sampleSnapshot();
  const first = Object.values(both.links)[0];
  const legacyId = Model.legacyLinkId(first.kind, first.fromId, first.toId);
  both.links[legacyId] = Object.assign({}, first, { id: legacyId });
  assert.ok(
    Gardens.validateSnapshot(both).some((p) => /duplicate/.test(p)),
    JSON.stringify(Gardens.validateSnapshot(both)));
});

console.log(`garden-import.test.cjs: ${checks} checks passed`);
