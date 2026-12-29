'use strict';
/*
 * Collaboration frontend suite (board #794, lane J): member
 * projection/privacy, invite validation + link round-trip,
 * presence expiry/throttle, remote-op activity attribution,
 * viewer affordance guard, stub transport invite lifecycle,
 * and the live AppSync transport against a mock fetch
 * (board #793 contract shapes, signed-out refusal, schema-
 * missing detection for the labelled-stub fallback).
 */
const assert = require('node:assert');
const Collab = require('../public/js/collab.js');

let checks = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    checks += 1;
    console.log('ok - ' + name);
  });
}

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

async function main() {
  await check('normalizeMembers whitelists fields, drops email/id leaks', () => {
    const out = Collab.normalizeMembers({
      me: {
        userId: 'u1', role: 'owner', displayName: 'Wren',
        color: 'petal', email: 'wren@example.com',
      },
      members: [
        { userId: 'u1', role: 'owner', displayName: 'Wren', color: 'petal' },
        {
          userId: 'u2', role: 'viewer', displayName: 'ada@example.com',
          color: 'red; background:url(x)', email: 'ada@example.com',
        },
        { userId: 'u2', role: 'editor', displayName: 'Dupe', color: 'dew' },
        { userId: 'u3', role: 'admin', displayName: 'Bad role' },
        { role: 'editor', displayName: 'No id' },
        null,
      ],
    });
    assert.strictEqual(out.me.role, 'owner');
    assert.strictEqual(out.members.length, 2);
    assert.strictEqual(out.members[1].displayName, 'A gardener',
      'email-shaped display name refused');
    assert.strictEqual(out.members[1].color, '#437c48',
      'non-allowlisted colour falls back to palette leaf');
    assert.ok(!JSON.stringify(out).includes('@example.com'));
    // Merged backend (board #815/#816): bare array, me by sub.
    const live = Collab.normalizeMembers([
      { userId: 'u1', role: 'owner', displayName: 'Wren', color: 'petal' },
      { userId: 'u2', role: 'viewer', displayName: 'Ada', color: 'clay' },
    ], 'u2');
    assert.strictEqual(live.me.userId, 'u2');
    assert.strictEqual(live.me.role, 'viewer');
    assert.strictEqual(Collab.normalizeMembers([], 'u9').me, null);
    const jwt = 'h.' + Buffer.from(JSON.stringify({ sub: 'u2' }))
      .toString('base64url') + '.s';
    assert.strictEqual(Collab.subjectFromIdToken(jwt), 'u2');
    assert.strictEqual(Collab.subjectFromIdToken('id-token-123'), null);
    assert.strictEqual(Collab.subjectFromIdToken(null), null);
  });

  await check('display name / colour sanitizers cap and allowlist', () => {
    assert.strictEqual(Collab.sanitizeDisplayName('<b>Ada</b>  Lovelace'),
      'b Ada /b Lovelace');
    assert.strictEqual(Collab.sanitizeDisplayName('x'.repeat(200)).length, 60);
    assert.strictEqual(Collab.sanitizeDisplayName('https://evil.example'),
      'A gardener');
    assert.strictEqual(Collab.sanitizeDisplayName(null), 'A gardener');
    assert.strictEqual(Collab.sanitizeColor('#A1B2C3'), '#a1b2c3');
    assert.strictEqual(Collab.sanitizeColor('dew'), '#2e7d9b');
    assert.strictEqual(Collab.sanitizeColor('__proto__'), '#437c48');
  });

  await check('role capabilities: viewer cannot edit, only owner manages', () => {
    assert.strictEqual(Collab.canEdit('owner'), true);
    assert.strictEqual(Collab.canEdit('editor'), true);
    assert.strictEqual(Collab.canEdit('viewer'), false);
    assert.strictEqual(Collab.canEdit(null), false);
    assert.strictEqual(Collab.canManage('owner'), true);
    assert.strictEqual(Collab.canManage('editor'), false);
    assert.strictEqual(Collab.canManage('viewer'), false);
  });

  await check('invite validation + link build/parse round-trip', () => {
    assert.deepStrictEqual(
      Collab.validateInvite(' Ada@Example.com ', 'viewer'),
      { email: 'ada@example.com', role: 'viewer', errors: [] });
    assert.ok(Collab.validateInvite('nope', 'editor').errors.length);
    assert.ok(Collab.validateInvite('a@b.co', 'owner').errors.length,
      'owner is never an invite role');
    const link = Collab.buildInviteLink(
      'https://example.com/app/?old=1#frag', 'tok en+/=');
    assert.strictEqual(link,
      'https://example.com/app/?invite=tok%20en%2B%2F%3D');
    assert.strictEqual(Collab.parseInviteToken('?invite=tok%20en%2B%2F%3D'),
      'tok en+/=');
    assert.strictEqual(Collab.parseInviteToken('?other=1'), null);
    assert.strictEqual(Collab.parseInviteToken('?invite=%E0%A4%A'), null);
    assert.strictEqual(Collab.parseInviteToken(null), null);
  });

  await check('presence: self/stale/malformed dropped, coords clamped', () => {
    const now = 1000000;
    const out = Collab.normalizePresence([
      { userId: 'me', displayName: 'Me', x: 1, y: 2, updatedAt: now },
      {
        userId: 'u2', displayName: 'Ada', color: 'clay',
        x: 123.6, y: -5, selectedNoteId: 'note-1', updatedAt: now - 5000,
      },
      { userId: 'u3', displayName: 'Stale', x: 0, y: 0, updatedAt: now - 30001 },
      {
        userId: 'u4', displayName: 'Fading', x: 'east', y: NaN,
        selectedNoteId: 42, updatedAt: now - 15000,
      },
      { userId: 'u2', displayName: 'Dupe', updatedAt: now },
      { userId: 'u5', displayName: 'Future', x: 1, y: 1, updatedAt: now + 999999 },
      null, { displayName: 'No id', updatedAt: now },
    ], { now, selfId: 'me' });
    assert.deepStrictEqual(out.map((p) => p.userId), ['u2', 'u4', 'u5']);
    assert.strictEqual(out[0].x, 124);
    const backend = Collab.normalizePresence([{
      userId: 'u9', displayName: 'Bo', color: 'dew',
      cursorX: 7, cursorY: 8, selectedNoteId: 'n2',
      heartbeatAt: now - 1000,
    }], { now, selfId: 'me' });
    assert.deepStrictEqual(
      [backend[0].x, backend[0].y, backend[0].updatedAt],
      [7, 8, now - 1000], 'backend cursor/heartbeatAt names mapped');
    assert.strictEqual(out[0].y, 0);
    assert.strictEqual(out[0].fading, false);
    assert.strictEqual(out[1].x, null);
    assert.strictEqual(out[1].selectedNoteId, null);
    assert.strictEqual(out[1].fading, true, 'stale presence fades before TTL');
    assert.strictEqual(out[2].updatedAt, now, 'future timestamp clamped');
  });

  await check('heartbeat throttle: <=1/2s, only open+visible space', () => {
    const base = { spaceId: 's1', hidden: false, lastSentAt: 10000 };
    assert.strictEqual(Collab.shouldHeartbeat({ ...base, now: 10000 }), false);
    assert.strictEqual(Collab.shouldHeartbeat({ ...base, now: 11999 }), false);
    assert.strictEqual(Collab.shouldHeartbeat({ ...base, now: 12000 }), true);
    assert.strictEqual(Collab.shouldHeartbeat(
      { spaceId: null, hidden: false, lastSentAt: 0, now: 99999 }), false);
    assert.strictEqual(Collab.shouldHeartbeat(
      { spaceId: 's1', hidden: true, lastSentAt: 0, now: 99999 }), false);
    assert.strictEqual(Collab.shouldHeartbeat(
      { spaceId: 's1', hidden: false, lastSentAt: 0, now: 1 }), true);
  });

  await check('activity attribution: display name only, own ops silent', () => {
    const byId = {
      u2: { userId: 'u2', displayName: 'Ada', color: '#da612c' },
    };
    assert.deepStrictEqual(Collab.activityForOp(
      { type: 'note.move', actorId: 'u2', payload: { noteId: 'n1' } },
      byId, 'me'),
    { text: 'Ada moved a note.', noteId: 'n1', color: '#da612c' });
    assert.strictEqual(Collab.activityForOp(
      { type: 'note.move', actorId: 'me', payload: { noteId: 'n1' } },
      byId, 'me'), null);
    assert.strictEqual(Collab.activityForOp(
      { type: 'note.explode', actorId: 'u2', payload: {} }, byId, 'me'),
    null, 'unknown op types get no activity line');
    const stranger = Collab.activityForOp(
      { type: 'space.rename', actorId: 'ghost-id', payload: {} }, byId, 'me');
    assert.strictEqual(stranger.text, 'A collaborator renamed the space.');
    assert.ok(!stranger.text.includes('ghost-id'));
  });

  await check('viewer guard covers every edit affordance', () => {
    for (const affordance of Collab.VIEWER_DISABLED) {
      assert.strictEqual(Collab.viewerBlocks('viewer', affordance), true,
        affordance);
      assert.strictEqual(Collab.viewerBlocks('editor', affordance), false);
      assert.strictEqual(Collab.viewerBlocks('owner', affordance), false);
      assert.strictEqual(Collab.viewerBlocks(null, affordance), false);
    }
    for (const required of ['add-note', 'space-name', 'note-title',
      'note-body', 'note-branch', 'note-delete', 'note-drag']) {
      assert.ok(Collab.VIEWER_DISABLED.includes(required), required);
    }
  });

  await check('poll backoff grows and caps', () => {
    assert.strictEqual(Collab.backoffMs(0), 3000);
    assert.strictEqual(Collab.backoffMs(1), 3000);
    assert.strictEqual(Collab.backoffMs(2), 6000);
    assert.strictEqual(Collab.backoffMs(3), 12000);
    assert.strictEqual(Collab.backoffMs(99), 60000);
  });

  await check('stub transport: invite lifecycle is email-bound, single-use', async () => {
    let now = 1000000;
    const stub = Collab.createStubTransport({
      storage: fakeStorage(), now: () => now,
    });
    assert.strictEqual(stub.stub, true);
    const before = await stub.members('space-1');
    assert.strictEqual(before.me.role, 'owner');

    const invite = await stub.createInvite('space-1', 'Ada@Example.com', 'viewer');
    assert.ok(invite.token);
    const pending = await stub.listInvites('space-1');
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].email, 'ada@example.com');
    assert.strictEqual(pending[0].token, undefined,
      'pending list never re-exposes the token');

    await assert.rejects(
      stub.acceptInvite(invite.token, { email: 'mallory@example.com' }),
      /invited email/);
    const accepted = await stub.acceptInvite(
      invite.token, { email: 'ada@example.com' });
    assert.deepStrictEqual(accepted, {
      spaceId: 'space-1', role: 'viewer',
      spaceName: null, spaceTheme: null,
    }, 'stub accept: no server metadata, fallback shape');
    await assert.rejects(
      stub.acceptInvite(invite.token, { email: 'ada@example.com' }),
      /invalid, used, or expired/, 'single-use');
    assert.strictEqual((await stub.members('space-1')).me.role, 'viewer',
      'joined role sticks for the space');

    const second = await stub.createInvite('space-1', 'bo@example.com', 'editor');
    await stub.revokeInvite('space-1', second.inviteId);
    await assert.rejects(
      stub.acceptInvite(second.token, { email: 'bo@example.com' }),
      /invalid, used, or expired/, 'revoked invite cannot be accepted');

    const third = await stub.createInvite('space-1', 'cy@example.com', 'editor');
    now += 8 * 24 * 3600 * 1000;
    await assert.rejects(
      stub.acceptInvite(third.token, { email: 'cy@example.com' }),
      /invalid, used, or expired/, 'expired invite cannot be accepted');
    assert.deepStrictEqual(await stub.heartbeat('space-1', { x: 1, y: 2 }), []);
  });

  await check('live transport: GraphQL shapes + auth header', async () => {
    const calls = [];
    const fetchMock = (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, headers: init.headers, body });
      let data = {};
      if (body.query.includes('listSpaceMembers')) {
        data = {
          listSpaceMembers: [
            { spaceId: 's1', userId: 'u1', role: 'editor', displayName: 'Wren', color: 'dew', joinedAt: 't' },
            { spaceId: 's1', userId: 'u2', role: 'viewer', displayName: 'Ada', color: 'clay', joinedAt: 't' },
          ],
        };
      } else if (body.query.includes('updateSpaceMember')) {
        data = { updateSpaceMember: {
          spaceId: 's1', userId: 'u2', role: 'editor',
          displayName: 'Ada', color: 'clay', joinedAt: 't' } };
      } else if (body.query.includes('acceptSpaceInvite')) {
        data = { acceptSpaceInvite: {
          spaceId: 's1', userId: 'u1', role: 'viewer',
          displayName: null, color: null, joinedAt: 't',
          spaceName: 'Fern Hollow', spaceTheme: 'dark' } };
      } else if (body.query.includes('heartbeatPresence')) {
        data = {
          heartbeatPresence: {
            throttled: false,
            presence: [{
              spaceId: 's1', userId: 'u2', displayName: 'Ada',
              color: 'clay', cursorX: 10, cursorY: 20,
              selectedNoteId: 'n1', heartbeatAt: 123,
            }],
          },
        };
      } else if (body.query.includes('opsSince')) {
        data = {
          opsSince: {
            spaceId: 's1', headSeq: 2, hasMore: false,
            ops: [JSON.stringify({
              v: 1, opId: 'op-1', spaceId: 's1', actorId: 'u2',
              type: 'note.move', payload: { noteId: 'n1', x: 1, y: 2 },
              seq: 2,
            })],
          },
        };
      } else if (body.query.includes('createSpaceInvite')) {
        data = {
          createSpaceInvite: {
            inviteId: 'i1', token: 'secret-token',
            email: 'ada@example.com', role: 'viewer', expiresAt: 'soon',
          },
        };
      }
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ data }),
      });
    };
    const idToken = 'h.' + Buffer.from(
      JSON.stringify({ sub: 'u1' })).toString('base64url') + '.s';
    const live = Collab.createLiveTransport({
      config: { graphqlUrl: 'https://example.appsync.test/graphql' },
      fetch: fetchMock,
      getIdToken: () => Promise.resolve(idToken),
    });
    const members = await live.members('s1');
    assert.strictEqual(members.me.role, 'editor',
      'me derived from ID-token sub against member array');
    assert.strictEqual(members.members.length, 2);
    const presence = await live.heartbeat('s1',
      { x: 5.4, y: -1, selectedNoteId: 'n9' });
    assert.strictEqual(presence[0].userId, 'u2');
    assert.deepStrictEqual(calls[1].body.variables,
      { spaceId: 's1', cursorX: 5, cursorY: 0, selectedNoteId: 'n9' },
      'heartbeat uses backend cursorX/cursorY names');
    const role = await live.setRole('s1', 'u2', 'editor');
    assert.strictEqual(role.role, 'editor');
    assert.ok(calls[2].body.query.includes('updateSpaceMember'));
    const accepted = await live.acceptInvite('tok');
    assert.deepStrictEqual(
      [accepted.spaceId, accepted.role, accepted.spaceName,
        accepted.spaceTheme],
      ['s1', 'viewer', 'Fern Hollow', 'dark'],
      'accept result carries server space name/theme (board #823)');
    assert.ok(calls[3].body.query.includes('spaceName') &&
      calls[3].body.query.includes('spaceTheme'),
      'accept query requests spaceName/spaceTheme');
    const page = await live.opsSince('s1', 1, 200);
    assert.strictEqual(page.ops[0].actorId, 'u2',
      'AWSJSON-string ops parsed back');
    const invite = await live.createInvite('s1', 'Ada@Example.com', 'viewer');
    assert.strictEqual(invite.token, 'secret-token');
    assert.strictEqual(calls[5].body.variables.email, 'ada@example.com');
    for (const call of calls) {
      assert.strictEqual(call.headers.Authorization, idToken);
    }
  });

  await check('live transport: signed-out refuses, schema-missing detected', async () => {
    const signedOut = Collab.createLiveTransport({
      config: { graphqlUrl: 'https://example.appsync.test/graphql' },
      fetch: () => Promise.reject(new Error('must not fetch')),
      getIdToken: () => Promise.resolve(null),
    });
    await assert.rejects(signedOut.members('s1'),
      (err) => err.code === 'SIGNED_OUT');

    const noSchema = Collab.createLiveTransport({
      config: { graphqlUrl: 'https://example.appsync.test/graphql' },
      fetch: () => Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          errors: [{
            errorType: 'ValidationError',
            message: 'Cannot query field "listSpaceMembers" on type "Query".',
          }],
        }),
      }),
      getIdToken: () => Promise.resolve('tok'),
    });
    const err = await noSchema.members('s1').then(
      () => null, (e) => e);
    assert.ok(err && Collab.isSchemaMissingError(err),
      'pre-#793 schema triggers labelled stub fallback');
    assert.strictEqual(Collab.isSchemaMissingError(
      new Error('Network request failed')), false);
  });

  await check('findNoteField: untrusted ids never enter a selector', () => {
    const fields = [
      { dataset: { noteId: 'plain' } },
      { dataset: { noteId: 'a\\b"c]' } },
    ];
    let seenSelector = null;
    const root = {
      querySelectorAll: (sel) => { seenSelector = sel; return fields; },
    };
    assert.strictEqual(Collab.findNoteField(root, 'a\\b"c]'), fields[1]);
    assert.strictEqual(seenSelector, '[data-note-id]',
      'selector is static; the id is compared as data');
    assert.strictEqual(Collab.findNoteField(root, 'missing'), null);
    assert.strictEqual(Collab.findNoteField(null, 'plain'), null);
    assert.strictEqual(Collab.findNoteField(root, null), null);
  });

  await check('mount: viewer guard, presence render, owner invite form', async () => {
    // Minimal fake DOM (same spirit as tests/app.test.cjs) with
    // just enough selector support for collab.js mount paths.
    function matchesSimple(node, sel) {
      const attr = /\[([a-z-]+)(?:="([^"]*)")?\]/.exec(sel);
      if (attr) {
        const value = attr[1] === 'data-note-id'
          ? node.dataset.noteId : node.attrs[attr[1]];
        if (value == null) return false;
        if (attr[2] != null && String(value) !== attr[2]) return false;
        sel = sel.replace(attr[0], '');
      }
      const id = /#([a-z-]+)/.exec(sel);
      if (id) {
        if (node.id !== id[1]) return false;
        sel = sel.replace(id[0], '');
      }
      const classes = sel.match(/\.[a-z-]+/g) || [];
      for (const cls of classes) {
        if (!node.classList.contains(cls.slice(1))) return false;
        sel = sel.replace(cls, '');
      }
      if (sel && node.tagName !== sel.toUpperCase()) return false;
      return true;
    }
    function matches(node, selector) {
      return selector.split(',').some((part) => {
        const pieces = part.trim().split(/\s+/);
        if (!matchesSimple(node, pieces[pieces.length - 1])) return false;
        let ancestor = node.parent;
        for (let i = pieces.length - 2; i >= 0; i -= 1) {
          while (ancestor && !matchesSimple(ancestor, pieces[i])) {
            ancestor = ancestor.parent;
          }
          if (!ancestor) return false;
          ancestor = ancestor.parent;
        }
        return true;
      });
    }
    class El {
      constructor(tag, doc) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = doc;
        this.children = [];
        this.parent = null;
        this.dataset = {};
        this.attrs = {};
        this.listeners = {};
        this.id = '';
        this.hidden = false;
        this.disabled = false;
        this.readOnly = false;
        this.value = '';
        this._text = '';
        this._classes = new Set();
        const self = this;
        this.classList = {
          add: (c) => self._classes.add(c),
          remove: (c) => self._classes.delete(c),
          contains: (c) => self._classes.has(c),
          toggle: (c, force) => {
            if (force) self._classes.add(c); else self._classes.delete(c);
          },
        };
        this.style = {
          setProperty: (k, v) => { self.style[k] = v; },
          removeProperty: (k) => { delete self.style[k]; },
        };
      }
      get className() { return [...this._classes].join(' '); }
      set className(v) {
        this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
      }
      get textContent() {
        return this._text + this.children.map((c) => c.textContent).join('');
      }
      set textContent(v) { this._text = String(v); this.children = []; }
      appendChild(child) {
        child.parent = this;
        this.children.push(child);
        return child;
      }
      replaceChildren() { this.children = []; }
      remove() {
        if (this.parent) {
          this.parent.children =
            this.parent.children.filter((c) => c !== this);
          this.parent = null;
        }
      }
      addEventListener(type, fn) {
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      }
      setAttribute(name, value) { this.attrs[name] = String(value); }
      getAttribute(name) {
        return name in this.attrs ? this.attrs[name] : null;
      }
      querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (matches(child, selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      }
      closest(selector) {
        let node = this;
        while (node) {
          if (matches(node, selector)) return node;
          node = node.parent;
        }
        return null;
      }
      select() {}
      click() { (this.listeners.click || []).forEach((fn) => fn({})); }
    }

    async function bootMount(role, overrides) {
      overrides = overrides || {};
      const docListeners = {};
      const doc = {
        hidden: false,
        body: null,
        createElement: (tag) => new El(tag, doc),
        getElementById: (id) => byId[id] || null,
        addEventListener: (type, fn, capture) => {
          (docListeners[type] = docListeners[type] || [])
            .push({ fn, capture });
        },
      };
      const byId = {};
      function reg(id, tag, parent) {
        const node = new El(tag || 'div', doc);
        node.id = id;
        byId[id] = node;
        if (parent) parent.appendChild(node);
        return node;
      }
      doc.body = new El('body', doc);
      const spaces = reg('spaces', 'ul', doc.body);
      const spaceBtn = new El('button', doc);
      spaceBtn.textContent = 'One (1)';
      spaceBtn.setAttribute('aria-current', 'true');
      const li = new El('li', doc);
      li.appendChild(spaceBtn);
      spaces.appendChild(li);
      const collabRoot = reg('collab', 'section', doc.body);
      const addNote = reg('add-note', 'button', doc.body);
      const spaceName = reg('space-name', 'input', doc.body);
      reg('collab-activity', 'p', doc.body);
      const canvas = reg('canvas', 'div', doc.body);
      const notes = reg('notes', 'div', canvas);
      reg('presence-layer', 'div', canvas);
      const card = new El('article', doc);
      card.className = 'note';
      const drag = new El('div', doc);
      drag.className = 'drag';
      card.appendChild(drag);
      const title = new El('input', doc);
      title.dataset.noteId = overrides.noteId || 'n1';
      title.dataset.field = 'title';
      card.appendChild(title);
      const row = new El('div', doc);
      row.className = 'row';
      const branch = new El('button', doc);
      branch.textContent = 'Branch';
      row.appendChild(branch);
      card.appendChild(row);
      notes.appendChild(card);

      let tick = null;
      const putSpaces = [];
      const win = {
        document: doc,
        location: { search: overrides.search || '', origin: 'https://x.test', pathname: '/' },
        navigator: {},
        localStorage: fakeStorage(),
        setInterval: (fn) => { tick = fn; return 1; },
        setTimeout: (fn) => { fn(); return 1; },
        addEventListener: () => {},
        TrellisStorage: {
          openStore: () => Promise.resolve({
            listSpaces: () => Promise.resolve(
              [{ id: 's1', name: 'One', noteCount: 1 }]),
            getCursor: () => Promise.resolve(0),
            getSpace: () => Promise.resolve(null),
            putSpace: (space) => {
              putSpaces.push(space);
              return Promise.resolve(space);
            },
          }),
        },
        TrellisModel: { createSpace: (o) => o },
      };
      doc.defaultView = win;
      let pendingInvites = [];
      const transport = {
        live: true, stub: false,
        members: overrides.members ||
          (() => Promise.resolve(Collab.normalizeMembers({
          me: { userId: 'me', role, displayName: 'Me', color: 'leaf' },
          members: [
            { userId: 'me', role, displayName: 'Me', color: 'leaf' },
            { userId: 'u2', role: 'editor', displayName: 'Ada', color: 'clay' },
          ],
          }))),
        listInvites: () => Promise.resolve(pendingInvites),
        createInvite: (spaceId, email, inviteRole) => {
          pendingInvites = [{
            inviteId: 'i1', email, role: inviteRole,
            expiresAt: Date.now() + 60000,
          }];
          return Promise.resolve({
            inviteId: 'i1', token: 'tok-123', email, role: inviteRole,
          });
        },
        heartbeat: overrides.heartbeat || (() => Promise.resolve([{
          userId: 'u2', displayName: 'Ada', color: 'clay',
          x: 30, y: 40, selectedNoteId: overrides.presenceNoteId || 'n1',
          updatedAt: Date.now(),
        }])),
        opsSince: () => Promise.resolve(
          { ops: [], headSeq: 0, hasMore: false }),
        acceptInvite: overrides.acceptInvite ||
          (() => Promise.reject(new Error('no accept stub'))),
      };
      // collab.js mount reads window globals via ownerDocument
      // defaultView; Node has no window, so pass transport and
      // rely on doc.defaultView for the rest.
      const mounted = Collab.mount(collabRoot, { transport });
      for (let i = 0; i < 10; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return {
        doc, byId, addNote, spaceName, title, branch, drag, card,
        collabRoot, tick: () => tick && tick(), docListeners,
        mounted, putSpaces,
      };
    }

    const flush = async () => {
      for (let i = 0; i < 10; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };

    // Viewer: every edit affordance neutralised, presence shown.
    const viewer = await bootMount('viewer');
    assert.strictEqual(viewer.addNote.hidden, true);
    assert.strictEqual(viewer.addNote.disabled, true);
    assert.strictEqual(viewer.spaceName.readOnly, true);
    assert.strictEqual(viewer.title.readOnly, true);
    assert.strictEqual(viewer.branch.hidden, true);
    assert.strictEqual(viewer.branch.disabled, true);
    assert.ok(viewer.drag.classList.contains('collab-no-drag'));
    assert.ok(viewer.collabRoot.textContent.includes('read-only'));
    assert.ok(viewer.collabRoot.textContent.includes('Ada'));
    // Capture guard blocks a viewer click on Branch.
    let prevented = false;
    let stopped = false;
    for (const entry of viewer.docListeners.click || []) {
      entry.fn({
        target: viewer.branch,
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
      });
    }
    assert.ok(prevented && stopped, 'viewer click capture-blocked');
    // Heartbeat tick renders Ada's cursor + selection tag.
    viewer.tick();
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const layer = viewer.byId['presence-layer'];
    assert.strictEqual(layer.children.length, 1);
    assert.ok(layer.textContent.includes('Ada'));
    assert.ok(viewer.card.classList.contains('collab-selected'));

    // Owner: affordances live, invite form present.
    const owner = await bootMount('owner');
    assert.strictEqual(owner.addNote.hidden, false);
    assert.strictEqual(owner.title.readOnly, false);
    assert.ok(owner.collabRoot.textContent.includes('Invite by email'));
    assert.ok(owner.collabRoot.textContent.includes('Create invite link'));

    // Created invite link survives the refreshInvites re-render
    // (board #818 P1: the single-use token is shown once and
    // listed invites omit it, so wiping it loses the invite).
    const emailInput = owner.collabRoot.querySelectorAll('input')
      .find((n) => n.type === 'email');
    emailInput.value = 'ada@example.com';
    owner.collabRoot.querySelectorAll('select')
      .find((n) => n.attrs['aria-label'] === 'Invite role').value = 'editor';
    owner.collabRoot.querySelectorAll('button')
      .find((n) => n.textContent === 'Create invite link').click();
    await flush();
    assert.ok(owner.collabRoot.textContent.includes('Pending invites'),
      'post-create refresh re-rendered the panel');
    const linkInput = owner.collabRoot.querySelectorAll('input')
      .find((n) => n.value.includes('invite=tok-123'));
    assert.ok(linkInput, 'generated invite link survives re-render');
    assert.strictEqual(linkInput.hidden, false);
    const copyBtn = owner.collabRoot.querySelectorAll('button')
      .find((n) => n.textContent === 'Copy invite link');
    assert.strictEqual(copyBtn.hidden, false);

    // Membership retries after sign-in without a space switch
    // or reload (board #818 P1: signed-out load left me null
    // and nothing re-asked).
    let memberCalls = 0;
    const retry = await bootMount('owner', {
      members: () => {
        memberCalls += 1;
        if (memberCalls === 1) {
          const err = new Error('Sign in to use collaboration.');
          err.code = 'SIGNED_OUT';
          return Promise.reject(err);
        }
        return Promise.resolve(Collab.normalizeMembers({
          me: { userId: 'me', role: 'owner', displayName: 'Me', color: 'leaf' },
          members: [
            { userId: 'me', role: 'owner', displayName: 'Me', color: 'leaf' },
          ],
        }));
      },
    });
    assert.ok(!retry.collabRoot.textContent.includes('Invite by email'),
      'signed out: no owner invite form yet');
    assert.ok(retry.mounted.state.membersRetryAt > Date.now(),
      'membership retry scheduled with backoff');
    retry.mounted.state.membersRetryAt = 0; // backoff elapsed; user signed in
    retry.tick();
    await flush();
    assert.strictEqual(memberCalls, 2, 'tick retried members()');
    assert.ok(retry.collabRoot.textContent.includes('Invite by email'),
      'membership picked up without space switch/reload');

    // Two collaborators selecting the same note: repainting
    // presence must leave exactly the current tags, not leak
    // one stale tag per repaint (board #820 P2: cleanup
    // removed only the first tag per card).
    let selectors = [
      { userId: 'u2', displayName: 'Ada', color: 'clay',
        x: 30, y: 40, selectedNoteId: 'n1', updatedAt: Date.now() },
      { userId: 'u3', displayName: 'Ben', color: 'dew',
        x: 50, y: 60, selectedNoteId: 'n1', updatedAt: Date.now() },
    ];
    const duo = await bootMount('editor', {
      heartbeat: () => Promise.resolve(selectors.map((person) =>
        ({ ...person, updatedAt: Date.now() }))),
    });
    for (let repaint = 0; repaint < 4; repaint += 1) {
      duo.mounted.state.lastHeartbeatAt = 0; // throttle elapsed
      duo.tick();
      await flush();
      const tags = duo.card.querySelectorAll('.collab-selection-tag');
      assert.strictEqual(tags.length, 2,
        `repaint ${repaint}: exactly the two current tags`);
      assert.deepStrictEqual(tags.map((t) => t.textContent),
        ['Ada', 'Ben']);
    }
    selectors = []; // both collaborators leave
    duo.mounted.state.lastHeartbeatAt = 0;
    duo.tick();
    await flush();
    assert.strictEqual(
      duo.card.querySelectorAll('.collab-selection-tag').length, 0,
      'no stale selection tags after collaborators leave');
    assert.ok(!duo.card.classList.contains('collab-selected'));

    // Owner role change reaches an open client without a
    // space switch (board #820 P2: maybeRetryMembers used to
    // early-return once `me` was set, so a promoted viewer
    // stayed read-only and a demoted editor kept editing).
    let currentRole = 'viewer';
    let revalidateCalls = 0;
    const promoted = await bootMount('viewer', {
      members: () => {
        revalidateCalls += 1;
        return Promise.resolve(Collab.normalizeMembers({
          me: { userId: 'me', role: currentRole,
            displayName: 'Me', color: 'leaf' },
          members: [
            { userId: 'me', role: currentRole,
              displayName: 'Me', color: 'leaf' },
          ],
        }));
      },
    });
    assert.strictEqual(promoted.title.readOnly, true);
    assert.ok(promoted.mounted.state.membersRetryAt > Date.now(),
      'known membership schedules periodic revalidation');
    promoted.tick(); // interval not elapsed: no stacked call
    await flush();
    assert.strictEqual(revalidateCalls, 1,
      'revalidation is throttled, not per-tick');
    currentRole = 'editor'; // owner promotes us
    promoted.mounted.state.membersRetryAt = 0; // interval elapsed
    promoted.tick();
    await flush();
    assert.strictEqual(revalidateCalls, 2, 'tick revalidated members()');
    assert.strictEqual(promoted.mounted.state.me.role, 'editor');
    assert.strictEqual(promoted.title.readOnly, false,
      'promoted viewer can edit without a space switch');
    assert.strictEqual(promoted.addNote.hidden, false);
    assert.ok(!promoted.collabRoot.textContent.includes('read-only'));
    currentRole = 'viewer'; // owner demotes us back
    promoted.mounted.state.membersRetryAt = 0;
    promoted.tick();
    await flush();
    assert.strictEqual(promoted.title.readOnly, true,
      'demoted editor is read-only without a space switch');
    assert.ok(promoted.collabRoot.textContent.includes('read-only'));
    // Hidden tab: no revalidation traffic; picked up on return.
    currentRole = 'editor';
    promoted.doc.hidden = true;
    promoted.mounted.state.membersRetryAt = 0;
    promoted.tick();
    await flush();
    assert.strictEqual(promoted.mounted.state.me.role, 'viewer',
      'hidden tab does not revalidate');
    promoted.doc.hidden = false;
    promoted.tick();
    await flush();
    assert.strictEqual(promoted.mounted.state.me.role, 'editor',
      'revalidation resumes when tab visible again');

    // Unchanged revalidation must not re-render the panel and
    // wipe a half-typed invite email.
    const steady = await bootMount('owner');
    steady.tick(); // settle presence render first
    await flush();
    const steadyEmail = steady.collabRoot.querySelectorAll('input')
      .find((n) => n.type === 'email');
    steadyEmail.value = 'half-typed@example.com';
    steady.mounted.state.membersRetryAt = 0;
    steady.tick();
    await flush();
    assert.strictEqual(
      steady.collabRoot.querySelectorAll('input')
        .find((n) => n.type === 'email').value,
      'half-typed@example.com',
      'unchanged revalidation preserves invite input');

    // Accept panel materialises the shell with the server
    // name/theme from the accept result (board #823), and
    // falls back to 'Shared garden' only when truly absent.
    for (const [result, expected] of [
      [{ spaceId: 's-shared', role: 'editor',
        spaceName: 'Fern Hollow', spaceTheme: 'dark' },
       { id: 's-shared', name: 'Fern Hollow', theme: 'dark' }],
      [{ spaceId: 's-shared', role: 'viewer',
        spaceName: null, spaceTheme: null },
       { id: 's-shared', name: 'Shared garden', theme: null }],
    ]) {
      const accepting = await bootMount('viewer', {
        search: '?invite=tok-accept',
        acceptInvite: () => Promise.resolve(result),
      });
      accepting.collabRoot.querySelectorAll('button')
        .find((n) => n.textContent === 'Accept invite').click();
      await flush();
      assert.deepStrictEqual(accepting.putSpaces, [expected],
        'accepted shell uses returned metadata / fallback');
    }

    // Backslash/quote-bearing presence note id matches by
    // dataset scan instead of throwing in querySelector.
    const tricky = await bootMount('viewer', {
      noteId: 'n\\1"', presenceNoteId: 'n\\1"',
    });
    tricky.tick();
    await flush();
    assert.ok(tricky.card.classList.contains('collab-selected'),
      'untrusted selectedNoteId matched safely');
  });


  console.log(`\ncollab: ${checks} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
