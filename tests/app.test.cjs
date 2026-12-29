'use strict';
/*
 * App-shell regression checks (board #700, Codex P2s on PR #7):
 * public/js/app.js runs against a minimal fake DOM with stubbed
 * lane globals, so the two edit/render races are pinned by
 * behaviour, not source shape:
 *  1. switching spaces while an edit is in flight must not
 *     install/render the old space under the new selection;
 *  2. a completed edit's re-render must preserve a focused note
 *     field's uncommitted draft, focus and selection;
 *  3. a restored draft must eventually persist on blur even
 *     with no further typing (board #702: programmatic restore
 *     means native change never fires for it);
 *  4. Branch must capture its originating space, so switching
 *     spaces while note.create is pending cannot send the
 *     edge.add to the new space (board #702);
 *  5. syncOne's post-sync reload must re-check the selection
 *     inside its async callback, so a space switch completing
 *     while the read is pending is not overwritten by the
 *     stale space (board #704);
 *  6. a space still being planted (board #770 marker) is
 *     excluded from syncAllSpaces/syncOne until planting
 *     completes, so no partial copy reaches other devices;
 *  7. the same exclusion holds via the localStorage marker
 *     key when gardens.js failed to load (board #776);
 *  8. backend text limits (title/space name 1000, body 100000)
 *     are enforced before an op is queued, so an oversized
 *     paste cannot poison the outbox and a later valid edit
 *     still queues (board #706);
 *  9. a re-render landing a remote edit must not restore an
 *     unchanged focused field's stale value over it (blur
 *     would queue the revert), while a genuinely dirty draft
 *     still survives the re-render and commits on blur
 *     (board #822).
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let checks = 0;
async function check(name, fn) {
  await fn();
  checks += 1;
  console.log('ok - ' + name);
}

class El {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    this.attrs = {};
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.hidden = false;
    this.selectionStart = null;
    this.selectionEnd = null;
  }
  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  replaceChildren() {
    this.children = [];
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  fire(type, event) {
    (this.listeners[type] || []).forEach((fn) => fn(event || {}));
  }
  setAttribute(name, value) {
    this.attrs[name] = value;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

function space(id, name, noteId, title, body) {
  return {
    id,
    name,
    rootId: noteId,
    notes: { [noteId]: { id: noteId, title, body, x: 0, y: 0 } },
    links: {},
  };
}

async function flush() {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// Boot app.js fresh with two spaces; localEdit stays pending
// until the test resolves it, modelling a slow async save.
async function boot(options) {
  const live = !!(options && options.live);
  const spaces = {
    s1: space('s1', 'One', 'n1', 'Alpha', 'first body'),
    s2: space('s2', 'Two', 'n2', 'Beta', 'second body'),
  };
  let resolveEdit = null;
  let gate = null;
  const ops = [];
  const synced = [];
  const ensured = [];
  const store = {
    deviceId: () => Promise.resolve('device-1'),
    listSpaces: () =>
      Promise.resolve([
        { id: 's1', name: 'One', noteCount: 1 },
        { id: 's2', name: 'Two', noteCount: 1 },
      ]),
    getSpace: (id) => {
      if (gate && gate.id === id) {
        if (gate.skip > 0) {
          gate.skip -= 1;
        } else {
          const held = gate;
          gate = null;
          return new Promise((resolve) => {
            held.resolve = () =>
              resolve(structuredClone(spaces[id]));
          });
        }
      }
      return Promise.resolve(structuredClone(spaces[id]));
    },
    localEdit: (op) => {
      ops.push(op);
      return new Promise((resolve) => {
        resolveEdit = resolve;
      });
    },
  };

  const byId = {};
  const document = {
    activeElement: null,
    getElementById: (id) => byId[id],
    createElement: (tag) => new El(tag, document),
    createElementNS: (ns, tag) => new El(tag, document),
  };
  [
    'mode-banner', 'spaces', 'new-space', 'auth', 'sync-status',
    'sync-now', 'space-name', 'add-note', 'canvas', 'links',
    'notes', 'empty',
  ].forEach((id) => {
    byId[id] = new El('div', document);
  });

  const window = {
    TrellisModel: { newId: (kind) => kind + '-new' },
    TrellisOplog: {
      createClock: () => ({}),
      createOp: ({ spaceId, type, payload }) => ({ spaceId, type, payload }),
    },
    TrellisStorage: { openStore: () => Promise.resolve(store) },
    TrellisSync: live
      ? { createSyncClient: () => ({
          syncSpace: (id) => {
            synced.push(id);
            return Promise.resolve({ pushed: 0, pulled: 0 });
          },
        }) }
      : {},
    // gardensMissing models gardens.js failing to load: app.js
    // must fall back to reading the marker localStorage key
    // directly (board #776).
    TrellisGardens: options && options.gardensMissing ? undefined : {
      isPlanting: (id) =>
        !!options && Array.isArray(options.planting) &&
        options.planting.indexOf(id) !== -1,
    },
    localStorage: {
      getItem: (key) => key === 'trellis.gardens.planting' &&
          options && Array.isArray(options.planting)
        ? JSON.stringify(options.planting)
        : null,
    },
    TrellisAuthUi: live ? { mountAuthShell: () => {} } : {},
    TrellisBackend: live
      ? {
          loadConfig: () =>
            Promise.resolve({ mode: 'live', config: {} }),
          createCognitoAuth: () => ({
            currentUser: () =>
              Promise.resolve({ email: 'user@example.com' }),
          }),
          createAppSyncTransport: () => ({
            ensureSpace: (space) => {
              ensured.push(space.id);
              return Promise.resolve();
            },
            listRemoteSpaces: () => Promise.resolve([]),
          }),
        }
      : {
          loadConfig: () => Promise.resolve({ mode: 'local' }),
        },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
  };

  const source = fs.readFileSync(
    path.join(__dirname, '..', 'public/js/app.js'),
    'utf8'
  );
  vm.runInNewContext(source, { window, document, console });
  await flush();

  function walk(node, out) {
    out.push(node);
    node.children.forEach((child) => walk(child, out));
    return out;
  }
  function field(noteId, name) {
    return walk(byId.notes, []).find(
      (node) => node.dataset.noteId === noteId && node.dataset.field === name
    );
  }
  function button(text) {
    return walk(byId.notes, []).find(
      (node) => node.tagName === 'BUTTON' && node.textContent === text
    );
  }
  return {
    byId,
    document,
    ops,
    synced,
    ensured,
    field,
    button,
    spaces,
    resolveEdit: (result) => resolveEdit(result),
    // Hold the (skip+1)-th getSpace(id) read until resolve() is
    // called on the returned gate, modelling a slow async read.
    holdGetSpace: (id, skip) => {
      gate = { id, skip: skip || 0, resolve: null };
      return gate;
    },
  };
}

async function main() {
  await check(
    'app: completed edit preserves focused field draft, focus, selection',
    async () => {
      const app = await boot();
      const title = app.field('n1', 'title');
      assert.strictEqual(title.value, 'Alpha');
      // Title change starts an async save; user tabs into the
      // body and types before it completes.
      title.value = 'Alpha edited';
      title.fire('change');
      assert.strictEqual(app.ops.length, 1);
      assert.strictEqual(app.ops[0].spaceId, 's1');
      const body = app.field('n1', 'body');
      body.value = 'uncommitted draft';
      body.focus();
      body.selectionStart = 5;
      body.selectionEnd = 12;

      const saved = structuredClone(app.spaces.s1);
      saved.notes.n1.title = 'Alpha edited';
      app.resolveEdit({ applied: true, space: saved });
      await flush();

      assert.strictEqual(app.field('n1', 'title').value, 'Alpha edited');
      const newBody = app.field('n1', 'body');
      assert.notStrictEqual(newBody, body, 'cards re-rendered');
      assert.strictEqual(newBody.value, 'uncommitted draft');
      assert.strictEqual(app.document.activeElement, newBody);
      assert.strictEqual(newBody.selectionStart, 5);
      assert.strictEqual(newBody.selectionEnd, 12);
    }
  );

  await check(
    'app: edit completing after a space switch does not render old space',
    async () => {
      const app = await boot();
      const title = app.field('n1', 'title');
      title.value = 'Alpha edited';
      title.fire('change');
      assert.strictEqual(app.ops[0].spaceId, 's1');

      // Switch to space Two while the save is in flight.
      const buttons = app.byId.spaces.children.map((li) => li.children[0]);
      buttons[1].fire('click');
      await flush();
      assert.strictEqual(app.byId['space-name'].value, 'Two');
      assert.strictEqual(app.field('n2', 'title').value, 'Beta');

      const saved = structuredClone(app.spaces.s1);
      saved.notes.n1.title = 'Alpha edited';
      app.resolveEdit({ applied: true, space: saved });
      await flush();

      assert.strictEqual(app.byId['space-name'].value, 'Two');
      assert.strictEqual(app.field('n2', 'title').value, 'Beta');
      assert.strictEqual(app.field('n1', 'title'), undefined);
    }
  );

  await check(
    'app: restored draft persists on blur with no further typing',
    async () => {
      const app = await boot();
      const title = app.field('n1', 'title');
      title.value = 'Alpha edited';
      title.fire('change');
      const body = app.field('n1', 'body');
      body.value = 'uncommitted draft';
      body.focus();

      const saved = structuredClone(app.spaces.s1);
      saved.notes.n1.title = 'Alpha edited';
      app.resolveEdit({ applied: true, space: saved });
      await flush();

      const newBody = app.field('n1', 'body');
      assert.strictEqual(newBody.value, 'uncommitted draft');
      assert.strictEqual(app.ops.length, 1, 'restore alone saves nothing');

      // Blur without typing: native change would not fire for
      // the programmatically restored value, so the shell must
      // commit the restored draft itself.
      newBody.fire('blur');
      await flush();
      assert.strictEqual(app.ops.length, 2);
      assert.strictEqual(app.ops[1].type, 'note.setBody');
      assert.strictEqual(app.ops[1].spaceId, 's1');
      assert.strictEqual(app.ops[1].payload.noteId, 'n1');
      assert.strictEqual(app.ops[1].payload.body, 'uncommitted draft');
    }
  );

  await check(
    'app: typing after a restore commits once, via native change',
    async () => {
      const app = await boot();
      const title = app.field('n1', 'title');
      title.value = 'Alpha edited';
      title.fire('change');
      const body = app.field('n1', 'body');
      body.value = 'uncommitted draft';
      body.focus();

      const saved = structuredClone(app.spaces.s1);
      saved.notes.n1.title = 'Alpha edited';
      app.resolveEdit({ applied: true, space: saved });
      await flush();

      const newBody = app.field('n1', 'body');
      newBody.value = 'uncommitted draft, continued';
      newBody.fire('change');
      newBody.fire('blur');
      await flush();
      assert.strictEqual(app.ops.length, 2, 'no double commit on blur');
      assert.strictEqual(app.ops[1].payload.body, 'uncommitted draft, continued');
    }
  );

  await check(
    'app: remote edit stands over unchanged focused field, blur queues nothing',
    async () => {
      const app = await boot();
      const title = app.field('n1', 'title');
      title.value = 'Alpha edited';
      title.fire('change');
      // Focus the body but type nothing: its value still equals
      // what was rendered into it.
      const body = app.field('n1', 'body');
      assert.strictEqual(body.value, 'first body');
      body.focus();
      body.selectionStart = 2;
      body.selectionEnd = 2;

      // The re-render carries a collaborator's body edit.
      const saved = structuredClone(app.spaces.s1);
      saved.notes.n1.title = 'Alpha edited';
      saved.notes.n1.body = 'remote body';
      app.resolveEdit({ applied: true, space: saved });
      await flush();

      const newBody = app.field('n1', 'body');
      assert.notStrictEqual(newBody, body, 'cards re-rendered');
      assert.strictEqual(
        newBody.value,
        'remote body',
        'unchanged focused value must not overwrite the remote edit'
      );
      assert.strictEqual(app.document.activeElement, newBody);
      assert.strictEqual(newBody.selectionStart, 2);

      newBody.fire('blur');
      await flush();
      assert.strictEqual(
        app.ops.length,
        1,
        'blur of an unchanged field queues no revert edit'
      );
    }
  );

  await check(
    'app: dirty draft survives remote-edit re-render and commits on blur',
    async () => {
      const app = await boot();
      const title = app.field('n1', 'title');
      title.value = 'Alpha edited';
      title.fire('change');
      const body = app.field('n1', 'body');
      body.value = 'my uncommitted draft';
      body.focus();

      const saved = structuredClone(app.spaces.s1);
      saved.notes.n1.title = 'Alpha edited';
      saved.notes.n1.body = 'remote body';
      app.resolveEdit({ applied: true, space: saved });
      await flush();

      const newBody = app.field('n1', 'body');
      assert.strictEqual(
        newBody.value,
        'my uncommitted draft',
        'genuinely dirty draft is preserved over the remote value'
      );
      assert.strictEqual(app.document.activeElement, newBody);
      assert.strictEqual(app.ops.length, 1, 'restore alone saves nothing');

      newBody.fire('blur');
      await flush();
      assert.strictEqual(app.ops.length, 2);
      assert.strictEqual(app.ops[1].type, 'note.setBody');
      assert.strictEqual(app.ops[1].payload.body, 'my uncommitted draft');
    }
  );

  await check(
    'app: Branch edge lands in the originating space after a switch',
    async () => {
      const app = await boot();
      app.button('Branch').fire('click');
      assert.strictEqual(app.ops.length, 1);
      assert.strictEqual(app.ops[0].type, 'note.create');
      assert.strictEqual(app.ops[0].spaceId, 's1');

      // Switch spaces while note.create is still pending.
      const buttons = app.byId.spaces.children.map((li) => li.children[0]);
      buttons[1].fire('click');
      await flush();
      assert.strictEqual(app.byId['space-name'].value, 'Two');

      const saved = structuredClone(app.spaces.s1);
      saved.notes['note-new'] = {
        id: 'note-new', title: '', body: '', x: 250, y: 90,
      };
      app.resolveEdit({ applied: true, space: saved });
      await flush();

      assert.strictEqual(app.ops.length, 2);
      assert.strictEqual(app.ops[1].type, 'edge.add');
      assert.strictEqual(
        app.ops[1].spaceId,
        's1',
        'edge.add must not follow the space switch'
      );
      assert.strictEqual(app.ops[1].payload.kind, 'branch');
      assert.strictEqual(app.ops[1].payload.fromId, 'n1');
      assert.strictEqual(app.ops[1].payload.toId, 'note-new');
    }
  );

  await check(
    'app: syncOne reload resolving after a space switch keeps new space',
    async () => {
      const app = await boot({ live: true });
      assert.strictEqual(app.byId['space-name'].value, 'One');

      // An edit triggers syncOne('s1') once signed in. Hold its
      // post-sync reload read (the second getSpace('s1') in
      // syncOne: initial read passes, reload is held).
      const gate = app.holdGetSpace('s1', 1);
      const title = app.field('n1', 'title');
      title.value = 'Alpha edited';
      title.fire('change');
      const saved = structuredClone(app.spaces.s1);
      saved.notes.n1.title = 'Alpha edited';
      app.resolveEdit({ applied: true, space: saved });
      await flush();
      assert.strictEqual(
        typeof gate.resolve,
        'function',
        'post-sync reload read is pending'
      );

      // Selection of space Two completes while the reload of
      // space One is still pending.
      const buttons = app.byId.spaces.children.map((li) => li.children[0]);
      buttons[1].fire('click');
      await flush();
      assert.strictEqual(app.byId['space-name'].value, 'Two');
      assert.strictEqual(app.field('n2', 'title').value, 'Beta');

      // The stale reload must not install/render space One
      // under the Two selection.
      gate.resolve();
      await flush();
      assert.strictEqual(app.byId['space-name'].value, 'Two');
      assert.strictEqual(app.field('n2', 'title').value, 'Beta');
      assert.strictEqual(app.field('n1', 'title'), undefined);
    }
  );

  await check(
    'app: planting space is excluded from sync until marker clears',
    async () => {
      const app = await boot({ live: true, planting: ['s2'] });
      await flush();
      assert.deepStrictEqual(app.ensured, ['s1'],
        'ensureSpace never runs for the half-planted space');
      assert.deepStrictEqual(app.synced, ['s1'],
        'syncAllSpaces pushes/pulls only the completed space');
    }
  );

  await check(
    'app: planting exclusion holds via localStorage if gardens.js missing',
    async () => {
      const app = await boot({
        live: true, planting: ['s2'], gardensMissing: true,
      });
      await flush();
      assert.deepStrictEqual(app.ensured, ['s1'],
        'ensureSpace never runs for the half-planted space');
      assert.deepStrictEqual(app.synced, ['s1'],
        'syncAllSpaces pushes/pulls only the completed space');
    }
  );

  await check(
    'app: oversized title is not queued; later valid edit still queues',
    async () => {
      const app = await boot();
      const title = app.field('n1', 'title');
      title.value = 'x'.repeat(1001);
      title.fire('change');
      await flush();
      assert.strictEqual(app.ops.length, 0, 'oversized title queued no op');
      assert.match(
        app.byId['sync-status'].textContent,
        /Title is too long \(max 1000 characters\); edit not saved/
      );
      assert.strictEqual(
        title.value.length,
        1001,
        'oversized text stays in the field to be shortened'
      );

      // The outbox is not poisoned: a valid edit (exactly at
      // the limit) queues normally afterwards.
      title.value = 'y'.repeat(1000);
      title.fire('change');
      await flush();
      assert.strictEqual(app.ops.length, 1);
      assert.strictEqual(app.ops[0].type, 'note.setTitle');
      assert.strictEqual(app.ops[0].payload.title.length, 1000);
    }
  );

  await check(
    'app: oversized body and space name are not queued',
    async () => {
      const app = await boot();
      const body = app.field('n1', 'body');
      body.value = 'x'.repeat(100001);
      body.fire('change');
      await flush();
      assert.strictEqual(app.ops.length, 0, 'oversized body queued no op');
      assert.match(
        app.byId['sync-status'].textContent,
        /Body is too long \(max 100000 characters\); edit not saved/
      );

      const name = app.byId['space-name'];
      name.value = 'z'.repeat(1001);
      name.fire('change');
      await flush();
      assert.strictEqual(app.ops.length, 0, 'oversized name queued no op');
      assert.match(
        app.byId['sync-status'].textContent,
        /Space name is too long \(max 1000 characters\); edit not saved/
      );

      // A valid rename still queues after the rejections.
      name.value = 'Renamed';
      name.fire('change');
      await flush();
      assert.strictEqual(app.ops.length, 1);
      assert.strictEqual(app.ops[0].type, 'space.rename');
      assert.strictEqual(app.ops[0].payload.name, 'Renamed');
    }
  );

  console.log('\n' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
