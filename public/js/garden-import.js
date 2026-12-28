/*
 * Trellis public gardens — snapshot + plant-a-copy import (board #722).
 *
 * Pure logic, no DOM/storage/network: headless-testable under Node
 * (module.exports) and in the browser (window.TrellisGardenImport).
 * Depends on model.js (window.TrellisModel / require('./model.js')),
 * so load order is model -> garden-import -> gardens UI.
 *
 * A garden snapshot is the public, publishable copy of a space. It is
 * never a view into private data: publishing copies live notes and
 * links into this shape, and planting copies it back out into a brand
 * new private space with fresh ids. Contract (see NOTES.md):
 *
 *   snapshot = {
 *     v: 1, kind: 'trellis-garden',
 *     gardenId,            // stable public id, upsert key at publish
 *     title, description, tags: [string],
 *     author: { id?, displayName },
 *     attribution,         // optional line; derived when absent
 *     publishedAt,         // ms epoch, optional until published
 *     rootId,              // noteId | null
 *     theme,               // 'light' | 'dark' | null
 *     notes: { [noteId]: note },   // contract-v1 note shape
 *     links: { [linkId]: link },   // contract-v1 link shape, canonical ids
 *   }
 *
 * Tombstones are never published. Unknown extra fields are ignored
 * (forward compatibility within v1); known fields with wrong types,
 * dangling/self/cyclic links, or anything over the caps below make
 * the whole snapshot invalid — import refuses it whole, never a
 * partial space. Caps align with the ops-core text limits (title /
 * space name 1000 chars, body 100000, ids 200) plus garden-level
 * bounds so a hostile or broken snapshot cannot plant an unbounded
 * space on someone's device.
 */
(function (root, factory) {
  var model =
    typeof module === 'object' && module.exports
      ? require('./model.js')
      : root.TrellisModel;
  var api = factory(model);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisGardenImport = api;
})(typeof self !== 'undefined' ? self : this, function (Model) {
  'use strict';

  var SNAPSHOT_VERSION = 1;
  var SNAPSHOT_KIND = 'trellis-garden';

  var LIMITS = {
    maxNotes: 500,
    maxLinks: 2000,
    maxTags: 20,
    maxTagChars: 50,
    maxTitleChars: 1000,
    maxDescriptionChars: 2000,
    maxBodyChars: 100000,
    maxTieNoteChars: 100000,
    maxAttributionChars: 500,
    maxAuthorChars: 200,
    maxIdChars: 200,
    // Sum of title/description/tags/attribution/author plus every
    // note title/body and link tieNote, in characters.
    maxTotalTextChars: 500000,
  };

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function isBoundedString(value, max, allowEmpty) {
    return (
      typeof value === 'string' &&
      value.length <= max &&
      (allowEmpty || value.trim().length > 0)
    );
  }

  // The attribution line a planted copy carries. An explicit line in
  // the snapshot wins; otherwise derive one from title + author so a
  // copy is never silently unattributed.
  function attributionLine(snapshot) {
    if (isBoundedString(snapshot.attribution, LIMITS.maxAttributionChars)) {
      return snapshot.attribution;
    }
    var author =
      isPlainObject(snapshot.author) &&
      isBoundedString(snapshot.author.displayName, LIMITS.maxAuthorChars)
        ? snapshot.author.displayName
        : 'an unknown gardener';
    var title = isBoundedString(snapshot.title, LIMITS.maxTitleChars)
      ? snapshot.title
      : 'Untitled garden';
    var prefix = 'Planted from the public garden "';
    var suffix = '" by ' + author + '.';
    var line = prefix + title + suffix;
    if (line.length <= LIMITS.maxAttributionChars) return line;
    // Valid titles/authors can still overflow the attribution cap
    // together; truncate the title (keeping the author) so the
    // derived line always validates.
    var room = LIMITS.maxAttributionChars - prefix.length - suffix.length - 1;
    var truncated = room > 0 ? title.slice(0, room) + '…' : '…';
    return prefix + truncated + suffix;
  }

  /*
   * Structural validation of a snapshot. Returns a list of problem
   * strings; empty means plantable. Never throws, whatever it is fed.
   */
  function validateSnapshot(snapshot) {
    var problems = [];
    if (!isPlainObject(snapshot)) return ['snapshot is not an object'];
    if (snapshot.v !== SNAPSHOT_VERSION) {
      problems.push('snapshot.v must be ' + SNAPSHOT_VERSION);
    }
    if (snapshot.kind !== SNAPSHOT_KIND) {
      problems.push('snapshot.kind must be ' + SNAPSHOT_KIND);
    }
    if (!isBoundedString(snapshot.gardenId, LIMITS.maxIdChars)) {
      problems.push('gardenId must be a non-empty string');
    }
    if (!isBoundedString(snapshot.title, LIMITS.maxTitleChars)) {
      problems.push('title must be a non-empty string');
    }
    if (
      snapshot.description !== undefined &&
      !isBoundedString(snapshot.description, LIMITS.maxDescriptionChars, true)
    ) {
      problems.push('description must be a string');
    }
    if (!Array.isArray(snapshot.tags)) {
      problems.push('tags must be an array');
    } else {
      if (snapshot.tags.length > LIMITS.maxTags) {
        problems.push('tags exceeds ' + LIMITS.maxTags);
      }
      snapshot.tags.forEach(function (tag) {
        if (!isBoundedString(tag, LIMITS.maxTagChars)) {
          problems.push('tag must be a non-empty string');
        }
      });
    }
    if (!isPlainObject(snapshot.author)) {
      problems.push('author must be an object');
    } else {
      if (!isBoundedString(snapshot.author.displayName, LIMITS.maxAuthorChars)) {
        problems.push('author.displayName must be a non-empty string');
      }
      if (
        snapshot.author.id !== undefined &&
        snapshot.author.id !== null &&
        !isBoundedString(snapshot.author.id, LIMITS.maxIdChars)
      ) {
        problems.push('author.id must be a non-empty string');
      }
    }
    if (
      snapshot.attribution !== undefined &&
      snapshot.attribution !== null &&
      !isBoundedString(snapshot.attribution, LIMITS.maxAttributionChars, true)
    ) {
      problems.push('attribution must be a string');
    }
    if (
      snapshot.publishedAt !== undefined &&
      snapshot.publishedAt !== null &&
      !(isFiniteNumber(snapshot.publishedAt) && snapshot.publishedAt >= 0)
    ) {
      problems.push('publishedAt must be a non-negative number');
    }
    if (
      snapshot.theme !== undefined &&
      snapshot.theme !== null &&
      Model.THEMES.indexOf(snapshot.theme) < 0
    ) {
      problems.push('theme must be light, dark or null');
    }

    if (!isPlainObject(snapshot.notes)) {
      problems.push('notes must be an object');
      return problems;
    }
    var noteIds = Object.keys(snapshot.notes);
    if (noteIds.length === 0) problems.push('garden has no notes');
    if (noteIds.length > LIMITS.maxNotes) {
      problems.push('notes exceeds ' + LIMITS.maxNotes);
    }

    var totalText = 0;
    ['title', 'description', 'attribution'].forEach(function (field) {
      if (typeof snapshot[field] === 'string') totalText += snapshot[field].length;
    });
    if (Array.isArray(snapshot.tags)) {
      snapshot.tags.forEach(function (tag) {
        if (typeof tag === 'string') totalText += tag.length;
      });
    }
    if (isPlainObject(snapshot.author) &&
        typeof snapshot.author.displayName === 'string') {
      totalText += snapshot.author.displayName.length;
    }

    noteIds.forEach(function (id) {
      var note = snapshot.notes[id];
      if (id.length > LIMITS.maxIdChars) {
        problems.push('note id too long: ' + id.slice(0, 40));
      }
      if (!isPlainObject(note)) {
        problems.push('note ' + id + ' is not an object');
        return;
      }
      if (note.id !== id) problems.push('note ' + id + ' id mismatch');
      if (!isBoundedString(note.title, LIMITS.maxTitleChars, true)) {
        problems.push('note ' + id + ' title must be a string');
      } else {
        totalText += note.title.length;
      }
      if (!isBoundedString(note.body, LIMITS.maxBodyChars, true)) {
        problems.push('note ' + id + ' body must be a string');
      } else {
        totalText += note.body.length;
      }
      if (!isFiniteNumber(note.x) || !isFiniteNumber(note.y)) {
        problems.push('note ' + id + ' x/y must be finite numbers');
      }
      if (
        note.color !== undefined &&
        note.color !== null &&
        Model.NOTE_COLORS.indexOf(note.color) < 0
      ) {
        problems.push('note ' + id + ' color is unknown');
      }
      ['pinned', 'collapsed'].forEach(function (field) {
        if (note[field] !== undefined && typeof note[field] !== 'boolean') {
          problems.push('note ' + id + ' ' + field + ' must be a boolean');
        }
      });
      ['createdAt', 'updatedAt'].forEach(function (field) {
        if (note[field] !== undefined && !isFiniteNumber(note[field])) {
          problems.push('note ' + id + ' ' + field + ' must be a number');
        }
      });
    });

    if (
      snapshot.rootId !== undefined &&
      snapshot.rootId !== null &&
      (typeof snapshot.rootId !== 'string' ||
        !Model.hasOwn(snapshot.notes, snapshot.rootId))
    ) {
      problems.push('rootId does not name a note');
    }

    if (!isPlainObject(snapshot.links)) {
      problems.push('links must be an object');
      return problems;
    }
    var linkIds = Object.keys(snapshot.links);
    if (linkIds.length > LIMITS.maxLinks) {
      problems.push('links exceeds ' + LIMITS.maxLinks);
    }
    // Branch-cycle check on a scratch graph: addLink refuses cycles,
    // self links and dangling endpoints with the same rules the app
    // applies everywhere else.
    var scratch = Model.createSpace({ id: 'garden-validate' });
    noteIds.forEach(function (id) {
      Model.setOwn(scratch.notes, id, Model.createNote({ id: id }));
    });
    linkIds.forEach(function (id) {
      var link = snapshot.links[id];
      if (!isPlainObject(link)) {
        problems.push('link ' + id + ' is not an object');
        return;
      }
      if (link.id !== id) problems.push('link ' + id + ' id mismatch');
      if (Model.LINK_KINDS.indexOf(link.kind) < 0) {
        problems.push('link ' + id + ' kind is unknown');
        return;
      }
      if (
        typeof link.fromId !== 'string' ||
        typeof link.toId !== 'string' ||
        // Canonical JSON-tuple id, or the pre-#774 colon form so
        // snapshots exported before the change still plant; the
        // scratch addLink below refuses a legacy+canonical pair
        // naming the same edge as a duplicate.
        (id !== Model.linkId(link.kind, link.fromId, link.toId) &&
          id !== Model.legacyLinkId(link.kind, link.fromId, link.toId))
      ) {
        problems.push('link ' + id + ' is not canonical');
        return;
      }
      if (
        link.tieNote !== undefined &&
        !isBoundedString(link.tieNote, LIMITS.maxTieNoteChars, true)
      ) {
        problems.push('link ' + id + ' tieNote must be a string');
      } else if (typeof link.tieNote === 'string') {
        totalText += link.tieNote.length;
      }
      var added = Model.addLink(
        scratch, link.kind, link.fromId, link.toId, link.tieNote
      );
      if (!added.ok) {
        problems.push('link ' + id + ' refused: ' + added.reason);
      } else if (added.existed) {
        problems.push('link ' + id + ' is a duplicate');
      }
    });

    if (totalText > LIMITS.maxTotalTextChars) {
      problems.push('garden text exceeds ' + LIMITS.maxTotalTextChars + ' chars');
    }
    return problems;
  }

  /*
   * Build the publishable snapshot copy of a private space. Live
   * notes/links only — tombstones and any non-contract fields stay
   * private. meta: { gardenId?, title?, description?, tags?,
   * author: { id?, displayName }, attribution?, publishedAt? }.
   * Returns { ok: true, snapshot } or { ok: false, reason, problems }.
   */
  function snapshotFromSpace(space, meta) {
    meta = isPlainObject(meta) ? meta : {};
    var spaceProblems = Model.validateSpace(space);
    if (spaceProblems.length) {
      return { ok: false, reason: 'invalid-space', problems: spaceProblems };
    }
    var notes = {};
    Model.listNotes(space).forEach(function (note) {
      Model.setOwn(notes, note.id, {
        id: note.id,
        title: note.title,
        body: note.body,
        x: note.x,
        y: note.y,
        color: note.color,
        pinned: note.pinned,
        collapsed: note.collapsed,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      });
    });
    var links = {};
    Model.listLinks(space).forEach(function (link) {
      Model.setOwn(links, link.id, {
        id: link.id,
        kind: link.kind,
        fromId: link.fromId,
        toId: link.toId,
        tieNote: link.tieNote,
      });
    });
    var snapshot = {
      v: SNAPSHOT_VERSION,
      kind: SNAPSHOT_KIND,
      gardenId:
        typeof meta.gardenId === 'string' && meta.gardenId
          ? meta.gardenId
          : Model.newId('garden'),
      title:
        typeof meta.title === 'string' && meta.title.trim()
          ? meta.title
          : space.name,
      description: typeof meta.description === 'string' ? meta.description : '',
      tags: Array.isArray(meta.tags) ? meta.tags.slice() : [],
      author: isPlainObject(meta.author)
        ? { id: meta.author.id || null, displayName: meta.author.displayName }
        : { id: null, displayName: '' },
      attribution:
        typeof meta.attribution === 'string' && meta.attribution
          ? meta.attribution
          : null,
      publishedAt: isFiniteNumber(meta.publishedAt) ? meta.publishedAt : null,
      rootId: space.rootId,
      theme: space.theme,
      notes: notes,
      links: links,
    };
    if (!snapshot.attribution) snapshot.attribution = attributionLine(snapshot);
    var problems = validateSnapshot(snapshot);
    if (problems.length) {
      return { ok: false, reason: 'invalid-snapshot', problems: problems };
    }
    return { ok: true, snapshot: snapshot };
  }

  /*
   * Plant a copy: snapshot -> a new private space the planter owns.
   * Every id is remapped (space, notes, and therefore link ids and
   * rootId); structure, positions, colours, pinned/collapsed and tie
   * notes are preserved; timestamps reset to plant time. Attribution
   * is kept as a dedicated note branched from the root (durable —
   * it survives storage normalize, which drops unknown space fields;
   * space.attribution is also set for immediate display but is not
   * part of contract v1). Re-publishing a planted copy therefore
   * carries the attribution note along.
   *
   * options: { now?, name?, idFactory?(prefix) } — idFactory is for
   * tests; it must mint ids that collide with neither the source
   * ids nor each other, or the plant is refused whole.
   * Returns { ok: true, space, attribution, source, noteIdMap } or
   * { ok: false, reason, problems } with no partial space.
   */
  function plantCopy(snapshot, options) {
    options = isPlainObject(options) ? options : {};
    var problems = validateSnapshot(snapshot);
    if (problems.length) {
      return { ok: false, reason: 'invalid-snapshot', problems: problems };
    }
    if (
      options.name !== undefined &&
      !isBoundedString(options.name, LIMITS.maxTitleChars)
    ) {
      return {
        ok: false,
        reason: 'invalid-options',
        problems: ['name must be a non-empty string'],
      };
    }
    var now = isFiniteNumber(options.now) ? options.now : Date.now();
    var idFactory =
      typeof options.idFactory === 'function' ? options.idFactory : Model.newId;

    var used = Object.create(null);
    used[snapshot.gardenId] = true;
    Object.keys(snapshot.notes).forEach(function (id) { used[id] = true; });
    Object.keys(snapshot.links).forEach(function (id) { used[id] = true; });

    function mint(prefix) {
      for (var attempt = 0; attempt < 8; attempt += 1) {
        var id = idFactory(prefix);
        if (typeof id === 'string' && id && id.length <= LIMITS.maxIdChars &&
            !used[id]) {
          used[id] = true;
          return id;
        }
      }
      return null;
    }

    var spaceId = mint('space');
    if (!spaceId) {
      return { ok: false, reason: 'id-collision', problems: ['space id'] };
    }
    var noteIdMap = {};
    var noteIds = Object.keys(snapshot.notes);
    for (var i = 0; i < noteIds.length; i += 1) {
      var fresh = mint('note');
      if (!fresh) {
        return {
          ok: false,
          reason: 'id-collision',
          problems: ['note id for ' + noteIds[i]],
        };
      }
      Model.setOwn(noteIdMap, noteIds[i], fresh);
    }

    var space = Model.createSpace({
      id: spaceId,
      name: options.name || snapshot.title,
      rootId: snapshot.rootId ? noteIdMap[snapshot.rootId] : null,
      theme: snapshot.theme || null,
      autoTidy: false,
      createdAt: now,
      updatedAt: now,
    });
    noteIds.forEach(function (id) {
      var note = snapshot.notes[id];
      var copy = Model.createNote({
        id: noteIdMap[id],
        title: note.title,
        body: note.body,
        x: note.x,
        y: note.y,
        color: note.color || null,
        pinned: note.pinned === true,
        collapsed: note.collapsed === true,
        createdAt: now,
        updatedAt: now,
      });
      Model.setOwn(space.notes, copy.id, copy);
    });
    var linkIds = Object.keys(snapshot.links);
    for (var j = 0; j < linkIds.length; j += 1) {
      var link = snapshot.links[linkIds[j]];
      var added = Model.addLink(
        space,
        link.kind,
        noteIdMap[link.fromId],
        noteIdMap[link.toId],
        typeof link.tieNote === 'string' ? link.tieNote : ''
      );
      if (!added.ok) {
        // validateSnapshot already proved the graph legal, so this
        // is unreachable unless the snapshot mutated mid-plant.
        return {
          ok: false,
          reason: 'invalid-snapshot',
          problems: ['link ' + linkIds[j] + ' refused: ' + added.reason],
        };
      }
    }

    var attribution = attributionLine(snapshot);
    var attributionId = mint('note');
    if (!attributionId) {
      return { ok: false, reason: 'id-collision', problems: ['attribution id'] };
    }
    var rootNote = space.rootId ? space.notes[space.rootId] : null;
    var maxY = 0;
    noteIds.forEach(function (id) {
      if (snapshot.notes[id].y > maxY) maxY = snapshot.notes[id].y;
    });
    var attributionNote = Model.createNote({
      id: attributionId,
      title: 'About this garden',
      body: attribution,
      x: rootNote ? rootNote.x : 0,
      y: (rootNote ? rootNote.y : maxY) + 220,
      color: 'clay',
      pinned: false,
      collapsed: false,
      createdAt: now,
      updatedAt: now,
    });
    Model.setOwn(space.notes, attributionNote.id, attributionNote);
    if (rootNote) {
      Model.addLink(space, 'branch', rootNote.id, attributionNote.id, 'attribution');
    }
    space.attribution = attribution;

    var spaceProblems = Model.validateSpace(space);
    if (spaceProblems.length) {
      return { ok: false, reason: 'invalid-snapshot', problems: spaceProblems };
    }
    return {
      ok: true,
      space: space,
      attribution: attribution,
      attributionNoteId: attributionNote.id,
      source: {
        gardenId: snapshot.gardenId,
        title: snapshot.title,
        authorDisplayName: snapshot.author.displayName,
      },
      noteIdMap: noteIdMap,
    };
  }

  // Lowercased haystack for browse/search: metadata plus every note
  // title/body and tie note. Invalid snapshots search as empty.
  function snapshotSearchText(snapshot) {
    if (!isPlainObject(snapshot) || !isPlainObject(snapshot.notes)) return '';
    var parts = [
      snapshot.title,
      snapshot.description,
      isPlainObject(snapshot.author) ? snapshot.author.displayName : '',
    ];
    if (Array.isArray(snapshot.tags)) parts = parts.concat(snapshot.tags);
    Object.keys(snapshot.notes).forEach(function (id) {
      var note = snapshot.notes[id];
      if (isPlainObject(note)) parts.push(note.title, note.body);
    });
    if (isPlainObject(snapshot.links)) {
      Object.keys(snapshot.links).forEach(function (id) {
        var link = snapshot.links[id];
        if (isPlainObject(link)) parts.push(link.tieNote);
      });
    }
    return parts
      .filter(function (part) { return typeof part === 'string'; })
      .join('\n')
      .toLowerCase();
  }

  return {
    SNAPSHOT_VERSION: SNAPSHOT_VERSION,
    SNAPSHOT_KIND: SNAPSHOT_KIND,
    LIMITS: Object.assign({}, LIMITS),
    validateSnapshot: validateSnapshot,
    snapshotFromSpace: snapshotFromSpace,
    plantCopy: plantCopy,
    attributionLine: attributionLine,
    snapshotSearchText: snapshotSearchText,
  };
});
