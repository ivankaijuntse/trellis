/*
 * Trellis canvas — pure geometry/graph helpers for the UI lane.
 * No DOM access here, so this file is headless-testable under Node
 * (module.exports) and in the browser (window.TrellisCanvas).
 *
 * Data shapes the UI consumes (stubbed in app.js until board #625
 * freezes the lane 0/A contracts; rebase onto those APIs before merge):
 *   space  { id, name }
 *   note   { id, spaceId, title, body, x, y }
 *   branch { id, spaceId, fromId, toId }   // a vine between two notes
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisCanvas = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var NOTE_W = 210;
  var NOTE_H = 110;

  function clamp(value, min, max) {
    if (max < min) return min;
    return Math.min(max, Math.max(min, value));
  }

  // Keep a note's top-left inside the canvas surface.
  function clampPosition(x, y, surfaceW, surfaceH) {
    return {
      x: clamp(Math.round(x), 0, Math.max(0, surfaceW - NOTE_W)),
      y: clamp(Math.round(y), 0, Math.max(0, surfaceH - NOTE_H)),
    };
  }

  // Anchor points for a branch: right edge of `from`, left edge of `to`,
  // flipping sides when the target sits to the left of the source.
  function branchAnchors(from, to) {
    var forward = to.x >= from.x;
    return {
      x1: from.x + (forward ? NOTE_W : 0),
      y1: from.y + NOTE_H / 2,
      x2: to.x + (forward ? 0 : NOTE_W),
      y2: to.y + NOTE_H / 2,
    };
  }

  // A vine-like cubic between two notes: control points bow outward
  // horizontally so branches read as climbing stems, not straight wires.
  function branchPath(from, to) {
    var a = branchAnchors(from, to);
    var bow = Math.max(40, Math.abs(a.x2 - a.x1) / 2);
    var dir = a.x2 >= a.x1 ? 1 : -1;
    return (
      'M ' + a.x1 + ' ' + a.y1 +
      ' C ' + (a.x1 + bow * dir) + ' ' + a.y1 +
      ', ' + (a.x2 - bow * dir) + ' ' + a.y2 +
      ', ' + a.x2 + ' ' + a.y2
    );
  }

  function canBranch(branches, fromId, toId) {
    if (!fromId || !toId || fromId === toId) return false;
    return !branches.some(function (b) {
      return (
        (b.fromId === fromId && b.toId === toId) ||
        (b.fromId === toId && b.toId === fromId)
      );
    });
  }

  // Where a branched child note lands: right of its parent, nudged down
  // past siblings already occupying that column.
  function childPosition(parent, siblings, surfaceW, surfaceH) {
    var x = parent.x + NOTE_W + 90;
    var y = parent.y;
    var occupied = siblings
      .filter(function (n) { return Math.abs(n.x - x) < NOTE_W; })
      .map(function (n) { return n.y; })
      .sort(function (a, b) { return a - b; });
    for (var i = 0; i < occupied.length; i++) {
      if (Math.abs(occupied[i] - y) < NOTE_H + 16) y = occupied[i] + NOTE_H + 16;
    }
    return clampPosition(x, y, surfaceW, surfaceH);
  }

  // Removing a note also removes every branch touching it.
  function removeNote(notes, branches, noteId) {
    return {
      notes: notes.filter(function (n) { return n.id !== noteId; }),
      branches: branches.filter(function (b) {
        return b.fromId !== noteId && b.toId !== noteId;
      }),
    };
  }

  return {
    NOTE_W: NOTE_W,
    NOTE_H: NOTE_H,
    clampPosition: clampPosition,
    branchAnchors: branchAnchors,
    branchPath: branchPath,
    canBranch: canBranch,
    childPosition: childPosition,
    removeNote: removeNote,
  };
});
