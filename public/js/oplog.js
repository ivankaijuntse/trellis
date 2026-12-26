/*
 * Trellis op log — lane 0/A contracts (board #625).
 *
 * The sequenced op log from board #617 section 1: every edit is an op
 * with a client-generated opId, deviceId and hybrid-logical-clock
 * timestamp. The server assigns a monotonic per-space `seq` (total
 * order = conflict arbiter); clients apply ops idempotently in seq
 * order, so every device converges and a replayed op is a no-op.
 *
 * Op envelope (contract v1, see NOTES.md):
 *   { v: 1, opId, spaceId, deviceId, actorId, hlc, type, payload,
 *     clientTs, seq? }   // seq present only after server assignment
 *
 * Conflict rules are deterministic and live in applyOp: field-level
 * last-writer-wins by application (seq) order; tombstoned notes drop
 * later edits; cycle-creating branch adds are rejected identically on
 * every client. No CRDT, no vector clocks.
 *
 * Depends on model.js (window.TrellisModel / require('./model.js')).
 */
(function (root, factory) {
  var model =
    typeof module === 'object' && module.exports
      ? require('./model.js')
      : root.TrellisModel;
  var api = factory(model);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisOplog = api;
})(typeof self !== 'undefined' ? self : this, function (Model) {
  'use strict';

  var OP_VERSION = 1;

  // Frozen op types (board #617 section 1). Adding a type is a
  // contract change: bump OP_VERSION handling in NOTES.md first.
  var OP_TYPES = [
    'note.create',
    'note.setTitle',
    'note.setBody',
    'note.move',
    'note.setColor',
    'note.setPinned',
    'note.setCollapsed',
    'note.delete',
    'edge.add',
    'edge.remove',
    'space.rename',
    'space.setRoot',
    'space.setTheme',
    'space.setAutoTidy',
  ];

  /* ---------------- hybrid logical clock ---------------- */
  // hlc = { wall: <ms>, counter: <int>, deviceId }. Ordering is
  // wall, then counter, then deviceId, so two devices can never mint
  // the same timestamp and ordering is total without coordination.
  function createClock(deviceId, nowFn) {
    var now = typeof nowFn === 'function' ? nowFn : Date.now;
    var lastWall = 0;
    var counter = 0;
    return {
      deviceId: deviceId,
      tick: function () {
        var wall = Math.max(now(), lastWall);
        counter = wall === lastWall ? counter + 1 : 0;
        lastWall = wall;
        return { wall: wall, counter: counter, deviceId: deviceId };
      },
      // Merge a remote timestamp so later local ticks sort after it.
      receive: function (remote) {
        if (!remote || typeof remote.wall !== 'number') return this.tick();
        var wall = Math.max(now(), lastWall, remote.wall);
        if (wall === lastWall && wall === remote.wall) {
          counter = Math.max(counter, remote.counter || 0) + 1;
        } else if (wall === lastWall) {
          counter = counter + 1;
        } else if (wall === remote.wall) {
          counter = (remote.counter || 0) + 1;
        } else {
          counter = 0;
        }
        lastWall = wall;
        return { wall: wall, counter: counter, deviceId: deviceId };
      },
    };
  }

  function compareHlc(a, b) {
    if (a.wall !== b.wall) return a.wall < b.wall ? -1 : 1;
    if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
    if (a.deviceId === b.deviceId) return 0;
    return a.deviceId < b.deviceId ? -1 : 1;
  }

  // Sortable string form: fixed-width wall + counter, then deviceId.
  function formatHlc(hlc) {
    return (
      String(hlc.wall).padStart(15, '0') + '-' +
      String(hlc.counter).padStart(6, '0') + '-' + hlc.deviceId
    );
  }

  function parseHlc(text) {
    if (typeof text !== 'string') return null;
    var match = /^(\d{15})-(\d{6})-(.+)$/.exec(text);
    if (!match) return null;
    return {
      wall: Number(match[1]),
      counter: Number(match[2]),
      deviceId: match[3],
    };
  }

  /* ---------------- op creation / validation ---------------- */
  function createOp(fields) {
    fields = fields || {};
    if (OP_TYPES.indexOf(fields.type) < 0) {
      throw new Error('unknown op type: ' + fields.type);
    }
    if (!fields.spaceId || !fields.deviceId || !fields.clock) {
      throw new Error('createOp needs spaceId, deviceId and clock');
    }
    var hlc = fields.clock.tick();
    return {
      v: OP_VERSION,
      opId: Model.newId('op'),
      spaceId: fields.spaceId,
      deviceId: fields.deviceId,
      actorId: fields.actorId || null,
      hlc: hlc,
      type: fields.type,
      payload: Model.clone(fields.payload || {}),
      clientTs: hlc.wall,
    };
  }

  function isId(value) {
    return typeof value === 'string' && value.length > 0;
  }

  // Returns a list of problems; empty means the op is well-formed.
  // Unknown types/versions are rejected, never silently applied, so a
  // newer client's op cannot corrupt an older client's space.
  function validateOp(op) {
    var problems = [];
    if (!op || typeof op !== 'object') return ['op is not an object'];
    if (op.v !== OP_VERSION) problems.push('op.v must be ' + OP_VERSION);
    if (!isId(op.opId)) problems.push('op.opId missing');
    if (!isId(op.spaceId)) problems.push('op.spaceId missing');
    if (!isId(op.deviceId)) problems.push('op.deviceId missing');
    if (!op.hlc || typeof op.hlc.wall !== 'number' ||
        typeof op.hlc.counter !== 'number' || !isId(op.hlc.deviceId)) {
      problems.push('op.hlc malformed');
    }
    if (OP_TYPES.indexOf(op.type) < 0) {
      problems.push('unknown op type: ' + op.type);
      return problems;
    }
    var p = op.payload;
    if (!p || typeof p !== 'object') {
      problems.push('op.payload missing');
      return problems;
    }
    var needsNote = [
      'note.setTitle', 'note.setBody', 'note.move', 'note.setColor',
      'note.setPinned', 'note.setCollapsed', 'note.delete',
    ];
    if (op.type === 'note.create' && !isId(p.noteId)) {
      problems.push('payload.noteId missing');
    }
    if (needsNote.indexOf(op.type) >= 0 && !isId(p.noteId)) {
      problems.push('payload.noteId missing');
    }
    if ((op.type === 'edge.add' || op.type === 'edge.remove')) {
      if (Model.LINK_KINDS.indexOf(p.kind) < 0) problems.push('payload.kind invalid');
      if (!isId(p.fromId) || !isId(p.toId)) problems.push('payload endpoints missing');
    }
    if (op.type === 'note.move' &&
        (typeof p.x !== 'number' || !Number.isFinite(p.x) ||
         typeof p.y !== 'number' || !Number.isFinite(p.y))) {
      problems.push('payload.x/y must be finite numbers');
    }
    if (op.type === 'note.setColor' && p.color !== null &&
        Model.NOTE_COLORS.indexOf(p.color) < 0) {
      problems.push('payload.color invalid');
    }
    if (op.type === 'space.setTheme' && p.theme !== null &&
        Model.THEMES.indexOf(p.theme) < 0) {
      problems.push('payload.theme invalid');
    }
    if (op.seq !== undefined &&
        (typeof op.seq !== 'number' || !Number.isInteger(op.seq) || op.seq < 0)) {
      problems.push('op.seq must be a non-negative integer');
    }
    return problems;
  }

  /* ---------------- idempotent apply ---------------- */
  // Apply one op to a space in place. Returns
  // { applied: true } or { applied: false, reason } where reason is
  // 'invalid' | 'wrong-space' | 'duplicate' | 'tombstoned' |
  // 'missing-note' | 'cycle' | 'self' | 'bad-kind'.
  // Re-applying the same op is always a no-op or a same-value write,
  // so replaying a whole log converges to the same space. Callers
  // that persist applied opIds (storage.js) get exact dedupe too.
  function applyOp(space, op) {
    var problems = validateOp(op);
    if (problems.length) return { applied: false, reason: 'invalid', problems: problems };
    if (op.spaceId !== space.id) return { applied: false, reason: 'wrong-space' };
    var p = op.payload;
    var note = p.noteId && Model.hasOwn(space.notes, p.noteId)
      ? space.notes[p.noteId] : null;

    switch (op.type) {
      case 'note.create': {
        if (Model.hasOwn(space.tombstones, p.noteId)) {
          return { applied: false, reason: 'tombstoned' };
        }
        if (note) return { applied: false, reason: 'duplicate' };
        // payload.createdAt is contract-optional; fall back to the
        // op's HLC wall, never Date.now() at apply time, so every
        // device (and the originator's echo) derives the same value.
        var createdAt = typeof p.createdAt === 'number' &&
          Number.isFinite(p.createdAt) ? p.createdAt : op.hlc.wall;
        Model.setOwn(space.notes, p.noteId, Model.createNote({
          id: p.noteId,
          title: p.title,
          body: p.body,
          x: p.x,
          y: p.y,
          color: p.color,
          pinned: p.pinned,
          collapsed: p.collapsed,
          createdAt: createdAt,
          updatedAt: createdAt,
        }));
        break;
      }
      case 'note.setTitle':
      case 'note.setBody':
      case 'note.move':
      case 'note.setColor':
      case 'note.setPinned':
      case 'note.setCollapsed': {
        if (Model.hasOwn(space.tombstones, p.noteId)) {
          return { applied: false, reason: 'tombstoned' };
        }
        if (!note) return { applied: false, reason: 'missing-note' };
        if (op.type === 'note.setTitle') note.title = String(p.title == null ? '' : p.title);
        if (op.type === 'note.setBody') note.body = String(p.body == null ? '' : p.body);
        if (op.type === 'note.move') { note.x = p.x; note.y = p.y; }
        if (op.type === 'note.setColor') note.color = p.color;
        if (op.type === 'note.setPinned') note.pinned = p.pinned === true;
        if (op.type === 'note.setCollapsed') note.collapsed = p.collapsed === true;
        note.updatedAt = Math.max(note.updatedAt, op.hlc.wall);
        break;
      }
      case 'note.delete': {
        Model.deleteNote(space, p.noteId, { deletedAt: op.hlc.wall, opId: op.opId });
        break;
      }
      case 'edge.add': {
        var added = Model.addLink(space, p.kind, p.fromId, p.toId, p.tieNote);
        if (!added.ok) return { applied: false, reason: added.reason };
        break;
      }
      case 'edge.remove': {
        Model.removeLink(space, p.kind, p.fromId, p.toId);
        break;
      }
      case 'space.rename':
        space.name = String(p.name == null ? space.name : p.name);
        break;
      case 'space.setRoot':
        if (p.rootId !== null && !Model.hasOwn(space.notes, p.rootId)) {
          return { applied: false, reason: 'missing-note' };
        }
        space.rootId = p.rootId;
        break;
      case 'space.setTheme':
        space.theme = p.theme;
        break;
      case 'space.setAutoTidy':
        space.autoTidy = p.autoTidy === true;
        break;
      default:
        return { applied: false, reason: 'invalid' };
    }
    space.updatedAt = Math.max(space.updatedAt, op.hlc.wall);
    return { applied: true };
  }

  // Apply a batch in the given order (callers pass seq order for
  // remote ops, HLC order for a local replay). Returns per-op results.
  function applyOps(space, ops) {
    return ops.map(function (op) {
      var result = applyOp(space, op);
      result.opId = op && op.opId;
      return result;
    });
  }

  // Deterministic order for ops without a server seq yet: HLC, then
  // opId as the final tiebreak.
  function compareOps(a, b) {
    var byHlc = compareHlc(a.hlc, b.hlc);
    if (byHlc !== 0) return byHlc;
    if (a.opId === b.opId) return 0;
    return a.opId < b.opId ? -1 : 1;
  }

  return {
    OP_VERSION: OP_VERSION,
    OP_TYPES: OP_TYPES.slice(),
    createClock: createClock,
    compareHlc: compareHlc,
    formatHlc: formatHlc,
    parseHlc: parseHlc,
    createOp: createOp,
    validateOp: validateOp,
    applyOp: applyOp,
    applyOps: applyOps,
    compareOps: compareOps,
  };
});
