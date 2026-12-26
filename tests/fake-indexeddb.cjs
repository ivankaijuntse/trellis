'use strict';
/*
 * Minimal in-memory IndexedDB stand-in for headless tests.
 *
 * Implements exactly the surface public/js/storage.js uses: open with
 * upgrade, transactions over named stores, put/get/getAll/delete by
 * keyPath, commit/abort callbacks. Values are structured-cloned on
 * write and read, like real IndexedDB, and databases persist across
 * open() calls on the same factory so tests can simulate a reload.
 * It does NOT enforce real quota or durability; the >5MiB test proves
 * the storage logic round-trips a large space, and the browser quota
 * behaviour still needs an owner playtest (see NOTES.md). Aborting a
 * transaction rolls its writes back and requests after commit/abort
 * fail, and transactions run one at a time in creation order like
 * real IndexedDB serializes overlapping scopes, so atomicity and
 * read-modify-write tests mean something headlessly.
 */

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function makeRequest(run, tx) {
  const request = { result: undefined, error: null, onsuccess: null, onerror: null };
  const exec = () => {
    try {
      if (tx && tx.finished) throw new Error('transaction is inactive');
      request.result = run();
      if (request.onsuccess) request.onsuccess();
    } catch (err) {
      request.error = err;
      if (request.onerror) request.onerror();
    }
  };
  // Requests run in issue order once their transaction activates.
  if (tx) tx._schedule(exec);
  else queueMicrotask(exec);
  return request;
}

class FakeObjectStore {
  constructor(db, name, tx) {
    this.db = db;
    this.name = name;
    this.tx = tx || null;
  }
  get recordMap() {
    return this.db.stores.get(this.name).records;
  }
  get keyPath() {
    return this.db.stores.get(this.name).keyPath;
  }
  put(record) {
    const snapshot = clone(record);
    return makeRequest(() => {
      const key = snapshot[this.keyPath];
      if (key === undefined) throw new Error('missing keyPath value');
      this.recordMap.set(key, snapshot);
      return key;
    }, this.tx);
  }
  get(key) {
    return makeRequest(() => clone(this.recordMap.get(key)), this.tx);
  }
  getAll() {
    return makeRequest(
      () => Array.from(this.recordMap.values()).map(clone), this.tx);
  }
  delete(key) {
    return makeRequest(() => {
      this.recordMap.delete(key);
      return undefined;
    }, this.tx);
  }
}

class FakeTransaction {
  constructor(db, storeNames) {
    this.db = db;
    this.storeNames = storeNames;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.error = null;
    this.aborted = false;
    this.finished = false;
    this.snapshot = new Map();
    this._chain = Promise.resolve();
    this._activated = new Promise((resolve) => { this._resolveActivated = resolve; });
    this._done = new Promise((resolve) => { this._resolveDone = resolve; });
    db._enqueueTransaction(this);
  }
  _activate() {
    this._resolveActivated();
    if (this.finished) { this._resolveDone(); return; }
    // Snapshot for abort rollback (writes apply immediately, unlike
    // real IndexedDB, but an abort restores this state).
    for (const name of this.storeNames) {
      const store = this.db.stores.get(name);
      if (store) {
        this.snapshot.set(name, new Map(
          Array.from(store.records, ([k, v]) => [k, clone(v)])));
      }
    }
    // Commit on a macrotask: storage.js chains request promises with
    // microtasks, so by the time this fires all work has settled.
    setTimeout(() => {
      if (!this.finished) {
        this.finished = true;
        if (this.oncomplete) this.oncomplete();
        this._resolveDone();
      }
    }, 0);
  }
  _schedule(exec) {
    this._chain = this._chain.then(() => this._activated).then(exec);
  }
  objectStore(name) {
    if (!this.storeNames.includes(name)) {
      throw new Error('store not in transaction: ' + name);
    }
    return new FakeObjectStore(this.db, name, this);
  }
  abort() {
    if (this.finished) return;
    this.aborted = true;
    this.finished = true;
    for (const [name, records] of this.snapshot) {
      const store = this.db.stores.get(name);
      if (store) store.records = records;
    }
    if (this.onabort) this.onabort();
    this._resolveActivated();
    this._resolveDone();
  }
}

class FakeDatabase {
  constructor(name) {
    this.name = name;
    this.stores = new Map();
    this.objectStoreNames = {
      contains: (storeName) => this.stores.has(storeName),
    };
  }
  createObjectStore(name, options) {
    this.stores.set(name, { keyPath: options.keyPath, records: new Map() });
    return new FakeObjectStore(this, name);
  }
  transaction(storeNames) {
    return new FakeTransaction(this, [].concat(storeNames));
  }
  // One active transaction at a time, in creation order (real
  // IndexedDB only serializes overlapping scopes; serializing all
  // is stricter and keeps read-modify-write races reproducible).
  _enqueueTransaction(tx) {
    const previous = this._txTail || Promise.resolve();
    this._txTail = previous.then(() => {
      tx._activate();
      return tx._done;
    });
  }
  close() {}
}

function createFakeIndexedDB() {
  const databases = new Map();
  return {
    open(name) {
      const request = {
        result: undefined,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        let db = databases.get(name);
        const isNew = !db;
        if (isNew) {
          db = new FakeDatabase(name);
          databases.set(name, db);
        }
        request.result = db;
        if (isNew && request.onupgradeneeded) request.onupgradeneeded();
        if (request.onsuccess) request.onsuccess();
      });
      return request;
    },
    _databases: databases,
  };
}

function createFakeLocalStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _map: map,
  };
}

module.exports = { createFakeIndexedDB, createFakeLocalStorage };
