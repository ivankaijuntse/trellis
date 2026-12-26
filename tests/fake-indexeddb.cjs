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
 * behaviour still needs an owner playtest (see NOTES.md).
 */

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function makeRequest(run) {
  const request = { result: undefined, error: null, onsuccess: null, onerror: null };
  queueMicrotask(() => {
    try {
      request.result = run();
      if (request.onsuccess) request.onsuccess();
    } catch (err) {
      request.error = err;
      if (request.onerror) request.onerror();
    }
  });
  return request;
}

class FakeObjectStore {
  constructor(db, name) {
    this.db = db;
    this.name = name;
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
    });
  }
  get(key) {
    return makeRequest(() => clone(this.recordMap.get(key)));
  }
  getAll() {
    return makeRequest(() => Array.from(this.recordMap.values()).map(clone));
  }
  delete(key) {
    return makeRequest(() => {
      this.recordMap.delete(key);
      return undefined;
    });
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
    // Commit on a macrotask: storage.js chains request promises with
    // microtasks, so by the time this fires all work has settled.
    setTimeout(() => {
      if (!this.aborted && this.oncomplete) this.oncomplete();
    }, 0);
  }
  objectStore(name) {
    if (!this.storeNames.includes(name)) {
      throw new Error('store not in transaction: ' + name);
    }
    return new FakeObjectStore(this.db, name);
  }
  abort() {
    this.aborted = true;
    if (this.onabort) this.onabort();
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
