/*
 * Trellis backend op-log core — lane G (board #628).
 *
 * Pure logic shared by the appendOps / opsSince Lambda handlers:
 * batch validation, op-shape validation, dedupe + seq planning,
 * role checks and compaction thresholds. No AWS SDK imports here,
 * so tests/backend.test.cjs can exercise every rule headlessly;
 * the handlers are thin DynamoDB adapters around these functions.
 *
 * Contract (board #617 section 1, #625 op shapes, #627 transport):
 * server assigns monotonic per-space seq (total order = conflict
 * arbiter), dedupes by opId, batch cap 50 ops / 256KB, pull limit
 * <= 200. Re-pushing an accepted opId returns its original seq
 * with deduped: true.
 */

export const MAX_BATCH_OPS = 50;
export const MAX_BATCH_BYTES = 256 * 1024;
export const MAX_PULL_LIMIT = 200;
export const COMPACT_AFTER_OPS = 1000;
export const COMPACT_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

// Frozen op types v1 (board #625 contract). Adding a type is a
// contract change: update NOTES.md and this list together.
export const OP_TYPES = [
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

export function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function validateOp(op, spaceId) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) {
    throw codedError('BAD_OP', 'each op must be an object');
  }
  if (op.v !== 1) throw codedError('BAD_OP', 'op.v must be 1');
  if (typeof op.opId !== 'string' || !op.opId) {
    throw codedError('BAD_OP', 'op.opId is required');
  }
  if (op.spaceId !== spaceId) {
    throw codedError('BAD_OP', 'op.spaceId must match the target space');
  }
  if (typeof op.deviceId !== 'string' || !op.deviceId) {
    throw codedError('BAD_OP', 'op.deviceId is required');
  }
  if (!OP_TYPES.includes(op.type)) {
    throw codedError('BAD_OP', 'unknown op type: ' + String(op.type));
  }
  if (!op.payload || typeof op.payload !== 'object' || Array.isArray(op.payload)) {
    throw codedError('BAD_OP', 'op.payload must be an object');
  }
  if (
    !op.hlc ||
    typeof op.hlc.wall !== 'number' ||
    typeof op.hlc.counter !== 'number'
  ) {
    throw codedError('BAD_OP', 'op.hlc {wall, counter, deviceId} is required');
  }
  // Clients never assign seq; a forged seq must not enter the log.
  if (op.seq !== undefined) {
    throw codedError('BAD_OP', 'op.seq is server-assigned');
  }
  return op;
}

export function validateBatch(spaceId, ops) {
  if (typeof spaceId !== 'string' || !spaceId) {
    throw codedError('BAD_REQUEST', 'spaceId is required');
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw codedError('BAD_REQUEST', 'ops must be a non-empty array');
  }
  if (ops.length > MAX_BATCH_OPS) {
    throw codedError(
      'BATCH_TOO_LARGE',
      'appendOps accepts at most ' + MAX_BATCH_OPS + ' ops'
    );
  }
  const bytes = new TextEncoder().encode(JSON.stringify(ops)).length;
  if (bytes > MAX_BATCH_BYTES) {
    throw codedError(
      'BATCH_TOO_LARGE',
      'appendOps accepts at most ' + MAX_BATCH_BYTES + ' bytes'
    );
  }
  ops.forEach((op) => validateOp(op, spaceId));
  return ops;
}

/*
 * Plan one append against current server state.
 *   existingByOpId: { [opId]: seq } for ops already in the log
 *   headSeq: current per-space counter (0 when the space is new)
 * Returns { results, newOps, headSeq } where newOps are the ops to
 * persist (each with its assigned seq, in order) and results cover
 * every submitted op in submission order. Duplicates inside the
 * batch itself dedupe against their first occurrence.
 */
export function planAppend({ existingByOpId, headSeq, ops }) {
  const seen = Object.assign({}, existingByOpId);
  let seq = headSeq;
  const results = [];
  const newOps = [];
  for (const op of ops) {
    if (seen[op.opId] !== undefined) {
      results.push({ opId: op.opId, seq: seen[op.opId], deduped: true });
      continue;
    }
    seq += 1;
    seen[op.opId] = seq;
    const stored = Object.assign({}, op, { seq });
    newOps.push(stored);
    results.push({ opId: op.opId, seq });
  }
  return { results, newOps, headSeq: seq };
}

export function clampLimit(limit) {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return MAX_PULL_LIMIT;
  }
  return Math.min(Math.floor(limit), MAX_PULL_LIMIT);
}

export function clampCursor(cursorSeq) {
  if (typeof cursorSeq !== 'number' || !Number.isFinite(cursorSeq) || cursorSeq < 0) {
    return 0;
  }
  return Math.floor(cursorSeq);
}

/*
 * Role resolution. P1: the space owner (Space.owner, set by
 * allow.owner() at creation) plus SpaceMember rows (invites land in
 * P3, but the check is already the real one). Guests get nothing:
 * private spaces are never guest-readable, gardens are copies in
 * separate public tables (P2).
 */
export function roleFor({ space, members, userId }) {
  if (!userId || !space) return null;
  if (space.owner === userId || space.ownerId === userId) return 'owner';
  const member = (members || []).find((m) => m.userId === userId);
  return member ? member.role : null;
}

export function canAppend(role) {
  return role === 'owner' || role === 'editor';
}

export function canRead(role) {
  return role === 'owner' || role === 'editor' || role === 'viewer';
}

export function requireRole(role, allowed, action) {
  if (!allowed(role)) {
    throw codedError(
      'FORBIDDEN',
      'caller may not ' + action + ' this space'
    );
  }
}

export function needsCompaction({ headSeq, snapshotSeq, snapshotAt, now }) {
  if (headSeq - (snapshotSeq || 0) > COMPACT_AFTER_OPS) return true;
  if (snapshotAt && now - snapshotAt > COMPACT_AFTER_MS && headSeq > (snapshotSeq || 0)) {
    return true;
  }
  return false;
}
