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
 *   localEdit(spaceId, op)     apply + enqueue outbox + mark applied
 *   applyRemote(spaceId, ops)  skip applied, apply in seq order,
 *                              mark applied, advance cursor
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

      function spaceRecord(space) {
        return {
          id: space.id,
          space: space,
          bytes: spaceBytes(space),
          updatedAt: space.updatedAt,
        };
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
        // Local edit: apply to the stored space, enqueue for push and
        // mark applied, all in one transaction. The space must
        // already exist (putSpace first). Returns the apply result
        // plus the updated space.
        localEdit: function (op) {
          var problems = Oplog.validateOp(op);
          if (problems.length) {
            return Promise.reject(new Error('invalid op: ' + problems.join('; ')));
          }
          return transact(['spaces', 'outbox', 'applied'], 'readwrite', function (tx) {
            return get(tx, 'spaces', op.spaceId).then(function (record) {
              if (!record) throw new Error('no such space: ' + op.spaceId);
              var space = Model.normalizeSpace(record.space);
              var result = Oplog.applyOp(space, op);
              var queued = Model.clone(op);
              queued.queuedAt = Date.now();
              return Promise.all([
                put(tx, 'spaces', spaceRecord(space)),
                put(tx, 'outbox', queued),
                put(tx, 'applied', {
                  opId: op.opId,
                  spaceId: op.spaceId,
                  seq: typeof op.seq === 'number' ? op.seq : null,
                  appliedAt: Date.now(),
                }),
              ]).then(function () {
                return { applied: result.applied, reason: result.reason, space: space };
              });
            });
          });
        },

        // Remote pull: apply ops in seq order, skipping any already
        // applied (including this device's own echoed ops), then
        // advance the cursor to the highest seq seen. One
        // transaction: space, applied marks and cursor move together
        // or not at all. Ops must carry seq (server-assigned).
        applyRemote: function (spaceId, ops) {
          var sorted = ops.slice().sort(function (a, b) {
            return (a.seq || 0) - (b.seq || 0);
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
                var appliedIds = {};
                rows[2].forEach(function (row) { appliedIds[row.opId] = true; });
                var space = Model.normalizeSpace(record.space);
                var results = [];
                var writes = [];
                sorted.forEach(function (op) {
                  if (typeof op.seq === 'number') {
                    cursor = Math.max(cursor, op.seq);
                  }
                  if (appliedIds[op.opId]) {
                    results.push({ opId: op.opId, applied: false, reason: 'duplicate' });
                    return;
                  }
                  var result = Oplog.applyOp(space, op);
                  result.opId = op.opId;
                  results.push(result);
                  // Mark even rejected ops applied: rejection is
                  // deterministic, replaying would reject again.
                  writes.push(put(tx, 'applied', {
                    opId: op.opId,
                    spaceId: spaceId,
                    seq: typeof op.seq === 'number' ? op.seq : null,
                    appliedAt: Date.now(),
                  }));
                });
                writes.push(put(tx, 'spaces', spaceRecord(space)));
                writes.push(put(tx, 'cursors', {
                  spaceId: spaceId,
                  seq: cursor,
                  updatedAt: Date.now(),
                }));
                return Promise.all(writes).then(function () {
                  return { results: results, cursor: cursor, space: space };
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

        // Stable per-device id, minted once and kept in meta.
        deviceId: function () {
          var self = this;
          return self.getMeta('deviceId').then(function (existing) {
            if (existing) return existing;
            var id = Model.newId('device');
            return self.setMeta('deviceId', id).then(function () { return id; });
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
