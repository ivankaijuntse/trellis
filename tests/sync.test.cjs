'use strict';
/*
 * Lane H sync client + auth shell tests (board #627).
 *
 * Runs standalone (`node tests/sync.test.cjs`) and under lane 0/A's
 * tests/run-all.cjs once that lands. The in-memory store below stubs
 * the frozen lane 0/A contract (listOutbox/ackOps/getCursor/
 * applyRemote, board #625) with just enough op application
 * (note.create/setTitle/setBody/delete, space.rename) to prove
 * convergence; the real store applies the full op set.
 */
const assert = require('node:assert');
const Sync = require('../public/js/sync.js');
const Auth = require('../public/js/auth-ui.js');

let checks = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      checks += 1;
      console.log('ok -', name);
    });
}

let opCounter = 0;
function makeOp(spaceId, deviceId, type, payload) {
  opCounter += 1;
  return {
    v: 1,
    opId: 'op-' + deviceId + '-' + opCounter,
    spaceId,
    deviceId,
    actorId: null,
    hlc: { wall: 1000 + opCounter, counter: 0, deviceId },
    type,
    payload,
    clientTs: 1000 + opCounter,
  };
}

function applyToSpace(space, op) {
  const p = op.payload || {};
  if (op.type === 'note.create') {
    if (!space.tombstones[p.noteId]) {
      space.notes[p.noteId] = {
        id: p.noteId,
        title: p.title || '',
        body: p.body || '',
      };
    }
  } else if (op.type === 'note.setTitle') {
    if (space.notes[p.noteId]) space.notes[p.noteId].title = p.title;
  } else if (op.type === 'note.setBody') {
    if (space.notes[p.noteId]) space.notes[p.noteId].body = p.body;
  } else if (op.type === 'note.delete') {
    delete space.notes[p.noteId];
    space.tombstones[p.noteId] = { opId: op.opId };
  } else if (op.type === 'space.rename') {
    space.name = p.name;
  }
}

// Minimal lane 0/A store stub: outbox, applied set, cursor, spaces.
function makeStore() {
  const spaces = {};
  const outbox = [];
  const applied = new Set();
  const cursors = {};
  function ensure(spaceId) {
    if (!spaces[spaceId]) {
      spaces[spaceId] = { id: spaceId, name: '', notes: {}, tombstones: {} };
    }
    return spaces[spaceId];
  }
  return {
    spaces,
    // Stands in for storage.localEdit: optimistic apply + enqueue.
    localEdit(op) {
      applyToSpace(ensure(op.spaceId), op);
      applied.add(op.opId);
      outbox.push(op);
      return Promise.resolve({ applied: true });
    },
    listOutbox(spaceId, limit) {
      const rows = outbox.filter((op) => !spaceId || op.spaceId === spaceId);
      return Promise.resolve(limit ? rows.slice(0, limit) : rows.slice());
    },
    ackOps(opIds) {
      const drop = new Set(opIds);
      for (let i = outbox.length - 1; i >= 0; i -= 1) {
        if (drop.has(outbox[i].opId)) outbox.splice(i, 1);
      }
      return Promise.resolve();
    },
    getCursor(spaceId) {
      return Promise.resolve(cursors[spaceId] || 0);
    },
    applyRemote(spaceId, ops) {
      const space = ensure(spaceId);
      const sorted = ops.slice().sort((a, b) => a.seq - b.seq);
      let cursor = cursors[spaceId] || 0;
      const results = sorted.map((op) => {
        // Echo rule (see sync.js header): own ops echoed back with a
        // seq are re-applied at their seq position — that rebase is
        // what makes offline-both-edit converge. Truly duplicate
        // deliveries carry no new seq position and are skipped by
        // the cursor, so re-applying here is safe.
        const echo = applied.has(op.opId);
        applied.add(op.opId);
        applyToSpace(space, op);
        return { opId: op.opId, applied: true, echo };
      });
      for (const op of sorted) cursor = Math.max(cursor, op.seq);
      cursors[spaceId] = cursor;
      return Promise.resolve({ results, cursor, space });
    },
  };
}

function makeClient(store, transport, extra) {
  return Sync.createSyncClient(
    Object.assign({ store, transport, sleep: () => Promise.resolve(), random: () => 0 }, extra)
  );
}

async function main() {
  await check('chunkOps honours op-count and byte caps, flags oversize', () => {
    const ops = Array.from({ length: 120 }, (_, i) =>
      makeOp('space-1', 'device-a', 'note.setTitle', { noteId: 'note-1', title: 't' + i })
    );
    const { batches, oversize } = Sync.chunkOps(ops);
    assert.strictEqual(oversize.length, 0);
    assert.deepStrictEqual(batches.map((b) => b.length), [50, 50, 20]);

    const big = makeOp('space-1', 'device-a', 'note.setBody', {
      noteId: 'note-1',
      body: 'x'.repeat(200 * 1024),
    });
    const small = makeOp('space-1', 'device-a', 'note.setTitle', {
      noteId: 'note-1',
      title: 'after big',
    });
    const chunked = Sync.chunkOps([big, small, big]);
    // Two 200KB ops cannot share a 256KB batch; the small op rides
    // with the first big one, order preserved.
    assert.strictEqual(chunked.batches.length, 2);
    assert.deepStrictEqual(chunked.batches.map((b) => b.length), [2, 1]);

    const huge = makeOp('space-1', 'device-a', 'note.setBody', {
      noteId: 'note-1',
      body: 'y'.repeat(300 * 1024),
    });
    const flagged = Sync.chunkOps([huge, small]);
    assert.deepStrictEqual(flagged.oversize.map((o) => o.opId), [huge.opId]);
    assert.strictEqual(flagged.batches[0].length, 1);
  });

  await check('offline queue makes no transport calls, drains on reconnect', async () => {
    const transport = Sync.createMockTransport();
    const store = makeStore();
    const client = makeClient(store, transport);
    await client.setOnline(false);
    await store.localEdit(makeOp('space-1', 'device-a', 'note.create', { noteId: 'note-1', title: 'Fern' }));
    const offline = await client.notifyLocalEdit('space-1');
    assert.strictEqual(offline.state, 'offline');
    assert.strictEqual(offline.pending, 1);
    assert.strictEqual(transport.calls.appendOps, 0);
    assert.strictEqual(transport.calls.opsSince, 0);

    await client.setOnline(true);
    assert.strictEqual((await store.listOutbox('space-1')).length, 0);
    assert.strictEqual(transport.headSeq('space-1'), 1);
    assert.strictEqual(await store.getCursor('space-1'), 1);
    assert.strictEqual(client.status('space-1').state, 'idle');
  });

  await check('two clients converge after offline-both-edit (seq order wins)', async () => {
    const transport = Sync.createMockTransport();
    const storeA = makeStore();
    const storeB = makeStore();
    const a = makeClient(storeA, transport);
    const b = makeClient(storeB, transport);

    await storeA.localEdit(makeOp('space-1', 'device-a', 'note.create', { noteId: 'note-1', title: 'Seed' }));
    await a.syncSpace('space-1');
    await b.syncSpace('space-1');
    assert.strictEqual(storeB.spaces['space-1'].notes['note-1'].title, 'Seed');

    // Both edit the same field offline, plus one private edit each.
    await a.setOnline(false);
    await b.setOnline(false);
    await storeA.localEdit(makeOp('space-1', 'device-a', 'note.setTitle', { noteId: 'note-1', title: 'A title' }));
    await storeA.localEdit(makeOp('space-1', 'device-a', 'note.create', { noteId: 'note-a', title: 'Only A' }));
    await storeB.localEdit(makeOp('space-1', 'device-b', 'note.setTitle', { noteId: 'note-1', title: 'B title' }));
    await storeB.localEdit(makeOp('space-1', 'device-b', 'note.create', { noteId: 'note-b', title: 'Only B' }));

    await a.setOnline(true); // A's title takes the earlier seq
    await b.setOnline(true); // B's title takes the later seq and wins
    await a.syncSpace('space-1');

    for (const store of [storeA, storeB]) {
      const notes = store.spaces['space-1'].notes;
      assert.strictEqual(notes['note-1'].title, 'B title');
      assert.strictEqual(notes['note-a'].title, 'Only A');
      assert.strictEqual(notes['note-b'].title, 'Only B');
      assert.strictEqual((await store.listOutbox('space-1')).length, 0);
    }
    assert.strictEqual(await storeA.getCursor('space-1'), transport.headSeq('space-1'));
    assert.strictEqual(await storeB.getCursor('space-1'), transport.headSeq('space-1'));
  });

  await check('lost ack retry dedupes by opId, no double seq', async () => {
    const server = Sync.createMockTransport();
    let dropAck = true;
    const flaky = {
      appendOps(spaceId, ops) {
        return server.appendOps(spaceId, ops).then((ack) => {
          if (dropAck) {
            dropAck = false;
            const err = new Error('ack lost');
            err.code = 'TRANSIENT';
            throw err;
          }
          return ack;
        });
      },
      opsSince: (s, c, l) => server.opsSince(s, c, l),
    };
    const store = makeStore();
    const client = makeClient(store, flaky);
    await store.localEdit(makeOp('space-1', 'device-a', 'note.create', { noteId: 'note-1', title: 'Once' }));

    const first = await client.syncSpace('space-1');
    assert.strictEqual(first.state, 'error');
    assert.strictEqual(first.pending, 1); // unacked, stays queued
    const second = await client.syncSpace('space-1');
    assert.strictEqual(second.state, 'idle');
    assert.strictEqual(second.deduped, 1);
    assert.strictEqual(server.headSeq('space-1'), 1); // not sequenced twice
    assert.strictEqual((await store.listOutbox('space-1')).length, 0);
  });

  await check('cursor resume pages past 200 ops and skips applied', async () => {
    const transport = Sync.createMockTransport();
    const writerStore = makeStore();
    const writer = makeClient(writerStore, transport);
    for (let i = 0; i < 250; i += 1) {
      await writerStore.localEdit(
        makeOp('space-1', 'device-a', 'note.create', { noteId: 'note-' + i, title: 'n' + i })
      );
    }
    const pushed = await writer.syncSpace('space-1');
    assert.strictEqual(pushed.pushed, 250);
    assert.strictEqual(transport.headSeq('space-1'), 250);

    const readerStore = makeStore();
    const reader = makeClient(readerStore, transport);
    const pulled = await reader.syncSpace('space-1');
    assert.strictEqual(pulled.pulled, 250);
    assert.strictEqual(pulled.cursor, 250);
    assert.strictEqual(Object.keys(readerStore.spaces['space-1'].notes).length, 250);

    // A fresh client over the same store resumes from the cursor:
    // nothing re-pulled, nothing re-applied.
    const resumed = makeClient(readerStore, transport);
    const again = await resumed.syncSpace('space-1');
    assert.strictEqual(again.pulled, 0);
    assert.strictEqual(again.cursor, 250);
  });

  await check('subscription hint pulls remote ops; echo is harmless', async () => {
    const transport = Sync.createMockTransport();
    const storeA = makeStore();
    const storeB = makeStore();
    const a = makeClient(storeA, transport);
    const b = makeClient(storeB, transport);
    const unsubscribe = b.subscribe('space-1');
    a.subscribe('space-1'); // receives its own echo

    await storeA.localEdit(makeOp('space-1', 'device-a', 'note.create', { noteId: 'note-1', title: 'Live' }));
    await a.syncSpace('space-1');
    // Let the subscription-triggered sync settle.
    await b.syncSpace('space-1');
    assert.strictEqual(storeB.spaces['space-1'].notes['note-1'].title, 'Live');
    assert.strictEqual(Object.keys(storeA.spaces['space-1'].notes).length, 1);
    unsubscribe();
  });

  await check('oversize op stays queued and is surfaced, rest still syncs', async () => {
    const transport = Sync.createMockTransport();
    const store = makeStore();
    const client = makeClient(store, transport);
    const huge = makeOp('space-1', 'device-a', 'note.setBody', {
      noteId: 'note-1',
      body: 'z'.repeat(300 * 1024),
    });
    await store.localEdit(huge);
    await store.localEdit(makeOp('space-1', 'device-a', 'space.rename', { name: 'Garden' }));
    const summary = await client.syncSpace('space-1');
    assert.strictEqual(summary.state, 'error');
    assert.deepStrictEqual(summary.oversize, [huge.opId]);
    assert.strictEqual(summary.pushed, 1);
    assert.strictEqual(summary.pending, 1);
    assert.match(client.status('space-1').lastError, /oversize/);
  });

  await check('syncWithRetry backs off through transient failures', async () => {
    const transport = Sync.createMockTransport();
    const store = makeStore();
    const delays = [];
    const client = makeClient(store, transport, {
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    await store.localEdit(makeOp('space-1', 'device-a', 'note.create', { noteId: 'note-1', title: 'Retry' }));
    transport.failNext(2);
    const summary = await client.syncWithRetry('space-1', 4);
    assert.strictEqual(summary.state, 'idle');
    assert.strictEqual(delays.length, 2);
    assert.ok(delays[1] > delays[0]);
    assert.strictEqual(transport.headSeq('space-1'), 1);
  });

  await check('mock transport enforces server caps', async () => {
    const transport = Sync.createMockTransport();
    const tooMany = Array.from({ length: 51 }, () =>
      makeOp('space-1', 'device-a', 'space.rename', { name: 'x' })
    );
    await assert.rejects(transport.appendOps('space-1', tooMany), /at most 50/);
    const page = await transport.opsSince('space-1', 0, 9999);
    assert.ok(page.ops.length <= Sync.MAX_PULL_LIMIT);
  });

  await check('auth shell: validation, stub honesty, sign-in/out states', async () => {
    const controller = Auth.createAuthController();
    assert.strictEqual(controller.getState().state, 'signed-out');
    assert.strictEqual((await controller.restore()).state, 'signed-out');

    const badEmail = await controller.signIn('not-an-email', 'long-enough');
    assert.match(badEmail.error, /email/);
    const shortPw = await controller.signIn('a@b.co', 'short');
    assert.match(shortPw.error, /8 characters/);

    // Default adapter is the honest stub: no fake sign-in.
    const stubbed = await controller.signIn('a@b.co', 'long-enough');
    assert.strictEqual(stubbed.state, 'signed-out');
    assert.match(stubbed.error, /not available yet/);

    const fakeAuth = {
      currentUser: () => Promise.resolve(null),
      signIn: (email) => Promise.resolve({ email }),
      signUp: (email) => Promise.resolve({ email, needsConfirm: true }),
      confirmSignUp: (email) => Promise.resolve({ email }),
      signOut: () => Promise.resolve(),
    };
    const c2 = Auth.createAuthController({ auth: fakeAuth });
    assert.strictEqual((await c2.signUp('a@b.co', 'long-enough')).state, 'confirm');
    const badCode = await c2.confirmSignUp('  ');
    assert.strictEqual(badCode.state, 'confirm');
    assert.match(badCode.error, /confirmation code/);
    assert.strictEqual((await c2.confirmSignUp('123456')).state, 'signed-in');
    assert.strictEqual(c2.getState().email, 'a@b.co');
    assert.strictEqual((await c2.signOut()).state, 'signed-out');
    assert.strictEqual(c2.getState().email, null);
    assert.strictEqual((await c2.signIn('a@b.co', 'long-enough')).state, 'signed-in');

    const rejecting = Auth.createAuthController({
      auth: Object.assign({}, fakeAuth, {
        signIn: () => {
          const err = new Error('raw provider detail');
          err.code = 'INVALID_CREDENTIALS';
          return Promise.reject(err);
        },
      }),
    });
    const denied = await rejecting.signIn('a@b.co', 'long-enough');
    assert.strictEqual(denied.state, 'signed-out');
    assert.match(denied.error, /did not match/);
    assert.doesNotMatch(denied.error, /raw provider/);
  });

  console.log('\nsync: ' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
