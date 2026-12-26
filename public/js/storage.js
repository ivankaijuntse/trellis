/*
 * Trellis storage — lane 0/A contracts (board #625).
 *
 * IndexedDB is the primary store from day 1 (board #612 lesson: a
 * >5MiB space must save and reload; localStorage is for tiny prefs
 * only and is capped here). Stores, all in database "trellis" v1:
 *
 *   spaces   key id       { id, space, bytes, updatedAt }
 *   outbox   key opId     op envelope + queuedAt   (unacked local ops)
 *   applied  key opId     { opId, spaceId, seq, appliedAt }
 *   cursors  key spaceId  { spaceId, seq, updatedAt }
 *   meta     key key      { key, value }           (deviceId, prefs)
 *
 * The two multi-store operations are single transactions, so a crash
 * can never leave a half-applied edit:
 *   localEdit(op)              optimistic apply + enqueue outbox +
 *                              mark pending (rejected ops: neither)
 *   applyRemote(spaceId, ops)  apply in contiguous seq order onto
 *                              the confirmed base, then rebase any
 *                              still-pending local ops on top
 *
 * Convergence model: the stored `space` is the optimistic view.
 * While local ops are unconfirmed, the record also carries
 * `baseSpace`, the last seq-confirmed state, and each pending op's
 * envelope lives in its `applied` row (seq: null) until its echo
 * arrives -- acking the outbox does not end pending. An echo is
 * applied to the base at its seq position (never skipped as a
 * duplicate), so field LWW follows seq order on the originator
 * exactly as on every other device. With nothing pending, base and
 * view coincide and only the view is stored.
 * Sync transport (lane H) only reads the outbox, acks pushed opIds,
 * and hands pulled ops to applyRemote. It never writes spaces itself.
 *
 * Depends on model.js + oplog.js (browser globals / Node require).
 * The IndexedDB factory is injectable so tests run headless.
 */
(function (root, factory) {
  var deps =
    typeof module === 'object' && module.exports
      ? { model: require('./model.js'), oplog: require('./oplog.js') }
      : { model: root.TrellisModel, oplog: root.TrellisOplog };
  var api = factory(deps.model, deps.oplog, root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisStorage = api;
})(typeof self !== 'undefined' ? self : this, function (Model, Oplog, root) {
  'use strict';

  var DB_NAME = 'trellis';
  var DB_VERSION = 1;
  var STORE_NAMES = ['spaces', 'outbox', 'applied', 'cursors', 'meta'];
  var KEY_PATHS = {
    spaces: 'id',
    outbox: 'opId',
    applied: 'opId',
    cursors: 'spaceId',
    meta: 'key',
  };
  // localStorage prefs are tiny by contract; anything bigger belongs
  // in IndexedDB. 4KiB leaves huge headroom under every quota.
  var PREF_MAX_BYTES = 4096;
  var PREF_PREFIX = 'trellis:pref:';

  function byteLength(text) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(text).length;
    }
    return unescape(encodeURIComponent(text)).length;
  }

  function spaceBytes(space) {
    return byteLength(JSON.stringify(space));
  }

  function requestToPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  function openDatabase(indexedDB, name) {
    return new Promise(function (resolve, reject) {
      var request = indexedDB.open(name, DB_VERSION);
      request.onupgradeneeded = function () {
        var db = request.result;
        STORE_NAMES.forEach(function (storeName) {
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: KEY_PATHS[storeName] });
          }
        });
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
      request.onblocked = function () {
        reject(new Error('IndexedDB open blocked by another connection'));
      };
    });
  }

  // openStore({ indexedDB?, dbName?, localStorage? }) -> Promise<store>
  function openStore(options) {
    options = options || {};
    var indexedDB =
      options.indexedDB ||
      (typeof root !== 'undefined' ? root.indexedDB : undefined) ||
      (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
    if (!indexedDB) {
      return Promise.reject(new Error('IndexedDB is not available'));
    }
    var prefs =
      options.localStorage ||
      (typeof root !== 'undefined' ? root.localStorage : undefined) ||
      null;

    return openDatabase(indexedDB, options.dbName || DB_NAME).then(function (db) {
      // Run `work(tx)` in one transaction over `storeNames`; resolves
      // with work's value only after the transaction commits, rejects
      // (and aborts) on any error so writes are all-or-nothing.
      function transact(storeNames, mode, work) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(storeNames, mode);
          var settled = false;
          var value;
          tx.oncomplete = function () {
            if (!settled) { settled = true; resolve(value); }
          };
          tx.onerror = function () {
            if (!settled) { settled = true; reject(tx.error); }
          };
          tx.onabort = function () {
            if (!settled) {
              settled = true;
              reject(tx.error || new Error('transaction aborted'));
            }
          };
          Promise.resolve()
            .then(function () { return work(tx); })
            .then(function (result) { value = result; })
            .catch(function (err) {
              if (!settled) {
                settled = true;
                try { tx.abort(); } catch (e) { /* already finished */ }
                reject(err);
              }
            });
        });
      }

      function get(tx, storeName, key) {
        return requestToPromise(tx.objectStore(storeName).get(key));
      }
      function getAll(tx, storeName) {
        return requestToPromise(tx.objectStore(storeName).getAll());
      }
      function put(tx, storeName, record) {
        return requestToPromise(tx.objectStore(storeName).put(record));
      }
      function del(tx, storeName, key) {
        return requestToPromise(tx.objectStore(storeName).delete(key));
      }

      // baseSpace is stored only while local ops are pending (see
      // header); omit it when base and view coincide.
      function spaceRecord(space, baseSpace) {
        var record = {
          id: space.id,
          space: space,
          bytes: spaceBytes(space),
          updatedAt: space.updatedAt,
        };
        if (baseSpace) record.baseSpace = baseSpace;
        return record;
      }

      var store = {
        dbName: options.dbName || DB_NAME,

        close: function () { db.close(); },

        /* ---------- spaces ---------- */
        putSpace: function (space) {
          var normalized = Model.normalizeSpace(space);
          var problems = Model.validateSpace(normalized);
          if (problems.length) {
            return Promise.reject(new Error('invalid space: ' + problems.join('; ')));
          }
          return transact(['spaces'], 'readwrite', function (tx) {
            return put(tx, 'spaces', spaceRecord(normalized)).then(function () {
              return normalized;
            });
          });
        },

        getSpace: function (spaceId) {
          return transact(['spaces'], 'readonly', function (tx) {
            return get(tx, 'spaces', spaceId);
          }).then(function (record) {
            return record ? Model.normalizeSpace(record.space) : null;
          });
        },

        // Summaries only; full spaces load via getSpace.
        listSpaces: function () {
          return transact(['spaces'], 'readonly', function (tx) {
            return getAll(tx, 'spaces');
          }).then(function (records) {
            return records
              .map(function (r) {
                return {
                  id: r.id,
                  name: r.space.name,
                  bytes: r.bytes,
                  noteCount: Object.keys(r.space.notes || {}).length,
                  updatedAt: r.updatedAt,
                };
              })
              .sort(function (a, b) { return b.updatedAt - a.updatedAt; });
          });
        },

        // Deletes the local copy plus its outbox/cursor/applied rows.
        // This is a local-device delete; server-side deletion is a
        // backend-lane operation, never implied by this call.
        deleteSpace: function (spaceId) {
          return transact(STORE_NAMES.slice(0, 4), 'readwrite', function (tx) {
            return Promise.all([
              getAll(tx, 'outbox'),
              getAll(tx, 'applied'),
            ]).then(function (rows) {
              var deletions = [del(tx, 'spaces', spaceId), del(tx, 'cursors', spaceId)];
              rows[0].forEach(function (op) {
                if (op.spaceId === spaceId) deletions.push(del(tx, 'outbox', op.opId));
              });
              rows[1].forEach(function (row) {
                if (row.spaceId === spaceId) deletions.push(del(tx, 'applied', row.opId));
              });
              return Promise.all(deletions);
            });
          });
        },

        /* ---------- outbox (lane H reads/acks) ---------- */
        enqueueOp: function (op) {
          var problems = Oplog.validateOp(op);
          if (problems.length) {
            return Promise.reject(new Error('invalid op: ' + problems.join('; ')));
          }
          var record = Model.clone(op);
          record.queuedAt = Date.now();
          return transact(['outbox'], 'readwrite', function (tx) {
            return put(tx, 'outbox', record);
          }).then(function () { return record; });
        },

        // Oldest first (HLC order), optionally one space, capped for
        // the push batch limit (board #617: 50 ops / 256KB per call;
        // byte capping is the transport's job, count capping is here).
        listOutbox: function (spaceId, limit) {
          return transact(['outbox'], 'readonly', function (tx) {
            return getAll(tx, 'outbox');
          }).then(function (ops) {
            var filtered = ops
              .filter(function (op) { return !spaceId || op.spaceId === spaceId; })
              .sort(Oplog.compareOps);
            return typeof limit === 'number' ? filtered.slice(0, limit) : filtered;
          });
        },

        ackOps: function (opIds) {
          return transact(['outbox'], 'readwrite', function (tx) {
            return Promise.all(opIds.map(function (opId) {
              return del(tx, 'outbox', opId);
            }));
          });
        },

        /* ---------- cursor ---------- */
        getCursor: function (spaceId) {
          return transact(['cursors'], 'readonly', function (tx) {
            return get(tx, 'cursors', spaceId);
          }).then(function (record) {
            return record ? record.seq : 0;
          });
        },

        // Monotonic: a cursor never moves backwards unless forced
        // (snapshot restore is the one legitimate rewind).
        setCursor: function (spaceId, seq, force) {
          return transact(['cursors'], 'readwrite', function (tx) {
            return get(tx, 'cursors', spaceId).then(function (record) {
              var current = record ? record.seq : 0;
              var next = force ? seq : Math.max(current, seq);
              return put(tx, 'cursors', {
                spaceId: spaceId,
                seq: next,
                updatedAt: Date.now(),
              }).then(function () { return next; });
            });
          });
        },

        /* ---------- applied-op dedupe ---------- */
        hasApplied: function (opId) {
          return transact(['applied'], 'readonly', function (tx) {
            return get(tx, 'applied', opId);
          }).then(function (record) { return !!record; });
        },

        /* ---------- atomic edit paths ---------- */
        // Local edit: apply optimistically to the stored view,
        // enqueue for push and mark pending, all in one transaction.
        // The space must already exist (putSpace first). A locally
        // rejected op is neither queued nor marked: the originator
        // rejected it against optimistic state, not its eventual seq
        // position, so queueing it could make other devices apply an
        // edit the originator then skips. The rejection is surfaced
        // to the caller instead. Returns { applied, reason, space }.
        localEdit: function (op) {
          var problems = Oplog.validateOp(op);
          if (problems.length) {
            return Promise.reject(new Error('invalid op: ' + problems.join('; ')));
          }
          return transact(['spaces', 'outbox', 'applied'], 'readwrite', function (tx) {
            return Promise.all([
              get(tx, 'spaces', op.spaceId),
              get(tx, 'applied', op.opId),
            ]).then(function (rows) {
              var record = rows[0];
              if (!record) throw new Error('no such space: ' + op.spaceId);
              var view = Model.normalizeSpace(record.space);
              if (rows[1]) {
                return { applied: false, reason: 'duplicate', space: view };
              }
              var result = Oplog.applyOp(view, op);
              if (!result.applied) {
                return { applied: false, reason: result.reason, space: view };
              }
              // Confirmed base: the stored one, or the pre-edit view
              // when this is the first pending op.
              var base = record.baseSpace
                ? Model.normalizeSpace(record.baseSpace)
                : Model.normalizeSpace(record.space);
              var envelope = Model.clone(op);
              delete envelope.seq; // seq is server-assigned only
              var queued = Model.clone(envelope);
              queued.queuedAt = Date.now();
              return Promise.all([
                put(tx, 'spaces', spaceRecord(view, base)),
                put(tx, 'outbox', queued),
                put(tx, 'applied', {
                  opId: op.opId,
                  spaceId: op.spaceId,
                  seq: null, // pending until the echo confirms it
                  appliedAt: Date.now(),
                  op: envelope, // kept for rebase past outbox ack
                }),
              ]).then(function () {
                return { applied: true, reason: result.reason, space: view };
              });
            });
          });
        },

        // Remote pull: apply ops to the confirmed base in contiguous
        // seq order starting at cursor+1, then rebase still-pending
        // local ops (HLC order) onto the result for the view. One
        // transaction: base/view, applied marks and cursor move
        // together or not at all. Ops must carry seq (server-assigned,
        // starting at 1).
        //
        // Cursor/applied discipline: only an op for this space that
        // occupies the next seq position advances the cursor, whether
        // it applied or was deterministically rejected there (cycle,
        // tombstoned, missing-note, duplicate opId). Wrong-space and
        // seq-less ops are reported, never marked, never advance, and
        // do not block. An invalid op (e.g. newer version) at the
        // next seq blocks: it is not marked and the cursor stops
        // before it, so an upgraded client re-pulls it; later ops in
        // the batch are 'deferred'. A seq jump is a 'gap' (returned
        // as { expectedSeq, receivedSeq }): nothing at or past the
        // gap is applied or marked, and the caller re-pulls from the
        // cursor. Own echoes are pending ops confirmed at their seq
        // position, not duplicates. Returns
        // { results, cursor, space, gap }.
        applyRemote: function (spaceId, ops) {
          var sorted = ops.slice().sort(function (a, b) {
            var sa = a && typeof a.seq === 'number' ? a.seq : Infinity;
            var sb = b && typeof b.seq === 'number' ? b.seq : Infinity;
            return sa - sb;
          });
          return transact(
            ['spaces', 'applied', 'cursors'], 'readwrite', function (tx) {
              return Promise.all([
                get(tx, 'spaces', spaceId),
                get(tx, 'cursors', spaceId),
                getAll(tx, 'applied'),
              ]).then(function (rows) {
                var record = rows[0];
                if (!record) throw new Error('no such space: ' + spaceId);
                var cursor = rows[1] ? rows[1].seq : 0;
                var appliedById = new Map();
                var pending = new Map(); // opId -> envelope, this space
                rows[2].forEach(function (row) {
                  appliedById.set(row.opId, row);
                  if (row.spaceId === spaceId && row.seq === null && row.op) {
                    pending.set(row.opId, row.op);
                  }
                });
                // No stored base means nothing was pending when the
                // record was written, so view and base coincide.
                var base = Model.normalizeSpace(record.baseSpace || record.space);
                var results = [];
                var writes = [];
                var batchSeen = new Set();
                var gap = null;
                var stopped = false;

                function markConfirmed(op) {
                  var row = {
                    opId: op.opId,
                    spaceId: spaceId,
                    seq: op.seq,
                    appliedAt: Date.now(),
                  };
                  appliedById.set(op.opId, row);
                  pending.delete(op.opId);
                  writes.push(put(tx, 'applied', row));
                }

                sorted.forEach(function (op) {
                  var opId = op && typeof op.opId === 'string' ? op.opId : null;
                  if (stopped) {
                    results.push({ opId: opId, applied: false, reason: 'deferred' });
                    return;
                  }
                  if (op && typeof op.spaceId === 'string' && op.spaceId !== spaceId) {
                    results.push({ opId: opId, applied: false, reason: 'wrong-space' });
                    return;
                  }
                  var seqValid = !!op && Number.isInteger(op.seq) && op.seq >= 1;
                  if (!seqValid) {
                    results.push({
                      opId: opId, applied: false, reason: 'invalid',
                      problems: Oplog.validateOp(op).concat(
                        op && op.seq === undefined ? ['op.seq missing'] : []),
                    });
                    return;
                  }
                  if (op.seq <= cursor) {
                    // Already reflected in the base (redelivery or a
                    // snapshot cursor). Never re-apply out of order.
                    var problems = Oplog.validateOp(op);
                    if (problems.length) {
                      results.push({
                        opId: opId, applied: false, reason: 'invalid',
                        problems: problems,
                      });
                      return;
                    }
                    if (!appliedById.has(op.opId) ||
                        appliedById.get(op.opId).seq === null) {
                      markConfirmed(op);
                    }
                    batchSeen.add(op.opId);
                    results.push({ opId: opId, applied: false, reason: 'duplicate' });
                    return;
                  }
                  if (op.seq > cursor + 1) {
                    gap = { expectedSeq: cursor + 1, receivedSeq: op.seq };
                    results.push({ opId: opId, applied: false, reason: 'gap' });
                    stopped = true;
                    return;
                  }
                  // op.seq === cursor + 1: this op occupies the next
                  // position in the log.
                  var invalid = Oplog.validateOp(op);
                  if (invalid.length) {
                    results.push({
                      opId: opId, applied: false, reason: 'invalid',
                      problems: invalid,
                    });
                    stopped = true; // cursor stops before it
                    return;
                  }
                  var existing = appliedById.get(op.opId);
                  if (batchSeen.has(op.opId) ||
                      (existing && existing.seq !== null)) {
                    // Same opId already confirmed (in this batch or
                    // earlier): the log entry is a no-op, but it does
                    // occupy its seq position.
                    results.push({ opId: opId, applied: false, reason: 'duplicate' });
                  } else {
                    // Fresh op, or own pending echo confirmed here.
                    var result = Oplog.applyOp(base, op);
                    result.opId = op.opId;
                    results.push(result);
                    markConfirmed(op);
                  }
                  batchSeen.add(op.opId);
                  cursor = op.seq;
                });

                // Rebase: view = confirmed base + pending local ops.
                var view = Model.normalizeSpace(base);
                Array.from(pending.values())
                  .sort(Oplog.compareOps)
                  .forEach(function (op) { Oplog.applyOp(view, op); });
                writes.push(put(tx, 'spaces',
                  spaceRecord(view, pending.size ? base : null)));
                writes.push(put(tx, 'cursors', {
                  spaceId: spaceId,
                  seq: cursor,
                  updatedAt: Date.now(),
                }));
                return Promise.all(writes).then(function () {
                  return {
                    results: results, cursor: cursor, space: view, gap: gap,
                  };
                });
              });
            });
        },

        /* ---------- meta + tiny prefs ---------- */
        getMeta: function (key) {
          return transact(['meta'], 'readonly', function (tx) {
            return get(tx, 'meta', key);
          }).then(function (record) {
            return record ? record.value : null;
          });
        },

        setMeta: function (key, value) {
          return transact(['meta'], 'readwrite', function (tx) {
            return put(tx, 'meta', { key: key, value: value });
          });
        },

        // Stable per-device id, minted once and kept in meta. One
        // readwrite transaction (get, put-if-absent) so concurrent
        // callers -- including other tabs, whose transactions
        // IndexedDB serializes -- all observe the same id.
        deviceId: function () {
          return transact(['meta'], 'readwrite', function (tx) {
            return get(tx, 'meta', 'deviceId').then(function (record) {
              if (record && record.value) return record.value;
              var id = Model.newId('device');
              return put(tx, 'meta', { key: 'deviceId', value: id })
                .then(function () { return id; });
            });
          });
        },

        // Tiny prefs only. Values over PREF_MAX_BYTES are refused so
        // space data can never creep back into localStorage.
        getPref: function (key) {
          if (!prefs) return null;
          try {
            var raw = prefs.getItem(PREF_PREFIX + key);
            return raw === null ? null : JSON.parse(raw);
          } catch (e) {
            return null;
          }
        },

        setPref: function (key, value) {
          if (!prefs) return false;
          var raw = JSON.stringify(value);
          if (byteLength(raw) > PREF_MAX_BYTES) return false;
          try {
            prefs.setItem(PREF_PREFIX + key, raw);
            return true;
          } catch (e) {
            return false;
          }
        },

        // Best-effort quota readout for a storage meter; null when
        // the platform does not expose it.
        estimate: function () {
          var nav = typeof root !== 'undefined' ? root.navigator : undefined;
          if (nav && nav.storage && nav.storage.estimate) {
            return nav.storage.estimate();
          }
          return Promise.resolve(null);
        },
      };

      return store;
    });
  }

  return {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    STORE_NAMES: STORE_NAMES.slice(),
    PREF_MAX_BYTES: PREF_MAX_BYTES,
    openStore: openStore,
    spaceBytes: spaceBytes,
  };
});
