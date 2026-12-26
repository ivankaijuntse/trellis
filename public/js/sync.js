/*
 * Trellis sync client — lane H (board #627).
 *
 * Transport only. Local edits are applied optimistically and queued in
 * the outbox by lane 0/A storage (`localEdit`); this module drains that
 * outbox to the server and pulls remote ops back by cursor, handing
 * them to storage `applyRemote`. It never writes spaces directly.
 *
 * Server contract (board #617 section 1, frozen shapes in NOTES.md):
 * the server assigns a monotonic per-space `seq` (total order =
 * conflict arbiter), dedupes pushes by `opId`, and serves cursor
 * pages. A subscription, when present, is an optimization only —
 * cursor pull is the correctness path, so a dropped socket or a
 * missed notification never loses data.
 *
 * Transport interface (lane G swaps the mock for AppSync behind this
 * exact shape; no client rewrite):
 *
 *   transport.appendOps(spaceId, ops)
 *     -> Promise<{ results: [{ opId, seq, deduped? }], headSeq }>
 *        ops: at most MAX_BATCH_OPS ops and MAX_BATCH_BYTES of JSON.
 *        Re-pushing an already-accepted opId returns its original
 *        seq with deduped: true instead of assigning a new one, so a
 *        push whose acknowledgement was lost is safe to retry.
 *   transport.opsSince(spaceId, cursorSeq, limit)
 *     -> Promise<{ ops: [op & { seq }], headSeq, hasMore? }>
 *        Ops with seq > cursorSeq, ascending, at most `limit`
 *        (never above MAX_PULL_LIMIT).
 *   transport.onOp(spaceId, handler) -> unsubscribe   (optional)
 *        handler(op) fires for newly sequenced ops, including this
 *        device's own echo; apply is idempotent, so echoes are
 *        harmless. The client treats it purely as a "pull now" hint.
 *
 * Store interface (lane 0/A, board #625): listOutbox(spaceId, limit),
 * ackOps(opIds), getCursor(spaceId), applyRemote(spaceId, ops).
 *
 * Echo rule (contract clarification needed from lane 0/A): a pulled
 * page must be applied strictly in seq order, and this device's own
 * echoed ops must be re-applied at their seq position, not skipped
 * as already-applied. Optimistic local apply happens before the op
 * has a seq, so a remote op with a lower seq pulled afterwards
 * would otherwise overwrite the local edit even though the local
 * op wins by seq — the offline-both-edit case. Re-applying the echo
 * in seq order is the rebase that makes field-level
 * last-writer-wins by seq converge on every device; cursor
 * contiguity guarantees no higher-seq op has been applied before
 * the echo is seen. The tests' store stub implements this rule;
 * lane 0/A's applyRemote currently skips echoes and needs the
 * one-line change before this client is wired to it.
 *
 * No AWS calls, credentials or deploy logic live here. Until lane G
 * lands, createMockTransport() is the transport; it reproduces the
 * server semantics (seq assignment, opId dedupe, batch caps) in
 * memory so the client logic is testable end to end.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisSync = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_BATCH_OPS = 50;
  var MAX_BATCH_BYTES = 256 * 1024;
  var MAX_PULL_LIMIT = 200;

  function codedError(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  function byteLength(text) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(text).length;
    }
    // Node fallback without pulling in Buffer in the browser bundle.
    return unescape(encodeURIComponent(text)).length;
  }

  function opBytes(op) {
    return byteLength(JSON.stringify(op));
  }

  /*
   * Split queued ops into push batches honouring both caps, with
   * exact JSON byte accounting (brackets and commas included, so a
   * batch at the cap is never over it). Order is preserved (outbox
   * order is HLC order).
   *
   * An op that alone exceeds the byte cap can never be pushed
   * as-is. It blocks the queue head-of-line (contract decision,
   * board #645): later ops are NOT pushed past it, because seq
   * order must match local HLC order for last-writer-wins to mean
   * the same thing on every device. The oversize op and everything
   * behind it stay in the outbox; the caller surfaces the blockage
   * so the user can shrink the offending edit.
   */
  function chunkOps(ops, maxOps, maxBytes) {
    maxOps = maxOps || MAX_BATCH_OPS;
    maxBytes = maxBytes || MAX_BATCH_BYTES;
    var batches = [];
    var oversize = [];
    var blocked = [];
    var batch = [];
    var batchOpBytes = 0;
    for (var i = 0; i < ops.length; i += 1) {
      var op = ops[i];
      var size = opBytes(op);
      if (size + 2 > maxBytes) {
        oversize.push(op);
        blocked = ops.slice(i + 1);
        break;
      }
      // JSON array total: brackets + op bytes + commas between ops.
      var total = 2 + batchOpBytes + size + batch.length;
      if (batch.length && (batch.length >= maxOps || total > maxBytes)) {
        batches.push(batch);
        batch = [];
        batchOpBytes = 0;
      }
      batch.push(op);
      batchOpBytes += size;
    }
    if (batch.length) batches.push(batch);
    return { batches: batches, oversize: oversize, blocked: blocked };
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /*
   * In-memory stand-in for the lane G backend, with the same
   * semantics the real appendOps/opsSince must have: per-space
   * monotonic seq starting at 1, opId dedupe, batch caps enforced,
   * cursor pages ascending. `setOnline(false)` makes every call
   * reject with code 'OFFLINE'; `failNext(n)` injects transient
   * failures. Subscribers are notified of newly sequenced ops
   * (including the sender's own, like a real subscription echo).
   */
  function createMockTransport() {
    var spaces = {}; // spaceId -> { headSeq, ops: [], byOpId: {} }
    var subscribers = {}; // spaceId -> [handler]
    var online = true;
    var failuresLeft = 0;
    var calls = { appendOps: 0, opsSince: 0 };

    function space(spaceId) {
      if (!spaces[spaceId]) {
        spaces[spaceId] = { headSeq: 0, ops: [], byOpId: {} };
      }
      return spaces[spaceId];
    }

    function gate() {
      if (!online) throw codedError('OFFLINE', 'mock transport is offline');
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw codedError('TRANSIENT', 'mock transport injected failure');
      }
    }

    return {
      calls: calls,
      setOnline: function (value) {
        online = !!value;
      },
      isOnline: function () {
        return online;
      },
      failNext: function (n) {
        failuresLeft = n;
      },
      headSeq: function (spaceId) {
        return space(spaceId).headSeq;
      },
      ops: function (spaceId) {
        return clone(space(spaceId).ops);
      },
      appendOps: function (spaceId, ops) {
        calls.appendOps += 1;
        return Promise.resolve().then(function () {
          gate();
          if (!Array.isArray(ops) || ops.length > MAX_BATCH_OPS) {
            throw codedError(
              'BATCH_TOO_LARGE',
              'appendOps accepts at most ' + MAX_BATCH_OPS + ' ops'
            );
          }
          if (byteLength(JSON.stringify(ops)) > MAX_BATCH_BYTES) {
            throw codedError(
              'BATCH_TOO_LARGE',
              'appendOps accepts at most ' + MAX_BATCH_BYTES + ' bytes'
            );
          }
          var record = space(spaceId);
          var results = [];
          var fresh = [];
          ops.forEach(function (op) {
            var existing = record.byOpId[op.opId];
            if (existing) {
              results.push({ opId: op.opId, seq: existing.seq, deduped: true });
              return;
            }
            record.headSeq += 1;
            var stored = clone(op);
            stored.seq = record.headSeq;
            record.ops.push(stored);
            record.byOpId[op.opId] = stored;
            results.push({ opId: op.opId, seq: stored.seq });
            fresh.push(stored);
          });
          (subscribers[spaceId] || []).slice().forEach(function (handler) {
            fresh.forEach(function (op) {
              handler(clone(op));
            });
          });
          return { results: results, headSeq: record.headSeq };
        });
      },
      opsSince: function (spaceId, cursorSeq, limit) {
        calls.opsSince += 1;
        return Promise.resolve().then(function () {
          gate();
          var capped = Math.min(limit || MAX_PULL_LIMIT, MAX_PULL_LIMIT);
          var record = space(spaceId);
          var page = record.ops
            .filter(function (op) {
              return op.seq > cursorSeq;
            })
            .slice(0, capped);
          return {
            ops: clone(page),
            headSeq: record.headSeq,
            hasMore:
              page.length > 0 &&
              record.headSeq > page[page.length - 1].seq,
          };
        });
      },
      onOp: function (spaceId, handler) {
        if (!subscribers[spaceId]) subscribers[spaceId] = [];
        subscribers[spaceId].push(handler);
        return function unsubscribe() {
          subscribers[spaceId] = subscribers[spaceId].filter(function (h) {
            return h !== handler;
          });
        };
      },
    };
  }

  /*
   * createSyncClient({ store, transport, onStatus?, sleep?, random?,
   *                    baseDelayMs?, maxDelayMs? })
   *
   * Status snapshots: { state: 'idle'|'syncing'|'offline'|'error',
   * spaceId, pending, cursor, lastSyncAt, lastError }.
   */
  function createSyncClient(options) {
    options = options || {};
    var store = options.store;
    var transport = options.transport;
    if (!store || !transport) {
      throw codedError('BAD_CONFIG', 'createSyncClient needs store and transport');
    }
    var onStatus = options.onStatus || function () {};
    var sleep =
      options.sleep ||
      function (ms) {
        return new Promise(function (resolve) {
          setTimeout(resolve, ms);
        });
      };
    var random = options.random || Math.random;
    var baseDelayMs = options.baseDelayMs || 1000;
    var maxDelayMs = options.maxDelayMs || 30000;

    var online = true;
    var inflight = {}; // spaceId -> Promise (coalesces concurrent syncs)
    var queued = {}; // spaceId -> shared follow-up Promise
    var knownSpaces = {}; // spaceId -> true
    var subscriptions = {}; // spaceId -> unsubscribe
    var statuses = {}; // spaceId -> last status snapshot

    function emit(spaceId, patch) {
      var prev = statuses[spaceId] || {
        state: 'idle',
        spaceId: spaceId,
        pending: 0,
        cursor: 0,
        lastSyncAt: null,
        lastError: null,
      };
      var next = Object.assign({}, prev, patch, { spaceId: spaceId });
      statuses[spaceId] = next;
      onStatus(clone(next));
      return next;
    }

    function pendingCount(spaceId) {
      return store.listOutbox(spaceId).then(function (ops) {
        return ops.length;
      });
    }

    function push(spaceId, summary) {
      return store.listOutbox(spaceId).then(function (queued) {
        var chunked = chunkOps(queued);
        summary.oversize = chunked.oversize.map(function (op) {
          return op.opId;
        });
        var chain = Promise.resolve();
        chunked.batches.forEach(function (batch) {
          chain = chain.then(function () {
            return transport.appendOps(spaceId, batch).then(function (ack) {
              // Never trust the ack blindly: duplicates or unknown
              // ids must not mask a partial ack. Only unique ids
              // that were actually in this batch are acked locally;
              // anything else is a protocol error and the unacked
              // remainder stays queued for the next sync.
              var batchIds = {};
              batch.forEach(function (op) {
                batchIds[op.opId] = true;
              });
              var seen = {};
              var acked = [];
              var deduped = 0;
              var invalid = 0;
              (ack.results || []).forEach(function (r) {
                if (!r || !batchIds[r.opId] || seen[r.opId]) {
                  invalid += 1;
                  return;
                }
                seen[r.opId] = true;
                acked.push(r.opId);
                if (r.deduped) deduped += 1;
              });
              summary.pushed += acked.length;
              summary.deduped += deduped;
              return store.ackOps(acked).then(function () {
                if (invalid > 0) {
                  throw codedError(
                    'BAD_ACK',
                    'appendOps ack contained ' +
                      invalid +
                      ' duplicate/unknown opId(s)'
                  );
                }
                if (acked.length < batch.length) {
                  throw codedError(
                    'PARTIAL_ACK',
                    'appendOps acked ' +
                      acked.length +
                      ' of ' +
                      batch.length +
                      ' ops'
                  );
                }
              });
            });
          });
        });
        return chain;
      });
    }

    function pull(spaceId, summary) {
      function page() {
        return store.getCursor(spaceId).then(function (cursor) {
          return transport
            .opsSince(spaceId, cursor, MAX_PULL_LIMIT)
            .then(function (result) {
              var ops = result.ops || [];
              if (!ops.length) {
                if (result.headSeq > cursor) {
                  // Server claims ops exist past the cursor but
                  // sent none: trusting this as idle would silently
                  // strand the client behind head.
                  throw codedError(
                    'CURSOR_GAP',
                    'opsSince returned no ops but headSeq ' +
                      result.headSeq +
                      ' > cursor ' +
                      cursor
                  );
                }
                return null;
              }
              // Pages must be contiguous from cursor+1: a jump
              // would skip ops forever once the cursor advances.
              for (var i = 0; i < ops.length; i += 1) {
                if (ops[i].seq !== cursor + 1 + i) {
                  throw codedError(
                    'CURSOR_GAP',
                    'opsSince page not contiguous: expected seq ' +
                      (cursor + 1 + i) +
                      ', got ' +
                      ops[i].seq
                  );
                }
              }
              return store.applyRemote(spaceId, ops).then(function (applied) {
                summary.pulled += ops.length;
                var nextCursor =
                  applied && typeof applied.cursor === 'number'
                    ? applied.cursor
                    : ops[ops.length - 1].seq;
                if (nextCursor !== ops[ops.length - 1].seq) {
                  // No progress (or a jump): applying again would
                  // loop forever or skip ops.
                  throw codedError(
                    'CURSOR_STUCK',
                    'applyRemote cursor ' +
                      nextCursor +
                      ' != last applied seq ' +
                      ops[ops.length - 1].seq
                  );
                }
                summary.cursor = nextCursor;
                var more =
                  result.hasMore ||
                  (ops.length >= MAX_PULL_LIMIT &&
                    result.headSeq > nextCursor);
                return more ? page() : null;
              });
            });
        });
      }
      return page();
    }

    function runSync(spaceId) {
      knownSpaces[spaceId] = true;
      if (!online) {
        return pendingCount(spaceId).then(function (pending) {
          var status = emit(spaceId, { state: 'offline', pending: pending });
          return {
            spaceId: spaceId,
            state: 'offline',
            pushed: 0,
            pulled: 0,
            deduped: 0,
            oversize: [],
            pending: pending,
            cursor: status.cursor,
          };
        });
      }
      emit(spaceId, { state: 'syncing', lastError: null });
      var summary = {
        spaceId: spaceId,
        state: 'idle',
        pushed: 0,
        pulled: 0,
        deduped: 0,
        oversize: [],
        pending: 0,
        cursor: 0,
      };
      // Push first so this device's offline edits take their place in
      // seq order, then pull everything (including their echo, which
      // applyRemote dedupes) up to head.
      return push(spaceId, summary)
        .then(function () {
          return pull(spaceId, summary);
        })
        .then(function () {
          return Promise.all([
            pendingCount(spaceId),
            store.getCursor(spaceId),
          ]);
        })
        .then(function (values) {
          summary.pending = values[0];
          summary.cursor = values[1];
          summary.state = summary.oversize.length ? 'error' : 'idle';
          emit(spaceId, {
            state: summary.state,
            pending: summary.pending,
            cursor: summary.cursor,
            lastSyncAt: Date.now(),
            lastError: summary.oversize.length
              ? 'oversize op(s) cannot be pushed: ' +
                summary.oversize.join(', ')
              : null,
          });
          return summary;
        })
        .catch(function (err) {
          return pendingCount(spaceId).then(function (pending) {
            summary.pending = pending;
            summary.state = err && err.code === 'OFFLINE' ? 'offline' : 'error';
            summary.error = err;
            emit(spaceId, {
              state: summary.state,
              pending: pending,
              lastError: err ? err.message : 'sync failed',
            });
            return summary;
          });
        });
    }

    // Concurrent calls for one space coalesce: they share the
    // in-flight run, and at most one follow-up run is queued behind
    // it (shared by every caller who arrived mid-run) so edits
    // queued during the run are not left waiting for the next
    // trigger. N concurrent callers cause at most 2 runs.
    function syncSpace(spaceId) {
      if (inflight[spaceId]) {
        if (!queued[spaceId]) {
          queued[spaceId] = inflight[spaceId].then(function () {
            delete queued[spaceId];
            return syncSpace(spaceId);
          });
        }
        return queued[spaceId];
      }
      var run = runSync(spaceId).then(
        function (summary) {
          delete inflight[spaceId];
          return summary;
        },
        function (err) {
          delete inflight[spaceId];
          throw err;
        }
      );
      inflight[spaceId] = run;
      return run;
    }

    function syncAll() {
      return Promise.all(
        Object.keys(knownSpaces).map(function (spaceId) {
          return syncSpace(spaceId);
        })
      );
    }

    // Retry transient failures only, with exponential backoff +
    // jitter. Protocol/validation errors (PARTIAL_ACK, BAD_ACK,
    // CURSOR_GAP, CURSOR_STUCK, BATCH_TOO_LARGE, ...) and offline /
    // oversize outcomes are never retried: time does not fix them,
    // and blind retries would hammer the backend. A transport
    // marks retryable failures with code TRANSIENT / NETWORK /
    // TIMEOUT / THROTTLED or err.retryable === true.
    function syncWithRetry(spaceId, maxAttempts) {
      maxAttempts = maxAttempts || 4;
      var attempt = 0;
      function tryOnce() {
        attempt += 1;
        return syncSpace(spaceId).then(function (summary) {
          var retryable =
            summary.error &&
            (summary.error.retryable === true ||
              ['TRANSIENT', 'NETWORK', 'TIMEOUT', 'THROTTLED'].indexOf(
                summary.error.code
              ) !== -1);
          if (
            summary.state !== 'error' ||
            !retryable ||
            attempt >= maxAttempts
          ) {
            return summary;
          }
          var delay = Math.min(
            maxDelayMs,
            baseDelayMs * Math.pow(2, attempt - 1)
          );
          return sleep(delay + random() * delay * 0.25).then(tryOnce);
        });
      }
      return tryOnce();
    }

    return {
      syncSpace: syncSpace,
      syncAll: syncAll,
      syncWithRetry: syncWithRetry,
      // Call after store.localEdit so an online edit pushes promptly;
      // offline it just refreshes the pending count.
      notifyLocalEdit: function (spaceId) {
        knownSpaces[spaceId] = true;
        return syncSpace(spaceId);
      },
      setOnline: function (value) {
        online = !!value;
        if (online) return syncAll();
        return Promise.all(
          Object.keys(knownSpaces).map(function (spaceId) {
            return pendingCount(spaceId).then(function (pending) {
              emit(spaceId, { state: 'offline', pending: pending });
            });
          })
        );
      },
      isOnline: function () {
        return online;
      },
      // Subscription is only a pull hint; correctness stays with the
      // cursor. Safe to call when the transport has no onOp.
      subscribe: function (spaceId) {
        knownSpaces[spaceId] = true;
        if (subscriptions[spaceId] || typeof transport.onOp !== 'function') {
          return function () {};
        }
        var unsubscribe = transport.onOp(spaceId, function () {
          if (online) syncSpace(spaceId);
        });
        subscriptions[spaceId] = unsubscribe;
        return function () {
          unsubscribe();
          delete subscriptions[spaceId];
        };
      },
      status: function (spaceId) {
        return statuses[spaceId] ? clone(statuses[spaceId]) : null;
      },
    };
  }

  return {
    MAX_BATCH_OPS: MAX_BATCH_OPS,
    MAX_BATCH_BYTES: MAX_BATCH_BYTES,
    MAX_PULL_LIMIT: MAX_PULL_LIMIT,
    chunkOps: chunkOps,
    createMockTransport: createMockTransport,
    createSyncClient: createSyncClient,
  };
});
