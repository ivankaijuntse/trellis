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
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'note-1' }, { spaceId: 'space-2' })]),
      /must match/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'note-1' }, { seq: 7 })]),
      /server-assigned/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'note-1' }, { v: 2 })]),
      /op\.v must be 1/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'note-1' }, { payload: null })]),
      /payload/
    );
    for (const type of core.OP_TYPES) {
      core.validateBatch('space-1', [op(type, { noteId: 'note-1', title: 't', body: 'b', x: 1, y: 2, color: null, pinned: true, collapsed: false, kind: 'branch', fromId: 'a', toId: 'b', name: 'n', rootId: null, theme: null, autoTidy: true })]);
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

  check('planAppend survives prototype-named opIds (board #650)', () => {
    const ops = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'].map(
      (opId) => op('note.create', { noteId: 'note-x' }, { opId })
    );
    const plan = core.planAppend({ existingByOpId: new Map(), headSeq: 0, ops });
    assert.strictEqual(plan.newOps.length, 4);
    assert.deepStrictEqual(plan.results.map((r) => r.seq), [1, 2, 3, 4]);
    const again = core.planAppend({
      existingByOpId: new Map(plan.results.map((r) => [r.opId, r.seq])),
      headSeq: 4,
      ops,
    });
    assert.ok(again.results.every((r) => r.deduped));
    assert.strictEqual(again.newOps.length, 0);
  });

  check('HLC bounds and payload field types validated (board #650)', () => {
    const now = 2000000;
    const good = op('note.setTitle', { noteId: 'note-1', title: 'hi' });
    core.validateBatch('space-1', [good], now);
    const future = op('note.setTitle', { noteId: 'note-1', title: 'hi' },
      { hlc: { wall: now + 365 * 86400000, counter: 0, deviceId: 'device-a' } });
    assert.throws(() => core.validateBatch('space-1', [future], now), /hlc\.wall/);
    const bigCounter = op('note.setTitle', { noteId: 'note-1', title: 'hi' },
      { hlc: { wall: now, counter: 99999999, deviceId: 'device-a' } });
    assert.throws(() => core.validateBatch('space-1', [bigCounter], now), /hlc\.counter/);
    assert.throws(
      () => core.validateBatch('space-1', [op('note.setTitle', { noteId: 'note-1', title: 42 })], now),
      /payload\.title/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.move', { noteId: 'note-1', x: 'left', y: 1 })], now),
      /payload\.x/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('edge.add', { kind: 'sideways', fromId: 'a', toId: 'b' })], now),
      /payload\.kind/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.delete', {})], now),
      /payload\.noteId is required/
    );
    // Error codes are embedded in messages for AppSync surfacing.
    try {
      core.requireRole(null, core.canRead, 'read');
      assert.fail('should throw');
    } catch (err) {
      assert.match(err.message, /^\[FORBIDDEN\]/);
    }
  });

  check('subscription is membership-checked, no snapshot surface (board #650/#793)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const data = fs.readFileSync(path.join(__dirname, '..', 'amplify/data/resource.ts'), 'utf8');
    // P3 (board #793) adds onOp only with the AppSync JS pipeline
    // resolver that checks Space owner / SpaceMember at subscribe
    // time; a bare spaceId-filtered subscription must never return.
    assert.ok(data.includes('onOp: a'), 'onOp subscription present');
    assert.ok(data.includes("entry: './on-op-space.js'"), 'owner-check handler wired');
    assert.ok(data.includes("entry: './on-op-member.js'"), 'member-check handler wired');
    assert.ok(!data.includes('SnapshotMeta:'), 'snapshot surface deferred whole');
    assert.ok(!fs.existsSync(path.join(__dirname, '..', 'amplify/storage/resource.ts')));
    const backend = fs.readFileSync(path.join(__dirname, '..', 'amplify/backend.ts'), 'utf8');
    assert.ok(backend.includes("internalTable('OpDedupe', 'opId')"), 'dedupe anchor table present');
    assert.doesNotMatch(data, /\b(?:Op|OpDedupe|SpaceMember|SpaceCounter)\s*:\s*a\s*\.model\s*\(/,
      'internal tables must not expose GraphQL models');
    assert.ok(backend.includes("tables['Op'].grantReadData(backend.opsSince"),
      'opsSince read-only grant');
  });


  check('dedupe anchor hash matches on lost-response retry (board #660)', () => {
    const client = op('note.create', { noteId: 'note-1', title: 't' });
    // Anchor is stored over the planned op (server seq/actorId
    // stamped) and verified against the bare client op on retry.
    const stored = Object.assign({}, client, { seq: 9, actorId: 'user-1' });
    assert.strictEqual(core.opHash(stored), core.opHash(client));
    // Key order and unknown top-level fields do not change it.
    const reordered = {
      clientTs: client.clientTs,
      payload: { title: 't', noteId: 'note-1' },
      type: client.type,
      hlc: { deviceId: 'device-a', counter: client.hlc.counter, wall: client.hlc.wall },
      deviceId: client.deviceId,
      spaceId: client.spaceId,
      opId: client.opId,
      v: 1,
      actorId: null,
      extraTopLevel: 'ignored',
    };
    assert.strictEqual(core.opHash(reordered), core.opHash(client));
    // Different content still hashes differently.
    const other = Object.assign({}, client, {
      payload: { noteId: 'note-1', title: 'other' },
    });
    assert.notStrictEqual(core.opHash(other), core.opHash(client));
  });

  check('in-batch duplicate opId with different content rejected (board #660)', () => {
    const a = op();
    const evil = Object.assign({}, a, {
      payload: { noteId: 'note-x', title: 'evil' },
    });
    assert.throws(
      () => core.planAppend({ existingByOpId: {}, headSeq: 0, ops: [a, evil] }),
      /different content/
    );
    assert.throws(
      () => core.planAppend({
        existingByOpId: new Map([[a.opId, 3]]), headSeq: 3, ops: [a, evil],
      }),
      /different content/
    );
    // Identical duplicates still dedupe, and write rows dedupe by seq.
    const plan = core.planAppend({ existingByOpId: {}, headSeq: 0, ops: [a, Object.assign({}, a)] });
    assert.strictEqual(plan.newOps.length, 1);
    assert.deepStrictEqual(
      core.uniqueBySeq([
        { seq: 1, opId: 'a' }, { seq: 1, opId: 'a' }, { seq: 2, opId: 'b' },
      ]).map((r) => r.seq),
      [1, 2]
    );
    assert.throws(
      () => core.uniqueBySeq([{ seq: 1, opId: 'a' }, { seq: 1, opId: 'b' }]),
      /different op/
    );
  });

  check('__proto__ extras enter canonical hash (board #663)', () => {
    // JSON.parse makes '__proto__' an own key, as on the wire; an
    // object literal would set the prototype instead.
    const withProto = (x) => Object.assign({}, op('note.create',
      JSON.parse('{"noteId":"note-1","__proto__":{"x":' + x + '}}')),
      { opId: 'op-proto', clientTs: 4242,
        hlc: { wall: 4242, counter: 0, deviceId: 'device-a' } });
    const a = withProto(1);
    const b = withProto(2);
    // Anchor hash: differing only in payload.__proto__ must differ,
    // and identical content must still match (retry dedupe).
    assert.notStrictEqual(core.opHash(a), core.opHash(b));
    assert.strictEqual(core.opHash(a), core.opHash(withProto(1)));
    assert.ok(core.canonicalOp(a).includes('"__proto__":{"x":1}'));
    // In-batch: same opId, differing __proto__ extra -> BAD_OP,
    // not a silent dedupe; identical duplicate still dedupes.
    assert.throws(
      () => core.planAppend({ existingByOpId: {}, headSeq: 0, ops: [a, b] }),
      /different content/
    );
    const plan = core.planAppend({
      existingByOpId: {}, headSeq: 0, ops: [a, withProto(1)],
    });
    assert.strictEqual(plan.newOps.length, 1);
    // hlc extras are canonicalized the same way.
    const hlcProto = (x) => Object.assign({}, a, {
      payload: { noteId: 'note-1' },
      hlc: JSON.parse('{"wall":4242,"counter":0,"deviceId":"device-a",' +
        '"__proto__":{"x":' + x + '}}'),
    });
    assert.notStrictEqual(core.opHash(hlcProto(1)), core.opHash(hlcProto(2)));
  });

  check('actorId spoofing and server fields rejected (board #660)', () => {
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'n' }, { actorId: 'victim' })]),
      /actorId is server-assigned/
    );
    // Contract envelope actorId: null stays valid.
    core.validateBatch('space-1', [op('note.create', { noteId: 'n' }, { actorId: null })]);
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'n' }, { createdAt: 'x' })]),
      /createdAt is server-assigned/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'n' }, { clientTs: 'soon' })]),
      /clientTs/
    );
    assert.throws(
      () => core.validateBatch('space-1', [op('note.create', { noteId: 'n' }, { deviceId: 'd'.repeat(201) })]),
      /deviceId/
    );
  });

  // Transaction 2 must not report success for unwritten rows.
  {
    const rows = [{ seq: 1, opId: 'a' }, { seq: 2, opId: 'b' }];
    const cancel = () => {
      const err = new Error('cancelled');
      err.name = 'TransactionCanceledException';
      return err;
    };
    let calls = 0;
    await core.writeOpRows(rows, {
      transact: async (pending) => {
        calls += 1;
        if (calls === 1) throw cancel();
        // Only the still-missing row is retried.
        assert.deepStrictEqual(pending.map((r) => r.seq), [2]);
      },
      readRow: async (row) => (row.seq === 1 ? { opId: 'a' } : null),
    });
    assert.strictEqual(calls, 2);
    checks += 1;
    console.log('ok - tx2 cancel re-reads and retries missing rows only (board #660)');

    await assert.rejects(
      () => core.writeOpRows(rows, {
        transact: async () => { throw cancel(); },
        readRow: async () => null,
      }),
      /still missing/
    );
    checks += 1;
    console.log('ok - tx2 persistent cancel throws, never success (board #660)');

    await assert.rejects(
      () => core.writeOpRows(rows, {
        transact: async () => { throw cancel(); },
        readRow: async () => ({ opId: 'other' }),
      }),
      /different op/
    );
    checks += 1;
    console.log('ok - tx2 seq held by different op throws (board #660)');
  }

  check('opsSince consistent read, no schema-level auth (board #660)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.ok(read('amplify/functions/opsSince/handler.ts').includes('ConsistentRead: true'));
    const data = read('amplify/data/resource.ts');
    // No schema-level grant: authenticated() appears only on the
    // P1 ops, publish/unpublish/myGardens, the 4 guest garden ops
    // (board #720), and the 9 collab ops + onOp (board #793); the
    // exact garden surface is pinned in
    // tests/gardens-backend.test.cjs.
    assert.strictEqual((data.match(/allow\.authenticated\(\)/g) || []).length, 19);
    const handler = read('amplify/functions/appendOps/handler.ts');
    assert.ok(handler.includes('writeOpRows'), 'tx2 goes through writeOpRows');
    assert.ok(!handler.includes('op.actorId || userId'), 'no client actorId fallback');
    assert.ok(!handler.includes('createHash'), 'anchor hash lives in ops-core');
  });



  check('salvage pins + local synth, PR #6 architecture kept (board #681)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const pkg = JSON.parse(read('package.json'));
    // Exact pins only: unpinned installs pull TypeScript 7, which
    // breaks @aws-amplify/data-schema conditional types (board #669).
    for (const section of ['dependencies', 'devDependencies']) {
      for (const [name, version] of Object.entries(pkg[section] || {})) {
        assert.match(version, /^\d+\.\d+\.\d+$/, name + ' must be pinned exactly');
      }
    }
    assert.match(pkg.dependencies.typescript, /^5\./);
    assert.strictEqual(pkg.scripts.typecheck, 'tsc --noEmit -p amplify/tsconfig.json');
    assert.strictEqual(pkg.scripts.synth, 'tsx amplify/synth.ts');
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'amplify/synth.ts')));
    // PR #6 architecture wins: raw internal tables and Space owner
    // identityClaim('sub'); PR #8 deny-all models stay out.
    const data = read('amplify/data/resource.ts');
    assert.ok(!data.includes('allow.resource('), 'no GraphQL resource grant');
    // P2 gardens (board #720) add guest access on exactly the 4
    // public garden ops; API-key mode stays out entirely.
    assert.strictEqual((data.match(/allow\.guest\(\)/g) || []).length, 4);
    assert.ok(!data.includes('allow.publicApiKey('));
    assert.ok(!data.includes('.to([])'), 'no deny-all model rules');
    assert.strictEqual((data.match(/allow\.owner\(\)\.identityClaim\('sub'\)/g) || []).length, 1);
    const backend = read('amplify/backend.ts');
    assert.ok(backend.includes('export const backend = defineBackend'), 'synth imports backend');
    assert.ok(backend.includes('internalTable('), 'raw internal tables kept');
  });

  console.log('\nbackend: ' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
