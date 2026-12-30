// db.js — everything that reads or writes the phone's database (IndexedDB).
//
// The database has six "stores" (think: tables):
//   clients      one record per client
//   workouts     one record per logged SESSION (shown as "Session" in the app; the store
//                keeps its old name so existing data needs no conversion), tagged with clientId
//   plans        one record per saved WORKOUT plan (shown as "Workout": Push, Pull, Legs...),
//                tagged with clientId: { id, clientId, name, exercises: [names], order }
//   bodyweights  one record per weigh-in, tagged with clientId
//   meta         small settings: preferred unit, last backup date, drafts...
//   snapshots    automatic copies: the last 10 changes, plus the one saved before a restore

// Version history:
//   1  clients, workouts, bodyweights, meta, snapshots
//   2  adds "plans". Upgrading only ADDS the new store; existing stores and records are untouched.
const DB_VERSION = 2;
let dbName = 'client-log';
let dbPromise = null;

// Tests use a separate database so they never touch real data.
export function useDatabase(name) {
  closeDB();
  dbName = name;
}

export function closeDB() {
  if (dbPromise) dbPromise.then((d) => d.close()).catch(() => {});
  dbPromise = null;
}

export function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = req.result;
        if (e.oldVersion < 1) {
          d.createObjectStore('clients', { keyPath: 'id' });
          d.createObjectStore('workouts', { keyPath: 'id' }).createIndex('clientId', 'clientId');
          d.createObjectStore('bodyweights', { keyPath: 'id' }).createIndex('clientId', 'clientId');
          d.createObjectStore('meta', { keyPath: 'key' });
          d.createObjectStore('snapshots', { keyPath: 'id' });
        }
        if (e.oldVersion < 2) {
          d.createObjectStore('plans', { keyPath: 'id' }).createIndex('clientId', 'clientId');
        }
      };
      req.onsuccess = () => {
        const d = req.result;
        // If a newer version of the app opens in another tab, let it upgrade.
        d.onversionchange = () => { d.close(); dbPromise = null; };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('The database is busy. Close other tabs of this app and try again.'));
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

// Resolves when a transaction has been fully written to disk; rejects if it failed.
function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('The change was cancelled.'));
  });
}

function result(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Called after every saved change to clients, sessions, body weights or workouts (cloud backup uses it,
// so no kind of change can be forgotten). Settings, drafts and snapshots don't count.
const DATA_STORES = ['clients', 'workouts', 'bodyweights', 'plans'];
let dataListener = null;
export function onDataChange(fn) { dataListener = fn; }
function changed(store) { if (dataListener && DATA_STORES.includes(store)) dataListener(); }

export async function getAll(store) {
  const d = await openDB();
  return result(d.transaction(store).objectStore(store).getAll());
}

export async function get(store, id) {
  const d = await openDB();
  return result(d.transaction(store).objectStore(store).get(id));
}

export async function count(store) {
  const d = await openDB();
  return result(d.transaction(store).objectStore(store).count());
}

// All records in a store that belong to one client.
export async function getByClient(store, clientId) {
  const d = await openDB();
  return result(d.transaction(store).objectStore(store).index('clientId').getAll(clientId));
}

export async function put(store, value) {
  const d = await openDB();
  const tx = d.transaction(store, 'readwrite');
  const done = finished(tx);
  tx.objectStore(store).put(value);
  await done;
  changed(store);
  return value;
}

// Saves several records in one transaction (all or nothing), e.g. when reordering.
export async function putMany(store, values) {
  const d = await openDB();
  const tx = d.transaction(store, 'readwrite');
  const done = finished(tx);
  const s = tx.objectStore(store);
  for (const v of values) s.put(v);
  await done;
  changed(store);
}

// Saves records in several stores in one transaction (all or nothing): { workouts: [...], plans: [...] }.
export async function putAcross(changes) {
  const stores = Object.keys(changes).filter((s) => changes[s].length);
  if (!stores.length) return;
  const d = await openDB();
  const tx = d.transaction(stores, 'readwrite');
  const done = finished(tx);
  for (const s of stores) for (const v of changes[s]) tx.objectStore(s).put(v);
  await done;
  changed(stores.find((s) => DATA_STORES.includes(s)));
}

// Saves one record plus some meta records (e.g. a draft) in one transaction.
export async function putWithMeta(store, value, metaRecords) {
  const d = await openDB();
  const tx = d.transaction([store, 'meta'], 'readwrite');
  const done = finished(tx);
  tx.objectStore(store).put(value);
  for (const m of metaRecords) tx.objectStore('meta').put(m);
  await done;
  changed(store);
}

export async function del(store, id) {
  const d = await openDB();
  const tx = d.transaction(store, 'readwrite');
  const done = finished(tx);
  tx.objectStore(store).delete(id);
  await done;
  changed(store);
}

export async function getMeta(key, fallback = null) {
  const rec = await get('meta', key);
  return rec ? rec.value : fallback;
}

export function setMeta(key, value) {
  return put('meta', { key, value });
}

export function delMeta(key) {
  return del('meta', key);
}

// Deletes a client and every session, weigh-in, workout plan and draft that belongs to them,
// in one transaction: either all of it is deleted or none of it is.
// Also removes the client (records and name) from every snapshot, so "delete permanently"
// really is permanent.
export async function deleteClientCascade(clientId) {
  const d = await openDB();
  const tx = d.transaction(['clients', 'workouts', 'bodyweights', 'plans', 'meta', 'snapshots'], 'readwrite');
  const done = finished(tx);
  const clientsStore = tx.objectStore('clients');
  const nameReq = clientsStore.get(clientId);
  let deletedName = null;
  nameReq.onsuccess = () => { deletedName = nameReq.result?.name || null; };
  clientsStore.delete(clientId);
  for (const s of ['workouts', 'bodyweights', 'plans']) {
    const store = tx.objectStore(s);
    const req = store.index('clientId').openKeyCursor(IDBKeyRange.only(clientId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
  }
  tx.objectStore('meta').delete(IDBKeyRange.bound(`draft:${clientId}:`, `draft:${clientId}:￿`));
  // Remove the client from every saved copy (automatic snapshots and the undo copy),
  // including their name in a snapshot's label. (Requests in one transaction run in order,
  // so the name has been read before this cursor starts.)
  const cursorReq = tx.objectStore('snapshots').openCursor();
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (!cursor) return;
    const snap = cursor.value;
    if (snap.clientId === clientId || (deletedName && typeof snap.reason === 'string' && snap.reason.includes(deletedName))) {
      snap.reason = 'Change for a deleted client';
      snap.clientId = null;
    }
    const data = snap.backup.data;
    data.clients = data.clients.filter((c) => c.id !== clientId);
    data.workouts = data.workouts.filter((w) => w.clientId !== clientId);
    data.bodyweights = data.bodyweights.filter((b) => b.clientId !== clientId);
    if (Array.isArray(data.plans)) data.plans = data.plans.filter((p) => p.clientId !== clientId);
    cursor.update(snap);
    cursor.continue();
  };
  await done;
  changed('clients');
}

// Saves an automatic snapshot so that at most `keep` are kept. The oldest ones are
// deleted FIRST, to make room. If the phone's storage is still full, the older half of
// the remaining snapshots is deleted on its own and the save is tried once more.
export async function addAutoSnapshot(snap, keep) {
  try {
    await putSnapshotKeeping(snap, keep - 1);
  } catch (err) {
    if (err?.name !== 'QuotaExceededError') throw err;
    await putSnapshotKeeping(null, Math.floor((keep - 1) / 2)); // free space only
    await putSnapshotKeeping(snap, keep - 1);
  }
}

function putSnapshotKeeping(snap, keepOld) {
  return openDB().then((d) => {
    const tx = d.transaction('snapshots', 'readwrite');
    const done = finished(tx);
    const store = tx.objectStore('snapshots');
    let simulatedFull = false;
    const req = store.getAll();
    req.onsuccess = () => {
      const autos = req.result.filter((s) => s.kind === 'auto').sort((a, b) => b.createdAt - a.createdAt);
      for (const old of autos.slice(keepOld)) store.delete(old.id);
      if (!snap) return;
      if (testHooks.quotaFullOnce) {
        testHooks.quotaFullOnce = false;
        simulatedFull = true;
        tx.abort(); // like a "storage full" failure: nothing in this step is saved
        return;
      }
      store.put(snap);
    };
    return done.catch((err) => {
      throw simulatedFull ? new DOMException('Storage full (test only)', 'QuotaExceededError') : err;
    });
  });
}

// Only used by the automated tests, to prove that a failure part-way through
// a restore leaves everything exactly as it was. Never switched on in the app.
export const testHooks = { failNextReplace: false, quotaFullOnce: false };

// Replaces ALL clients, sessions, body weights and workout plans in a single transaction.
// If anything goes wrong part-way, the database rolls back and keeps the old data.
// Everything that belongs to the same restore is done in this one transaction too:
//   unit            the kg/lb setting from the backup (if any)
//   snapshot        the new "before import" copy, for Undo last import
//   deleteSnapshot  removes the undo copy (after a successful undo)
// Unsaved workout drafts are cleared too, since they may not match the new data.
export async function replaceAll(data, { unit = null, restDefault = null, snapshot = null, deleteSnapshot = null } = {}) {
  const d = await openDB();
  const tx = d.transaction(['clients', 'workouts', 'bodyweights', 'plans', 'meta', 'snapshots'], 'readwrite');
  const done = finished(tx);
  try {
    for (const s of ['clients', 'workouts', 'bodyweights', 'plans']) {
      const store = tx.objectStore(s);
      store.clear();
      for (const rec of data[s] || []) store.put(rec); // older backups have no "plans": none restored
    }
    const meta = tx.objectStore('meta');
    meta.delete(IDBKeyRange.bound('draft:', 'draft:￿'));
    if (unit) meta.put({ key: 'unit', value: unit });
    if (restDefault) meta.put({ key: 'restDefault', value: restDefault }); // older backups have none: kept as is
    if (snapshot) tx.objectStore('snapshots').put(snapshot);
    if (deleteSnapshot) tx.objectStore('snapshots').delete(deleteSnapshot);
    if (testHooks.failNextReplace) {
      testHooks.failNextReplace = false;
      throw new Error('Simulated failure (test only)');
    }
  } catch (err) {
    try { tx.abort(); } catch { /* already aborted */ }
    await done.catch(() => {});
    throw err;
  }
  await done;
  changed('clients');
}
