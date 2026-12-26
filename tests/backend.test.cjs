'use strict';
/*
 * Lane G backend core tests (board #628). Exercises the pure rules
 * in amplify/functions/shared/ops-core.mjs — the same code the
 * appendOps/opsSince handlers run — without AWS. Handler/DynamoDB
 * wiring is verified at owner sandbox deploy (amplify/README.md).
 */
const assert = require('node:assert');

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log('ok -', name);
}

let counter = 0;
function op(type, payload, extra) {
  counter += 1;
  return Object.assign(
    {
      v: 1,
      opId: 'op-' + counter,
      spaceId: 'space-1',
      deviceId: 'device-a',
      actorId: null,
      hlc: { wall: 1000 + counter, counter: 0, deviceId: 'device-a' },
      type: type || 'note.create',
      payload: payload || { noteId: 'note-' + counter, title: 't' },
      clientTs: 1000 + counter,
    },
    extra
  );
}

async function main() {
  const core = await import('../amplify/functions/shared/ops-core.mjs');

  check('batch caps: count, bytes, empty', () => {
    const fifty = Array.from({ length: 50 }, () => op());
    assert.strictEqual(core.validateBatch('space-1', fifty).length, 50);
    assert.throws(
      () => core.validateBatch('space-1', [...fifty, op()]),
      /at most 50/
    );
    const huge = op('note.setBody', { noteId: 'note-1', body: 'x'.repeat(300 * 1024) });
    assert.throws(() => core.validateBatch('space-1', [huge]), /262144 bytes/);
    assert.throws(() => core.validateBatch('space-1', []), /non-empty/);
    assert.throws(() => core.validateBatch('', [op()]), /spaceId/);
  });

  check('op shape validation rejects forged/foreign/malformed ops', () => {
    assert.throws(() => core.validateBatch('space-1', [op('note.explode')]), /unknown op type/);
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', {}, { spaceId: 'space-2' })]),
      /must match/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', {}, { seq: 7 })]),
      /server-assigned/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', {}, { v: 2 })]),
      /op\.v must be 1/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', {}, { payload: null })]),
      /payload/
    );
    for (const type of core.OP_TYPES) {
      core.validateBatch('space-1', [op(type, { noteId: 'note-1' })]);
    }
  });

  check('planAppend assigns monotonic seq from head', () => {
    const ops = [op(), op(), op()];
    const plan = core.planAppend({ existingByOpId: {}, headSeq: 41, ops });
    assert.deepStrictEqual(plan.results.map((r) => r.seq), [42, 43, 44]);
    assert.strictEqual(plan.headSeq, 44);
    assert.deepStrictEqual(plan.newOps.map((o) => o.seq), [42, 43, 44]);
    // Submitted ops are not mutated with seq.
    assert.strictEqual(ops[0].seq, undefined);
  });

  check('planAppend dedupes existing and in-batch opIds', () => {
    const a = op();
    const b = op();
    const plan = core.planAppend({
      existingByOpId: { [a.opId]: 9 },
      headSeq: 12,
      ops: [a, b, Object.assign({}, b)],
    });
    assert.deepStrictEqual(plan.results, [
      { opId: a.opId, seq: 9, deduped: true },
      { opId: b.opId, seq: 13 },
      { opId: b.opId, seq: 13, deduped: true },
    ]);
    assert.strictEqual(plan.newOps.length, 1);
    assert.strictEqual(plan.headSeq, 13);

    const allDupes = core.planAppend({
      existingByOpId: { [a.opId]: 9 },
      headSeq: 12,
      ops: [a],
    });
    assert.strictEqual(allDupes.newOps.length, 0);
    assert.strictEqual(allDupes.headSeq, 12);
  });

  check('role checks: owner/editor append, viewer read-only, guest none', () => {
    const space = { id: 'space-1', owner: 'user-owner' };
    const members = [
      { userId: 'user-editor', role: 'editor' },
      { userId: 'user-viewer', role: 'viewer' },
    ];
    const role = (userId) => core.roleFor({ space, members, userId });
    assert.strictEqual(role('user-owner'), 'owner');
    assert.strictEqual(role('user-editor'), 'editor');
    assert.strictEqual(role('user-viewer'), 'viewer');
    assert.strictEqual(role('user-stranger'), null);
    assert.strictEqual(role(null), null);
    assert.strictEqual(core.roleFor({ space: null, members, userId: 'user-owner' }), null);

    assert.ok(core.canAppend('owner') && core.canAppend('editor'));
    assert.ok(!core.canAppend('viewer') && !core.canAppend(null));
    assert.ok(core.canRead('viewer') && !core.canRead(null));
    assert.throws(
      () => core.requireRole('viewer', core.canAppend, 'append to'),
      /may not append/
    );
  });

  check('cursor/limit clamping', () => {
    assert.strictEqual(core.clampLimit(500), 200);
    assert.strictEqual(core.clampLimit(50), 50);
    assert.strictEqual(core.clampLimit(undefined), 200);
    assert.strictEqual(core.clampLimit(0), 200);
    assert.strictEqual(core.clampLimit(-3), 200);
    assert.strictEqual(core.clampCursor(17), 17);
    assert.strictEqual(core.clampCursor(-1), 0);
    assert.strictEqual(core.clampCursor(undefined), 0);
  });

  check('compaction thresholds: >1000 ops or >7d with new ops', () => {
    const now = 10 * 24 * 60 * 60 * 1000;
    assert.ok(core.needsCompaction({ headSeq: 1001, snapshotSeq: 0, snapshotAt: now, now }));
    assert.ok(!core.needsCompaction({ headSeq: 1000, snapshotSeq: 0, snapshotAt: now, now }));
    assert.ok(
      core.needsCompaction({ headSeq: 5, snapshotSeq: 0, snapshotAt: now - 8 * 86400000, now })
    );
    assert.ok(
      !core.needsCompaction({ headSeq: 5, snapshotSeq: 5, snapshotAt: now - 8 * 86400000, now })
    );
  });

  console.log('\nbackend: ' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
