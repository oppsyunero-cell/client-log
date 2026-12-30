// backup.js — Export, Import (restore) and Undo last import.
//
// A backup file is plain JSON that looks like:
//   { "app": "client-log", "formatVersion": 1, "exportedAt": "...",
//     "settings": { "unit": "kg", "restDefault": 60 },
//     "data": { "clients": [...], "workouts": [...], "bodyweights": [...], "plans": [...] } }
//
// "workouts" are logged sessions; "plans" are saved workout plans (Push, Pull...).
// Format 1 files (made before workout plans existed) have no "plans" and still import.
//
// Sets logged one at a time also carry "at": the time the set was saved (milliseconds),
// and any set can carry a short "note" (text, up to SET_NOTE_MAX characters).
export const SET_NOTE_MAX = 300;
// Older files have no times; they still import.
// settings.restDefault (default rest time in seconds) is optional too: older files keep the current one.
//
// It contains client data and is NOT encrypted.

import * as db from './db.js';
import { isDateStr, todayStr, daysSinceTimestamp } from './util.js';
import { UNITS } from './units.js';
import { REST_DEFAULT, REST_DEFAULT_CHOICES } from './timer.js';
import { MAX_SECS } from './timed.js';
import { validPack } from './packages.js';

const validRestDefault = (s) => (REST_DEFAULT_CHOICES.includes(s) ? s : null);

export const APP_ID = 'client-log';
export const FORMAT_VERSION = 2;
const SNAPSHOT_ID = 'before-import'; // the undo copy saved before any restore
const MAX_ERRORS = 20;
export const AUTO_SNAPSHOT_LIMIT = 10;
export const REMIND_AFTER_CHANGES = 10;
export const REMIND_AFTER_DAYS = 7;

export async function buildBackup() {
  const [clients, workouts, bodyweights, plans, unit, restDefault] = await Promise.all([
    db.getAll('clients'), db.getAll('workouts'), db.getAll('bodyweights'), db.getAll('plans'), db.getMeta('unit', 'kg'),
    db.getMeta('restDefault', REST_DEFAULT),
  ]);
  return {
    app: APP_ID,
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    settings: { unit, restDefault: validRestDefault(restDefault) || REST_DEFAULT },
    data: { clients, workouts, bodyweights, plans },
  };
}

// client-log-backup-2026-12-06.json  (this pattern is blocked in .gitignore)
export function backupFileName(d = new Date()) {
  return `client-log-backup-${todayStr(d)}.json`;
}

export function backupToFile(backup, name = backupFileName()) {
  return new File([JSON.stringify(backup, null, 1)], name, { type: 'application/json' });
}

// The file to hand to the share sheet, or null if this device can't share files
// (then the app downloads the file instead). Only used on touch devices (phones).
export function shareableFile(file) {
  const touch = window.matchMedia('(pointer: coarse)').matches;
  if (!touch || !navigator.canShare) return null;
  const asText = new File([file], file.name, { type: 'text/plain' });
  for (const f of [file, asText]) {
    if (navigator.canShare({ files: [f] })) return f;
  }
  return null;
}

// Opens the iPhone share sheet. Throws AbortError if it is closed without sharing.
// (iPhone sometimes reports AbortError even after "Save to Files", so the app asks.)
export async function shareFile(file) {
  await navigator.share({ files: [file] });
}

// Starts a normal file download.
export function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export async function markBackedUp() {
  await db.setMeta('lastBackupAt', Date.now());
  await db.setMeta('changesSinceBackup', 0);
}

// Is an external backup due? Yes after 10 changes or 7 days, whichever comes first
// (or if there has never been one and there is data to protect).
export function backupStatus({ lastBackupAt, changes, hasData, now = new Date() }) {
  const days = lastBackupAt ? daysSinceTimestamp(lastBackupAt, now) : null;
  let reason = null;
  if (hasData) {
    if (!lastBackupAt) reason = 'never';
    else if (changes >= REMIND_AFTER_CHANGES) reason = 'changes';
    else if (days >= REMIND_AFTER_DAYS) reason = 'days';
  }
  return { days, due: reason !== null, reason };
}

// ---------- Automatic snapshots inside the app ----------

let lastSnapshotAt = 0;

// Saves a copy of all data now, labelled with what just changed. Keeps the newest 10.
// clientId (if the change was about one client) lets the label be wiped if that client is deleted.
// coalesceKey: changes that belong together (sets logged for one client on one day) share one
// snapshot: if the newest snapshot has the same key, it is updated instead of adding another.
// Returns { coalesced }.
export async function takeAutoSnapshot(reason, clientId = null, coalesceKey = null) {
  const createdAt = Math.max(Date.now(), lastSnapshotAt + 1); // always newer than the last one
  lastSnapshotAt = createdAt;
  const backup = await buildBackup();
  if (coalesceKey) {
    const newest = (await db.getAll('snapshots')).filter((x) => x.kind === 'auto').sort((a, b) => b.createdAt - a.createdAt)[0];
    if (newest && newest.coalesceKey === coalesceKey) {
      await db.put('snapshots', { ...newest, createdAt, reason, clientId, backup });
      return { coalesced: true };
    }
  }
  await db.addAutoSnapshot({ id: `auto-${createdAt}`, kind: 'auto', createdAt, reason, clientId, coalesceKey, backup }, AUTO_SNAPSHOT_LIMIT);
  return { coalesced: false };
}

// When the app opens: if there is data but no automatic snapshot yet (e.g. right after
// updating the app), save one now, so the very first change can still be undone.
export async function ensureBaselineSnapshot() {
  const snaps = await db.getAll('snapshots');
  if (snaps.some((s) => s.kind === 'auto')) return false;
  const [cc, wc, bc] = await Promise.all([db.count('clients'), db.count('workouts'), db.count('bodyweights')]);
  if (cc + wc + bc === 0) return false;
  await takeAutoSnapshot('Starting point (app opened)');
  return true;
}

const countsOf = (data) => ({
  clients: data.clients.length, workouts: data.workouts.length, bodyweights: data.bodyweights.length, plans: (data.plans || []).length,
});

// Newest first: [{ id, createdAt, reason, counts }]
export async function listAutoSnapshots() {
  const all = await db.getAll('snapshots');
  return all.filter((s) => s.kind === 'auto')
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((s) => ({ id: s.id, createdAt: s.createdAt, reason: s.reason, counts: countsOf(s.backup.data) }));
}

// Restores an automatic snapshot, exactly like importing a file: checked first, current data
// saved for "Undo last restore", then replaced all-or-nothing.
export async function restoreAutoSnapshot(id) {
  const snap = await db.get('snapshots', id);
  if (!snap || snap.kind !== 'auto') throw new Error('That snapshot no longer exists.');
  return restoreBackup(snap.backup);
}

// ---------- Checking a backup file before it is used ----------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && v.length > 0;
const isOptText = (v) => v == null || typeof v === 'string';
const isOptCount = (v) => v == null || (Number.isInteger(v) && v >= 0);
const isOptAmount = (v) => v == null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

// Checks the WHOLE file. Returns { ok: true, data, unit, counts, exportedAt }
// or { ok: false, errors: [...plain-English problems] }.
export function validateBackup(obj) {
  const fail = (errors) => ({ ok: false, errors });
  if (!isObj(obj) || obj.app !== APP_ID) return fail(['This is not a Liftly (Client Log) backup file.']);
  if (typeof obj.formatVersion !== 'number' || obj.formatVersion < 1) return fail(['The backup has no valid format version.']);
  if (obj.formatVersion > FORMAT_VERSION) {
    return fail([`This backup was made by a newer version of the app (format ${obj.formatVersion}). Update the app, then try again.`]);
  }
  const d = obj.data;
  if (!isObj(d)) return fail(['The backup contains no data section.']);
  const missing = ['clients', 'workouts', 'bodyweights'].filter((k) => !Array.isArray(d[k]));
  if (missing.length) return fail(missing.map((k) => `The "${k}" list is missing.`));
  // Format 1 files were made before workouts (plans) existed, so they have none. From format 2 the list must be there.
  if (obj.formatVersion >= 2 ? !Array.isArray(d.plans) : (d.plans != null && !Array.isArray(d.plans))) {
    return fail(['The "plans" (workouts) list is missing or not valid.']);
  }
  const plans = d.plans || [];

  const errors = [];
  const add = (msg) => errors.push(msg);

  const clientIds = new Set();
  d.clients.forEach((c, i) => {
    const where = `Client ${i + 1}`;
    if (!isObj(c)) return add(`${where} is not a valid record.`);
    if (!isId(c.id)) add(`${where} has no ID.`);
    else if (clientIds.has(c.id)) add(`${where} has the same ID as another client.`);
    else clientIds.add(c.id);
    if (typeof c.name !== 'string' || !c.name.trim()) add(`${where} has no name.`);
    if (c.restDefault != null && !validRestDefault(c.restDefault)) add(`${where} has an invalid rest time.`);
    if (c.restByExercise != null && (typeof c.restByExercise !== 'object' || Array.isArray(c.restByExercise)
      || Object.values(c.restByExercise).some((s) => !validRestDefault(s)))) add(`${where} has invalid exercise rest times.`);
    for (const f of ['goal', 'phone', 'email', 'notes']) {
      if (!isOptText(c[f])) add(`${where} has an invalid ${f}.`);
    }
    if (c.pack != null && !validPack(c.pack)) add(`${where} has an invalid session package.`); // optional: older files have none
    if (c.archived != null && typeof c.archived !== 'boolean') add(`${where} has an invalid archived flag.`);
  });

  const checkOwned = (rec, where, ids) => {
    if (!isObj(rec)) { add(`${where} is not a valid record.`); return false; }
    if (!isId(rec.id)) add(`${where} has no ID.`);
    else if (ids.has(rec.id)) add(`${where} has the same ID as another record.`);
    else ids.add(rec.id);
    if (!clientIds.has(rec.clientId)) add(`${where} belongs to a client that isn't in the file.`);
    if (!isDateStr(rec.date)) add(`${where} has an invalid date.`);
    if (!UNITS.includes(rec.unit)) add(`${where} has an invalid unit (must be kg or lb).`);
    if (!isOptText(rec.note)) add(`${where} has an invalid note.`);
    return true;
  };

  const workoutIds = new Set();
  d.workouts.forEach((w, i) => {
    const where = `Workout ${i + 1}`;
    if (!checkOwned(w, where, workoutIds)) return;
    if (w.planId != null && typeof w.planId !== 'string') add(`${where} has an invalid workout link.`);
    if (w.endedAt != null && !(typeof w.endedAt === 'number' && Number.isFinite(w.endedAt) && w.endedAt > 0)) add(`${where} has an invalid end time.`);
    if (!Array.isArray(w.exercises)) return add(`${where} has no exercise list.`);
    w.exercises.forEach((ex, j) => {
      const exWhere = `${where}, exercise ${j + 1}`;
      if (!isObj(ex)) return add(`${exWhere} is not valid.`);
      if (typeof ex.name !== 'string' || !ex.name.trim()) add(`${exWhere} has no name.`);
      if (!Array.isArray(ex.sets)) return add(`${exWhere} has no set list.`);
      ex.sets.forEach((s, k) => {
        if (!isObj(s)) return add(`${exWhere}, set ${k + 1} is not valid.`);
        if (!isOptCount(s.reps)) add(`${exWhere}, set ${k + 1} has invalid reps.`);
        if (s.secs != null && !(Number.isInteger(s.secs) && s.secs >= 1 && s.secs <= MAX_SECS)) add(`${exWhere}, set ${k + 1} has an invalid duration.`);
        if (!isOptAmount(s.weight)) add(`${exWhere}, set ${k + 1} has an invalid weight.`);
        if (s.at != null && !(typeof s.at === 'number' && Number.isFinite(s.at) && s.at > 0)) add(`${exWhere}, set ${k + 1} has an invalid time.`);
        if (s.note != null && !(typeof s.note === 'string' && s.note.length <= SET_NOTE_MAX)) add(`${exWhere}, set ${k + 1} has an invalid note.`);
      });
    });
  });

  const bodyIds = new Set();
  d.bodyweights.forEach((b, i) => {
    const where = `Body-weight entry ${i + 1}`;
    if (!checkOwned(b, where, bodyIds)) return;
    if (typeof b.weight !== 'number' || !Number.isFinite(b.weight) || b.weight <= 0) add(`${where} has an invalid weight.`);
  });

  const planIds = new Set();
  plans.forEach((p, i) => {
    const where = `Workout plan ${i + 1}`;
    if (!isObj(p)) return add(`${where} is not a valid record.`);
    if (!isId(p.id)) add(`${where} has no ID.`);
    else if (planIds.has(p.id)) add(`${where} has the same ID as another workout plan.`);
    else planIds.add(p.id);
    if (!clientIds.has(p.clientId)) add(`${where} belongs to a client that isn't in the file.`);
    if (typeof p.name !== 'string' || !p.name.trim()) add(`${where} has no name.`);
    if (!Array.isArray(p.exercises) || p.exercises.some((n) => typeof n !== 'string' || !n.trim())) add(`${where} has an invalid exercise list.`);
    if (p.order != null && (typeof p.order !== 'number' || !Number.isFinite(p.order))) add(`${where} has an invalid position.`);
  });

  if (errors.length) {
    const shown = errors.slice(0, MAX_ERRORS);
    if (errors.length > MAX_ERRORS) shown.push(`…and ${errors.length - MAX_ERRORS} more problems.`);
    return fail(shown);
  }
  return {
    ok: true,
    data: { clients: d.clients, workouts: d.workouts, bodyweights: d.bodyweights, plans },
    unit: UNITS.includes(obj.settings?.unit) ? obj.settings.unit : null,
    restDefault: validRestDefault(obj.settings?.restDefault),
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : null,
    counts: { clients: d.clients.length, workouts: d.workouts.length, bodyweights: d.bodyweights.length, plans: plans.length },
  };
}

export class ValidationError extends Error {
  constructor(errors) {
    super('The backup file has problems, so nothing was changed.');
    this.errors = errors;
  }
}

// Restore in three steps:
//   1. Check the whole file. If anything is wrong, stop. Nothing changes.
//   2. Read a copy of what's on the phone now (for "Undo last import").
//   3. In ONE all-or-nothing transaction: replace the data, save the kg/lb setting,
//      and store that copy. If any part fails, none of it happens, so the
//      previous undo copy and setting are kept too.
export async function restoreBackup(obj) {
  const v = validateBackup(obj);
  if (!v.ok) throw new ValidationError(v.errors);
  const current = await buildBackup();
  await db.replaceAll(v.data, {
    unit: v.unit,
    restDefault: v.restDefault,
    snapshot: { id: SNAPSHOT_ID, createdAt: Date.now(), backup: current },
  });
  return v.counts;
}

export async function getImportSnapshotInfo() {
  const snap = await db.get('snapshots', SNAPSHOT_ID);
  if (!snap) return null;
  return { createdAt: snap.createdAt, counts: countsOf(snap.backup.data) };
}

// Puts back the data saved just before the last import (also all-or-nothing).
export async function undoLastImport() {
  const snap = await db.get('snapshots', SNAPSHOT_ID);
  if (!snap) throw new Error('There is no restore to undo.');
  const unit = UNITS.includes(snap.backup.settings?.unit) ? snap.backup.settings.unit : null;
  await db.replaceAll(snap.backup.data, { unit, restDefault: validRestDefault(snap.backup.settings?.restDefault), deleteSnapshot: SNAPSHOT_ID });
}
