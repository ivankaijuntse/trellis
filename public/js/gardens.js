/*
 * Trellis public gardens frontend (board #721, lane I).
 *
 * Signed-out browse/search, read-only garden page, publish /
 * unpublish flow, plant-a-copy, report button and an admin
 * hide/restore page, per the #617 Phase 2 design: publishing is
 * a copy into public tables, never a view into private data, and
 * public pages show a display name only — never an owner email
 * or owner id (normalizeGarden whitelists fields and drops the
 * rest, so even a leaky backend response cannot render them).
 *
 * Transport: wired to the merged gardens backend (board #720,
 * PR #12) by createLiveTransport below — AppSync operations
 * browseGardens/searchGardens/getGarden/reportGarden for guests
 * (identity-pool IAM, SigV4-signed; there is no API key) and
 * publishGarden/unpublishGarden/myGardens/admin* for signed-in
 * users (Cognito ID token, same session backend.js maintains).
 * Runtime config comes from amplify_outputs.json beside
 * index.html; when it is missing or malformed the UI falls back
 * to a clearly labelled in-memory stub with demo gardens and
 * nothing leaves the device. window.TrellisGardensTransport, when
 * set, still overrides both (tests/deploy experiments).
 * Snapshots follow the board #722 contract
 * (public/js/garden-import.js): snapshotFromSpace builds that
 * shape, plant-a-copy converts a fetched garden back into it and
 * plants via TrellisGardenImport.plantCopy, falling back to a
 * local IndexedDB copy when the import lane is absent. Either
 * way the copy is stored through queuePlantedSpace (board
 * #765): an empty shell plus note/edge/root ops queued via
 * localEdit, so the planted contents sync to other devices
 * instead of existing only in this device's IndexedDB. While
 * that op chain is still queueing, a persistent plant marker
 * (board #770) excludes the half-planted space from app.js
 * sync, so the 30s poll cannot push a partial copy that
 * another device would discover; the marker clears only when
 * the chain completes or the failed copy is deleted, so a
 * tab closed mid-plant leaves a local-only partial that
 * never syncs. The browse view also has a "My gardens"
 * owner view (transport.myList) listing own gardens including
 * hidden (auto/admin) ones, with unpublish, since hidden
 * gardens are unreachable from browse/search yet still count
 * toward the publish quota.
 *
 * Rendering safety: garden content is untrusted. Everything is
 * rendered with textContent (no innerHTML anywhere in this
 * file), links in garden text are inert plain text (never
 * autolinked, https or not), and field lengths are capped on
 * normalize.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TrellisGardens = api;
  if (root && root.document) {
    var mountPoint = root.document.getElementById('gardens');
    if (mountPoint) api.mount(mountPoint, {});
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_TITLE = 120;
  var MAX_BLURB = 500;
  var MAX_DISPLAY_NAME = 60;
  var MAX_TAGS = 8;
  var MAX_TAG = 32;
  var MAX_NOTES = 500;
  var MAX_NOTE_TITLE = 1000;
  var MAX_NOTE_BODY = 100000;
  var REPORT_AUTO_HIDE = 3;
  // Backend caps that differ from the rendering caps above
  // (gardens-core.mjs): publish rejects note bodies over 20k.
  var MAX_PUBLISH_NOTE_BODY = 20000;
  var RESERVED_SLUGS = {
    admin: 1, api: 1, browse: 1, search: 1, garden: 1, gardens: 1,
    trellis: 1, support: 1, www: 1, new: 1, edit: 1, login: 1,
    signup: 1, help: 1, about: 1,
  };
  // Provisional only: the licence wording is flagged for the
  // owner in the publish form and PR; do not treat this as a
  // settled legal choice.
  var PROVISIONAL_LICENCE = 'CC BY 4.0 (provisional — owner to confirm)';

  function text(value, max) {
    if (typeof value !== 'string') return '';
    return value.slice(0, max);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Mirrors gardens-core validateSlug: 3-63 chars, single
  // hyphens, reserved names refused.
  function isValidSlug(slug) {
    return typeof slug === 'string' &&
      /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(slug) &&
      slug.indexOf('--') === -1 && !RESERVED_SLUGS[slug];
  }

  function parseTags(raw) {
    var list = Array.isArray(raw) ? raw : String(raw || '').split(',');
    var seen = Object.create(null);
    var tags = [];
    list.forEach(function (item) {
      // Backend tags are [a-z0-9][a-z0-9-]{0,31}; slugify user
      // input ("Field Notes" -> "field-notes") instead of
      // sending a tag publish would reject.
      var tag = text(String(item || '').trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''), MAX_TAG)
        .replace(/-+$/, '');
      if (tag && !seen[tag] && tags.length < MAX_TAGS) {
        seen[tag] = true;
        tags.push(tag);
      }
    });
    return tags;
  }

  // Whitelist-only projection of a public garden. ownerEmail,
  // ownerId and any other private field are dropped here, before
  // anything can render them.
  function normalizeGarden(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (!isValidSlug(raw.slug)) return null;
    var notes = (Array.isArray(raw.notes) ? raw.notes : [])
      .slice(0, MAX_NOTES)
      .filter(function (n) { return n && typeof n.id === 'string'; })
      .map(function (n) {
        return {
          id: n.id,
          title: text(n.title, MAX_NOTE_TITLE),
          body: text(n.body, MAX_NOTE_BODY),
          color: typeof n.color === 'string' ? n.color : null,
          x: typeof n.x === 'number' && isFinite(n.x) ? n.x : null,
          y: typeof n.y === 'number' && isFinite(n.y) ? n.y : null,
          pinned: n.pinned === true,
          collapsed: n.collapsed === true,
        };
      });
    var noteIds = Object.create(null);
    notes.forEach(function (n) { noteIds[n.id] = true; });
    var edges = (Array.isArray(raw.edges) ? raw.edges : [])
      .filter(function (e) {
        return e && noteIds[e.fromId] && noteIds[e.toId] &&
          (e.kind === 'branch' || e.kind === 'opposition');
      })
      .map(function (e) {
        return {
          kind: e.kind, fromId: e.fromId, toId: e.toId,
          tieNote: text(e.tieNote, MAX_NOTE_TITLE),
        };
      });
    return {
      slug: raw.slug,
      title: text(raw.title, MAX_TITLE) || raw.slug,
      blurb: text(raw.blurb, MAX_BLURB),
      tags: parseTags(raw.tags),
      displayName: text(raw.displayName, MAX_DISPLAY_NAME) || 'Anonymous gardener',
      licence: text(raw.licence, MAX_TITLE),
      // Backend statuses: published | hidden-auto | hidden-admin
      // (transitional publishing/unpublishing never guest-visible;
      // treat anything not published as hidden). rawStatus keeps
      // the exact value for the admin page.
      status: raw.status === 'published' || raw.status == null
        ? 'published' : 'hidden',
      // Preserve an already-normalized rawStatus (showMine
      // re-normalizes myList rows) so hidden-auto/admin is not
      // flattened to plain 'hidden' in the owner view.
      rawStatus: typeof raw.rawStatus === 'string' ? raw.rawStatus
        : (typeof raw.status === 'string' ? raw.status : 'published'),
      rootId: typeof raw.rootId === 'string' && noteIds[raw.rootId]
        ? raw.rootId : null,
      notes: notes,
      edges: edges,
      // Backend publishedAt is an ISO string; stub/demo use ms.
      publishedAt: typeof raw.publishedAt === 'number'
        ? raw.publishedAt
        : (typeof raw.publishedAt === 'string'
          ? (Date.parse(raw.publishedAt) || null) : null),
      reportCount: typeof raw.reportCount === 'number' ? raw.reportCount : 0,
    };
  }

  function validatePublishForm(input) {
    var errors = [];
    var form = {
      slug: String((input && input.slug) || '').trim().toLowerCase(),
      title: text(String((input && input.title) || '').trim(), MAX_TITLE),
      blurb: text(String((input && input.blurb) || '').trim(), MAX_BLURB),
      tags: parseTags(input && input.tags),
      displayName: text(
        String((input && input.displayName) || '').trim(), MAX_DISPLAY_NAME
      ),
      licence: PROVISIONAL_LICENCE,
      licenceAccepted: !!(input && input.licenceAccepted),
    };
    if (!isValidSlug(form.slug)) {
      errors.push('Slug must be 3-63 chars: lowercase letters, digits, single hyphens, not a reserved name.');
    }
    if (!form.title) errors.push('Title is required.');
    if (!form.displayName) {
      errors.push('Display name is required (shown publicly instead of your email).');
    } else if (form.displayName.indexOf('@') !== -1 ||
        /https?:\/\//i.test(form.displayName)) {
      // Backend refuses email/URL display names (board #617).
      errors.push('Display name must not be an email address or URL.');
    }
    if (!form.licenceAccepted) {
      errors.push('Please accept the licence/attribution terms to publish.');
    }
    return { form: form, errors: errors };
  }

  function tokenize(query) {
    return String(query || '').toLowerCase().split(/[^a-z0-9]+/)
      .filter(function (t) { return t.length > 1; });
  }

  // Client-side ranking for the stub / small result sets; the
  // live backend search (board #720) ranks server-side and this
  // only orders what it returns. Hidden gardens never appear.
  function searchGardens(gardens, query) {
    var terms = tokenize(query);
    var visible = (gardens || []).map(normalizeGarden).filter(function (g) {
      return g && g.status === 'published';
    });
    if (!terms.length) {
      return visible.sort(function (a, b) {
        return a.title.localeCompare(b.title);
      });
    }
    var scored = [];
    visible.forEach(function (g) {
      var score = 0;
      var hayTitle = g.title.toLowerCase();
      var hayBlurb = g.blurb.toLowerCase();
      var hayName = g.displayName.toLowerCase();
      var hayNotes = g.notes.map(function (n) {
        return (n.title + ' ' + n.body).toLowerCase();
      }).join('\n');
      terms.forEach(function (term) {
        if (hayTitle.indexOf(term) !== -1) score += 8;
        if (g.tags.indexOf(term) !== -1) score += 6;
        if (hayBlurb.indexOf(term) !== -1) score += 3;
        if (hayName.indexOf(term) !== -1) score += 2;
        if (hayNotes.indexOf(term) !== -1) score += 1;
      });
      if (score > 0) scored.push({ garden: g, score: score });
    });
    return scored.sort(function (a, b) {
      return b.score - a.score ||
        a.garden.title.localeCompare(b.garden.title);
    }).map(function (s) { return s.garden; });
  }

  // Garden text is never autolinked: URLs stay inert text so a
  // published garden cannot send readers anywhere, https or not.
  function inertTextSegments(value) {
    return [{ text: String(value == null ? '' : value), href: null }];
  }

  // Board #722 snapshot shape (garden-import.js contract), which
  // is also what publishGarden's sanitizeSnapshot accepts:
  // notes/links as maps of contract-v1 records. Tombstones and
  // private space fields never copy out; author.id stays null so
  // no account id rides along (the backend stamps ownership from
  // the token and strips it from every public projection).
  function snapshotFromSpace(space, form) {
    var notes = Object.create(null);
    Object.keys((space && space.notes) || {}).forEach(function (id) {
      var n = space.notes[id];
      notes[id] = {
        id: n.id, title: n.title, body: n.body,
        x: typeof n.x === 'number' ? n.x : 0,
        y: typeof n.y === 'number' ? n.y : 0,
        color: n.color || null,
        pinned: n.pinned === true, collapsed: n.collapsed === true,
        createdAt: typeof n.createdAt === 'number' ? n.createdAt : 0,
        updatedAt: typeof n.updatedAt === 'number' ? n.updatedAt : 0,
      };
    });
    var links = Object.create(null);
    Object.keys((space && space.links) || {}).forEach(function (id) {
      var l = space.links[id];
      if (!notes[l.fromId] || !notes[l.toId]) return;
      var fromId = l.fromId;
      var toId = l.toId;
      if (l.kind === 'opposition' && fromId > toId) {
        fromId = l.toId; toId = l.fromId;
      }
      // JSON-tuple canonical id (board #774): colon-joining
      // collides for colon note ids (a:b->c vs a->b:c).
      var linkId = JSON.stringify([l.kind, fromId, toId]);
      links[linkId] = {
        id: linkId, kind: l.kind, fromId: fromId, toId: toId,
        tieNote: l.tieNote || '',
      };
    });
    var snapshot = {
      v: 1, kind: 'trellis-garden',
      gardenId: form.slug,
      title: form.title, description: form.blurb,
      tags: form.tags.slice(),
      author: { id: null, displayName: form.displayName },
      attribution: null, publishedAt: null,
      rootId: space && notes[space.rootId] ? space.rootId : null,
      theme: space && (space.theme === 'light' || space.theme === 'dark')
        ? space.theme : null,
      notes: notes, links: links,
    };
    snapshot.attribution = attributionLine({
      title: form.title, slug: form.slug,
      displayName: form.displayName, licence: form.licence,
    }).slice(0, 500);
    return snapshot;
  }

  // Inverse for plant-a-copy: a normalized fetched garden back
  // into the #722 snapshot shape plantCopy validates. Positions
  // the backend stored are kept; missing ones get a grid.
  function gardenToSnapshot(garden) {
    var notes = Object.create(null);
    (garden.notes || []).forEach(function (n, i) {
      notes[n.id] = {
        id: n.id, title: n.title, body: n.body,
        x: typeof n.x === 'number' ? n.x : 40 + (i % 3) * 250,
        y: typeof n.y === 'number' ? n.y : 40 + Math.floor(i / 3) * 190,
        color: n.color || null,
        pinned: n.pinned === true, collapsed: n.collapsed === true,
      };
    });
    var links = Object.create(null);
    (garden.edges || []).forEach(function (e) {
      var fromId = e.fromId;
      var toId = e.toId;
      if (e.kind === 'opposition' && fromId > toId) {
        fromId = e.toId; toId = e.fromId;
      }
      // JSON-tuple canonical id (board #774): colon-joining
      // collides for colon note ids (a:b->c vs a->b:c).
      var linkId = JSON.stringify([e.kind, fromId, toId]);
      links[linkId] = {
        id: linkId, kind: e.kind, fromId: fromId, toId: toId,
        tieNote: e.tieNote || '',
      };
    });
    return {
      v: 1, kind: 'trellis-garden',
      gardenId: garden.slug,
      title: garden.title, description: garden.blurb || '',
      tags: (garden.tags || []).slice(),
      author: { id: null, displayName: garden.displayName },
      attribution: attributionLine(garden).slice(0, 500),
      publishedAt: garden.publishedAt || null,
      rootId: garden.rootId && notes[garden.rootId] ? garden.rootId : null,
      theme: null,
      notes: notes, links: links,
    };
  }

  // Publish-side caps the backend enforces, checked before the
  // round trip so the form can say which note is too long.
  function publishSnapshotProblems(snapshot) {
    var problems = [];
    var notes = snapshot && snapshot.notes
      ? Object.keys(snapshot.notes).map(function (id) {
          return snapshot.notes[id];
        })
      : [];
    if (!notes.length) problems.push('This space has no notes to publish.');
    if (notes.length > MAX_NOTES) {
      problems.push('A garden holds at most ' + MAX_NOTES + ' notes.');
    }
    notes.forEach(function (n) {
      if (typeof n.body === 'string' &&
          n.body.length > MAX_PUBLISH_NOTE_BODY) {
        problems.push('Note "' + (n.title || 'Untitled') +
          '" is over the ' + MAX_PUBLISH_NOTE_BODY +
          '-character publish limit.');
      }
    });
    return problems;
  }

  function attributionLine(garden) {
    return 'Planted from the public garden "' + garden.title +
      '" (' + garden.slug + ') by ' + garden.displayName +
      (garden.licence ? ' · ' + garden.licence : '');
  }

  /* ---------- plant marker (board #770) ---------- */

  // Space ids whose plant op chain has not finished queueing.
  // Persisted in localStorage (app.js reads the same key to
  // exclude these spaces from sync) with an in-memory fallback
  // when storage is unavailable or throws; the fallback still
  // covers the in-session sync poll, just not a tab close.
  var PLANTING_KEY = 'trellis.gardens.planting';
  var plantingMemory = Object.create(null);
  // Storage object whose last write threw (quota/private mode):
  // reads of it would return the stale persisted list and drop
  // the in-memory fallback, so it stays authoritative in-session.
  var plantingFailedStorage = null;

  function plantingStorage(explicit) {
    if (explicit) return explicit;
    try {
      return typeof window !== 'undefined' && window.localStorage
        ? window.localStorage : null;
    } catch (err) { return null; }
  }

  function plantingSpaceIds(storage) {
    var store = plantingStorage(storage);
    if (!store || store === plantingFailedStorage) {
      return Object.keys(plantingMemory);
    }
    try {
      var parsed = JSON.parse(store.getItem(PLANTING_KEY) || '[]');
      return Array.isArray(parsed)
        ? parsed.filter(function (id) { return typeof id === 'string'; })
        : [];
    } catch (err) { return Object.keys(plantingMemory); }
  }

  function writePlanting(ids, storage) {
    plantingMemory = Object.create(null);
    ids.forEach(function (id) { plantingMemory[id] = true; });
    var store = plantingStorage(storage);
    if (!store) return;
    try {
      if (ids.length) store.setItem(PLANTING_KEY, JSON.stringify(ids));
      else store.removeItem(PLANTING_KEY);
      if (plantingFailedStorage === store) plantingFailedStorage = null;
    } catch (err) { plantingFailedStorage = store; }
  }

  function markPlanting(spaceId, storage) {
    var ids = plantingSpaceIds(storage);
    if (ids.indexOf(spaceId) === -1) ids.push(spaceId);
    writePlanting(ids, storage);
  }

  function unmarkPlanting(spaceId, storage) {
    writePlanting(plantingSpaceIds(storage).filter(function (id) {
      return id !== spaceId;
    }), storage);
  }

  function isPlanting(spaceId, storage) {
    return plantingSpaceIds(storage).indexOf(spaceId) !== -1;
  }

  // Persist a planted copy so it syncs (board #765): putSpace of
  // the finished space alone queues zero outbox ops, and sync
  // only uploads outbox ops (ensureSpace carries name/root/theme
  // metadata), so a second device would discover an empty space.
  // Mirror app.js createSpace instead: store an empty shell
  // (name/theme/autoTidy ride ensureSpace), then replay every
  // copied note (attribution included), edge and the root
  // through store.localEdit, which applies optimistically and
  // queues each op in the outbox in one transaction. A rejected
  // op or any failure removes the half-planted space rather
  // than leaving a copy that can never sync whole.
  function queuePlantedSpace(store, space, Model, Oplog, options) {
    var markerStorage = options && options.markerStorage;
    // Coerce before minting ops: an invalid colour or non-finite
    // position in a note.create payload would be rejected by the
    // backend and poison every later outbox batch.
    space = Model.normalizeSpace(space);
    var shell = Model.createSpace({
      id: space.id,
      name: space.name,
      rootId: null,
      theme: space.theme || null,
      autoTidy: space.autoTidy === true,
      createdAt: space.createdAt,
      updatedAt: space.updatedAt,
    });
    // Mark before the shell exists locally, so no sync poll can
    // see the space unmarked; cleared below only once the whole
    // chain queued (or the failed copy was deleted).
    markPlanting(space.id, markerStorage);
    // Failure cleanup (board #776): unmark only after the
    // half-planted copy is actually deleted. If deleteSpace
    // also fails, the partial space still exists locally, so
    // the marker must stay or the sync poll would push it to
    // other devices; the original plant error still surfaces.
    function cleanupFailedPlant(err) {
      return store.deleteSpace(space.id).then(function () {
        unmarkPlanting(space.id, markerStorage);
        throw err;
      }, function () {
        throw err;
      });
    }
    return store.deviceId().then(function (deviceId) {
      var clock = Oplog.createClock(deviceId);
      function edit(type, payload) {
        return store.localEdit(Oplog.createOp({
          spaceId: space.id,
          deviceId: deviceId,
          clock: clock,
          type: type,
          payload: payload,
        })).then(function (result) {
          if (!result.applied) {
            throw new Error(
              'planted ' + type + ' rejected: ' + result.reason);
          }
          return result;
        });
      }
      var chain = store.putSpace(shell);
      Object.keys(space.notes).forEach(function (id) {
        var n = space.notes[id];
        chain = chain.then(function () {
          return edit('note.create', {
            noteId: n.id, title: n.title, body: n.body,
            x: n.x, y: n.y, color: n.color || null,
            pinned: n.pinned === true,
            collapsed: n.collapsed === true,
            createdAt: n.createdAt,
          });
        });
      });
      Object.keys(space.links).forEach(function (id) {
        var l = space.links[id];
        chain = chain.then(function () {
          return edit('edge.add', {
            kind: l.kind, fromId: l.fromId, toId: l.toId,
            tieNote: l.tieNote || '',
          });
        });
      });
      if (space.rootId) {
        chain = chain.then(function () {
          return edit('space.setRoot', { rootId: space.rootId });
        });
      }
      return chain.then(function () {
        return store.getSpace(space.id);
      }).then(function (stored) {
        unmarkPlanting(space.id, markerStorage);
        return stored;
      }).catch(cleanupFailedPlant);
    }).catch(function (err) {
      // deviceId() itself failed before the chain existed (the
      // chain catch above rethrows here too, so cleanup retries
      // the delete; it is idempotent, and the marker clears
      // only once a delete succeeds).
      return cleanupFailedPlant(err);
    });
  }

  /* ---------- live transport (board #720 backend, #762 wiring) ---------- */

  var SUMMARY_FIELDS =
    'id slug title blurb tags displayName rootId noteCount ' +
    'edgeCount publishedSeq publishedAt updatedAt status';
  var ADMIN_FIELDS = SUMMARY_FIELDS + ' spaceId ownerId reportCount';

  // Validate the amplify_outputs.json subset gardens needs.
  // Returns null (=> labelled stub) for anything malformed rather
  // than guessing at endpoints, mirroring backend.js parseOutputs.
  function parseGardenOutputs(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var auth = raw.auth || {};
    var data = raw.data || {};
    var region = auth.aws_region || data.aws_region;
    var graphqlUrl = data.url;
    if (typeof region !== 'string' || !/^[a-z]{2}-[a-z]+-\d+$/.test(region)) {
      return null;
    }
    if (typeof graphqlUrl !== 'string' || !/^https:\/\//.test(graphqlUrl)) {
      return null;
    }
    var identityPoolId = auth.identity_pool_id;
    if (identityPoolId != null &&
        (typeof identityPoolId !== 'string' ||
         identityPoolId.indexOf(region + ':') !== 0)) {
      return null;
    }
    return {
      region: region,
      graphqlUrl: graphqlUrl,
      identityPoolId: identityPoolId || null,
      userPoolId: typeof auth.user_pool_id === 'string'
        ? auth.user_pool_id : null,
      clientId: typeof auth.user_pool_client_id === 'string'
        ? auth.user_pool_client_id : null,
    };
  }

  function defaultFetch() {
    return typeof fetch !== 'undefined' ? fetch : null;
  }

  function codedError(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  /* SigV4 signing for guest (identity-pool IAM) AppSync calls.
   * AppSync guest auth is IAM: requests carry an Authorization
   * header signed with temporary credentials from the identity
   * pool's unauthenticated role, whose policy allows exactly the
   * four guest garden fields. WebCrypto only, no packages. */
  function sha256Hex(cryptoImpl, textValue) {
    return cryptoImpl.subtle.digest(
      'SHA-256', new TextEncoder().encode(textValue)
    ).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    });
  }

  function hmac(cryptoImpl, keyBytes, textValue) {
    return cryptoImpl.subtle.importKey(
      'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    ).then(function (key) {
      return cryptoImpl.subtle.sign(
        'HMAC', key, new TextEncoder().encode(textValue)
      );
    }).then(function (sig) { return new Uint8Array(sig); });
  }

  function hexOf(bytes) {
    return Array.prototype.map.call(bytes, function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  // Returns the headers to send (including Authorization).
  // options: { url, body, credentials {accessKeyId, secretKey,
  // sessionToken}, region, service, now, cryptoImpl }
  function signRequest(options) {
    var cryptoImpl = options.cryptoImpl ||
      (typeof crypto !== 'undefined' ? crypto : null);
    if (!cryptoImpl || !cryptoImpl.subtle) {
      return Promise.reject(codedError(
        'NO_CRYPTO', 'WebCrypto is unavailable for guest signing.'));
    }
    var url = new URL(options.url);
    var now = options.now ? options.now() : new Date();
    var amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    var dateStamp = amzDate.slice(0, 8);
    var service = options.service || 'appsync';
    var headers = {
      'content-type': 'application/json',
      host: url.host,
      'x-amz-date': amzDate,
    };
    if (options.credentials.sessionToken) {
      headers['x-amz-security-token'] = options.credentials.sessionToken;
    }
    var signedNames = Object.keys(headers).sort();
    var canonicalHeaders = signedNames.map(function (name) {
      return name + ':' + headers[name].trim() + '\n';
    }).join('');
    var signedHeaders = signedNames.join(';');
    return sha256Hex(cryptoImpl, options.body).then(function (payloadHash) {
      var canonicalRequest = [
        'POST', url.pathname || '/', url.search ? url.search.slice(1) : '',
        canonicalHeaders, signedHeaders, payloadHash,
      ].join('\n');
      return sha256Hex(cryptoImpl, canonicalRequest).then(function (hash) {
        var scope = dateStamp + '/' + options.region + '/' + service +
          '/aws4_request';
        var stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, hash].join('\n');
        var kDate;
        return hmac(
          cryptoImpl,
          new TextEncoder().encode('AWS4' + options.credentials.secretKey),
          dateStamp
        ).then(function (k) {
          kDate = k;
          return hmac(cryptoImpl, kDate, options.region);
        }).then(function (kRegion) {
          return hmac(cryptoImpl, kRegion, service);
        }).then(function (kService) {
          return hmac(cryptoImpl, kService, 'aws4_request');
        }).then(function (kSigning) {
          return hmac(cryptoImpl, kSigning, stringToSign);
        }).then(function (signature) {
          var out = {
            'Content-Type': 'application/json',
            'X-Amz-Date': amzDate,
            Authorization: 'AWS4-HMAC-SHA256 Credential=' +
              options.credentials.accessKeyId + '/' + scope +
              ', SignedHeaders=' + signedHeaders +
              ', Signature=' + hexOf(signature),
          };
          if (options.credentials.sessionToken) {
            out['X-Amz-Security-Token'] = options.credentials.sessionToken;
          }
          return out;
        });
      });
    });
  }

  // options: { config (parseGardenOutputs result), fetch?,
  //   getIdToken? () -> Promise<string|null>, now?, cryptoImpl? }
  // Without getIdToken, the browser path builds a fresh
  // TrellisBackend Cognito auth per call so a sign-in that
  // happened after mount (app.js owns the form, same localStorage
  // session) is picked up instead of a stale signed-out snapshot.
  function createLiveTransport(options) {
    options = options || {};
    var config = options.config;
    if (!config || !config.graphqlUrl || !config.region) {
      throw codedError('BAD_CONFIG', 'createLiveTransport needs config');
    }
    var doFetch = options.fetch || defaultFetch();
    if (!doFetch) throw codedError('NO_FETCH', 'fetch is unavailable');
    var guestCredentials = null;

    function getIdToken() {
      if (options.getIdToken) {
        return Promise.resolve().then(options.getIdToken)
          .catch(function () { return null; });
      }
      var Backend = typeof window !== 'undefined' && window.TrellisBackend;
      if (!Backend || !config.userPoolId || !config.clientId) {
        return Promise.resolve(null);
      }
      var auth = Backend.createCognitoAuth({ config: config, fetch: doFetch });
      return auth.getIdToken().catch(function () { return null; });
    }

    function cognitoIdentity(target, body) {
      return doFetch(
        'https://cognito-identity.' + config.region + '.amazonaws.com/',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-amz-json-1.1',
            'X-Amz-Target': 'AWSCognitoIdentityService.' + target,
          },
          body: JSON.stringify(body),
        }
      ).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            throw codedError('GUEST_AUTH',
              data.message || data.__type ||
              'Guest sign-in failed (' + res.status + ').');
          }
          return data;
        });
      });
    }

    function getGuestCredentials() {
      var nowMs = options.now ? options.now().getTime() : Date.now();
      if (guestCredentials && guestCredentials.expiresAt - 60000 > nowMs) {
        return Promise.resolve(guestCredentials);
      }
      if (!config.identityPoolId) {
        return Promise.reject(codedError('NO_IDENTITY_POOL',
          'This deployment has no identity pool for guest gardens.'));
      }
      return cognitoIdentity('GetId', {
        IdentityPoolId: config.identityPoolId,
      }).then(function (idData) {
        return cognitoIdentity('GetCredentialsForIdentity', {
          IdentityId: idData.IdentityId,
        });
      }).then(function (data) {
        var creds = data.Credentials || {};
        if (!creds.AccessKeyId || !creds.SecretKey) {
          throw codedError('GUEST_AUTH', 'Guest credentials were empty.');
        }
        guestCredentials = {
          accessKeyId: creds.AccessKeyId,
          secretKey: creds.SecretKey,
          sessionToken: creds.SessionToken || null,
          expiresAt: creds.Expiration
            ? creds.Expiration * 1000 : nowMs + 3600000,
        };
        return guestCredentials;
      });
    }

    // authMode: 'required' (signed-in ops) or 'optional' (guest
    // ops: ID token when signed in, guest IAM otherwise).
    function graphql(query, variables, authMode) {
      var body = JSON.stringify({ query: query, variables: variables });
      return getIdToken().then(function (idToken) {
        if (idToken) {
          return { 'Content-Type': 'application/json', Authorization: idToken };
        }
        if (authMode === 'required') {
          throw codedError('SIGNED_OUT',
            'Sign in (Sync panel) to publish or moderate gardens.');
        }
        return getGuestCredentials().then(function (credentials) {
          return signRequest({
            url: config.graphqlUrl, body: body,
            credentials: credentials, region: config.region,
            service: 'appsync', now: options.now,
            cryptoImpl: options.cryptoImpl,
          });
        });
      }).then(function (headers) {
        return doFetch(config.graphqlUrl, {
          method: 'POST', headers: headers, body: body,
        });
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (data.errors && data.errors.length) {
            var first = data.errors[0] || {};
            throw codedError(
              first.errorType || 'GRAPHQL_ERROR',
              first.message || 'Garden request failed (' + res.status + ').'
            );
          }
          if (!res.ok) {
            throw codedError('GRAPHQL_ERROR',
              'Garden request failed (' + res.status + ').');
          }
          return data.data || {};
        });
      }, function (err) {
        if (err && err.code) throw err;
        throw codedError('NETWORK', 'Network request to gardens failed.');
      });
    }

    function parseJsonItems(items) {
      return (items || []).map(function (item) {
        if (typeof item !== 'string') return item;
        try { return JSON.parse(item); } catch (err) { return null; }
      }).filter(Boolean);
    }

    return {
      live: true,
      list: function () {
        return graphql(
          'query BrowseGardens($limit: Int) { browseGardens(limit: $limit) { ' +
            SUMMARY_FIELDS + ' } }',
          { limit: 50 }, 'optional'
        ).then(function (data) {
          return (data.browseGardens || []).map(normalizeGarden).filter(Boolean);
        });
      },
      search: function (query) {
        return graphql(
          'query SearchGardens($q: String!, $limit: Int) ' +
            '{ searchGardens(q: $q, limit: $limit) ' +
            '{ garden { ' + SUMMARY_FIELDS + ' } score matchedNoteIds } }',
          { q: query, limit: 50 }, 'optional'
        ).then(function (data) {
          // Server-ranked; keep its order (note-body matches are
          // not in the summary, so no client re-filtering).
          return (data.searchGardens || []).map(function (result) {
            return normalizeGarden(result && result.garden);
          }).filter(Boolean);
        });
      },
      get: function (slug) {
        return graphql(
          'query GetGarden($slug: String!) { getGarden(slug: $slug) ' +
            '{ garden { ' + SUMMARY_FIELDS + ' } notes edges } }',
          { slug: slug }, 'optional'
        ).then(function (data) {
          var page = data.getGarden;
          if (!page || !page.garden) return null;
          return normalizeGarden(Object.assign({}, page.garden, {
            notes: parseJsonItems(page.notes),
            edges: parseJsonItems(page.edges),
          }));
        }, function (err) {
          // Hidden and missing are the same answer server-side.
          if (err && (err.code === 'NOT_FOUND' ||
              /no such garden/i.test(err.message || ''))) return null;
          throw err;
        });
      },
      publish: function (form, snapshot, spaceId) {
        var checked = validatePublishForm(form);
        if (checked.errors.length) {
          return Promise.reject(new Error(checked.errors.join(' ')));
        }
        var problems = publishSnapshotProblems(snapshot);
        if (problems.length) {
          return Promise.reject(new Error(problems.join(' ')));
        }
        if (!spaceId) {
          return Promise.reject(new Error('Choose a space to publish.'));
        }
        return graphql(
          'mutation PublishGarden($spaceId: ID!, $slug: String!, ' +
            '$title: String!, $blurb: String, $tags: [String], ' +
            '$displayName: String!, $snapshot: AWSJSON!) ' +
            '{ publishGarden(spaceId: $spaceId, slug: $slug, ' +
            'title: $title, blurb: $blurb, tags: $tags, ' +
            'displayName: $displayName, snapshot: $snapshot) { ' +
            SUMMARY_FIELDS + ' } }',
          {
            spaceId: spaceId, slug: checked.form.slug,
            title: checked.form.title, blurb: checked.form.blurb,
            tags: checked.form.tags, displayName: checked.form.displayName,
            // a.json() arguments travel as JSON strings (AWSJSON).
            snapshot: JSON.stringify(snapshot),
          },
          'required'
        ).then(function (data) { return normalizeGarden(data.publishGarden); });
      },
      unpublish: function (slug) {
        return graphql(
          'mutation UnpublishGarden($slug: String!) ' +
            '{ unpublishGarden(slug: $slug) { slug deleted } }',
          { slug: slug }, 'required'
        ).then(function (data) { return data.unpublishGarden; });
      },
      report: function (slug, reporterKey) {
        return graphql(
          'mutation ReportGarden($slug: String!, $reason: String!, ' +
            '$reporterToken: String) ' +
            '{ reportGarden(slug: $slug, reason: $reason, ' +
            'reporterToken: $reporterToken) ' +
            '{ slug status reportCount autoHidden } }',
          { slug: slug, reason: 'other', reporterToken: reporterKey || null },
          'optional'
        ).then(function (data) {
          var result = data.reportGarden || {};
          return {
            slug: result.slug,
            status: result.status === 'published' ? 'published' : 'hidden',
            rawStatus: result.status,
            reportCount: result.reportCount,
            autoHidden: !!result.autoHidden,
          };
        });
      },
      myList: function () {
        return graphql(
          'query MyGardens { myGardens { ' + SUMMARY_FIELDS + ' spaceId } }',
          {}, 'required'
        ).then(function (data) {
          return (data.myGardens || []).map(normalizeGarden).filter(Boolean);
        });
      },
      adminList: function () {
        return graphql(
          'query AdminListGardens($limit: Int) ' +
            '{ adminListGardens(limit: $limit) { ' + ADMIN_FIELDS + ' } }',
          { limit: 100 }, 'required'
        ).then(function (data) {
          // normalizeGarden drops ownerId/spaceId before render.
          return (data.adminListGardens || []).map(normalizeGarden).filter(Boolean);
        });
      },
      adminHide: function (slug) {
        return graphql(
          'mutation AdminHideGarden($slug: String!) ' +
            '{ adminHideGarden(slug: $slug) { ' + ADMIN_FIELDS + ' } }',
          { slug: slug }, 'required'
        ).then(function (data) { return normalizeGarden(data.adminHideGarden); });
      },
      adminRestore: function (slug) {
        return graphql(
          'mutation AdminRestoreGarden($slug: String!) ' +
            '{ adminRestoreGarden(slug: $slug) { ' + ADMIN_FIELDS + ' } }',
          { slug: slug }, 'required'
        ).then(function (data) {
          return normalizeGarden(data.adminRestoreGarden);
        });
      },
    };
  }

  // Browser transport selection: live when amplify_outputs.json
  // parses, labelled stub otherwise. Never throws.
  function detectTransport(options) {
    options = options || {};
    var doFetch = options.fetch || defaultFetch();
    if (!doFetch) return Promise.resolve(createStubTransport());
    return doFetch(options.url || './amplify_outputs.json', {
      cache: 'no-store',
    }).then(function (res) {
      if (!res || !res.ok) return createStubTransport();
      return res.json().then(function (raw) {
        var config = parseGardenOutputs(raw);
        return config
          ? createLiveTransport(Object.assign({}, options, { config: config }))
          : createStubTransport();
      }, function () { return createStubTransport(); });
    }).catch(function () { return createStubTransport(); });
  }

  /* ---------- stub transport (labelled demo state) ---------- */

  function demoGardens() {
    return [
      {
        slug: 'tidepool-notes', title: 'Tidepool Notes',
        blurb: 'Small observations from rock pools, branching by habitat.',
        tags: ['nature', 'field-notes'], displayName: 'Wren',
        licence: PROVISIONAL_LICENCE, status: 'published',
        notes: [
          { id: 'n1', title: 'Low tide', body: 'Pools keep their own weather. See https://example.com/tides for tables (shown as plain text).', color: 'dew' },
          { id: 'n2', title: 'Anemones', body: 'Close up when touched; open again in minutes.', color: 'petal' },
          { id: 'n3', title: 'Crabs', body: 'Hermit crabs trade shells in size order.', color: 'clay' },
        ],
        edges: [
          { kind: 'branch', fromId: 'n1', toId: 'n2', tieNote: '' },
          { kind: 'branch', fromId: 'n1', toId: 'n3', tieNote: '' },
        ],
        publishedAt: 1767225600000, reportCount: 0,
      },
      {
        slug: 'sourdough-log', title: 'Sourdough Log',
        blurb: 'A starter diary: feeds, folds, and what the crumb said.',
        tags: ['baking', 'log'], displayName: 'Moss',
        licence: PROVISIONAL_LICENCE, status: 'published',
        notes: [
          { id: 'n1', title: 'Starter, day 1', body: 'Flour, water, patience.', color: 'butter' },
          { id: 'n2', title: 'First loaf', body: 'Dense but honest. More folds next time.', color: 'leaf' },
        ],
        edges: [{ kind: 'branch', fromId: 'n1', toId: 'n2', tieNote: '' }],
        publishedAt: 1767225600000, reportCount: 2,
      },
      {
        slug: 'chess-endings', title: 'Chess Endings, Slowly',
        blurb: 'King and pawn endings worked out one branch at a time.',
        tags: ['chess', 'study'], displayName: 'Wren',
        licence: PROVISIONAL_LICENCE, status: 'published',
        notes: [
          { id: 'n1', title: 'Opposition', body: 'Whoever must move, loses ground.', color: 'lilac' },
        ],
        edges: [],
        publishedAt: 1767225600000, reportCount: 0,
      },
    ];
  }

  // In-memory stand-in for the #720 backend, with the same
  // visible rules: slug first-come, report auto-hide at 3
  // distinct reporters, admin hide/restore, unpublish removes
  // the public copy only. Seeded report keys make the demo
  // auto-hide reachable with one report on sourdough-log.
  function createStubTransport(seed) {
    var gardens = Object.create(null);
    var reporters = Object.create(null);
    (seed || demoGardens()).forEach(function (raw) {
      var g = normalizeGarden(raw);
      if (!g) return;
      gardens[g.slug] = g;
      reporters[g.slug] = Object.create(null);
      for (var i = 0; i < g.reportCount; i += 1) {
        reporters[g.slug]['seed-reporter-' + i] = true;
      }
    });
    function copy(g) { return g ? normalizeGarden(JSON.parse(JSON.stringify(g))) : null; }
    function visible() {
      return Object.keys(gardens).map(function (s) { return copy(gardens[s]); })
        .filter(function (g) { return g.status === 'published'; });
    }
    return {
      stub: true,
      list: function () { return Promise.resolve(visible()); },
      search: function (query) {
        return Promise.resolve(searchGardens(visible(), query));
      },
      get: function (slug) {
        var g = gardens[slug];
        return Promise.resolve(g && g.status === 'published' ? copy(g) : null);
      },
      publish: function (form, snapshot) {
        var checked = validatePublishForm(form);
        if (checked.errors.length) {
          return Promise.reject(new Error(checked.errors.join(' ')));
        }
        if (gardens[form.slug]) {
          return Promise.reject(new Error('That slug is already taken.'));
        }
        var problems = publishSnapshotProblems(snapshot);
        if (problems.length) {
          return Promise.reject(new Error(problems.join(' ')));
        }
        var snapNotes = snapshot && snapshot.notes
          ? Object.keys(snapshot.notes).map(function (id) {
              return snapshot.notes[id];
            }) : [];
        var snapEdges = snapshot && snapshot.links
          ? Object.keys(snapshot.links).map(function (id) {
              return snapshot.links[id];
            }) : [];
        var g = normalizeGarden(Object.assign({}, checked.form, {
          status: 'published', publishedAt: Date.now(), reportCount: 0,
          rootId: snapshot && snapshot.rootId,
          notes: snapNotes, edges: snapEdges,
        }));
        if (!g) return Promise.reject(new Error('Invalid garden snapshot.'));
        gardens[g.slug] = g;
        reporters[g.slug] = Object.create(null);
        return Promise.resolve(copy(g));
      },
      unpublish: function (slug) {
        if (!gardens[slug]) return Promise.reject(new Error('No such garden.'));
        delete gardens[slug];
        delete reporters[slug];
        return Promise.resolve({ slug: slug, unpublished: true });
      },
      report: function (slug, reporterKey) {
        var g = gardens[slug];
        if (!g) return Promise.reject(new Error('No such garden.'));
        var key = String(reporterKey || 'anonymous');
        if (!reporters[slug][key]) {
          reporters[slug][key] = true;
          g.reportCount = Object.keys(reporters[slug]).length;
        }
        if (g.reportCount >= REPORT_AUTO_HIDE) g.status = 'hidden';
        return Promise.resolve({
          slug: slug, reportCount: g.reportCount, status: g.status,
        });
      },
      // Owner view (board #770): own gardens including hidden
      // ones, which browse/search/get exclude. The stub has no
      // owner split, so every demo garden counts as own.
      myList: function () {
        return Promise.resolve(Object.keys(gardens).map(function (s) {
          return copy(gardens[s]);
        }));
      },
      adminList: function () {
        return Promise.resolve(Object.keys(gardens).map(function (s) {
          return copy(gardens[s]);
        }));
      },
      adminHide: function (slug) {
        if (!gardens[slug]) return Promise.reject(new Error('No such garden.'));
        gardens[slug].status = 'hidden';
        return Promise.resolve(copy(gardens[slug]));
      },
      adminRestore: function (slug) {
        if (!gardens[slug]) return Promise.reject(new Error('No such garden.'));
        gardens[slug].status = 'published';
        gardens[slug].reportCount = 0;
        reporters[slug] = Object.create(null);
        return Promise.resolve(copy(gardens[slug]));
      },
    };
  }

  /* ---------- DOM UI ---------- */

  function mount(rootEl, options) {
    options = options || {};
    var doc = rootEl.ownerDocument;
    var transport = options.transport ||
      (typeof window !== 'undefined' && window.TrellisGardensTransport) ||
      null;
    if (!transport) {
      // Async live-vs-stub detection behind a delegating proxy,
      // so the section renders immediately either way.
      var detected = detectTransport(options).then(function (resolved) {
        if (resolved.stub) showStubBanner();
        return resolved;
      });
      transport = {};
      ['list', 'search', 'get', 'publish', 'unpublish', 'report',
       'myList', 'adminList', 'adminHide', 'adminRestore']
        .forEach(function (method) {
          transport[method] = function () {
            var args = arguments;
            return detected.then(function (resolved) {
              return resolved[method].apply(resolved, args);
            });
          };
        });
    }
    var reporterKey = options.reporterKey || null;
    if (!reporterKey && typeof window !== 'undefined') {
      try {
        reporterKey = window.localStorage.getItem('trellis.gardens.reporter');
        if (!reporterKey) {
          reporterKey = 'reporter-' + Math.random().toString(36).slice(2);
          window.localStorage.setItem('trellis.gardens.reporter', reporterKey);
        }
      } catch (err) { reporterKey = 'anonymous'; }
    }

    function el(tag, className, textContent) {
      var node = doc.createElement(tag);
      if (className) node.className = className;
      if (textContent != null) node.textContent = textContent;
      return node;
    }
    function button(label, onClick) {
      var b = el('button', 'gardens-btn', label);
      b.type = 'button';
      b.addEventListener('click', onClick);
      return b;
    }
    function field(labelText, input) {
      var label = el('label', 'gardens-field');
      label.appendChild(el('span', null, labelText));
      label.appendChild(input);
      return label;
    }
    function input(placeholder) {
      var node = el('input', 'gardens-input');
      node.placeholder = placeholder || '';
      return node;
    }

    rootEl.replaceChildren();
    rootEl.appendChild(el('h2', 'gardens-title', '✳ Public gardens'));
    var status = el('p', 'gardens-status');
    status.setAttribute('aria-live', 'polite');
    function showStubBanner() {
      if (status.textContent) return;
      status.textContent =
        'Demo data: no gardens backend is configured on this ' +
        'deployment, so browsing, publishing, reporting and ' +
        'admin actions below run against a local stub and nothing ' +
        'leaves this device.';
    }
    if (transport.stub) showStubBanner();
    rootEl.appendChild(status);
    var view = el('div', 'gardens-view');
    rootEl.appendChild(view);

    function setStatus(message) { status.textContent = message; }
    function fail(err) { setStatus('Error: ' + ((err && err.message) || err)); }

    function gardenCard(g) {
      var card = el('article', 'gardens-card');
      card.appendChild(el('h3', null, g.title));
      card.appendChild(el('p', 'gardens-byline',
        'by ' + g.displayName + ' · ' + g.slug));
      if (g.blurb) card.appendChild(el('p', null, g.blurb));
      if (g.tags.length) {
        card.appendChild(el('p', 'gardens-tags', g.tags.join(' · ')));
      }
      card.appendChild(button('Open garden', function () { showGarden(g.slug); }));
      return card;
    }

    function showBrowse(query) {
      view.replaceChildren();
      var searchRow = el('div', 'gardens-search');
      var searchInput = input('Search gardens, tags, notes…');
      searchInput.value = query || '';
      searchInput.setAttribute('aria-label', 'Search public gardens');
      function runSearch() { showBrowse(searchInput.value.trim()); }
      searchInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') runSearch();
      });
      searchRow.appendChild(searchInput);
      searchRow.appendChild(button('Search', runSearch));
      searchRow.appendChild(button('Publish a garden', showPublish));
      searchRow.appendChild(button('My gardens', showMine));
      searchRow.appendChild(button('Admin', showAdmin));
      view.appendChild(searchRow);
      var results = el('div', 'gardens-results');
      view.appendChild(results);
      var load = query ? transport.search(query) : transport.list();
      load.then(function (gardens) {
        // Search results arrive ranked (server token search, or
        // the stub's ranking) and summaries carry no note bodies
        // to re-match against, so keep their order; browse gets
        // the client title ordering.
        var visible = query
          ? (gardens || []).map(normalizeGarden).filter(function (g) {
              return g && g.status === 'published';
            })
          : searchGardens(gardens, query);
        if (!visible.length) {
          results.appendChild(el('p', null,
            query ? 'No gardens match that search.' : 'No public gardens yet.'));
          return;
        }
        visible.forEach(function (g) { results.appendChild(gardenCard(g)); });
      }).catch(fail);
    }

    function showGarden(slug) {
      transport.get(slug).then(function (raw) {
        var g = normalizeGarden(raw);
        view.replaceChildren();
        view.appendChild(button('← All gardens', function () { showBrowse(''); }));
        if (!g) {
          view.appendChild(el('p', null,
            'That garden is not available (unpublished or hidden).'));
          return;
        }
        view.appendChild(el('h3', 'gardens-garden-title', g.title));
        view.appendChild(el('p', 'gardens-byline',
          'by ' + g.displayName + ' · ' + g.slug +
          (g.licence ? ' · ' + g.licence : '')));
        if (g.blurb) view.appendChild(el('p', null, g.blurb));
        if (g.tags.length) {
          view.appendChild(el('p', 'gardens-tags', g.tags.join(' · ')));
        }
        var byId = Object.create(null);
        g.notes.forEach(function (n) { byId[n.id] = n; });
        g.notes.forEach(function (n) {
          var card = el('article', 'gardens-note');
          card.appendChild(el('h4', null, n.title || 'Untitled note'));
          // Text only: inert segments, never anchors or markup.
          inertTextSegments(n.body).forEach(function (seg) {
            card.appendChild(el('p', null, seg.text));
          });
          view.appendChild(card);
        });
        if (g.edges.length) {
          var links = el('ul', 'gardens-links');
          g.edges.forEach(function (e) {
            var from = byId[e.fromId];
            var to = byId[e.toId];
            if (!from || !to) return;
            links.appendChild(el('li', null,
              (from.title || 'Untitled') +
              (e.kind === 'branch' ? ' → ' : ' ⇄ ') +
              (to.title || 'Untitled') +
              (e.tieNote ? ' — ' + e.tieNote : '')));
          });
          view.appendChild(el('h4', null, 'Links'));
          view.appendChild(links);
        }
        var actions = el('div', 'gardens-actions');
        actions.appendChild(button('Plant a copy', function () {
          plantCopy(g);
        }));
        actions.appendChild(button('Report', function () {
          transport.report(g.slug, reporterKey).then(function (result) {
            if (result.status === 'hidden') {
              setStatus('Thanks — that garden has been hidden pending review.');
              showBrowse('');
            } else {
              setStatus('Report recorded. Gardens auto-hide at ' +
                REPORT_AUTO_HIDE + ' distinct reports.');
            }
          }).catch(fail);
        }));
        actions.appendChild(button('Unpublish (owner)', function () {
          transport.unpublish(g.slug).then(function () {
            setStatus('Unpublished. The public copy is removed; ' +
              'your private space is untouched.');
            showBrowse('');
          }).catch(fail);
        }));
        view.appendChild(actions);
      }).catch(fail);
    }

    function plantCopy(g) {
      var Model = typeof window !== 'undefined' && window.TrellisModel;
      var Oplog = typeof window !== 'undefined' && window.TrellisOplog;
      if (!Model || !Oplog) {
        // Without the op log the copy could not queue for sync;
        // refuse rather than plant a silently local-only space.
        setStatus('Plant-a-copy needs the local app storage, ' +
          'which is not available here.');
        return;
      }
      var importer = typeof window !== 'undefined' &&
        window.TrellisGardenImport;
      if (importer && typeof importer.plantCopy === 'function') {
        var planted = importer.plantCopy(gardenToSnapshot(g), {});
        if (!planted.ok) {
          setStatus('Could not plant that garden: ' +
            ((planted.problems || [])[0] || planted.reason));
          return;
        }
        openStore().then(function (store) {
          return queuePlantedSpace(store, planted.space, Model, Oplog);
        }).then(function () {
          setStatus('Planted a copy of "' + g.title +
            '" — reload to see it in your spaces. ' + planted.attribution);
        }).catch(fail);
        return;
      }
      // Fallback until the #722 import lane merges: copy into a
      // fresh local space with remapped ids and an attribution
      // note, through the same storage the app shell uses.
      var Storage = typeof window !== 'undefined' && window.TrellisStorage;
      if (!Storage) {
        setStatus('Plant-a-copy needs the local app storage, ' +
          'which is not available here.');
        return;
      }
      Storage.openStore().then(function (store) {
        var space = Model.createSpace({ name: g.title + ' (planted copy)' });
        var idMap = Object.create(null);
        g.notes.forEach(function (n, i) {
          var id = Model.newId('note');
          idMap[n.id] = id;
          space.notes[id] = {
            id: id, title: n.title, body: n.body,
            x: typeof n.x === 'number' ? n.x : 40 + (i % 3) * 250,
            y: typeof n.y === 'number' ? n.y : 40 + Math.floor(i / 3) * 190,
            color: n.color, pinned: n.pinned, collapsed: n.collapsed,
            createdAt: Date.now(), updatedAt: Date.now(),
          };
        });
        var attributionId = Model.newId('note');
        space.notes[attributionId] = {
          id: attributionId, title: 'Attribution',
          body: attributionLine(g), x: 40, y: 40,
          color: null, pinned: true, collapsed: false,
          createdAt: Date.now(), updatedAt: Date.now(),
        };
        g.edges.forEach(function (e) {
          if (!idMap[e.fromId] || !idMap[e.toId]) return;
          var fromId = idMap[e.fromId];
          var toId = idMap[e.toId];
          if (e.kind === 'opposition' && fromId > toId) {
            var swap = fromId; fromId = toId; toId = swap;
          }
          // JSON-tuple canonical id (board #774): colon-joining
          // collides for colon note ids (a:b->c vs a->b:c).
          var linkId = JSON.stringify([e.kind, fromId, toId]);
          space.links[linkId] = {
            id: linkId, kind: e.kind,
            fromId: fromId, toId: toId,
            tieNote: e.tieNote,
          };
        });
        space.rootId = attributionId;
        return queuePlantedSpace(
          store, Model.normalizeSpace(space), Model, Oplog);
      }).then(function () {
        setStatus('Planted a copy of "' + g.title +
          '" — reload to see it in your spaces. ' + attributionLine(g));
      }).catch(fail);
    }

    // Owner management view (board #770): myList returns own
    // gardens in every status, so a garden hidden by reports
    // or an admin — invisible to browse/search and unreachable
    // via its page, yet still counting toward the publish
    // quota — can still be unpublished here after a reload.
    function showMine() {
      view.replaceChildren();
      view.appendChild(button('← All gardens', function () { showBrowse(''); }));
      view.appendChild(el('h3', null, 'My gardens'));
      view.appendChild(el('p', null,
        'Your published gardens, including hidden ones. Hidden ' +
        'gardens do not appear in browse or search but still ' +
        'count toward your garden quota until unpublished. ' +
        'On the live backend this needs sign-in.'));
      var list = el('div', 'gardens-results');
      view.appendChild(list);
      transport.myList().then(function (gardens) {
        (gardens || []).map(normalizeGarden).filter(Boolean)
          .forEach(function (g) {
            var row = el('article', 'gardens-card');
            row.appendChild(el('h4', null, g.title + ' (' + g.slug + ')'));
            row.appendChild(el('p', 'gardens-byline',
              'status: ' + (g.rawStatus || g.status) +
              (g.status === 'published'
                ? '' : ' · hidden from browse/search')));
            if (g.blurb) row.appendChild(el('p', null, g.blurb));
            if (g.status === 'published') {
              row.appendChild(button('Open garden', function () {
                showGarden(g.slug);
              }));
            }
            row.appendChild(button('Unpublish', function () {
              transport.unpublish(g.slug).then(function () {
                setStatus('Unpublished "' + g.title +
                  '". The public copy is removed; your private ' +
                  'space is untouched.');
                showMine();
              }).catch(fail);
            }));
            list.appendChild(row);
          });
        if (!list.children.length) {
          list.appendChild(el('p', null,
            'You have not published any gardens yet.'));
        }
      }).catch(fail);
    }

    function showPublish() {
      view.replaceChildren();
      view.appendChild(button('← All gardens', function () { showBrowse(''); }));
      view.appendChild(el('h3', null, 'Publish a garden'));
      view.appendChild(el('p', null,
        'Publishing copies a snapshot of one of your spaces into ' +
        'the public gardens. Your private space stays private; ' +
        'only the fields below and the snapshot notes are public, ' +
        'under your display name — never your email. You must be ' +
        'signed in with a verified email on the live backend.'));
      var form = el('div', 'gardens-form');
      var slug = input('my-garden');
      var title = input('Garden title');
      var blurb = input('One-line description');
      var tags = input('tags, comma, separated');
      var displayName = input('Name shown publicly');
      var spaceSelect = el('select', 'gardens-input');
      spaceSelect.setAttribute('aria-label', 'Space to publish');
      var licenceBox = el('input');
      licenceBox.type = 'checkbox';
      var licenceLabel = el('label', 'gardens-field');
      licenceLabel.appendChild(licenceBox);
      licenceLabel.appendChild(el('span', null,
        'I agree to publish this snapshot under ' + PROVISIONAL_LICENCE +
        ', with attribution to my display name. (Wording provisional ' +
        'pending owner confirmation.)'));
      form.appendChild(field('Slug (public URL name, first-come)', slug));
      form.appendChild(field('Title', title));
      form.appendChild(field('Blurb', blurb));
      form.appendChild(field('Tags', tags));
      form.appendChild(field('Display name', displayName));
      form.appendChild(field('Space to copy', spaceSelect));
      form.appendChild(licenceLabel);
      var errors = el('p', 'gardens-errors');
      errors.setAttribute('aria-live', 'polite');
      form.appendChild(errors);
      form.appendChild(button('Publish', function () {
        var checked = validatePublishForm({
          slug: slug.value, title: title.value, blurb: blurb.value,
          tags: tags.value, displayName: displayName.value,
          licenceAccepted: licenceBox.checked,
        });
        if (checked.errors.length) {
          errors.textContent = checked.errors.join(' ');
          return;
        }
        loadSelectedSpace(spaceSelect.value).then(function (space) {
          var snapshot = snapshotFromSpace(space, checked.form);
          return transport.publish(checked.form, snapshot, space.id);
        }).then(function (g) {
          setStatus('Published "' + g.title + '" as ' + g.slug + '.');
          showGarden(g.slug);
        }).catch(function (err) { errors.textContent = err.message; });
      }));
      view.appendChild(form);
      loadSpaceOptions(spaceSelect);
    }

    var cachedStore = null;
    function openStore() {
      var Storage = typeof window !== 'undefined' && window.TrellisStorage;
      if (!Storage) return Promise.reject(new Error('Local storage unavailable.'));
      if (!cachedStore) cachedStore = Storage.openStore();
      return cachedStore;
    }
    function loadSpaceOptions(select) {
      openStore().then(function (store) { return store.listSpaces(); })
        .then(function (spaces) {
          spaces.forEach(function (s) {
            var option = el('option', null, s.name);
            option.value = s.id;
            select.appendChild(option);
          });
          if (!spaces.length) {
            var option = el('option', null, 'No local spaces yet');
            option.value = '';
            select.appendChild(option);
          }
        }).catch(function () {
          var option = el('option', null, 'Local spaces unavailable');
          option.value = '';
          select.appendChild(option);
        });
    }
    function loadSelectedSpace(spaceId) {
      if (!spaceId) {
        return Promise.reject(new Error('Choose a space to publish.'));
      }
      return openStore().then(function (store) {
        return store.getSpace(spaceId);
      }).then(function (space) {
        if (!space) throw new Error('That space could not be loaded.');
        return space;
      });
    }

    function showAdmin() {
      view.replaceChildren();
      view.appendChild(button('← All gardens', function () { showBrowse(''); }));
      view.appendChild(el('h3', null, 'Admin: hide / restore'));
      view.appendChild(el('p', null,
        'On the live backend this needs the Admins group; ' +
        'unauthorized calls are refused server-side.'));
      var list = el('div', 'gardens-results');
      view.appendChild(list);
      transport.adminList().then(function (gardens) {
        gardens.map(normalizeGarden).filter(Boolean).forEach(function (g) {
          var row = el('article', 'gardens-card');
          row.appendChild(el('h4', null, g.title + ' (' + g.slug + ')'));
          row.appendChild(el('p', 'gardens-byline',
            'by ' + g.displayName + ' · status: ' + (g.rawStatus || g.status) +
            ' · reports: ' + g.reportCount));
          if (g.status === 'published') {
            row.appendChild(button('Hide', function () {
              transport.adminHide(g.slug).then(showAdmin).catch(fail);
            }));
          } else {
            row.appendChild(button('Restore', function () {
              transport.adminRestore(g.slug).then(showAdmin).catch(fail);
            }));
          }
          list.appendChild(row);
        });
        if (!list.children.length) {
          list.appendChild(el('p', null, 'No gardens.'));
        }
      }).catch(fail);
    }

    showBrowse('');
    return { transport: transport, showBrowse: showBrowse };
  }

  return {
    escapeHtml: escapeHtml,
    isValidSlug: isValidSlug,
    parseTags: parseTags,
    normalizeGarden: normalizeGarden,
    validatePublishForm: validatePublishForm,
    searchGardens: searchGardens,
    inertTextSegments: inertTextSegments,
    snapshotFromSpace: snapshotFromSpace,
    gardenToSnapshot: gardenToSnapshot,
    queuePlantedSpace: queuePlantedSpace,
    isPlanting: isPlanting,
    plantingSpaceIds: plantingSpaceIds,
    markPlanting: markPlanting,
    unmarkPlanting: unmarkPlanting,
    PLANTING_KEY: PLANTING_KEY,
    publishSnapshotProblems: publishSnapshotProblems,
    attributionLine: attributionLine,
    parseGardenOutputs: parseGardenOutputs,
    createLiveTransport: createLiveTransport,
    detectTransport: detectTransport,
    signRequest: signRequest,
    createStubTransport: createStubTransport,
    demoGardens: demoGardens,
    mount: mount,
    PROVISIONAL_LICENCE: PROVISIONAL_LICENCE,
    REPORT_AUTO_HIDE: REPORT_AUTO_HIDE,
  };
});
