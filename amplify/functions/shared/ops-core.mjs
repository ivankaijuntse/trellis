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

import { createHash } from 'node:crypto';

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
  // Code is embedded in the message so it survives AppSync error
  // serialization to clients (err.code alone does not).
  const err = new Error('[' + code + '] ' + message);
  err.code = code;
  return err;
}

export const MAX_HLC_SKEW_MS = 5 * 60 * 1000;
export const MAX_HLC_COUNTER = 1000000;

const NOTE_COLORS = ['leaf', 'dew', 'petal', 'butter', 'lilac', 'clay'];

function isString(v, max) {
  return typeof v === 'string' && v.length <= (max || 100000);
}
function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

// Required/typed payload fields per op type (contract v1). Unknown
// extra fields are tolerated for forward compatibility within v1;
// known fields with wrong types are rejected so a malformed client
// cannot poison every other device's apply path.
const PAYLOAD_RULES = {
  'note.create': { noteId: 'id', title: 'title?', body: 'string?', x: 'number?', y: 'number?', color: 'color?', pinned: 'boolean?', collapsed: 'boolean?' },
  'note.setTitle': { noteId: 'id', title: 'title' },
  'note.setBody': { noteId: 'id', body: 'string' },
  'note.move': { noteId: 'id', x: 'number', y: 'number' },
  'note.setColor': { noteId: 'id', color: 'color' },
  'note.setPinned': { noteId: 'id', pinned: 'boolean' },
  'note.setCollapsed': { noteId: 'id', collapsed: 'boolean' },
  'note.delete': { noteId: 'id' },
  'edge.add': { kind: 'edgeKind', fromId: 'id', toId: 'id', tieNote: 'string?' },
  'edge.remove': { kind: 'edgeKind', fromId: 'id', toId: 'id' },
  'space.rename': { name: 'title' },
  'space.setRoot': { rootId: 'idOrNull' },
  'space.setTheme': { theme: 'theme' },
  'space.setAutoTidy': { autoTidy: 'boolean' },
};

function checkField(type, field, rule, value) {
  const optional = rule.endsWith('?');
  const kind = optional ? rule.slice(0, -1) : rule;
  if (value === undefined) {
    if (optional) return;
    throw codedError('BAD_OP', type + ' payload.' + field + ' is required');
  }
  const ok =
    kind === 'id' ? isString(value, 200) && value.length > 0
    : kind === 'idOrNull' ? value === null || (isString(value, 200) && value.length > 0)
    : kind === 'title' ? isString(value, 1000)
    : kind === 'string' ? isString(value)
    : kind === 'number' ? isFiniteNumber(value)
    : kind === 'boolean' ? typeof value === 'boolean'
    : kind === 'color' ? value === null || NOTE_COLORS.includes(value)
    : kind === 'edgeKind' ? value === 'branch' || value === 'opposition'
    : kind === 'theme' ? value === null || value === 'light' || value === 'dark'
    : false;
  if (!ok) {
    throw codedError('BAD_OP', type + ' payload.' + field + ' has wrong type');
  }
}

export function validateOp(op, spaceId, now) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) {
    throw codedError('BAD_OP', 'each op must be an object');
  }
  if (op.v !== 1) throw codedError('BAD_OP', 'op.v must be 1');
  if (typeof op.opId !== 'string' || !op.opId || op.opId.length > 200) {
    throw codedError('BAD_OP', 'op.opId is required');
  }
  if (op.spaceId !== spaceId) {
    throw codedError('BAD_OP', 'op.spaceId must match the target space');
  }
  if (typeof op.deviceId !== 'string' || !op.deviceId || op.deviceId.length > 200) {
    throw codedError('BAD_OP', 'op.deviceId is required');
  }
  if (!OP_TYPES.includes(op.type)) {
    throw codedError('BAD_OP', 'unknown op type: ' + String(op.type));
  }
  if (!op.payload || typeof op.payload !== 'object' || Array.isArray(op.payload)) {
    throw codedError('BAD_OP', 'op.payload must be an object');
  }
  const rules = PAYLOAD_RULES[op.type];
  for (const [field, rule] of Object.entries(rules)) {
    checkField(op.type, field, rule, op.payload[field]);
  }
  if (
    !op.hlc ||
    !isFiniteNumber(op.hlc.wall) ||
    !Number.isInteger(op.hlc.counter)
  ) {
    throw codedError('BAD_OP', 'op.hlc {wall, counter, deviceId} is required');
  }
  // Far-future HLC poisoning: a clock set years ahead would win
  // every HLC comparison forever. Bound wall time to server time
  // plus a small skew allowance; counter is bounded too.
  const serverNow = typeof now === 'number' ? now : Date.now();
  if (op.hlc.wall < 0 || op.hlc.wall > serverNow + MAX_HLC_SKEW_MS) {
    throw codedError('BAD_OP', 'op.hlc.wall is outside the accepted window');
  }
  if (op.hlc.counter < 0 || op.hlc.counter > MAX_HLC_COUNTER) {
    throw codedError('BAD_OP', 'op.hlc.counter is out of range');
  }
  // Clients never assign seq; a forged seq must not enter the log.
  if (op.seq !== undefined) {
    throw codedError('BAD_OP', 'op.seq is server-assigned');
  }
  // actorId is server-attributed from the caller/anchor (board
  // #660): a client-supplied non-null actorId would let an editor
  // attribute ops to another user. The contract envelope carries
  // actorId: null until the server stamps it.
  if (op.actorId !== undefined && op.actorId !== null) {
    throw codedError('BAD_OP', 'op.actorId is server-assigned');
  }
  for (const field of ['createdAt', 'updatedAt', '__typename']) {
    if (op[field] !== undefined) {
      throw codedError('BAD_OP', 'op.' + field + ' is server-assigned');
    }
  }
  if (
    op.clientTs !== undefined &&
    (!isFiniteNumber(op.clientTs) || op.clientTs < 0)
  ) {
    throw codedError('BAD_OP', 'op.clientTs must be a finite number');
  }
  return op;
}

export function validateBatch(spaceId, ops, now) {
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
  ops.forEach((op) => validateOp(op, spaceId, now));
  return ops;
}


/*
 * Canonical op content + dedupe-anchor hash (board #660).
 * The anchor hash is stored over the planned op (which carries
 * server seq/actorId) and verified against the client op on
 * retry (which carries neither), so it must cover only the
 * defined client fields, with object keys sorted recursively:
 * key order or unknown top-level fields must not change it, and
 * seq/actorId must never enter it.
 */
function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    // Null-prototype: a plain {} swallows an own '__proto__' key
    // (payload/hlc extras) via the prototype setter, so ops
    // differing only there would hash identically and silently
    // dedupe instead of rejecting as different content (#663).
    const out = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalValue(value[key]);
    }
    return out;
  }
  return value;
}

const OP_CONTENT_FIELDS = [
  'v', 'opId', 'spaceId', 'deviceId', 'type', 'payload', 'hlc', 'clientTs',
];

export function canonicalOp(op) {
  const content = Object.create(null);
  for (const field of OP_CONTENT_FIELDS) {
    if (op[field] !== undefined) content[field] = canonicalValue(op[field]);
  }
  return JSON.stringify(content);
}

export function opHash(op) {
  return createHash('sha256').update(canonicalOp(op)).digest('hex');
}

// One row per seq for transaction writes: duplicate anchored
// opIds in a batch must not put duplicate keys in one
// TransactWriteItems list (DynamoDB rejects the whole call).
export function uniqueBySeq(rows) {
  const bySeq = new Map();
  for (const row of rows) {
    const prior = bySeq.get(row.seq);
    if (prior && prior.opId !== row.opId) {
      throw codedError(
        'TRANSIENT',
        'seq ' + row.seq + ' already holds a different op'
      );
    }
    if (!prior) bySeq.set(row.seq, row);
  }
  return [...bySeq.values()];
}

/*
 * Write op rows (transaction 2) without ever reporting success
 * for rows that are not there (board #660). A cancelled
 * transaction is re-read row by row: rows a concurrent repair
 * already wrote (matching opId) are done, missing rows are
 * retried, and persistent cancellation throws TRANSIENT so the
 * client retries against the dedupe anchors instead of seeing
 * accepted seqs with permanent gaps behind them.
 */
export async function writeOpRows(rows, { transact, readRow, maxRounds }) {
  let pending = uniqueBySeq(rows);
  const rounds = maxRounds || 3;
  for (let round = 0; round < rounds; round += 1) {
    if (pending.length === 0) return;
    try {
      await transact(pending);
      return;
    } catch (err) {
      if (!err || err.name !== 'TransactionCanceledException') throw err;
      const stillMissing = [];
      for (const row of pending) {
        const existing = await readRow(row);
        if (!existing) {
          stillMissing.push(row);
        } else if (existing.opId !== row.opId) {
          throw codedError(
            'TRANSIENT',
            'seq ' + row.seq + ' already holds a different op'
          );
        }
      }
      pending = stillMissing;
    }
  }
  if (pending.length > 0) {
    throw codedError(
      'TRANSIENT',
      'op rows still missing after ' + rounds + ' write rounds; retry append'
    );
  }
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
  // Map, not a plain object: opIds like '__proto__' or
  // 'constructor' must not collide with Object.prototype members
  // and silently vanish from the log (board #650).
  const seen =
    existingByOpId instanceof Map
      ? new Map(existingByOpId)
      : new Map(Object.entries(existingByOpId || {}));
  let seq = headSeq;
  const results = [];
  const newOps = [];
  // Same opId twice in one batch must carry identical content
  // (board #660): silently deduping a different payload would
  // drop an op while reporting deduped: true.
  const batchContent = new Map();
  for (const op of ops) {
    const content = canonicalOp(op);
    if (
      batchContent.has(op.opId) &&
      batchContent.get(op.opId) !== content
    ) {
      throw codedError(
        'BAD_OP',
        'opId ' + op.opId + ' was already used with different content'
      );
    }
    batchContent.set(op.opId, content);
    if (seen.has(op.opId)) {
      results.push({ opId: op.opId, seq: seen.get(op.opId), deduped: true });
      continue;
    }
    seq += 1;
    seen.set(op.opId, seq);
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
export function roleFor({ space, member, members, userId }) {
  if (!userId || !space) return null;
  // Space.owner holds the Cognito sub (allow.owner()); member rows
  // key userId by sub as well. Never compare against email/username.
  if (space.owner === userId || space.ownerId === userId) return 'owner';
  const row = member || (members || []).find((m) => m.userId === userId);
  return row && row.userId === userId ? row.role : null;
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
