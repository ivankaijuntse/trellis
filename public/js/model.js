/*
 * Trellis model — lane 0/A contracts (board #625).
 *
 * Pure data shapes + graph helpers for a space of notes. No DOM, no
 * storage, no network: headless-testable under Node (module.exports)
 * and in the browser (window.TrellisModel). Fresh implementation from
 * the board #616 feature spec and #617 sync design.
 *
 * Frozen shapes (contract v1, see NOTES.md):
 *   space { v, id, name, rootId, theme, autoTidy, createdAt, updatedAt,
 *           notes: { [noteId]: note }, links: { [linkId]: link },
 *           tombstones: { [noteId]: { deletedAt, opId } } }
 *   note  { id, title, body, x, y, color, pinned, collapsed,
 *           createdAt, updatedAt }
 *   link  { id, kind: 'branch'|'opposition', fromId, toId, tieNote }
 *           branch: fromId is the parent, toId the child (directed).
 *           opposition: undirected, endpoints stored in sorted order.
 * Children/parents are always derived from links, never stored twice.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisModel = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SPACE_VERSION = 1;
  var LINK_KINDS = ['branch', 'opposition'];
  // Six note colours, garden names (board #616 branding proposal).
  var NOTE_COLORS = ['leaf', 'dew', 'petal', 'butter', 'lilac', 'clay'];
  var THEMES = ['light', 'dark'];

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  // Ids come from the wire/imports too, so they can collide with
  // Object.prototype members ('toString', '__proto__', ...). Map
  // lookups must be own-property checks, and writes must define the
  // key ('__proto__' assignment would set the prototype instead).
  function hasOwn(map, key) {
    return !!map && Object.prototype.hasOwnProperty.call(map, key);
  }

  function setOwn(map, key, value) {
    Object.defineProperty(map, key, {
      value: value, writable: true, enumerable: true, configurable: true,
    });
    return value;
  }

  function newId(prefix) {
    var uuid = null;
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      uuid = crypto.randomUUID();
    } else if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      var bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      var hex = Array.from(bytes, function (b) {
        return b.toString(16).padStart(2, '0');
      }).join('');
      uuid =
        hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) +
        '-' + hex.slice(16, 20) + '-' + hex.slice(20);
    } else {
      // Last resort only; ids must still be unique enough to never
      // collide across devices, so mix time, counter and randomness.
      newId.counter = (newId.counter || 0) + 1;
      uuid =
        Date.now().toString(36) + '-' + newId.counter.toString(36) + '-' +
        Math.floor(Math.random() * 0xffffffff).toString(36) +
        Math.floor(Math.random() * 0xffffffff).toString(36);
    }
    return prefix ? prefix + '-' + uuid : uuid;
  }

  function finiteOr(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }

  function createNote(fields) {
    fields = fields || {};
    var now = finiteOr(fields.createdAt, Date.now());
    return {
      id: typeof fields.id === 'string' && fields.id ? fields.id : newId('note'),
      title: typeof fields.title === 'string' ? fields.title : '',
      body: typeof fields.body === 'string' ? fields.body : '',
      x: finiteOr(fields.x, 0),
      y: finiteOr(fields.y, 0),
      color: NOTE_COLORS.indexOf(fields.color) >= 0 ? fields.color : null,
      pinned: fields.pinned === true,
      collapsed: fields.collapsed === true,
      createdAt: now,
      updatedAt: finiteOr(fields.updatedAt, now),
    };
  }

  function createSpace(fields) {
    fields = fields || {};
    var now = finiteOr(fields.createdAt, Date.now());
    return {
      v: SPACE_VERSION,
      id: typeof fields.id === 'string' && fields.id ? fields.id : newId('space'),
      name: typeof fields.name === 'string' && fields.name ? fields.name : 'Untitled space',
      rootId: typeof fields.rootId === 'string' ? fields.rootId : null,
      theme: THEMES.indexOf(fields.theme) >= 0 ? fields.theme : null,
      autoTidy: fields.autoTidy === true,
      createdAt: now,
      updatedAt: finiteOr(fields.updatedAt, now),
      notes: {},
      links: {},
      tombstones: {},
    };
  }

  // Canonical link id: the JSON tuple [kind, fromId, toId], the
  // same form the gardens backend stores as edgeId (board #751).
  // Note ids from the wire/imports may contain colons, so the old
  // colon-joined form collided (a:b->c vs a->b:c both became
  // 'branch:a:b:c') and silently dropped one link (board #774).
  // Opposition is undirected, so its endpoints are sorted:
  // add/remove from either side names the same link. Nothing
  // parses a link id back apart; kind/fromId/toId are fields.
  function sortedEndpoints(kind, fromId, toId) {
    if (kind === 'opposition' && fromId > toId) return [toId, fromId];
    return [fromId, toId];
  }

  function linkId(kind, fromId, toId) {
    var ends = sortedEndpoints(kind, fromId, toId);
    return JSON.stringify([kind, ends[0], ends[1]]);
  }

  // Pre-#774 canonical form. Only for accepting old snapshots on
  // import (garden-import.js); stored spaces migrate through
  // normalizeSpace, which re-keys links via addLink and never
  // trusts the stored key. Never mint new ids in this form.
  function legacyLinkId(kind, fromId, toId) {
    var ends = sortedEndpoints(kind, fromId, toId);
    return kind + ':' + ends[0] + ':' + ends[1];
  }

  function makeLink(kind, fromId, toId, tieNote) {
    if (kind === 'opposition' && fromId > toId) {
      var tmp = fromId;
      fromId = toId;
      toId = tmp;
    }
    return {
      id: linkId(kind, fromId, toId),
      kind: kind,
      fromId: fromId,
      toId: toId,
      tieNote: typeof tieNote === 'string' ? tieNote : '',
    };
  }

  function listNotes(space) {
    return Object.keys(space.notes).sort().map(function (id) {
      return space.notes[id];
    });
  }

  function listLinks(space, kind) {
    return Object.keys(space.links).sort()
      .map(function (id) { return space.links[id]; })
      .filter(function (link) { return !kind || link.kind === kind; });
  }

  function parentsOf(space, noteId) {
    return listLinks(space, 'branch')
      .filter(function (l) { return l.toId === noteId; })
      .map(function (l) { return l.fromId; });
  }

  function childrenOf(space, noteId) {
    return listLinks(space, 'branch')
      .filter(function (l) { return l.fromId === noteId; })
      .map(function (l) { return l.toId; });
  }

  // Iterative reachability over branch links (deep trees must not
  // overflow the stack). True if `targetId` is reachable from `startId`
  // following parent -> child edges, including startId itself.
  function reaches(space, startId, targetId) {
    var seen = Object.create(null);
    var stack = [startId];
    while (stack.length) {
      var id = stack.pop();
      if (id === targetId) return true;
      if (seen[id]) continue;
      seen[id] = true;
      var kids = childrenOf(space, id);
      for (var i = 0; i < kids.length; i++) stack.push(kids[i]);
    }
    return false;
  }

  // Would adding branch parentId -> childId create a cycle? Yes when
  // the child can already reach the parent (or they are the same note).
  // Multiple parents are fine; only loops are refused.
  function wouldCycle(space, parentId, childId) {
    if (parentId === childId) return true;
    return reaches(space, childId, parentId);
  }

  // Add a link if it is well-formed and legal. Returns
  // { ok, link } or { ok: false, reason } with reason one of
  // 'bad-kind' | 'missing-note' | 'tombstoned' | 'self' | 'exists' |
  // 'cycle'. Adding an existing link updates its tieNote (idempotent).
  function addLink(space, kind, fromId, toId, tieNote) {
    if (LINK_KINDS.indexOf(kind) < 0) return { ok: false, reason: 'bad-kind' };
    if (fromId === toId) return { ok: false, reason: 'self' };
    if (hasOwn(space.tombstones, fromId) || hasOwn(space.tombstones, toId)) {
      return { ok: false, reason: 'tombstoned' };
    }
    if (!hasOwn(space.notes, fromId) || !hasOwn(space.notes, toId)) {
      return { ok: false, reason: 'missing-note' };
    }
    var link = makeLink(kind, fromId, toId, tieNote);
    var existing = hasOwn(space.links, link.id) ? space.links[link.id] : null;
    if (existing) {
      if (typeof tieNote === 'string') existing.tieNote = tieNote;
      return { ok: true, link: existing, existed: true };
    }
    if (kind === 'branch' && wouldCycle(space, fromId, toId)) {
      return { ok: false, reason: 'cycle' };
    }
    setOwn(space.links, link.id, link);
    return { ok: true, link: link, existed: false };
  }

  function removeLink(space, kind, fromId, toId) {
    var id = linkId(kind, fromId, toId);
    if (!hasOwn(space.links, id)) return false;
    delete space.links[id];
    return true;
  }

  // Delete a note: tombstone it, drop incident links, and re-parent
  // each branch child onto every branch parent of the deleted note
  // (skipping self/cycle/duplicate edges) so the tree stays connected.
  // Opposition links simply go away. Returns true if a live note was
  // deleted; deleting twice is a no-op (idempotent).
  function deleteNote(space, noteId, meta) {
    meta = meta || {};
    if (!hasOwn(space.notes, noteId)) {
      if (!hasOwn(space.tombstones, noteId)) {
        setOwn(space.tombstones, noteId, {
          deletedAt: finiteOr(meta.deletedAt, Date.now()),
          opId: typeof meta.opId === 'string' ? meta.opId : null,
        });
      }
      return false;
    }
    var parents = parentsOf(space, noteId);
    var children = childrenOf(space, noteId);
    Object.keys(space.links).forEach(function (id) {
      var link = space.links[id];
      if (link.fromId === noteId || link.toId === noteId) delete space.links[id];
    });
    delete space.notes[noteId];
    setOwn(space.tombstones, noteId, {
      deletedAt: finiteOr(meta.deletedAt, Date.now()),
      opId: typeof meta.opId === 'string' ? meta.opId : null,
    });
    if (space.rootId === noteId) space.rootId = null;
    parents.forEach(function (parentId) {
      children.forEach(function (childId) {
        if (parentId !== childId && hasOwn(space.notes, parentId) &&
            hasOwn(space.notes, childId)) {
          // No tieNote: a pre-existing parent->child link keeps its
          // own tieNote instead of being clobbered with ''.
          addLink(space, 'branch', parentId, childId);
        }
      });
    });
    return true;
  }

  // Repair a space loaded from disk / wire: coerce fields, drop
  // duplicate, self, dangling and tombstoned links, drop notes that
  // are also tombstoned, clear a dangling rootId. Never throws on
  // shape problems; returns a fresh normalized space.
  function normalizeSpace(raw) {
    var space = createSpace(isPlainObject(raw) ? raw : {});
    if (!isPlainObject(raw)) return space;
    var rawTombstones = isPlainObject(raw.tombstones) ? raw.tombstones : {};
    Object.keys(rawTombstones).forEach(function (id) {
      var t = isPlainObject(rawTombstones[id]) ? rawTombstones[id] : {};
      setOwn(space.tombstones, id, {
        deletedAt: finiteOr(t.deletedAt, 0),
        opId: typeof t.opId === 'string' ? t.opId : null,
      });
    });
    var rawNotes = isPlainObject(raw.notes) ? raw.notes : {};
    Object.keys(rawNotes).forEach(function (id) {
      if (hasOwn(space.tombstones, id) || !isPlainObject(rawNotes[id])) return;
      var note = createNote(Object.assign({}, rawNotes[id], { id: id }));
      setOwn(space.notes, id, note);
    });
    var rawLinks = isPlainObject(raw.links) ? raw.links : {};
    // Sorted for determinism: when two stored links conflict (e.g. a
    // cycle slipped in), the same one wins on every device.
    Object.keys(rawLinks).sort().forEach(function (id) {
      var l = rawLinks[id];
      if (!isPlainObject(l)) return;
      addLink(space, l.kind, l.fromId, l.toId, l.tieNote);
    });
    if (space.rootId && !hasOwn(space.notes, space.rootId)) space.rootId = null;
    return space;
  }

  // Structural validation for tests and import paths. Returns a list
  // of problem strings; empty means the space is well-formed.
  function validateSpace(space) {
    var problems = [];
    if (!isPlainObject(space)) return ['space is not an object'];
    if (space.v !== SPACE_VERSION) problems.push('space.v must be ' + SPACE_VERSION);
    if (typeof space.id !== 'string' || !space.id) problems.push('space.id missing');
    if (!isPlainObject(space.notes)) problems.push('space.notes must be an object');
    if (!isPlainObject(space.links)) problems.push('space.links must be an object');
    if (!isPlainObject(space.tombstones)) problems.push('space.tombstones must be an object');
    if (problems.length) return problems;
    Object.keys(space.notes).forEach(function (id) {
      var note = space.notes[id];
      if (!isPlainObject(note) || note.id !== id) problems.push('note ' + id + ' malformed');
      if (hasOwn(space.tombstones, id)) problems.push('note ' + id + ' is also tombstoned');
    });
    Object.keys(space.links).forEach(function (id) {
      var link = space.links[id];
      if (!isPlainObject(link) || link.id !== id) {
        problems.push('link ' + id + ' malformed');
        return;
      }
      if (id !== linkId(link.kind, link.fromId, link.toId)) {
        problems.push('link ' + id + ' is not canonical');
      }
      if (!hasOwn(space.notes, link.fromId) || !hasOwn(space.notes, link.toId)) {
        problems.push('link ' + id + ' dangles');
      }
    });
    if (space.rootId && !hasOwn(space.notes, space.rootId)) {
      problems.push('rootId dangles');
    }
    return problems;
  }

  return {
    SPACE_VERSION: SPACE_VERSION,
    LINK_KINDS: LINK_KINDS.slice(),
    NOTE_COLORS: NOTE_COLORS.slice(),
    THEMES: THEMES.slice(),
    clone: clone,
    hasOwn: hasOwn,
    setOwn: setOwn,
    newId: newId,
    createNote: createNote,
    createSpace: createSpace,
    linkId: linkId,
    legacyLinkId: legacyLinkId,
    makeLink: makeLink,
    listNotes: listNotes,
    listLinks: listLinks,
    parentsOf: parentsOf,
    childrenOf: childrenOf,
    reaches: reaches,
    wouldCycle: wouldCycle,
    addLink: addLink,
    removeLink: removeLink,
    deleteNote: deleteNote,
    normalizeSpace: normalizeSpace,
    validateSpace: validateSpace,
  };
});
