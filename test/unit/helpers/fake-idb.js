/* fake-idb.js — a small IndexedDB stand-in that keeps the two promises db.js relies on.
 *
 * The other storage tests each carry a tiny fake of their own in which a transaction is one
 * request: every put() completes its transaction by itself. That is enough for them, and it is
 * exactly what cannot be used to test device sync's part of db.js, whose whole point is that
 * several things are written TOGETHER (the database and its save counter; the database and the
 * sync state that describes it). So this one models what the real thing promises:
 *
 *   1. A transaction is all or nothing. Its puts and deletes are applied together when it
 *      completes, `oncomplete` fires once, and a transaction that fails applies none of them.
 *   2. A stored value is a copy. What is read back is never the object that was written.
 *
 * It keeps whole records ({ k, v, rev }), because the save counter is a field of the database's
 * own record, and it survives a "reload": load the app again over the same fake and the new
 * instance reads what the old one stored, as a reopened tab does.
 *
 * For a test:
 *   records            Map key -> record, the committed state
 *   commits            every committed write transaction: [{ type: 'put'|'delete', key, record }]
 *   reads              the key of every record whose VALUE was handed out (get, or a cursor step)
 *   failOnce(pred)     the next write transaction for which pred(writes) is true aborts
 *   holdOnce(pred, p)  the next such transaction does not complete until the promise p resolves
 *   failReadOnce(key)  the next get() of that key fails
 *   value(key)         the stored value (record.v), or undefined
 */
'use strict';

function copy(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : value;
}

function makeFakeIndexedDB() {
  const records = new Map();
  const commits = [];
  const reads = [];
  let failers = [];
  let holders = [];
  let readFailures = [];
  let queue = Promise.resolve();

  function transaction(_name, mode) {
    const tx = { error: null };
    const writes = [];
    let scheduled = false;
    let done = false;

    function settle() {
      if (done) return;
      done = true;
      if (!writes.length) { if (tx.oncomplete) tx.oncomplete(); return; }
      // Write transactions finish in the order they were started, as the real thing guarantees:
      // one that is held (a slow or stuck store) holds every later one behind it.
      queue = queue.then(() => {
        const failAt = failers.findIndex((pred) => pred(writes));
        if (failAt !== -1) {
          failers.splice(failAt, 1);
          tx.error = new Error('simulated storage failure');
          if (tx.onerror) tx.onerror();
          if (tx.onabort) tx.onabort();
          return undefined;
        }
        const apply = () => {
          for (const w of writes) {
            if (w.type === 'put') records.set(w.key, w.record);
            else records.delete(w.key);
          }
          commits.push(writes.map((w) => ({ type: w.type, key: w.key, record: w.record })));
          if (tx.oncomplete) tx.oncomplete();
        };
        const holdAt = holders.findIndex((h) => h.pred(writes));
        if (holdAt === -1) return apply();
        const [h] = holders.splice(holdAt, 1);
        return h.promise.then(apply);
      }).catch((e) => { console.error('fake-idb: a transaction handler threw', e); });
    }
    // A transaction completes once the code that opened it has stopped adding requests to it.
    function schedule() {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(settle);
    }
    function request(run) {
      const req = {};
      queueMicrotask(() => {
        try {
          req.result = run();
          if (req.onsuccess) req.onsuccess({ target: req });
        } catch (e) {
          req.error = e;
          if (req.onerror) req.onerror({ target: req });
        }
      });
      return req;
    }

    const store = {
      get(key) {
        return request(() => {
          const at = readFailures.indexOf(key);
          if (at !== -1) { readFailures.splice(at, 1); throw new Error('simulated read failure'); }
          reads.push(key);
          return records.has(key) ? copy(records.get(key)) : undefined;
        });
      },
      getAllKeys() {
        return request(() => [...records.keys()]);
      },
      put(record) {
        if (mode !== 'readwrite') throw new Error('put() in a read-only transaction');
        writes.push({ type: 'put', key: record.k, record: copy(record) }); // copy() throws, as put() does, for a value that cannot be stored
        schedule();
        return {};
      },
      delete(key) {
        if (mode !== 'readwrite') throw new Error('delete() in a read-only transaction');
        writes.push({ type: 'delete', key });
        schedule();
        return {};
      },
      openCursor() {
        const req = {};
        queueMicrotask(() => {
          const keys = [...records.keys()];
          let i = 0;
          (function step() {
            if (i >= keys.length) { req.result = null; if (req.onsuccess) req.onsuccess({ target: req }); return; }
            const key = keys[i++];
            reads.push(key);
            req.result = { key, value: copy(records.get(key)), continue: step };
            if (req.onsuccess) req.onsuccess({ target: req });
          })();
        });
        return req;
      },
    };
    tx.objectStore = () => store;
    tx.abort = () => {
      if (done) throw new Error('the transaction has already finished');
      done = true;
      queueMicrotask(() => { if (tx.onabort) tx.onabort(); });
    };
    return tx;
  }

  const handle = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => {},
    transaction,
  };

  return {
    records,
    commits,
    reads,
    value: (key) => (records.has(key) ? records.get(key).v : undefined),
    failOnce(pred) { failers.push(pred); },
    holdOnce(pred, promise) { holders.push({ pred, promise }); },
    failReadOnce(key) { readFailures.push(key); },
    clearHooks() { failers = []; holders = []; readFailures = []; },
    // What db.js sees as `indexedDB`.
    api: {
      open() {
        const req = {};
        queueMicrotask(() => {
          req.result = handle;
          if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
          if (req.onsuccess) req.onsuccess({ target: req });
        });
        return req;
      },
    },
  };
}

// Handy predicates for failOnce / holdOnce.
const writesKey = (key) => (writes) => writes.some((w) => w.key === key);
const writesPrefix = (prefix) => (writes) => writes.some((w) => String(w.key).startsWith(prefix));

module.exports = { makeFakeIndexedDB, writesKey, writesPrefix };
