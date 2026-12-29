/*
 * Trellis collaboration frontend (board #794, lane J, #617 P3).
 *
 * Invite/member management, presence cursors/selection, live
 * remote-op apply with attribution, and viewer read-only mode,
 * layered over the app shell without touching app.js, gardens.js
 * or model/oplog internals: this module mounts into the
 * #collab / #presence-layer / #collab-activity mounts in
 * index.html, reads the current space from the spaces rail
 * (button order = storage listSpaces order, name-verified),
 * applies pulled ops through the public storage applyRemote,
 * and asks the shell to re-render by re-selecting the current
 * space. Viewer mode disables/hides every edit affordance in
 * the DOM and capture-blocks the events behind them; that is
 * UI honesty only — the backend role check on appendOps is
 * the enforcement (viewers pull/subscribe, never append).
 *
 * Transport contract (backend lane board #793, merged PR #20;
 * aligned board #815/#816): AppSync operations
 * listSpaceMembers / createSpaceInvite / listSpaceInvites /
 * revokeSpaceInvite / acceptSpaceInvite / updateSpaceMember /
 * removeSpaceMember / heartbeatPresence,
 * all authenticated, plus the existing opsSince cursor pull
 * for live apply (subscription onOp is an optimization only;
 * cursor pull is the correctness path, so this client polls
 * opsSince every 3s while a shared space is open instead of
 * holding a socket). Presence heartbeat is throttled to at
 * most one send per 2s and only while a space is open and
 * the tab is visible; presence is ephemeral (30s TTL) and
 * never enters the op log.
 *
 * When amplify_outputs.json is absent, or the deployed schema
 * does not have the collab operations yet (#793 unmerged /
 * not redeployed), the UI falls back to a clearly labelled
 * local stub: members/invites live in this browser's
 * localStorage, invite links only work on this device, and
 * nothing leaves the device. window.TrellisCollabTransport,
 * when set, overrides both (tests/deploy experiments).
 *
 * Rendering safety: member display names, invite emails and
 * activity text are untrusted. Everything renders through
 * textContent (no innerHTML in this file), display names are
 * capped and email/URL-shaped names are refused (display name
 * only, never an email), and colours are allowlisted.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TrellisCollab = api;
  if (root && root.document) {
    var mountPoint = root.document.getElementById('collab');
    if (mountPoint) api.mount(mountPoint, {});
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ROLES = ['owner', 'editor', 'viewer'];
  var PRESENCE_TTL_MS = 30000;
  var PRESENCE_FADE_MS = 10000;
  var HEARTBEAT_MIN_MS = 2000;
  var POLL_MS = 3000;
  var MEMBERS_REVALIDATE_MS = 15000;
  var MAX_DISPLAY_NAME = 60;
  var MAX_EMAIL = 254;
  var STUB_KEY = 'trellis.collab.stub.v1';
  // Member colours: fixed palette, never a raw wire value in CSS.
  var PALETTE = {
    leaf: '#437c48', dew: '#2e7d9b', petal: '#c2517d',
    butter: '#b8860b', lilac: '#7a5fa8', clay: '#da612c',
  };

  function codedError(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  /* ---------- pure helpers (unit-tested) ---------- */

  function sanitizeDisplayName(raw) {
    if (typeof raw !== 'string') return 'A gardener';
    var name = raw.replace(/[\u0000-\u001f\u007f<>]/g, ' ')
      .replace(/\s+/g, ' ').trim().slice(0, MAX_DISPLAY_NAME);
    // Display name only: an email or URL is never a name here.
    if (!name || name.indexOf('@') !== -1 || /:\/\//.test(name) ||
        /^www\./i.test(name)) {
      return 'A gardener';
    }
    return name;
  }

  function sanitizeColor(raw) {
    if (typeof raw === 'string' &&
        Object.prototype.hasOwnProperty.call(PALETTE, raw)) {
      return PALETTE[raw];
    }
    if (typeof raw === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw)) {
      return raw.toLowerCase();
    }
    return PALETTE.leaf;
  }

  function normalizeMember(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.userId !== 'string' || !raw.userId ||
        raw.userId.length > 200) return null;
    if (ROLES.indexOf(raw.role) === -1) return null;
    return {
      userId: raw.userId,
      role: raw.role,
      displayName: sanitizeDisplayName(raw.displayName),
      color: sanitizeColor(raw.color),
    };
  }

  // Whitelist projection: emails/owner ids in a leaky response
  // never reach the DOM. Merged backend listSpaceMembers returns
  // a bare member array (owner first, no `me`); the caller's row
  // is the one matching selfId (Cognito sub from the ID token).
  // The stub's {me, members} shape is still accepted.
  function normalizeMembers(payload, selfId) {
    var rows = Array.isArray(payload) ? payload
      : (payload && Array.isArray(payload.members)
        ? payload.members : []);
    var seen = Object.create(null);
    var members = [];
    rows.forEach(function (raw) {
      var member = normalizeMember(raw);
      if (member && !seen[member.userId]) {
        seen[member.userId] = true;
        members.push(member);
      }
    });
    var me = null;
    if (selfId) {
      members.forEach(function (member) {
        if (member.userId === selfId) me = member;
      });
    }
    if (!me && payload && !Array.isArray(payload)) {
      me = normalizeMember(payload.me);
      if (me && !seen[me.userId]) members.unshift(me);
    }
    return { me: me, members: members };
  }

  // Cognito sub from an ID token, UI identity only (the backend
  // verifies the token and enforces roles). Null on any doubt.
  function subjectFromIdToken(token) {
    if (typeof token !== 'string') return null;
    var parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      var b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var json = typeof atob === 'function'
        ? atob(b64)
        : Buffer.from(b64, 'base64').toString('utf8');
      var claims = JSON.parse(json);
      return typeof claims.sub === 'string' && claims.sub
        ? claims.sub : null;
    } catch (err) { return null; }
  }

  function canEdit(role) { return role === 'owner' || role === 'editor'; }
  function canManage(role) { return role === 'owner'; }

  function validateInvite(email, role) {
    var errors = [];
    var clean = typeof email === 'string' ? email.trim() : '';
    if (!clean || clean.length > MAX_EMAIL ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      errors.push('Enter a valid email address for the invite.');
    }
    if (role !== 'editor' && role !== 'viewer') {
      errors.push('Invite role must be editor or viewer.');
    }
    return { email: clean.toLowerCase(), role: role, errors: errors };
  }

  function buildInviteLink(baseUrl, token) {
    var base = String(baseUrl || '').split('#')[0].split('?')[0];
    return base + '?invite=' + encodeURIComponent(token);
  }

  function parseInviteToken(search) {
    if (typeof search !== 'string') return null;
    var match = /[?&]invite=([^&#]+)/.exec(search);
    if (!match) return null;
    try {
      var token = decodeURIComponent(match[1]);
      return token && token.length <= 512 ? token : null;
    } catch (err) { return null; }
  }

  function clampCoord(value) {
    if (typeof value !== 'number' || !isFinite(value)) return null;
    return Math.max(0, Math.min(100000, Math.round(value)));
  }

  // Drop self, stale (> TTL) and malformed presence rows; a
  // future timestamp is clamped to now rather than trusted.
  function normalizePresence(list, options) {
    options = options || {};
    var now = typeof options.now === 'number' ? options.now : Date.now();
    var selfId = options.selfId || null;
    var seen = Object.create(null);
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      if (!raw || typeof raw !== 'object') return;
      if (typeof raw.userId !== 'string' || !raw.userId) return;
      if (raw.userId === selfId || seen[raw.userId]) return;
      var stamp = raw.updatedAt != null ? raw.updatedAt
        : raw.heartbeatAt;
      var updatedAt = typeof stamp === 'number'
        ? stamp : Date.parse(stamp);
      if (!isFinite(updatedAt)) return;
      if (updatedAt > now) updatedAt = now;
      if (now - updatedAt > PRESENCE_TTL_MS) return;
      seen[raw.userId] = true;
      out.push({
        userId: raw.userId,
        displayName: sanitizeDisplayName(raw.displayName),
        color: sanitizeColor(raw.color),
        x: clampCoord(raw.x != null ? raw.x : raw.cursorX),
        y: clampCoord(raw.y != null ? raw.y : raw.cursorY),
        selectedNoteId: typeof raw.selectedNoteId === 'string' &&
          raw.selectedNoteId.length <= 200 ? raw.selectedNoteId : null,
        updatedAt: updatedAt,
        fading: now - updatedAt > PRESENCE_FADE_MS,
      });
    });
    return out;
  }

  // At most one heartbeat per HEARTBEAT_MIN_MS, and only while
  // a space is open in a visible tab.
  function shouldHeartbeat(state) {
    if (!state || !state.spaceId || state.hidden) return false;
    if (!state.lastSentAt) return true;
    return state.now - state.lastSentAt >= HEARTBEAT_MIN_MS;
  }

  var ACTIVITY_VERBS = {
    'note.create': 'added a note',
    'note.setTitle': 'renamed a note',
    'note.setBody': 'edited a note',
    'note.move': 'moved a note',
    'note.setColor': 'recoloured a note',
    'note.setPinned': 'pinned or unpinned a note',
    'note.setCollapsed': 'collapsed or expanded a note',
    'note.delete': 'deleted a note',
    'edge.add': 'linked two notes',
    'edge.remove': 'unlinked two notes',
    'space.rename': 'renamed the space',
    'space.setRoot': 'changed the root note',
    'space.setTheme': 'changed the theme',
    'space.setAutoTidy': 'changed auto-tidy',
  };

  // Attribution line for a remote op; null for own/unknown ops.
  // Display name only — actorId is an opaque id, never shown.
  function activityForOp(op, membersById, selfId) {
    if (!op || typeof op.type !== 'string') return null;
    if (!op.actorId || op.actorId === selfId) return null;
    var verb = ACTIVITY_VERBS[op.type];
    if (!verb) return null;
    var member = membersById && membersById[op.actorId];
    var name = member ? member.displayName : 'A collaborator';
    var payload = op.payload || {};
    return {
      text: name + ' ' + verb + '.',
      noteId: typeof payload.noteId === 'string' ? payload.noteId : null,
      color: member ? member.color : PALETTE.leaf,
    };
  }

  function backoffMs(failures) {
    if (!failures || failures < 1) return POLL_MS;
    return Math.min(60000, POLL_MS * Math.pow(2, failures - 1));
  }

  // Which DOM affordances viewer mode must neutralise. The
  // mount applies this list; tests pin it so a new edit button
  // in the shell cannot silently stay live for viewers.
  var VIEWER_DISABLED = [
    'add-note', 'space-name', 'note-title', 'note-body',
    'note-branch', 'note-delete', 'note-drag',
  ];
  function viewerBlocks(role, affordance) {
    return role === 'viewer' &&
      VIEWER_DISABLED.indexOf(affordance) !== -1;
  }

  function isSchemaMissingError(err) {
    var text = ((err && err.code) || '') + ' ' +
      ((err && err.message) || '');
    return /cannot query field|unknown field|field .* not defined|no such (field|operation)/i
      .test(text);
  }

  // Untrusted note ids (presence selectedNoteId, remote-op
  // payload noteId) never go into a selector string: a
  // backslash/quote-bearing id throws SyntaxError from
  // querySelector. Scan dataset values instead.
  function findNoteField(notes, noteId) {
    if (!notes || !noteId) return null;
    var fields = notes.querySelectorAll('[data-note-id]');
    for (var i = 0; i < fields.length; i += 1) {
      if (fields[i].dataset &&
          fields[i].dataset.noteId === noteId) {
        return fields[i];
      }
    }
    return null;
  }

  /* ---------- stub transport (labelled, local only) ---------- */

  function defaultStorage() {
    try {
      return typeof window !== 'undefined' ? window.localStorage : null;
    } catch (err) { return null; }
  }

  function createStubTransport(options) {
    options = options || {};
    var storage = options.storage || defaultStorage();
    var now = options.now || function () { return Date.now(); };
    var counter = 0;
    function load() {
      try {
        var raw = storage && storage.getItem(STUB_KEY);
        var data = raw ? JSON.parse(raw) : null;
        if (data && typeof data === 'object') return data;
      } catch (err) { /* corrupt stub state resets below */ }
      return { spaces: {}, invites: {} };
    }
    function save(data) {
      try {
        if (storage) storage.setItem(STUB_KEY, JSON.stringify(data));
      } catch (err) { /* stub is best-effort */ }
    }
    function spaceState(data, spaceId) {
      if (!data.spaces[spaceId]) {
        data.spaces[spaceId] = { members: [], joinedRole: null };
      }
      return data.spaces[spaceId];
    }
    function meFor(state) {
      return {
        userId: 'stub-you',
        role: state.joinedRole || 'owner',
        displayName: 'You (demo)',
        color: 'leaf',
      };
    }
    return {
      stub: true,
      live: false,
      members: function (spaceId) {
        var data = load();
        var state = spaceState(data, spaceId);
        var me = meFor(state);
        var members = [me].concat(state.members.filter(function (m) {
          return m.userId !== me.userId;
        }));
        return Promise.resolve(normalizeMembers(
          { me: me, members: members }));
      },
      createInvite: function (spaceId, email, role) {
        var checked = validateInvite(email, role);
        if (checked.errors.length) {
          return Promise.reject(new Error(checked.errors.join(' ')));
        }
        var data = load();
        counter += 1;
        var token = 'stub-' + now().toString(36) + '-' + counter +
          '-' + Math.random().toString(36).slice(2, 10);
        var invite = {
          inviteId: 'invite-' + token,
          spaceId: spaceId,
          email: checked.email,
          role: checked.role,
          token: token,
          expiresAt: now() + 7 * 24 * 3600 * 1000,
          usedAt: null,
        };
        data.invites[token] = invite;
        save(data);
        return Promise.resolve({
          inviteId: invite.inviteId, token: token,
          email: invite.email, role: invite.role,
          expiresAt: invite.expiresAt,
        });
      },
      listInvites: function (spaceId) {
        var data = load();
        var out = Object.keys(data.invites).map(function (k) {
          return data.invites[k];
        }).filter(function (invite) {
          return invite.spaceId === spaceId && !invite.usedAt &&
            invite.expiresAt > now();
        }).map(function (invite) {
          return {
            inviteId: invite.inviteId, email: invite.email,
            role: invite.role, expiresAt: invite.expiresAt,
          };
        });
        return Promise.resolve(out);
      },
      revokeInvite: function (spaceId, inviteId) {
        var data = load();
        Object.keys(data.invites).forEach(function (k) {
          if (data.invites[k].inviteId === inviteId &&
              data.invites[k].spaceId === spaceId) {
            delete data.invites[k];
          }
        });
        save(data);
        return Promise.resolve({ revoked: true });
      },
      acceptInvite: function (token, identity) {
        var data = load();
        var invite = data.invites[token];
        if (!invite || invite.usedAt || invite.expiresAt <= now()) {
          return Promise.reject(codedError('INVITE_INVALID',
            'This invite link is invalid, used, or expired.'));
        }
        var email = identity && typeof identity.email === 'string'
          ? identity.email.trim().toLowerCase() : '';
        if (!email || email !== invite.email) {
          return Promise.reject(codedError('INVITE_EMAIL',
            'Sign in with the invited email (' + invite.email +
            ') to accept this invite.'));
        }
        invite.usedAt = now();
        var state = spaceState(data, invite.spaceId);
        state.joinedRole = invite.role;
        save(data);
        // Stub has no server Space row: name/theme are null and
        // the accept panel's 'Shared garden' fallback applies,
        // same shape as the live AcceptedSpaceInvite result.
        return Promise.resolve({
          spaceId: invite.spaceId, role: invite.role,
          spaceName: null, spaceTheme: null,
        });
      },
      setRole: function (spaceId, userId, role) {
        if (role !== 'editor' && role !== 'viewer') {
          return Promise.reject(new Error('Role must be editor or viewer.'));
        }
        var data = load();
        var state = spaceState(data, spaceId);
        state.members.forEach(function (m) {
          if (m.userId === userId) m.role = role;
        });
        save(data);
        return Promise.resolve({ userId: userId, role: role });
      },
      removeMember: function (spaceId, userId) {
        var data = load();
        var state = spaceState(data, spaceId);
        state.members = state.members.filter(function (m) {
          return m.userId !== userId;
        });
        save(data);
        return Promise.resolve({ removed: true });
      },
      heartbeat: function () {
        // Demo stub: nobody else is here; presence stays empty.
        return Promise.resolve([]);
      },
      opsSince: function () {
        return Promise.resolve({ ops: [], headSeq: 0, hasMore: false });
      },
    };
  }

  /* ---------- live transport (board #793 contract) ---------- */

  var MEMBER_FIELDS = 'spaceId userId role displayName color joinedAt';
  var QUERIES = {
    members: 'query ListSpaceMembers($spaceId: ID!) { listSpaceMembers' +
      '(spaceId: $spaceId) { ' + MEMBER_FIELDS + ' } }',
    createInvite: 'mutation CreateSpaceInvite($spaceId: ID!, ' +
      '$email: String!, $role: String!) { createSpaceInvite' +
      '(spaceId: $spaceId, email: $email, role: $role) ' +
      '{ inviteId token email role expiresAt } }',
    listInvites: 'query SpaceInvites($spaceId: ID!) { listSpaceInvites' +
      '(spaceId: $spaceId) { inviteId email role expiresAt } }',
    revokeInvite: 'mutation RevokeSpaceInvite($spaceId: ID!, ' +
      '$inviteId: ID!) { revokeSpaceInvite(spaceId: $spaceId, ' +
      'inviteId: $inviteId) { inviteId revoked } }',
    // AcceptedSpaceInvite also carries spaceName/spaceTheme
    // (board #823): the server Space row's initial metadata,
    // disclosed to the new member on redeem so the local
    // shell is not stuck as 'Shared garden'.
    acceptInvite: 'mutation AcceptSpaceInvite($token: String!) ' +
      '{ acceptSpaceInvite(token: $token) { ' + MEMBER_FIELDS +
      ' spaceName spaceTheme } }',
    setRole: 'mutation UpdateSpaceMember($spaceId: ID!, ' +
      '$userId: String!, $role: String) { updateSpaceMember' +
      '(spaceId: $spaceId, userId: $userId, role: $role) ' +
      '{ ' + MEMBER_FIELDS + ' } }',
    removeMember: 'mutation RemoveSpaceMember($spaceId: ID!, ' +
      '$userId: String!) { removeSpaceMember(spaceId: $spaceId, ' +
      'userId: $userId) { spaceId userId removed } }',
    heartbeat: 'mutation HeartbeatPresence($spaceId: ID!, ' +
      '$cursorX: Float, $cursorY: Float, $selectedNoteId: String) ' +
      '{ heartbeatPresence(spaceId: $spaceId, cursorX: $cursorX, ' +
      'cursorY: $cursorY, selectedNoteId: $selectedNoteId) ' +
      '{ throttled presence { spaceId userId displayName color ' +
      'cursorX cursorY selectedNoteId heartbeatAt } } }',
    // Existing P1 query, same shape backend.js uses.
    opsSince: 'query OpsSince($spaceId: ID!, $cursorSeq: Int, ' +
      '$limit: Int) { opsSince(spaceId: $spaceId, ' +
      'cursorSeq: $cursorSeq, limit: $limit) ' +
      '{ spaceId headSeq hasMore ops } }',
  };

  function createLiveTransport(options) {
    options = options || {};
    var config = options.config;
    if (!config || !config.graphqlUrl) {
      throw codedError('BAD_CONFIG', 'createLiveTransport needs config');
    }
    var doFetch = options.fetch ||
      (typeof fetch !== 'undefined' ? fetch : null);
    if (!doFetch) throw codedError('NO_FETCH', 'fetch is unavailable');

    function getIdToken() {
      if (options.getIdToken) {
        return Promise.resolve().then(options.getIdToken)
          .catch(function () { return null; });
      }
      var Backend = typeof window !== 'undefined' && window.TrellisBackend;
      if (!Backend || !config.userPoolId || !config.clientId) {
        return Promise.resolve(null);
      }
      // Fresh auth per call, like gardens.js: picks up a sign-in
      // that happened after mount (app.js owns the form, same
      // localStorage session).
      var auth = Backend.createCognitoAuth({ config: config, fetch: doFetch });
      return auth.getIdToken().catch(function () { return null; });
    }

    function graphql(query, variables) {
      return getIdToken().then(function (idToken) {
        if (!idToken) {
          throw codedError('SIGNED_OUT',
            'Sign in (Sync panel) to use collaboration.');
        }
        return doFetch(config.graphqlUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: idToken,
          },
          body: JSON.stringify({ query: query, variables: variables }),
        });
      }).then(function (res) {
        return res.json().catch(function () { return {}; })
          .then(function (data) {
            if (data.errors && data.errors.length) {
              var first = data.errors[0] || {};
              throw codedError(first.errorType || 'GRAPHQL_ERROR',
                first.message || 'Collaboration request failed (' +
                res.status + ').');
            }
            if (!res.ok) {
              throw codedError('GRAPHQL_ERROR',
                'Collaboration request failed (' + res.status + ').');
            }
            return data.data || {};
          });
      }, function (err) {
        if (err && err.code) throw err;
        throw codedError('NETWORK',
          'Network request to collaboration backend failed.');
      });
    }

    return {
      live: true,
      stub: false,
      members: function (spaceId) {
        return getIdToken().then(function (idToken) {
          var selfId = subjectFromIdToken(idToken);
          return graphql(QUERIES.members, { spaceId: spaceId })
            .then(function (data) {
              return normalizeMembers(
                data.listSpaceMembers || [], selfId);
            });
        });
      },
      createInvite: function (spaceId, email, role) {
        var checked = validateInvite(email, role);
        if (checked.errors.length) {
          return Promise.reject(new Error(checked.errors.join(' ')));
        }
        return graphql(QUERIES.createInvite, {
          spaceId: spaceId, email: checked.email, role: checked.role,
        }).then(function (data) { return data.createSpaceInvite || {}; });
      },
      listInvites: function (spaceId) {
        return graphql(QUERIES.listInvites, { spaceId: spaceId })
          .then(function (data) { return data.listSpaceInvites || []; });
      },
      revokeInvite: function (spaceId, inviteId) {
        return graphql(QUERIES.revokeInvite, {
          spaceId: spaceId, inviteId: inviteId,
        }).then(function (data) { return data.revokeSpaceInvite || {}; });
      },
      acceptInvite: function (token) {
        // Email binding is server-side: the signed-in account
        // must match the invited email.
        return graphql(QUERIES.acceptInvite, { token: token })
          .then(function (data) { return data.acceptSpaceInvite || {}; });
      },
      setRole: function (spaceId, userId, role) {
        return graphql(QUERIES.setRole, {
          spaceId: spaceId, userId: userId, role: role,
        }).then(function (data) { return data.updateSpaceMember || {}; });
      },
      removeMember: function (spaceId, userId) {
        return graphql(QUERIES.removeMember, {
          spaceId: spaceId, userId: userId,
        }).then(function (data) { return data.removeSpaceMember || {}; });
      },
      heartbeat: function (spaceId, presence) {
        presence = presence || {};
        return graphql(QUERIES.heartbeat, {
          spaceId: spaceId,
          cursorX: clampCoord(presence.x),
          cursorY: clampCoord(presence.y),
          selectedNoteId: presence.selectedNoteId || null,
        }).then(function (data) {
          var result = data.heartbeatPresence || {};
          return result.presence || [];
        });
      },
      opsSince: function (spaceId, cursorSeq, limit) {
        return graphql(QUERIES.opsSince, {
          spaceId: spaceId, cursorSeq: cursorSeq, limit: limit,
        }).then(function (data) {
          var result = data.opsSince || {};
          var ops = (result.ops || []).map(function (op) {
            return typeof op === 'string' ? JSON.parse(op) : op;
          });
          return {
            ops: ops, headSeq: result.headSeq,
            hasMore: !!result.hasMore,
          };
        });
      },
    };
  }

  function detectTransport(options) {
    options = options || {};
    var Backend = typeof window !== 'undefined' && window.TrellisBackend;
    if (!Backend || typeof Backend.loadConfig !== 'function') {
      return Promise.resolve(createStubTransport(options));
    }
    return Backend.loadConfig({ fetch: options.fetch })
      .then(function (loaded) {
        if (loaded.mode !== 'live') return createStubTransport(options);
        return createLiveTransport({
          config: loaded.config, fetch: options.fetch,
          getIdToken: options.getIdToken,
        });
      })
      .catch(function () { return createStubTransport(options); });
  }

  /* ---------- DOM UI ---------- */

  function mount(rootEl, options) {
    options = options || {};
    var doc = rootEl.ownerDocument;
    var win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    var transport = options.transport ||
      (win && win.TrellisCollabTransport) || null;
    var transportReady = transport
      ? Promise.resolve(transport)
      : detectTransport(options).then(function (resolved) {
          transport = resolved;
          renderView();
          if (resolved.stub) showStubBanner(
            'Demo mode: no collaboration backend is configured on ' +
            'this deployment, so members and invites below run ' +
            'against a local stub — invite links only work on ' +
            'this device and nothing leaves it.');
          return resolved;
        });

    var storePromise = null;
    function store() {
      if (!storePromise) {
        var Storage = win && win.TrellisStorage;
        storePromise = Storage
          ? Storage.openStore()
          : Promise.reject(new Error('storage unavailable'));
      }
      return storePromise;
    }

    function el(tag, className, text) {
      var node = doc.createElement(tag);
      if (className) node.className = className;
      if (text != null) node.textContent = text;
      return node;
    }
    function button(label, onClick, className) {
      var b = el('button', className || 'collab-btn', label);
      b.type = 'button';
      b.addEventListener('click', onClick);
      return b;
    }

    rootEl.replaceChildren();
    rootEl.appendChild(el('h2', 'collab-title', '✿ Collaborators'));
    var banner = el('p', 'collab-banner');
    banner.hidden = true;
    rootEl.appendChild(banner);
    var status = el('p', 'collab-status');
    status.setAttribute('aria-live', 'polite');
    rootEl.appendChild(status);
    var view = el('div', 'collab-view');
    rootEl.appendChild(view);
    var activityEl = doc.getElementById('collab-activity');
    var presenceLayer = doc.getElementById('presence-layer');

    function showStubBanner(text) {
      banner.textContent = text;
      banner.hidden = false;
    }
    function setStatus(text) { status.textContent = text || ''; }

    var state = {
      spaceId: null,
      spaceName: null,
      me: null,
      members: [],
      invites: [],
      presence: [],
      cursor: null,          // {x, y} in canvas content coords
      selectedNoteId: null,
      lastHeartbeatAt: 0,
      failures: 0,
      nextPollAt: 0,
      polling: false,
      generation: 0,         // bumps on space switch; stale
                             // async results check it
      lastInvite: null,      // {email, role, link} just created;
                             // token shown once, so the link
                             // survives re-renders (cleared on
                             // space switch / next invite)
      membersFailures: 0,    // consecutive members() failures
                             // or me-less loads, for retry
      membersRetryAt: 0,     // next membership retry/revalidate
      membersInFlight: false, // a members() call is running;
                             // ticks must not stack another
      membersPending: false, // refresh requested while in
                             // flight; run once more on settle
      acceptEmail: '',       // half-typed invite-accept email,
                             // kept across retry re-renders
    };

    function membersById() {
      var map = Object.create(null);
      state.members.forEach(function (m) { map[m.userId] = m; });
      return map;
    }
    function myRole() { return state.me ? state.me.role : null; }

    /* ----- current space discovery (rail order = list order) ----- */

    function currentSpaceFromRail(summaries) {
      var list = doc.getElementById('spaces');
      if (!list) return null;
      var buttons = list.querySelectorAll('button');
      for (var i = 0; i < buttons.length; i += 1) {
        if (buttons[i].getAttribute('aria-current') === 'true') {
          var summary = summaries[i];
          // Name-verify: if the rail and storage disagree, do
          // not guess which space collaboration targets.
          if (summary &&
              buttons[i].textContent.indexOf(summary.name + ' (') === 0) {
            return summary;
          }
          return null;
        }
      }
      return null;
    }

    function refreshCurrentSpace() {
      return store().then(function (s) { return s.listSpaces(); })
        .then(function (summaries) {
          var summary = currentSpaceFromRail(summaries);
          var nextId = summary ? summary.id : null;
          if (nextId !== state.spaceId) {
            state.spaceId = nextId;
            state.spaceName = summary ? summary.name : null;
            state.me = null;
            state.members = [];
            state.invites = [];
            state.presence = [];
            state.cursor = null;
            state.selectedNoteId = null;
            state.lastHeartbeatAt = 0;
            state.failures = 0;
            state.lastInvite = null;
            state.membersFailures = 0;
            state.membersRetryAt = 0;
            state.generation += 1;
            applyViewerGuard();
            renderPresence();
            if (nextId) refreshMembers();
            else renderView();
          } else if (summary) {
            state.spaceName = summary.name;
          }
        })
        .catch(function () { /* rail not ready yet; tick retries */ });
    }

    /* ----- members / invites ----- */

    // While `me` is unknown (signed out at load, or the space
    // has not synced yet), retry membership with capped
    // backoff: signing in via the Sync panel changes neither
    // the space nor the rail, so nothing else would re-ask,
    // and heartbeat/poll early-return without `me`. Once `me`
    // is known, revalidate on the same schedule (every
    // MEMBERS_REVALIDATE_MS) so an owner role change reaches
    // an open client without a space switch: a promoted
    // viewer must not stay read-only, nor a demoted editor
    // keep editing optimistically until backend refusal.
    function scheduleMembersRetry() {
      state.membersFailures += 1;
      var delay = Math.min(30000,
        POLL_MS * Math.pow(2, state.membersFailures - 1));
      state.membersRetryAt = Date.now() + delay;
    }
    function maybeRetryMembers() {
      if (!state.spaceId || doc.hidden) return;
      if (state.membersInFlight) return;
      if (Date.now() < state.membersRetryAt) return;
      // Push the next attempt out first so the 1s tick cannot
      // stack overlapping members() calls while one is in
      // flight; its result reschedules precisely.
      state.membersRetryAt = Date.now() + POLL_MS;
      refreshMembers();
    }

    function refreshMembers() {
      var spaceId = state.spaceId;
      var generation = state.generation;
      if (!spaceId) return Promise.resolve();
      if (state.membersInFlight) {
        // Never stack members() calls (a slow one outliving
        // the tick guard could land stale after a fresher
        // one); coalesce into one follow-up on settle, which
        // re-reads the then-current space/generation.
        state.membersPending = true;
        return Promise.resolve();
      }
      state.membersInFlight = true;
      return transportReady.then(function (t) {
        return t.members(spaceId);
      }).then(function (result) {
        if (generation !== state.generation) return;
        var hadMe = !!state.me;
        var signature = function (me, members) {
          return JSON.stringify([me, members].map(function (part) {
            return Array.isArray(part) ? part.map(function (m) {
              return [m.userId, m.role, m.displayName, m.color];
            }) : (part && [part.userId, part.role,
              part.displayName, part.color]);
          }));
        };
        var changed = signature(state.me, state.members) !==
          signature(result.me, result.members);
        state.me = result.me;
        state.members = result.members;
        state.failures = 0;
        if (result.me) {
          state.membersFailures = 0;
          state.membersRetryAt =
            Date.now() + MEMBERS_REVALIDATE_MS;
        } else {
          // Signed in but no member row yet (e.g. the space
          // has never synced): keep retrying so the first
          // sync is picked up without a space switch/reload.
          scheduleMembersRetry();
        }
        applyViewerGuard();
        // Periodic revalidation with no change must not
        // re-render: that would wipe a half-typed invite
        // email / focus every interval. First load (no prior
        // `me`) always renders.
        if (!hadMe || changed) {
          renderView();
          if (canManage(myRole())) return refreshInvites();
        }
      }).catch(function (err) {
        if (generation !== state.generation) return;
        if (transport && transport.live && isSchemaMissingError(err)) {
          // Backend collab operations not deployed yet (#793):
          // labelled stub instead of a broken panel.
          transport = createStubTransport(options);
          transportReady = Promise.resolve(transport);
          showStubBanner(
            'Demo mode: the collaboration backend is not deployed ' +
            'yet, so members and invites below run against a ' +
            'local stub — invite links only work on this device.');
          state.membersInFlight = false;
          return refreshMembers();
        }
        scheduleMembersRetry();
        var staleMe = !!state.me && err &&
          (err.code === 'SIGNED_OUT' ||
            /FORBIDDEN|NOT_FOUND|not a member/i
              .test((err.code || '') + ' ' + (err.message || '')));
        if (staleMe) {
          // Signed out, or removed from the space, since `me`
          // was loaded: the cached role is no longer true.
          // Clear it; the retry schedule above restores it if
          // this was transient. Backend refusal remains the
          // enforcement wall for a removed member's local copy.
          state.me = null;
          state.members = [];
          applyViewerGuard();
        } else if (state.me) {
          // Transient revalidation failure: keep the known
          // role and panel (no re-render wiping input) and
          // retry on the backoff schedule.
          return;
        }
        if (err && err.code === 'SIGNED_OUT') {
          setStatus('Sign in (Sync panel) to see members, ' +
            'presence and invites for this space.');
        } else if (err && /FORBIDDEN|NOT_FOUND|not a member/i
            .test((err.code || '') + ' ' + (err.message || ''))) {
          // No member row yet (e.g. space never synced): never
          // lock the owner out of a local space on this alone.
          setStatus('Collaboration is not set up for this space ' +
            'yet — sync it once while signed in, then reopen.');
        } else {
          setStatus('Could not load collaborators: ' +
            ((err && err.message) || err));
        }
        renderView();
      }).then(function () {
        state.membersInFlight = false;
        if (state.membersPending) {
          state.membersPending = false;
          return refreshMembers();
        }
      });
    }

    function refreshInvites() {
      var spaceId = state.spaceId;
      var generation = state.generation;
      return transportReady.then(function (t) {
        return t.listInvites(spaceId);
      }).then(function (invites) {
        if (generation !== state.generation) return;
        state.invites = Array.isArray(invites) ? invites : [];
        renderView();
      }).catch(function () { /* invites list is owner-only sugar */ });
    }

    function renderView() {
      view.replaceChildren();
      var token = parseInviteToken(
        win && win.location ? win.location.search : '');
      if (token) view.appendChild(acceptPanel(token));
      if (!state.spaceId) {
        view.appendChild(el('p', 'collab-note',
          'Open a space to see its collaborators.'));
        return;
      }
      if (myRole() === 'viewer') {
        var ro = el('p', 'collab-readonly',
          'You are a viewer of this space — read-only. ' +
          'Edits are disabled here and refused by the backend.');
        view.appendChild(ro);
      }
      if (state.members.length) {
        var list = el('ul', 'collab-members');
        state.members.forEach(function (member) {
          list.appendChild(memberRow(member));
        });
        view.appendChild(list);
      }
      if (canManage(myRole())) {
        view.appendChild(inviteForm());
        if (state.invites.length) view.appendChild(inviteList());
      } else if (state.me) {
        view.appendChild(el('p', 'collab-note',
          'Only the space owner can invite or change roles.'));
      }
    }

    function memberRow(member) {
      var row = el('li', 'collab-member');
      var chip = el('span', 'collab-chip',
        member.displayName.slice(0, 1).toUpperCase());
      chip.style.background = member.color;
      row.appendChild(chip);
      var label = member.displayName +
        (state.me && member.userId === state.me.userId ? ' (you)' : '') +
        ' · ' + member.role;
      row.appendChild(el('span', 'collab-member-name', label));
      var present = state.presence.some(function (p) {
        return p.userId === member.userId;
      }) || (state.me && member.userId === state.me.userId);
      row.appendChild(el('span', 'collab-presence-dot' +
        (present ? ' here' : ''), present ? 'here now' : 'away'));
      if (canManage(myRole()) && member.role !== 'owner') {
        var select = doc.createElement('select');
        select.setAttribute('aria-label',
          'Role for ' + member.displayName);
        ['editor', 'viewer'].forEach(function (role) {
          var opt = el('option', null, role);
          opt.value = role;
          if (role === member.role) opt.selected = true;
          select.appendChild(opt);
        });
        select.addEventListener('change', function () {
          transportReady.then(function (t) {
            return t.setRole(state.spaceId, member.userId, select.value);
          }).then(refreshMembers, function (err) {
            setStatus('Could not change role: ' +
              ((err && err.message) || err));
            refreshMembers();
          });
        });
        row.appendChild(select);
        row.appendChild(button('Remove', function () {
          transportReady.then(function (t) {
            return t.removeMember(state.spaceId, member.userId);
          }).then(refreshMembers, function (err) {
            setStatus('Could not remove member: ' +
              ((err && err.message) || err));
          });
        }, 'collab-btn collab-btn-small'));
      }
      return row;
    }

    function inviteForm() {
      var form = el('div', 'collab-invite');
      form.appendChild(el('h3', null, 'Invite by email'));
      var email = doc.createElement('input');
      email.type = 'email';
      email.placeholder = 'name@example.com';
      email.setAttribute('aria-label', 'Invite email');
      var role = doc.createElement('select');
      role.setAttribute('aria-label', 'Invite role');
      ['editor', 'viewer'].forEach(function (r) {
        var opt = el('option', null, r);
        opt.value = r;
        role.appendChild(opt);
      });
      var linkOut = doc.createElement('input');
      linkOut.readOnly = true;
      linkOut.hidden = true;
      linkOut.setAttribute('aria-label', 'Invite link');
      var copyBtn = button('Copy invite link', function () {
        linkOut.select();
        var done = function () {
          setStatus('Invite link copied. Share it with the ' +
            'invited person yourself — no email is sent.');
        };
        if (win && win.navigator && win.navigator.clipboard) {
          win.navigator.clipboard.writeText(linkOut.value)
            .then(done, function () {
              setStatus('Copy the invite link from the field above.');
            });
        } else {
          setStatus('Copy the invite link from the field above.');
        }
      });
      copyBtn.hidden = true;
      if (state.lastInvite) {
        // The single-use token is returned once and listed
        // invites omit it (no email is sent), so the
        // generated link must survive every re-render —
        // refreshInvites() right after creation included.
        email.value = state.lastInvite.email;
        role.value = state.lastInvite.role;
        linkOut.value = state.lastInvite.link;
        linkOut.hidden = false;
        copyBtn.hidden = false;
      }
      form.appendChild(email);
      form.appendChild(role);
      form.appendChild(button('Create invite link', function () {
        var checked = validateInvite(email.value, role.value);
        if (checked.errors.length) {
          setStatus(checked.errors.join(' '));
          return;
        }
        var inviteSpaceId = state.spaceId;
        transportReady.then(function (t) {
          return t.createInvite(inviteSpaceId, checked.email,
            checked.role);
        }).then(function (invite) {
          if (state.spaceId !== inviteSpaceId) return;
          var base = win && win.location
            ? win.location.origin + win.location.pathname : '';
          state.lastInvite = {
            email: checked.email,
            role: checked.role,
            link: buildInviteLink(base, invite.token),
          };
          linkOut.value = state.lastInvite.link;
          linkOut.hidden = false;
          copyBtn.hidden = false;
          setStatus('Invite created for ' + checked.email + ' (' +
            checked.role + '). They must sign in with that email ' +
            'to accept. No email is sent — share the link yourself.');
          refreshInvites();
        }, function (err) {
          setStatus('Could not create invite: ' +
            ((err && err.message) || err));
        });
      }));
      form.appendChild(linkOut);
      form.appendChild(copyBtn);
      return form;
    }

    function inviteList() {
      var wrap = el('div', 'collab-invites');
      wrap.appendChild(el('h3', null, 'Pending invites'));
      var list = el('ul', 'collab-invite-list');
      state.invites.forEach(function (invite) {
        var row = el('li', null,
          invite.email + ' · ' + invite.role);
        row.appendChild(button('Revoke', function () {
          transportReady.then(function (t) {
            return t.revokeInvite(state.spaceId, invite.inviteId);
          }).then(refreshInvites, function (err) {
            setStatus('Could not revoke invite: ' +
              ((err && err.message) || err));
          });
        }, 'collab-btn collab-btn-small'));
        list.appendChild(row);
      });
      wrap.appendChild(list);
      return wrap;
    }

    function acceptPanel(token) {
      var panel = el('div', 'collab-accept');
      panel.appendChild(el('h3', null, 'You have been invited'));
      panel.appendChild(el('p', 'collab-note',
        'Accepting requires signing in with the invited email ' +
        '(Sync panel). The link is single-use and expires.'));
      var email = doc.createElement('input');
      email.type = 'email';
      email.placeholder = 'Invited email (demo stub only)';
      email.setAttribute('aria-label', 'Invited email');
      email.value = state.acceptEmail;
      email.addEventListener('input', function () {
        state.acceptEmail = email.value;
      });
      if (transport && transport.live) email.hidden = true;
      panel.appendChild(email);
      panel.appendChild(button('Accept invite', function () {
        transportReady.then(function (t) {
          return t.acceptInvite(token, { email: email.value });
        }).then(function (result) {
          if (!result || !result.spaceId) {
            throw new Error('Invite accepted but no space returned.');
          }
          // Materialise the shared space locally so it appears
          // in the rail; cursor pull then fills it. Reload so
          // the shell picks it up cleanly.
          return store().then(function (s) {
            return s.getSpace(result.spaceId).then(function (existing) {
              if (existing) return null;
              var Model = win && win.TrellisModel;
              if (!Model) return null;
              return s.putSpace(Model.createSpace({
                id: result.spaceId,
                // Real server name/theme from the accept result
                // (board #823); fallback only when truly absent.
                // Model.createSpace validates theme.
                name: result.spaceName || 'Shared garden',
                theme: result.spaceTheme || null,
              }));
            });
          }).then(function () {
            setStatus('Invite accepted as ' + result.role +
              '. Reloading…');
            if (win && win.history && win.location) {
              win.history.replaceState(null, '',
                win.location.pathname);
              win.location.reload();
            }
          });
        }).catch(function (err) {
          setStatus('Could not accept invite: ' +
            ((err && err.message) || err));
        });
      }));
      return panel;
    }

    /* ----- viewer read-only guard ----- */

    function setDisabled(node, disabled) {
      if (node.disabled !== disabled) node.disabled = disabled;
    }
    function setReadOnly(node, readOnly) {
      if (node.readOnly !== readOnly) node.readOnly = readOnly;
    }

    function applyViewerGuard() {
      var viewer = myRole() === 'viewer';
      var addNote = doc.getElementById('add-note');
      if (addNote) {
        setDisabled(addNote, viewer);
        addNote.hidden = viewer;
      }
      var spaceName = doc.getElementById('space-name');
      if (spaceName) setReadOnly(spaceName, viewer);
      var notes = doc.getElementById('notes');
      if (notes) {
        notes.querySelectorAll('input, textarea').forEach(function (f) {
          setReadOnly(f, viewer);
        });
        notes.querySelectorAll('.row button').forEach(function (b) {
          setDisabled(b, viewer);
          b.hidden = viewer;
        });
        notes.querySelectorAll('.drag').forEach(function (d) {
          d.classList.toggle('collab-no-drag', viewer);
          d.setAttribute('aria-disabled', viewer ? 'true' : 'false');
        });
      }
      if (doc.body) {
        doc.body.classList.toggle('collab-viewer', viewer);
      }
    }

    // Capture-phase backstop: even if a re-render briefly
    // re-enables an affordance, viewer events never reach the
    // shell's edit handlers. Backend refusal is the real wall.
    function viewerEventGuard(event) {
      if (myRole() !== 'viewer') return;
      var target = event.target;
      if (!target || !target.closest) return;
      var blocked =
        target.closest('#add-note') ||
        target.closest('#notes .row button') ||
        target.closest('#notes .drag') ||
        (event.type === 'change' &&
          (target.closest('#notes input, #notes textarea') ||
           target.id === 'space-name'));
      if (blocked) {
        event.preventDefault();
        event.stopPropagation();
        setStatus('Viewer mode: this space is read-only for you.');
      }
    }
    ['click', 'change', 'pointerdown'].forEach(function (type) {
      doc.addEventListener(type, viewerEventGuard, true);
    });

    /* ----- presence ----- */

    var canvas = doc.getElementById('canvas');
    if (canvas) {
      canvas.addEventListener('pointermove', function (event) {
        var rect = canvas.getBoundingClientRect();
        state.cursor = {
          x: Math.round(event.clientX - rect.left + canvas.scrollLeft),
          y: Math.round(event.clientY - rect.top + canvas.scrollTop),
        };
      });
      canvas.addEventListener('pointerleave', function () {
        state.cursor = null;
      });
      canvas.addEventListener('pointerdown', function (event) {
        var field = event.target.closest &&
          event.target.closest('[data-note-id]');
        var card = event.target.closest &&
          event.target.closest('.note');
        if (field) {
          state.selectedNoteId = field.dataset.noteId;
        } else if (card) {
          var inner = card.querySelector('[data-note-id]');
          state.selectedNoteId = inner ? inner.dataset.noteId : null;
        }
      });
      canvas.addEventListener('focusin', function (event) {
        if (event.target.dataset && event.target.dataset.noteId) {
          state.selectedNoteId = event.target.dataset.noteId;
        }
      });
    }

    function renderPresence() {
      if (!presenceLayer) return;
      presenceLayer.replaceChildren();
      var notes = doc.getElementById('notes');
      if (notes) {
        notes.querySelectorAll('.note.collab-selected')
          .forEach(function (card) {
            card.classList.remove('collab-selected');
            card.style.removeProperty('--collab-color');
          });
        // Remove every selection tag, not one per card: two
        // collaborators selecting the same note stack two tags
        // on it, and removing only the first leaks a stale
        // tag (unbounded DOM, labels outliving their owners)
        // on every repaint.
        notes.querySelectorAll('.collab-selection-tag')
          .forEach(function (tag) { tag.remove(); });
      }
      state.presence.forEach(function (person) {
        if (person.x != null && person.y != null) {
          var cursor = el('div', 'collab-cursor' +
            (person.fading ? ' fading' : ''));
          cursor.style.left = person.x + 'px';
          cursor.style.top = person.y + 'px';
          cursor.style.setProperty('--collab-color', person.color);
          cursor.appendChild(el('span', 'collab-cursor-name',
            person.displayName));
          presenceLayer.appendChild(cursor);
        }
        if (person.selectedNoteId && notes) {
          var field = findNoteField(notes, person.selectedNoteId);
          var card = field && field.closest('.note');
          if (card) {
            card.classList.add('collab-selected');
            card.style.setProperty('--collab-color', person.color);
            card.appendChild(el('span', 'collab-selection-tag',
              person.displayName));
          }
        }
      });
    }

    function heartbeatTick() {
      var now = Date.now();
      // Expire stale presence visually even between sends.
      var before = state.presence.length;
      state.presence = normalizePresence(state.presence, {
        now: now, selfId: state.me ? state.me.userId : null,
      });
      if (state.presence.length !== before) {
        renderPresence();
        renderView();
      }
      if (!shouldHeartbeat({
        spaceId: state.spaceId,
        hidden: doc.hidden,
        lastSentAt: state.lastHeartbeatAt,
        now: now,
      })) return;
      if (!state.me) return; // not a known member (yet)
      state.lastHeartbeatAt = now;
      var spaceId = state.spaceId;
      var generation = state.generation;
      transportReady.then(function (t) {
        return t.heartbeat(spaceId, {
          x: state.cursor ? state.cursor.x : null,
          y: state.cursor ? state.cursor.y : null,
          selectedNoteId: state.selectedNoteId,
        });
      }).then(function (presence) {
        if (generation !== state.generation) return;
        var next = normalizePresence(presence, {
          now: Date.now(),
          selfId: state.me ? state.me.userId : null,
        });
        // Re-render the panel only when who-is-here changes:
        // a full render every heartbeat would wipe a half-typed
        // invite email.
        var signature = function (list) {
          return list.map(function (p) { return p.userId; })
            .sort().join(',');
        };
        var changed = signature(next) !== signature(state.presence);
        state.presence = next;
        renderPresence();
        if (changed) renderView();
      }).catch(function (err) {
        if (generation !== state.generation) return;
        if (err && err.code === 'NETWORK') {
          setStatus('Offline — presence paused. Edits queue on ' +
            'this device and converge on reconnect.');
        }
        // Other heartbeat failures are transient sugar; the
        // members/poll paths surface real errors.
      });
    }

    /* ----- live remote-op apply ----- */

    function flashNote(noteId, color, attemptsLeft) {
      if (!noteId) return;
      var notes = doc.getElementById('notes');
      if (!notes) return;
      var field = findNoteField(notes, noteId);
      var card = field && field.closest('.note');
      if (!card) {
        // The shell re-render after applyRemote is async; retry
        // briefly so the flash lands on the new card.
        if (attemptsLeft == null) attemptsLeft = 10;
        if (attemptsLeft > 0 && win) {
          win.setTimeout(function () {
            flashNote(noteId, color, attemptsLeft - 1);
          }, 100);
        }
        return;
      }
      card.classList.add('collab-flash');
      card.style.setProperty('--collab-color', color);
      win.setTimeout(function () {
        card.classList.remove('collab-flash');
      }, 1600);
    }

    function showActivity(activity) {
      if (activityEl) activityEl.textContent = activity.text;
      flashNote(activity.noteId, activity.color);
    }

    function rerenderCurrentSpace() {
      // Re-selecting the current space makes the shell render
      // the just-applied remote state (draft-preserving).
      var list = doc.getElementById('spaces');
      if (!list) return;
      var current = list.querySelector('button[aria-current="true"]');
      if (current) current.click();
    }

    function pollOps() {
      var now = Date.now();
      if (state.polling || !state.spaceId || !state.me ||
          doc.hidden || now < state.nextPollAt) return;
      if (!transport || !transport.live) return;
      state.polling = true;
      var spaceId = state.spaceId;
      var generation = state.generation;
      var byId = membersById();
      var selfId = state.me.userId;
      var activities = [];
      var appliedAny = false;

      function page(pagesLeft) {
        return store().then(function (s) {
          return s.getCursor(spaceId).then(function (cursor) {
            return transportReady.then(function (t) {
              return t.opsSince(spaceId, cursor, 200);
            }).then(function (result) {
              if (!result.ops.length) return null;
              return s.applyRemote(spaceId, result.ops)
                .then(function (applied) {
                  result.ops.forEach(function (op) {
                    var activity = activityForOp(op, byId, selfId);
                    if (activity) activities.push(activity);
                  });
                  if (applied.results.some(function (r) {
                    return r.applied;
                  })) appliedAny = true;
                  if ((result.hasMore || applied.gap) && pagesLeft > 1) {
                    return page(pagesLeft - 1);
                  }
                  return null;
                });
            });
          });
        });
      }

      page(5).then(function () {
        state.polling = false;
        if (generation !== state.generation) return;
        state.failures = 0;
        state.nextPollAt = Date.now() + POLL_MS;
        if (appliedAny) {
          rerenderCurrentSpace();
          // Flash after the shell re-renders the cards.
          win.setTimeout(function () {
            activities.forEach(showActivity);
            applyViewerGuard();
            renderPresence();
          }, 50);
        } else if (activities.length) {
          activities.forEach(showActivity);
        }
      }).catch(function (err) {
        state.polling = false;
        if (generation !== state.generation) return;
        state.failures += 1;
        state.nextPollAt = Date.now() + backoffMs(state.failures);
        if (err && err.code === 'NETWORK') {
          setStatus('Offline — live updates paused. Edits queue ' +
            'on this device and converge on reconnect.');
        }
      });
    }

    /* ----- wiring ----- */

    var spacesList = doc.getElementById('spaces');
    if (spacesList && win && win.MutationObserver) {
      new win.MutationObserver(function () {
        refreshCurrentSpace();
      }).observe(spacesList, {
        childList: true, subtree: true,
        attributes: true, attributeFilter: ['aria-current'],
      });
    }
    var notesEl = doc.getElementById('notes');
    if (notesEl && win && win.MutationObserver) {
      var guardQueued = false;
      new win.MutationObserver(function () {
        if (guardQueued) return;
        guardQueued = true;
        win.setTimeout(function () {
          guardQueued = false;
          applyViewerGuard();
          renderPresence();
        }, 0);
      }).observe(notesEl, { childList: true });
    }
    if (win) {
      win.addEventListener('online', function () {
        state.failures = 0;
        state.nextPollAt = 0;
        setStatus('Back online — resuming live updates.');
        refreshMembers();
      });
      win.setInterval(function () {
        refreshCurrentSpace();
        maybeRetryMembers();
        heartbeatTick();
        pollOps();
      }, 1000);
    }

    renderView();
    refreshCurrentSpace();
    return { state: state, refreshMembers: refreshMembers };
  }

  return {
    ROLES: ROLES,
    PRESENCE_TTL_MS: PRESENCE_TTL_MS,
    HEARTBEAT_MIN_MS: HEARTBEAT_MIN_MS,
    POLL_MS: POLL_MS,
    MEMBERS_REVALIDATE_MS: MEMBERS_REVALIDATE_MS,
    VIEWER_DISABLED: VIEWER_DISABLED,
    QUERIES: QUERIES,
    sanitizeDisplayName: sanitizeDisplayName,
    sanitizeColor: sanitizeColor,
    normalizeMember: normalizeMember,
    normalizeMembers: normalizeMembers,
    subjectFromIdToken: subjectFromIdToken,
    canEdit: canEdit,
    canManage: canManage,
    validateInvite: validateInvite,
    buildInviteLink: buildInviteLink,
    parseInviteToken: parseInviteToken,
    normalizePresence: normalizePresence,
    shouldHeartbeat: shouldHeartbeat,
    activityForOp: activityForOp,
    backoffMs: backoffMs,
    viewerBlocks: viewerBlocks,
    isSchemaMissingError: isSchemaMissingError,
    findNoteField: findNoteField,
    createStubTransport: createStubTransport,
    createLiveTransport: createLiveTransport,
    detectTransport: detectTransport,
    mount: mount,
  };
});
