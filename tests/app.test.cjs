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
 *     edge.add to the new space (board #702).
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
async function boot() {
  const spaces = {
    s1: space('s1', 'One', 'n1', 'Alpha', 'first body'),
    s2: space('s2', 'Two', 'n2', 'Beta', 'second body'),
  };
  let resolveEdit = null;
  const ops = [];
  const store = {
    deviceId: () => Promise.resolve('device-1'),
    listSpaces: () =>
      Promise.resolve([
        { id: 's1', name: 'One', noteCount: 1 },
        { id: 's2', name: 'Two', noteCount: 1 },
      ]),
    getSpace: (id) => Promise.resolve(structuredClone(spaces[id])),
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
    TrellisSync: {},
    TrellisAuthUi: {},
    TrellisBackend: {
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
    field,
    button,
    spaces,
    resolveEdit: (result) => resolveEdit(result),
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

  console.log('\n' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
