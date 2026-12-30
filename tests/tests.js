// Automated checks for the data layer: validation, backup/restore, undo, client separation.
// Open tests/ in a browser (via the local preview server) to run them.

import * as db from '../js/db.js';
import {
  APP_ID, FORMAT_VERSION, buildBackup, validateBackup, restoreBackup,
  undoLastImport, getImportSnapshotInfo, backupFileName, ValidationError,
  takeAutoSnapshot, listAutoSnapshots, restoreAutoSnapshot, backupStatus, markBackedUp, ensureBaselineSnapshot,
} from '../js/backup.js';
import { convert, fmtWeight, parseNumberInput } from '../js/units.js';
import { isDateStr, relativeDate, foldText } from '../js/util.js';
import { makeCode, readCode, keysFor, seal, unseal } from '../js/cloud.js';
import { isTimedName, wantsTime, fmtSecs, readTime, repsToTime } from '../js/timed.js';
import { renameExercise, similarExercises } from '../js/names.js';
import { packStatus, adjustFor, readCount, commonSizes, validPack } from '../js/packages.js';
import {
  workoutVolume, groupByMonth, monthStats,
  exerciseKey, loggedExercises, lastDone, exerciseHistory, compareLatest, addSetToToday,
  unusualSets, previousSets, exerciseSets, restGaps, previousSet, groupDays, exerciseRecords, daySummary, setsSummaryLines, sessionStatus, SESSION_IDLE_MS, planHistory,
} from '../js/workouts.js';
import { suggestExercises, EXERCISE_LIBRARY } from '../js/exercises.js';
import { startRest, remainingMs, fractionLeft, adjustRest, setRestLength, fmtCountdown, fmtRest, REST_DEFAULT, REST_CHOICES, REST_DEFAULT_CHOICES } from '../js/timer.js';

const TEST_DB = 'client-log-test';
const logEl = document.getElementById('log');
const results = [];

function log(line) { logEl.textContent += line + '\n'; }
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function sortDeep(v) {
  if (Array.isArray(v)) {
    const items = v.map(sortDeep);
    if (items.every((x) => x && typeof x === 'object' && 'id' in x)) items.sort((a, b) => (a.id < b.id ? -1 : 1));
    return items;
  }
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]));
  }
  return v;
}
function assertEqual(actual, expected, msg) {
  const a = JSON.stringify(sortDeep(actual));
  const e = JSON.stringify(sortDeep(expected));
  if (a !== e) throw new Error(`${msg || 'values differ'}\n   got:  ${a.slice(0, 400)}\n   want: ${e.slice(0, 400)}`);
}

async function test(name, fn) {
  try {
    await fn();
    results.push(true);
    log(`PASS  ${name}`);
  } catch (err) {
    results.push(false);
    log(`FAIL  ${name}\n      ${err.message}`);
  }
}

async function freshDb() {
  db.closeDB();
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(TEST_DB);
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
    req.onblocked = resolve;
  });
  db.useDatabase(TEST_DB);
}

function sampleData(p) {
  const a = { id: `${p}-c1`, name: `${p} Alice`, goal: 'Get stronger', phone: '', email: '', notes: 'Bad left knee', archived: false, createdAt: 1, updatedAt: 1 };
  const b = { id: `${p}-c2`, name: `${p} Ben`, goal: '', archived: true, createdAt: 2, updatedAt: 2 };
  return {
    clients: [a, b],
    workouts: [
      { id: `${p}-w1`, clientId: a.id, date: '2026-12-01', unit: 'kg', note: 'Felt good', createdAt: 3, updatedAt: 3,
        exercises: [{ name: 'Squat', sets: [{ reps: 5, weight: 100 }, { reps: 5, weight: 102.5 }] }] },
      { id: `${p}-w2`, clientId: b.id, date: '2026-12-02', unit: 'lb', note: '', createdAt: 4, updatedAt: 4,
        exercises: [{ name: 'Push-up', sets: [{ reps: 12, weight: null }] }, { name: 'Bench press', sets: [] }] },
    ],
    bodyweights: [
      { id: `${p}-b1`, clientId: a.id, date: '2026-12-01', weight: 70.2, unit: 'kg', note: 'Morning', createdAt: 5 },
      { id: `${p}-b2`, clientId: b.id, date: '2026-12-03', weight: 180, unit: 'lb', note: '', createdAt: 6 },
    ],
    plans: [
      { id: `${p}-p1`, clientId: a.id, name: 'Legs', exercises: ['Squat', 'Lunge'], order: 0, createdAt: 7, updatedAt: 7 },
      { id: `${p}-p2`, clientId: b.id, name: 'Push', exercises: ['Push-up', 'Bench press'], order: 0, createdAt: 8, updatedAt: 8 },
    ],
  };
}

function wrap(data, unit = 'kg') {
  return { app: APP_ID, formatVersion: FORMAT_VERSION, exportedAt: new Date().toISOString(), settings: { unit }, data };
}

async function seed(data) {
  for (const s of ['clients', 'workouts', 'bodyweights', 'plans']) for (const r of data[s] || []) await db.put(s, r);
}

async function readAll() {
  return { clients: await db.getAll('clients'), workouts: await db.getAll('workouts'), bodyweights: await db.getAll('bodyweights'), plans: await db.getAll('plans') };
}

// Backup file -> text -> back, exactly like saving and re-opening a real file.
const throughFile = (obj) => JSON.parse(JSON.stringify(obj));

// ---------------------------------------------------------------------------

await test('Unit conversion: kg <-> lb', () => {
  assert(Math.abs(convert(100, 'kg', 'lb') - 220.462) < 0.01, '100 kg should be about 220.46 lb');
  assert(Math.abs(convert(convert(72.5, 'kg', 'lb'), 'lb', 'kg') - 72.5) < 1e-9, 'round trip should be exact');
  assert(fmtWeight(102.5, 'kg') === '102.5\u00a0kg', 'same-unit formatting');
  assert(fmtWeight(100, 'kg', 'lb') === '220.5\u00a0lb', 'converted formatting');
});

await test('Dates: invalid calendar dates are rejected', () => {
  assert(isDateStr('2026-12-06'));
  assert(!isDateStr('2026-02-30'));
  assert(!isDateStr('6/12/2026'));
});

await test('Backup file name matches the .gitignore pattern', () => {
  assert(/^client-log-backup-\d{4}-\d{2}-\d{2}\.json$/.test(backupFileName()), backupFileName());
});

await test('Validation accepts a correct backup', () => {
  const v = validateBackup(throughFile(wrap(sampleData('x'))));
  assert(v.ok, (v.errors || []).join('; '));
  assertEqual(v.counts, { clients: 2, workouts: 2, bodyweights: 2, plans: 2 });
});

await test('Validation rejects wrong or damaged files', () => {
  const good = () => throughFile(wrap(sampleData('x')));
  const cases = {
    'not an object': 'hello',
    'another app': { ...good(), app: 'something-else' },
    'newer format': { ...good(), formatVersion: FORMAT_VERSION + 1 },
    'missing list': (() => { const b = good(); delete b.data.workouts; return b; })(),
    'duplicate client id': (() => { const b = good(); b.data.clients[1].id = b.data.clients[0].id; return b; })(),
    'client without name': (() => { const b = good(); b.data.clients[0].name = '  '; return b; })(),
    'workout for missing client': (() => { const b = good(); b.data.workouts[0].clientId = 'nobody'; return b; })(),
    'impossible date': (() => { const b = good(); b.data.workouts[0].date = '2026-02-30'; return b; })(),
    'negative lifted weight': (() => { const b = good(); b.data.workouts[0].exercises[0].sets[0].weight = -5; return b; })(),
    'fractional reps': (() => { const b = good(); b.data.workouts[0].exercises[0].sets[0].reps = 2.5; return b; })(),
    'bad unit': (() => { const b = good(); b.data.bodyweights[0].unit = 'stone'; return b; })(),
    'zero body weight': (() => { const b = good(); b.data.bodyweights[0].weight = 0; return b; })(),
  };
  for (const [name, input] of Object.entries(cases)) {
    const v = validateBackup(input);
    assert(!v.ok, `should reject: ${name}`);
    assert(v.errors.length > 0, `should explain why: ${name}`);
  }
});

await test('Export then restore gives back exactly the same data', async () => {
  await freshDb();
  const original = sampleData('orig');
  await seed(original);
  const file = throughFile(await buildBackup());
  // Change everything, then restore the file.
  await db.replaceAll(sampleData('other'));
  await restoreBackup(file);
  assertEqual(await readAll(), original, 'restored data should match the original');
});

await test('Restore rejects a bad file and leaves current data untouched', async () => {
  await freshDb();
  const current = sampleData('keep');
  await seed(current);
  const bad = throughFile(wrap(sampleData('new')));
  bad.data.workouts[0].clientId = 'missing';
  let threw = null;
  try { await restoreBackup(bad); } catch (err) { threw = err; }
  assert(threw instanceof ValidationError, 'should throw a ValidationError');
  assertEqual(await readAll(), current, 'data should be unchanged');
  assert((await getImportSnapshotInfo()) === null, 'no snapshot should be made for a rejected file');
});

await test('All-or-nothing: a failure part-way through rolls everything back', async () => {
  await freshDb();
  const current = sampleData('keep');
  await seed(current);
  const broken = sampleData('new');
  broken.bodyweights.push({ clientId: 'new-c1', date: '2026-12-01', weight: 70, unit: 'kg' }); // no id -> database error
  let threw = false;
  try { await db.replaceAll(broken); } catch { threw = true; }
  assert(threw, 'replaceAll should fail');
  assertEqual(await readAll(), current, 'no partial changes should remain');
});

await test('Current data is saved automatically before restore, and Undo brings it back', async () => {
  await freshDb();
  const before = sampleData('before');
  await seed(before);
  await db.setMeta('draft:before-c1:new', { date: '2026-12-05', exercises: [] });
  await restoreBackup(throughFile(wrap(sampleData('imported'), 'lb')));
  assertEqual(await readAll(), sampleData('imported'), 'import should replace data');
  assert((await db.getMeta('unit')) === 'lb', 'unit setting should come from the backup');
  assert((await db.getMeta('draft:before-c1:new')) === null, 'old drafts should be cleared');
  const snap = await getImportSnapshotInfo();
  assert(snap && snap.counts.clients === 2, 'snapshot should exist');
  await undoLastImport();
  assertEqual(await readAll(), before, 'undo should restore the earlier data');
  assert((await getImportSnapshotInfo()) === null, 'snapshot should be removed after undo');
});

await test('Client records stay separate', async () => {
  await freshDb();
  await seed(sampleData('s'));
  const alice = await db.getByClient('workouts', 's-c1');
  assert(alice.length === 1 && alice.every((w) => w.clientId === 's-c1'), 'only Alice\'s workouts');
  const ben = await db.getByClient('bodyweights', 's-c2');
  assert(ben.length === 1 && ben[0].clientId === 's-c2', 'only Ben\'s body weights');
});

await test('Deleting a client removes only their records (and from the undo copy)', async () => {
  await freshDb();
  await seed(sampleData('d'));
  await restoreBackup(throughFile(wrap(sampleData('d')))); // creates an undo copy containing both clients
  await db.setMeta('draft:d-c1:new', { exercises: [] });
  await db.deleteClientCascade('d-c1');
  const all = await readAll();
  assert(all.clients.length === 1 && all.clients[0].id === 'd-c2', 'other client kept');
  assert(all.workouts.every((w) => w.clientId === 'd-c2') && all.workouts.length === 1, 'workouts cleaned');
  assert(all.bodyweights.every((b) => b.clientId === 'd-c2') && all.bodyweights.length === 1, 'body weights cleaned');
  assert((await db.getMeta('draft:d-c1:new')) === null, 'draft removed');
  const snap = await db.get('snapshots', 'before-import');
  assert(!snap.backup.data.clients.some((c) => c.id === 'd-c1'), 'removed from undo copy');
});

// --- Codex finding 1 & 2: a failed restore must not leave anything half-changed ---

await test('Failed restore keeps the data, the kg/lb setting and the earlier undo copy', async () => {
  await freshDb();
  const original = sampleData('orig');
  await seed(original);
  await db.setMeta('unit', 'kg');
  await restoreBackup(throughFile(wrap(sampleData('a'), 'lb'))); // import A succeeds; undo copy = original
  const undoBefore = await db.get('snapshots', 'before-import');
  db.testHooks.failNextReplace = true;
  let threw = false;
  try { await restoreBackup(throughFile(wrap(sampleData('b'), 'kg'))); } catch { threw = true; }
  assert(threw, 'the simulated failure should be reported');
  assertEqual(await readAll(), sampleData('a'), 'data should still be import A');
  assert((await db.getMeta('unit')) === 'lb', 'kg/lb setting should not change');
  assertEqual(await db.get('snapshots', 'before-import'), undoBefore, 'undo copy from import A should be kept');
  await undoLastImport();
  assertEqual(await readAll(), original, 'undo should still bring back the original data');
  assert((await db.getMeta('unit')) === 'kg', 'undo should bring back the original setting');
});

await test('Failed undo keeps the current data and the undo copy', async () => {
  await freshDb();
  const original = sampleData('orig');
  await seed(original);
  await restoreBackup(throughFile(wrap(sampleData('a'), 'lb')));
  db.testHooks.failNextReplace = true;
  let threw = false;
  try { await undoLastImport(); } catch { threw = true; }
  assert(threw, 'the simulated failure should be reported');
  assertEqual(await readAll(), sampleData('a'), 'data should be unchanged');
  assert((await db.getMeta('unit')) === 'lb', 'setting should be unchanged');
  assert((await getImportSnapshotInfo()) !== null, 'undo copy should still be there');
  await undoLastImport();
  assertEqual(await readAll(), original, 'a second try should work');
});

// --- Codex finding 3: number boxes must never save a different number ---

await test('Number boxes: "." and "," decimals accepted for weights', () => {
  const ok = (text, value) => {
    const r = parseNumberInput(text);
    assert(r.ok && r.value === value, `"${text}" should be ${value}, got ${JSON.stringify(r)}`);
  };
  ok('72.5', 72.5); ok('72,5', 72.5); ok(' 80 ', 80); ok('0', 0); ok('102.25', 102.25); ok(',5', 0.5); ok('72.', 72);
  assert(parseNumberInput('').ok && parseNumberInput('').value === null, 'empty box is allowed (no weight)');
});

await test('Number boxes: typos and units are rejected, not guessed', () => {
  for (const text of ['72kg', '1O0', '-5', '1e3', '7 2', '72.5.1', '72,5,0', 'abc', '.', '+5', '½']) {
    const r = parseNumberInput(text);
    assert(!r.ok && r.error, `"${text}" should be rejected`);
  }
});

await test('Number boxes: reps must be whole numbers', () => {
  const r = parseNumberInput('8', { whole: true });
  assert(r.ok && r.value === 8, '8 is fine');
  for (const text of ['5.5', '5,5', '8 reps', '-1', '1e2']) {
    const bad = parseNumberInput(text, { whole: true });
    assert(!bad.ok && /Whole number/.test(bad.error), `"${text}" should be rejected for reps`);
  }
});

await test('Number boxes: huge numbers are rejected (never saved as "infinity")', () => {
  const huge = '9'.repeat(400);
  for (const opts of [{}, { whole: true }]) {
    const r = parseNumberInput(huge, opts);
    assert(!r.ok && /too large/.test(r.error), `400-digit number should be rejected (${JSON.stringify(opts)})`);
    assert(!parseNumberInput('10000', opts).ok, '10000 should be rejected');
    assert(parseNumberInput('9999', opts).value === 9999, '9999 is allowed');
  }
  assert(!parseNumberInput('99999.5').ok, 'large decimal rejected');
});

// --- Restyle: list dates, volume, month groups, stats, week strip ---

await test('Short relative dates: Today, Yesterday, 3d ago, 2w ago', () => {
  const now = new Date(2026, 11, 6); // Sun 6 Dec 2026
  const cases = { '2026-12-06': 'Today', '2026-12-05': 'Yesterday', '2026-12-03': '3d ago', '2026-11-29': '1w ago', '2026-11-22': '2w ago', '2026-10-10': '8w ago' };
  for (const [date, want] of Object.entries(cases)) assert(relativeDate(date, now) === want, `${date} -> ${relativeDate(date, now)}, want ${want}`);
  assert(/Sep/.test(relativeDate('2026-09-01', now)), 'older dates show the date');
});

await test('Volume: reps × weight over all sets, converted to the chosen unit', () => {
  const w = { unit: 'kg', exercises: [
    { name: 'Squat', sets: [{ reps: 5, weight: 100 }, { reps: 5, weight: 102.5 }] },
    { name: 'Push-up', sets: [{ reps: 20, weight: null }] },
    { name: 'Hold', sets: [{ reps: null, weight: 40 }] },
  ] };
  assert(workoutVolume(w, 'kg') === 1012.5, `got ${workoutVolume(w, 'kg')}`);
  assert(Math.abs(workoutVolume(w, 'lb') - 1012.5 / 0.45359237) < 1e-9, 'converted to lb');
  assert(workoutVolume({ unit: 'lb', exercises: [] }, 'kg') === 0, 'empty workout = 0');
});

await test('Workouts grouped by month, newest first', () => {
  const ws = [{ date: '2026-12-06' }, { date: '2026-12-01' }, { date: '2026-11-30' }, { date: '2025-11-02' }];
  const groups = groupByMonth(ws);
  assertEqual(groups.map((g) => g.label), ['December 2026', 'November 2026', 'November 2025']);
  assertEqual(groups.map((g) => g.items.length), [2, 1, 1]);
});

await test('Stats count only this calendar month', () => {
  const now = new Date(2026, 11, 6);
  const ws = [
    { date: '2026-12-01', unit: 'kg', exercises: [{ name: 'A', sets: [{ reps: 10, weight: 50 }, { reps: 10, weight: 50 }] }] },
    { date: '2026-12-06', unit: 'kg', exercises: [{ name: 'B', sets: [{ reps: 5, weight: 100 }] }] },
    { date: '2026-11-30', unit: 'kg', exercises: [{ name: 'C', sets: [{ reps: 1, weight: 999 }] }] },
  ];
  assertEqual(monthStats(ws, 'kg', now), { sessions: 2, sets: 3, volume: 1500 });
  const withFuture = [...ws, { date: '2026-12-20', unit: 'kg', exercises: [{ name: 'D', sets: [{ reps: 3, weight: 200 }] }] }];
  assertEqual(monthStats(withFuture, 'kg', now), { sessions: 2, sets: 3, volume: 1500 }, 'future-dated workout not counted yet');
});

// --- Automatic snapshots and backup reminders ---

await test('Snapshots: one per change, newest first, only the last 10 kept', async () => {
  await freshDb();
  await seed(sampleData('s'));
  for (let i = 1; i <= 12; i++) {
    await db.put('clients', { id: `extra-${i}`, name: `Extra ${i}`, createdAt: i });
    await takeAutoSnapshot(`Client added: Extra ${i}`);
  }
  const list = await listAutoSnapshots();
  assert(list.length === 10, `should keep 10, kept ${list.length}`);
  assert(list[0].reason === 'Client added: Extra 12' && list[9].reason === 'Client added: Extra 3', 'newest first, oldest two dropped');
  assert(list[0].counts.clients === 14 && list[9].counts.clients === 5, 'each snapshot holds the data at that moment');
  for (let i = 1; i < list.length; i++) assert(list[i - 1].createdAt > list[i].createdAt, 'strictly newest first');
});

await test('Snapshots: restore brings back exactly that moment, and can be undone', async () => {
  await freshDb();
  const early = sampleData('s');
  await seed(early);
  await takeAutoSnapshot('Before changes');
  await db.put('clients', { id: 'later', name: 'Later client', createdAt: 9 });
  await db.del('workouts', 's-w1');
  const changed = await readAll();
  await takeAutoSnapshot('After changes');
  const target = (await listAutoSnapshots()).find((x) => x.reason === 'Before changes');
  await restoreAutoSnapshot(target.id);
  assertEqual(await readAll(), early, 'data should match the snapshot');
  assert((await listAutoSnapshots()).length === 2, 'restoring keeps the snapshot list');
  await undoLastImport();
  assertEqual(await readAll(), changed, 'undo brings back the data from before the restore');
});

await test('Snapshots: a failed restore changes nothing (all-or-nothing)', async () => {
  await freshDb();
  await seed(sampleData('s'));
  await takeAutoSnapshot('Old');
  await db.put('clients', { id: 'now', name: 'Now', createdAt: 9 });
  const before = await readAll();
  const listBefore = await listAutoSnapshots();
  db.testHooks.failNextReplace = true;
  let threw = false;
  try { await restoreAutoSnapshot(listBefore[0].id); } catch { threw = true; }
  assert(threw, 'failure should be reported');
  assertEqual(await readAll(), before, 'data unchanged');
  assertEqual(await listAutoSnapshots(), listBefore, 'snapshots unchanged');
  assert((await getImportSnapshotInfo()) === null, 'no undo copy left behind');
});

await test('Snapshots: deleting a client also removes them from every snapshot', async () => {
  await freshDb();
  await seed(sampleData('p'));
  await takeAutoSnapshot('One');
  await takeAutoSnapshot('Two');
  await db.deleteClientCascade('p-c1');
  for (const s of await db.getAll('snapshots')) {
    const d = s.backup.data;
    assert(!d.clients.some((c) => c.id === 'p-c1'), `client gone from ${s.id}`);
    assert(!d.workouts.some((w) => w.clientId === 'p-c1') && !d.bodyweights.some((b) => b.clientId === 'p-c1'), `records gone from ${s.id}`);
    assert(d.clients.some((c) => c.id === 'p-c2'), `other client kept in ${s.id}`);
  }
});

await test('Snapshots: deleting a client also wipes their name from snapshot labels', async () => {
  await freshDb();
  await seed(sampleData('q'));
  await takeAutoSnapshot('Workout logged: q Alice', 'q-c1');
  await takeAutoSnapshot('Client edited: q Alice'); // older style, no client id: matched by name
  await takeAutoSnapshot('Workout logged: q Ben', 'q-c2');
  await db.deleteClientCascade('q-c1');
  const list = await listAutoSnapshots();
  assert(list.length === 3, 'all 3 snapshots kept');
  for (const s of list) assert(!s.reason.includes('Alice'), `name gone from label "${s.reason}"`);
  assert(list.some((s) => s.reason === 'Workout logged: q Ben'), 'other client\'s label kept');
});

await test('Snapshots: a starting point is saved on opening, so the first change can be undone', async () => {
  await freshDb();
  assert(!(await ensureBaselineSnapshot()), 'no starting point when there is no data');
  await seed(sampleData('s'));
  assert(await ensureBaselineSnapshot(), 'starting point saved');
  assert(!(await ensureBaselineSnapshot()), 'only once');
  await db.del('workouts', (await db.getAll('workouts'))[0].id); // the first accidental deletion
  await takeAutoSnapshot('Workout deleted');
  const start = (await listAutoSnapshots()).find((x) => x.reason.startsWith('Starting point'));
  await restoreAutoSnapshot(start.id);
  assert((await db.count('workouts')) === sampleData('s').workouts.length, 'deleted workout is back');
});

await test('Snapshots: when storage is full, old snapshots are cleared to make room', async () => {
  await freshDb();
  await seed(sampleData('f'));
  for (let i = 1; i <= 10; i++) await takeAutoSnapshot(`Change ${i}`);
  db.testHooks.quotaFullOnce = true;
  await takeAutoSnapshot('Newest');
  assert(!db.testHooks.quotaFullOnce, 'storage-full path was exercised');
  const list = await listAutoSnapshots();
  assert(list[0].reason === 'Newest', 'newest snapshot saved after making room');
  assert(list.length <= 10, 'never more than 10');
  assert(list.length >= 5, 'only the older ones were cleared');
});

await test('Snapshots are never included in backup files', async () => {
  await freshDb();
  await seed(sampleData('x'));
  await takeAutoSnapshot('One');
  const file = await buildBackup();
  assertEqual(Object.keys(file.data).sort(), ['bodyweights', 'clients', 'plans', 'workouts']);
});

await test('Backup reminder: after 10 changes or 7 days, whichever comes first', () => {
  const now = new Date(2026, 11, 6, 12);
  const at = (daysAgo) => new Date(2026, 11, 6 - daysAgo, 9).getTime();
  const st = (lastBackupAt, changes, hasData = true) => backupStatus({ lastBackupAt, changes, hasData, now });
  assert(!st(null, 0, false).due, 'nothing to back up yet');
  assert(st(null, 0).reason === 'never', 'never backed up');
  assert(!st(at(6), 9).due, '6 days and 9 changes: not yet');
  assert(st(at(6), 10).reason === 'changes', '10 changes: due');
  assert(st(at(7), 0).reason === 'days', '7 days: due');
  assert(st(at(0), 0).days === 0 && !st(at(0), 0).due, 'just backed up');
});

await test('Recording a backup resets the change count', async () => {
  await freshDb();
  await db.setMeta('changesSinceBackup', 12);
  await markBackedUp();
  assert((await db.getMeta('changesSinceBackup')) === 0, 'count reset');
  assert(Date.now() - (await db.getMeta('lastBackupAt')) < 5000, 'time recorded');
});

// ---------- Workouts (saved plans), sessions and the version-2 database ----------

// Builds a database exactly as the previous version of the app (version 1) made it,
// filled with realistic data, without using db.js.
function openRaw(version, upgrade) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(TEST_DB, version);
    if (upgrade) req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function rawPutAll(d, records) {
  return new Promise((resolve, reject) => {
    const tx = d.transaction(Object.keys(records), 'readwrite');
    for (const [store, list] of Object.entries(records)) for (const r of list) tx.objectStore(store).put(r);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

function realisticV1Data() {
  const clients = [
    { id: 'm1abc-xyz1', name: 'Sarah Mitchell', goal: 'First pull-up', phone: '07700 900123', email: 'sarah@example.com', notes: 'Old shoulder injury (left).\nPrefers mornings.', archived: false, createdAt: 1764000000000, updatedAt: 1764900000000 },
    { id: 'm1abd-xyz2', name: 'Tom O’Brien', goal: '', phone: '', email: '', notes: '', archived: false, createdAt: 1764000100000, updatedAt: 1764000100000 },
    { id: 'm1abe-xyz3', name: 'Priya <Patel>', goal: 'Lose 5 kg', phone: '', email: '', notes: '', archived: true, createdAt: 1764000200000, updatedAt: 1764500000000 },
  ];
  const workouts = [
    { id: 'w-1', clientId: 'm1abc-xyz1', date: '2026-11-28', unit: 'kg', note: 'Felt strong', createdAt: 1764300000000, updatedAt: 1764300000000,
      exercises: [{ name: 'Bench Press', sets: [{ reps: 8, weight: 40 }, { reps: 8, weight: 42.5 }, { reps: 6, weight: 42.5 }] },
                  { name: 'Assisted pull-up', sets: [{ reps: 5, weight: null }, { reps: null, weight: 20 }] }] },
    { id: 'w-2', clientId: 'm1abc-xyz1', date: '2026-12-02', unit: 'kg', note: '', createdAt: 1764650000000, updatedAt: 1764660000000,
      exercises: [{ name: 'bench press', sets: [{ reps: 8, weight: 45 }] }, { name: 'Plank', sets: [] }] },
    { id: 'w-3', clientId: 'm1abd-xyz2', date: '2026-12-01', unit: 'lb', note: 'Knee ok', createdAt: 1764560000000, updatedAt: 1764560000000,
      exercises: [{ name: 'Squat', sets: [{ reps: 5, weight: 135 }, { reps: 5, weight: 155.5 }] }] },
  ];
  const bodyweights = [
    { id: 'b-1', clientId: 'm1abc-xyz1', date: '2026-11-28', weight: 64.3, unit: 'kg', note: 'Morning', createdAt: 1764300000001, updatedAt: 1764300000001 },
    { id: 'b-2', clientId: 'm1abd-xyz2', date: '2026-12-01', weight: 201.4, unit: 'lb', note: '', createdAt: 1764560000001, updatedAt: 1764560000001 },
  ];
  const meta = [
    { key: 'unit', value: 'kg' }, { key: 'selectedClientId', value: 'm1abc-xyz1' },
    { key: 'lastBackupAt', value: 1764800000000 }, { key: 'changesSinceBackup', value: 3 },
    { key: 'draft:m1abd-xyz2:new', value: { date: '2026-12-06', unit: 'lb', note: '', exercises: [{ name: 'Deadlift', sets: [{ reps: 3, weight: 225 }] }] } },
  ];
  const old = { app: 'client-log', formatVersion: 1, exportedAt: '2026-12-01T10:00:00.000Z', settings: { unit: 'kg' },
    data: { clients: clients.slice(0, 1), workouts: workouts.slice(0, 1), bodyweights: [] } };
  const snapshots = [
    { id: 'before-import', createdAt: 1764600000000, backup: old },
    { id: 'auto-1764900000000', kind: 'auto', createdAt: 1764900000000, reason: 'Session logged: Sarah Mitchell', clientId: 'm1abc-xyz1', backup: old },
  ];
  return { clients, workouts, bodyweights, meta, snapshots };
}

await test('Update: a version-1 database keeps every record unchanged and gains workouts', async () => {
  await freshDb();
  const v1 = realisticV1Data();
  const raw = await openRaw(1, (d) => {
    d.createObjectStore('clients', { keyPath: 'id' });
    d.createObjectStore('workouts', { keyPath: 'id' }).createIndex('clientId', 'clientId');
    d.createObjectStore('bodyweights', { keyPath: 'id' }).createIndex('clientId', 'clientId');
    d.createObjectStore('meta', { keyPath: 'key' });
    d.createObjectStore('snapshots', { keyPath: 'id' });
  });
  await rawPutAll(raw, v1);
  raw.close();

  // Now open it with the new app code (version 2).
  db.useDatabase(TEST_DB);
  for (const s of ['clients', 'workouts', 'bodyweights', 'snapshots']) {
    assertEqual(await db.getAll(s), v1[s], `${s} unchanged after the update`);
  }
  const byKey = (list) => [...list].sort((x, y) => (x.key < y.key ? -1 : 1));
  assertEqual(byKey(await db.getAll('meta')), byKey(v1.meta), 'settings, backup date and unsaved draft unchanged');
  assertEqual(await db.getAll('plans'), [], 'new workouts store exists and is empty');
  assertEqual((await db.getByClient('workouts', 'm1abc-xyz1')).map((w) => w.id).sort(), ['w-1', 'w-2'], 'sessions still found by client');
  const d = await db.openDB();
  assert(d.version === 2, `database is now version 2 (got ${d.version})`);

  // The update must not break backups or the old snapshots.
  const file = throughFile(await buildBackup());
  assert(file.formatVersion === FORMAT_VERSION && Array.isArray(file.data.plans), 'new backups include workouts');
  assertEqual(file.data.workouts, v1.workouts, 'sessions in the backup unchanged');
  const snaps = await listAutoSnapshots();
  assert(snaps.length === 1 && snaps[0].counts.plans === 0, 'old snapshot listed (no workouts in it)');
  await restoreAutoSnapshot(snaps[0].id);
  assertEqual(await db.getAll('clients'), v1.clients.slice(0, 1), 'old snapshot restores');
  await undoLastImport();
  assertEqual(await db.getAll('workouts'), v1.workouts, 'undo brings the updated data back');
});

await test('Import: an old backup file (format 1, no workouts) still imports', async () => {
  await freshDb();
  await seed(sampleData('n'));
  const old = sampleData('o');
  delete old.plans;
  const file = throughFile({ app: APP_ID, formatVersion: 1, exportedAt: '2026-11-01T09:00:00.000Z', settings: { unit: 'lb' }, data: old });
  const v = validateBackup(file);
  assert(v.ok, (v.errors || []).join('; '));
  assert(v.counts.plans === 0, 'no workouts counted');
  await restoreBackup(file);
  const now = await readAll();
  assertEqual({ clients: now.clients, workouts: now.workouts, bodyweights: now.bodyweights }, old, 'records restored exactly');
  assertEqual(now.plans, [], 'old file has no workouts, so none after the restore (undo is available)');
  await undoLastImport();
  assertEqual(await readAll(), sampleData('n'), 'undo puts the workouts back');
});

await test('Export → import keeps workouts exactly, including their order', async () => {
  await freshDb();
  const data = sampleData('r');
  data.plans.push({ id: 'r-p3', clientId: 'r-c1', name: 'Upper', exercises: ['Bench press', 'Row', 'Curl'], order: 1, createdAt: 9, updatedAt: 9 });
  await seed(data);
  const file = throughFile(await buildBackup());
  await freshDb();
  await restoreBackup(file);
  assertEqual(await readAll(), data, 'everything identical after export and import');
});

await test('Validation rejects damaged workouts', () => {
  const cases = {
    'not a list': (d) => { d.plans = 'Push'; },
    'unknown client': (d) => { d.plans[0].clientId = 'nobody'; },
    'no name': (d) => { d.plans[0].name = '  '; },
    'bad exercise': (d) => { d.plans[0].exercises = ['Squat', 5]; },
    'duplicate id': (d) => { d.plans[1].id = d.plans[0].id; },
    'bad position': (d) => { d.plans[0].order = 'first'; },
    'format 2 without a workouts list': (d) => { d.plans = undefined; },
  };
  for (const [label, damage] of Object.entries(cases)) {
    const data = sampleData('v');
    damage(data);
    assert(!validateBackup(throughFile(wrap(data))).ok, `should reject: ${label}`);
  }
});

await test('Deleting a client deletes their workouts (and from snapshots)', async () => {
  await freshDb();
  await seed(sampleData('d'));
  await takeAutoSnapshot('Before', 'd-c1');
  await db.deleteClientCascade('d-c1');
  assertEqual((await db.getAll('plans')).map((p) => p.id), ['d-p2'], 'only the other client\'s workout is left');
  for (const s of await db.getAll('snapshots')) {
    assert(!s.backup.data.plans.some((p) => p.clientId === 'd-c1'), 'removed from snapshot');
  }
});

const S = (id, date, unit, exercises, createdAt = 1) => ({ id, clientId: 'c', date, unit, note: '', createdAt, exercises });

await test('Last done: Today / 2w ago / Never, ignoring capitals and future dates', () => {
  const sessions = [
    S('a', '2026-11-20', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 100 }] }]),
    S('b', '2026-12-06', 'kg', [{ name: 'bench press ', sets: [] }]),
    S('c', '2026-12-20', 'kg', [{ name: 'Squat', sets: [] }]), // in the future
  ];
  const now = new Date(2026, 11, 6, 12);
  assert(lastDone(sessions, 'Bench  Press', '2026-12-06') === '2026-12-06', 'matched despite capitals and spaces');
  assert(relativeDate(lastDone(sessions, 'Bench Press', '2026-12-06'), now) === 'Today');
  assert(relativeDate(lastDone(sessions, 'squat', '2026-12-06'), now) === '2w ago', 'future session ignored');
  assert(lastDone(sessions, 'Deadlift', '2026-12-06') === null, 'never done');
});

await test('All exercises and exercise history: newest first, grouped by name', () => {
  const sessions = [
    S('a', '2026-11-20', 'kg', [{ name: 'squat', sets: [{ reps: 5, weight: 100 }] }]),
    S('b', '2026-12-01', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 105 }] }, { name: 'Row', sets: [] }, { name: 'Squat', sets: [{ reps: 3, weight: 110 }] }]),
  ];
  const list = loggedExercises(sessions, '2026-12-06');
  assertEqual(list.map((x) => [x.name, x.count, x.lastDate]), [['Row', 1, '2026-12-01'], ['Squat', 2, '2026-12-01']], 'latest spelling, counts');
  const h = exerciseHistory(sessions, 'SQUAT', '2026-12-06');
  assertEqual(h.map((x) => [x.sessionId, x.sets.length]), [['b', 2], ['a', 1]], 'newest first, both entries in one session joined');
  const withFuture = [...sessions, S('f', '2026-12-25', 'kg', [{ name: 'Squat', sets: [{ reps: 1, weight: 200 }] }, { name: 'Sprint', sets: [] }])];
  assertEqual(exerciseHistory(withFuture, 'Squat', '2026-12-06').map((x) => x.sessionId), ['b', 'a'], 'future session not in history');
  assert(!loggedExercises(withFuture, '2026-12-06').some((x) => x.name === 'Sprint'), 'future-only exercise not listed');
  assert(loggedExercises(withFuture, '2026-12-06').find((x) => x.name === 'Squat').count === 2, 'future session not counted');
});

await test('Timed sets: names, boxes, totals, records, summaries and backups', async () => {
  for (const n of ['Plank', 'side plank', 'Wall Sit', 'Hollow Hold', 'Treadmill', 'Assault Bike', 'Weighted  Plank']) assert(isTimedName(n), n);
  for (const n of ['Plank Row', 'Hang Clean', 'Household', 'Bike Crunch', 'Bicycle Crunch', 'Back Squat', 'Hold Up Press']) assert(!isTimedName(n), n);
  assertEqual([wantsTime('Plank', []), wantsTime('Plank', [{ reps: 45 }]), wantsTime('Squat', [{ secs: 30 }]), wantsTime('Plank', [{ secs: 30 }, { reps: 5 }])], [true, true, true, false], 'which box to show');
  assertEqual([45, 60, 90, 1200].map(fmtSecs), ['45\u00a0s', '1:00\u00a0min', '1:30\u00a0min', '20:00\u00a0min'], 'shown');
  assertEqual([['', ''], ['1', '30'], ['', '90'], ['20', ''], ['0', '0'], ['x', ''], ['999', '']].map((x) => readTime(...x)).map((r) => (r.ok ? r.value : 'no')), [null, 90, 90, 1200, 'no', 'no', 'no'], 'typed');
  const ses = (date, sets) => ({ id: date, clientId: 'a', date, unit: 'kg', exercises: [{ name: 'Plank', sets }] });
  const t = (secs, at, weight = null) => ({ reps: null, weight, secs, at });
  const list = [ses('2026-12-01', [t(30, 1), t(40, 2)]), ses('2026-12-05', [t(50, 3), t(45, 4)])];
  const rec = exerciseRecords(list, 'Plank', 'kg', '2026-12-06');
  assertEqual([rec.best.secs.value, rec.best.daySecs.value, rec.prSets.size, rec.prDays.size, rec.best.setVolume], [50, 95, 2, 0, null], 'records');
  const c = compareLatest(exerciseHistory(list, 'Plank', '2026-12-06'), 'kg', '2026-12-06');
  assertEqual([c.timed, c.time.diff, c.longest.diff, c.sets.dir], [true, 25, 10, 'same'], 'compared');
  const sum = daySummary(list, '2026-12-05', 'kg', '2026-12-06');
  assertEqual([sum.sets, sum.reps, sum.volume, setsSummaryLines(sum.details[0].sets, 'kg')], [2, 0, 0, ['50\u00a0s, 45\u00a0s']], 'the day');
  assertEqual(setsSummaryLines([t(45, 1, 10), t(45, 2, 10)], 'kg'), ['2 sets: 45\u00a0s 10 kg'], 'with weight');
  assertEqual(addSetToToday(list, { clientId: 'a', name: 'plank', set: t(60, 9), unit: 'kg', today: '2026-12-05', newId: () => 'n', now: 9 }).exercises[0].sets[2], { reps: null, weight: null, secs: 60, at: 9 }, 'added');
  const old = [ses('2026-12-02', [{ reps: 45, weight: 0, at: 5, note: 'x' }, t(20, 6)]), { ...ses('2026-12-03', [{ reps: 9, weight: 1 }]), clientId: 'b' }];
  assertEqual(repsToTime(old, 'a', 'PLANK', 1, 7).map((w) => w.exercises[0].sets), [[{ reps: null, weight: 0, at: 5, note: 'x', secs: 45 }, t(20, 6)]], 'reps were seconds');
  assertEqual(repsToTime(old, 'a', 'Plank', 60, 7)[0].exercises[0].sets[0].secs, 2700, 'or minutes');
  assertEqual(old[0].exercises[0].sets[0].reps, 45, 'original kept');
  await freshDb();
  const data = sampleData('t');
  data.workouts[0].exercises.push({ name: 'Plank', sets: [t(45, 5)] });
  await seed(data);
  const file = throughFile(await buildBackup());
  await freshDb();
  await restoreBackup(file);
  assertEqual(await readAll(), data, 'backup and restore');
  for (const bad of [0, -5, 1.5, '45', 99999]) { const f = throughFile(wrap(data)); f.data.workouts[0].exercises.at(-1).sets[0].secs = bad; assert(!validateBackup(f).ok, `accepted ${bad}`); }
});

await test('Compared to previous: during a session, set for set; whole sessions once it is over', () => {
  const s = (reps, weight) => ({ reps, weight });
  const h = [{ date: '2026-12-06', unit: 'kg', sets: [s(10, 50)] }, { date: '2026-12-01', unit: 'kg', sets: [s(10, 45), s(8, 50), s(6, 50)] }];
  let c = compareLatest(h, 'kg', '2026-12-06', true);
  assertEqual([c.partial, c.reps.diff, c.volume.pct, c.perRep.diff], [{ done: 1, all: 3 }, 0, 11, 5], 'set 1 against set 1');
  c = compareLatest(h, 'kg', '2026-12-06', false);
  assertEqual([c.partial, c.sets.diff], [null, -2], 'ended: whole session');
  c = compareLatest([{ ...h[0], date: '2026-12-05' }, h[1]], 'kg', '2026-12-06', true);
  assertEqual(c.partial, null, 'an earlier day is finished');
  c = compareLatest([{ ...h[0], sets: [...h[1].sets, s(5, 50)] }, h[1]], 'kg', '2026-12-06', true);
  assertEqual([c.partial, c.sets.diff], [null, 1], 'more sets than last time: all of them');
});

await test('Rename and merge: sessions, workouts, rest times and drafts together, nothing lost', () => {
  const st = (at, reps) => ({ reps, weight: 50, at, note: `n${at}` });
  const data = {
    clients: [{ id: 'a', restByExercise: { 'back squats': 90, 'back squat': 120, row: 30 } }, { id: 'b', restByExercise: { 'back squats': 45 } }],
    workouts: [
      { id: 'w1', clientId: 'a', exercises: [{ name: 'Back Squat', sets: [st(1, 5), st(4, 8)] }, { name: 'Row', sets: [st(2, 6)] }, { name: 'back  squats', sets: [st(3, 7)] }] },
      { id: 'w2', clientId: 'a', exercises: [{ name: 'Row', sets: [st(9, 1)] }] },
      { id: 'w3', clientId: 'b', exercises: [{ name: 'Back Squats', sets: [st(5, 9)] }] },
    ],
    plans: [{ id: 'p1', clientId: 'a', exercises: ['Back Squats', 'Row', 'Back Squat'] }, { id: 'p2', clientId: 'b', exercises: ['Back Squats'] }],
    drafts: [{ key: 'draft:a:w1', value: { date: 'x', exercises: [{ name: 'Back Squats', sets: [] }] } }],
  };
  const copy = JSON.stringify(data);
  const r = renameExercise(data, ['a'], 'Back Squats', 'Back Squat', 77);
  assertEqual(JSON.stringify(data), copy, 'originals not modified');
  assertEqual(r.workouts.map((w) => w.id), ['w1'], 'only what changes, only this client');
  assertEqual(r.workouts[0].exercises.map((e) => [e.name, e.sets.map((x) => x.reps)]), [['Back Squat', [5, 7, 8]], ['Row', [6]]], 'joined, sets in order of time');
  assertEqual(r.workouts[0].exercises[0].sets[1], st(3, 7), 'a set keeps its weight, time and note');
  assertEqual(r.plans.map((p) => p.exercises), [['Back Squat', 'Row']], 'not twice in a workout');
  assertEqual(r.clients[0].restByExercise, { row: 30, 'back squat': 120 }, 'the kept exercise keeps its rest');
  assertEqual(r.meta[0].value, { date: 'x', exercises: [{ name: 'Back Squat', sets: [] }] }, 'draft');
  const all = renameExercise(data, ['a', 'b'], 'back squats', 'Pause Squat', 77);
  assertEqual([all.workouts.length, all.plans.length, all.clients[1].restByExercise], [2, 2, { 'pause squat': 45 }], 'all clients');
  const caps = renameExercise(data, ['a'], 'row', 'ROW', 77);
  assertEqual([caps.workouts.length, caps.clients.length, caps.workouts[1].exercises[0].name], [2, 0, 'ROW'], 'capital letters only');
});

await test('Look-alike names are pointed out, different exercises are not', () => {
  const pairs = (names, no) => similarExercises(names.map((name, i) => ({ name, key: exerciseKey(name), count: names.length - i })), no).map((p) => [p.other, p.keep]);
  assertEqual(pairs(['Back Squat', 'Back Squats']), [['Back Squats', 'Back Squat']], 'plural');
  for (const other of ['Back Sqaut', 'Back Squt', 'back-squat', 'Backsquat', 'Back Squatt']) assertEqual(pairs(['Back Squat', other]).length, 1, other);
  assertEqual(pairs(['Incline Press', 'Decline Press', 'Leg Press', 'Leg Curl', 'Dip', 'Hip', 'Row 1', 'Row 2', 'Front Raise', 'Front Squat', 'Dumbbell Row', 'Barbell Row', 'Single Leg Press 1', 'Single Leg Press 2']), [], 'different exercises');
  assertEqual(pairs(['Back Squat', 'Back Squats'], ['back squat|back squats']), [], 'told they are different');
  const lib = similarExercises(EXERCISE_LIBRARY.map((name) => ({ name, key: exerciseKey(name), count: 1 })));
  assertEqual(lib.map((p) => p.id), [], 'none in the built-in list');
});

await test('Compared to previous: sets, reps, volume, weight per rep with change and %', () => {
  const history = [
    { sessionId: 'n', date: '2026-12-05', unit: 'kg', sets: [{ reps: 10, weight: 50 }, { reps: 10, weight: 50 }, { reps: 8, weight: null }] },
    { sessionId: 'p', date: '2026-12-01', unit: 'lb', sets: [{ reps: 10, weight: 100 }, { reps: 10, weight: 100 }] },
  ];
  const c = compareLatest(history, 'kg', '2026-12-06');
  assert(c.sets.now === 3 && c.sets.before === 2 && c.sets.diff === 1 && c.sets.pct === 50 && c.sets.dir === 'up', 'sets');
  assert(c.reps.now === 28 && c.reps.before === 20 && c.reps.pct === 40, 'reps include sets without weight');
  assert(c.volume.now === 1000 && Math.abs(c.volume.before - 907.18) < 0.01 && c.volume.dir === 'up' && c.volume.pct === 10, 'volume converted from lb');
  assert(c.perRep.now === 50 && c.perRep.diff === 4.6 && c.perRep.dir === 'up', 'per rep uses weighted sets only');
  const same = compareLatest([history[0], { ...history[0], sessionId: 'x', date: '2026-12-02' }], 'kg', '2026-12-06');
  assert(same.volume.dir === 'same' && same.volume.pct === 0, 'no change is grey');
  const worse = compareLatest([history[1], { ...history[0], date: '2026-11-01' }], 'kg', '2026-12-06');
  assert(worse.reps.dir === 'down' && worse.reps.pct === -29, 'worse is down');
  assert(compareLatest(history.slice(0, 1), 'kg', '2026-12-06') === null, 'needs two sessions');
  assert(compareLatest([{ ...history[0], date: '2026-12-25' }, history[1]], 'kg', '2026-12-06') === null, 'future session not compared');
  const zero = compareLatest([history[0], { sessionId: 'z', date: '2026-11-01', unit: 'kg', sets: [{ reps: 5, weight: null }] }], 'kg', '2026-12-06');
  assert(zero.volume.pct === null && zero.volume.dir === 'up' && zero.perRep.diff === null, 'no % from zero; no per-rep without weights');
});

await test('Typo check: more than 3× or less than 1/3 of last time is flagged', () => {
  const sessions = [
    S('a', '2026-11-20', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 20 }, { reps: 5, weight: 100 }] }], 1),
    S('b', '2026-12-01', 'lb', [{ name: 'Bench press', sets: [{ reps: 8, weight: 100 }] }], 2),
  ];
  const at = { date: '2026-12-06' };
  // The two bugs from live testing: 10 typed into "8" became 108; 55 into "50" became 5550.
  const typo = unusualSets([{ name: 'squat', sets: [{ reps: 5, weight: 20 }, { reps: 108, weight: 5550 }] }], 'kg', sessions, at);
  assertEqual(typo.map((o) => [o.set, o.field, o.value, o.previous, o.direction]), [[1, 'reps', 108, 5, 'higher'], [1, 'weight', 5550, 100, 'higher']], 'set 2 compared with set 2');
  assert(unusualSets([{ name: 'Squat', sets: [{ reps: 5, weight: 25 }, { reps: 6, weight: 110 }] }], 'kg', sessions, at).length === 0, 'normal progress: nothing flagged');
  assert(unusualSets([{ name: 'Squat', sets: [{ reps: 5, weight: 60 }] }], 'kg', sessions, at).length === 0, 'exactly 3×: not flagged');
  const low = unusualSets([{ name: 'Squat', sets: [{ reps: 1, weight: 20 }] }], 'kg', sessions, at);
  assert(low.length === 1 && low[0].field === 'reps' && low[0].direction === 'lower', 'under 1/3: lower');
  const extra = unusualSets([{ name: 'Squat', sets: [{ reps: 5, weight: 20 }, { reps: 5, weight: 100 }, { reps: 5, weight: 10 }] }], 'kg', sessions, at);
  assert(extra.length === 1 && extra[0].set === 2 && extra[0].previous === 100, 'extra sets compared with last time\'s last set');
  const conv = unusualSets([{ name: 'Bench press', sets: [{ reps: 8, weight: 45 }, ] }], 'kg', sessions, at);
  assert(conv.length === 0, '45 kg vs 100 lb (45.4 kg): units converted');
  assert(unusualSets([{ name: 'Bench press', sets: [{ reps: 8, weight: 450 }] }], 'kg', sessions, at)[0].previous === 45.36, 'previous shown in the session unit');
  assert(unusualSets([{ name: 'Deadlift', sets: [{ reps: 5, weight: 500 }] }], 'kg', sessions, at).length === 0, 'never done before: nothing to compare');
  assert(unusualSets([{ name: 'Squat', sets: [{ reps: null, weight: 0 }] }], 'kg', sessions, at).length === 0, 'empty or zero not compared');
  assert(previousSets(sessions, 'Squat', { date: '2026-11-20', excludeId: 'a' }) === null, 'editing a session never compares it with itself');
  assert(previousSets(sessions, 'Squat', { date: '2026-11-01' }) === null, 'later sessions are not "last time"');
  const sameDay = [
    S('m', '2026-12-06', 'kg', [{ name: 'Row', sets: [{ reps: 10, weight: 30 }] }], 100),
    S('e', '2026-12-06', 'kg', [{ name: 'Row', sets: [{ reps: 10, weight: 90 }] }], 200),
  ];
  assert(previousSets(sameDay, 'Row', { date: '2026-12-06', excludeId: 'm', createdAt: 100 }) === null, 'editing the morning session: the evening one is not "last time"');
  assert(previousSets(sameDay, 'Row', { date: '2026-12-06', excludeId: 'e', createdAt: 200 }).sets[0].weight === 30, 'editing the evening session: the morning one is');
  assert(previousSets(sameDay, 'Row', { date: '2026-12-06' }).sets[0].weight === 90, 'a new session: the latest one that day');
});

await test('Quick "+" set: added to today\'s session, or a new session is started', () => {
  let n = 0;
  const opts = { clientId: 'c', name: 'Squat', set: { reps: 5, weight: 100 }, unit: 'kg', today: '2026-12-06', newId: () => `new-${++n}`, now: 50 };
  const fresh = addSetToToday([S('old', '2026-12-01', 'kg', [])], opts);
  assert(fresh.id === 'new-1' && fresh.date === '2026-12-06' && fresh.clientId === 'c', 'new session today');
  assertEqual(fresh.exercises, [{ name: 'Squat', sets: [{ reps: 5, weight: 100 }] }]);
  const today = S('t', '2026-12-06', 'lb', [{ name: 'squat', sets: [{ reps: 5, weight: 200 }] }, { name: 'Row', sets: [] }]);
  const added = addSetToToday([today], opts);
  assert(added.id === 't', 'same session');
  assertEqual(added.exercises[0].sets, [{ reps: 5, weight: 200 }, { reps: 5, weight: 220.46 }], 'appended, converted to the session\'s unit');
  assert(today.exercises[0].sets.length === 1, 'original not changed until saved');
  const other = addSetToToday([today], { ...opts, name: 'Deadlift' });
  assertEqual(other.exercises.map((e) => e.name), ['squat', 'Row', 'Deadlift'], 'new exercise added at the end');
  const bw = addSetToToday([today], { ...opts, set: { reps: 12, weight: null } });
  assertEqual(bw.exercises[0].sets[1], { reps: 12, weight: null }, 'set without weight');
});

// ---------- One exercise at a time: set times, days, rest timer ----------

await test('Rest timer: counts from the clock, so it is right after the phone was locked', () => {
  const t = startRest({ now: 1000000, duration: 90, exercise: 'Squat', clientId: 'c' });
  assert(t.endsAt === 1000000 + 90000 && t.duration === 90, 'ends 90 s after the set');
  assert(remainingMs(t, 1000000) === 90000 && fractionLeft(t, 1000000) === 1, 'full at the start');
  assert(fmtCountdown(remainingMs(t, 1000000 + 400)) === '1:30', 'shows 1:30 for the first second');
  // No ticks happen while locked: 70 s later the time left is still correct.
  assert(fmtCountdown(remainingMs(t, 1000000 + 70000)) === '0:20', 'after 70 s locked: 0:20');
  assert(Math.abs(fractionLeft(t, 1000000 + 45000) - 0.5) < 1e-9, 'ring half way');
  assert(remainingMs(t, 1000000 + 600000) === 0 && fmtCountdown(0) === '0:00', 'unlocked long after: done, never negative');
  assert(startRest({ now: 0, duration: 3 }).duration === 15 && startRest({ now: 0, duration: 99999 }).duration === 900, 'kept between 15 s and 15 min');
});

await test('Rest timer: +15 / −15, quick lengths, and rest shown between sets', () => {
  const t = startRest({ now: 0, duration: 90 });
  assert(adjustRest(t, 15, 10000).endsAt === 105000 && adjustRest(t, 15, 10000).duration === 105, '+15');
  assert(adjustRest(t, -15, 10000).endsAt === 75000, '−15');
  assert(adjustRest(t, -15, 80000).endsAt === 80000, '−15 near the end: ends now, not in the past');
  assert(adjustRest(startRest({ now: 0, duration: 15 }), -15, 1000).endsAt === 15000, 'never shorter than 15 s');
  const long = setRestLength(t, 120);
  assert(long.endsAt === 120000 && long.duration === 120 && long.startedAt === 0, '2 min counted from the set');
  assert(REST_DEFAULT === 60 && REST_CHOICES.join() === '60,90,120,180', 'default 60 s and quick choices');
  assert(REST_DEFAULT_CHOICES.join() === '30,45,60,90,120,180', 'Settings choices');
  assert(fmtRest(92000) === '1:32' && fmtRest(4400) === '0:04', 'rest 1:32');
});

await test('Exercise screen data: sets in order with times, rest between sets, sets before', () => {
  const sessions = [
    S('a', '2026-12-06', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 100, at: 1000 }, { reps: 5, weight: 100, at: 93000 }] }], 10),
    S('b', '2026-12-06', 'kg', [{ name: 'squat ', sets: [{ reps: 4, weight: 105, at: 200000 }] }, { name: 'Row', sets: [{ reps: 8, weight: 40 }] }], 20),
    S('old', '2026-11-29', 'lb', [{ name: 'Squat', sets: [{ reps: 5, weight: 200 }] }], 5),
    S('future', '2026-12-20', 'kg', [{ name: 'Squat', sets: [{ reps: 1, weight: 999 }] }], 30),
  ];
  const today = exerciseSets(sessions, 'SQUAT', '2026-12-06');
  assertEqual(today.map((x) => [x.sessionId, x.ex, x.idx, x.set.weight]), [['a', 0, 0, 100], ['a', 0, 1, 100], ['b', 0, 0, 105]], 'both sessions of the day, oldest first');
  assertEqual(restGaps(today), [null, 92000, 107000], 'rest before each set');
  const all = exerciseSets(sessions, 'Squat');
  assert(all[0].sessionId === 'old' && all[0].unit === 'lb', 'all days oldest first, with the unit');
  assert(restGaps(all)[1] === null, 'no rest across days');
  assertEqual(restGaps([{ date: 'd', set: { at: 0 } }, { date: 'd', set: { at: 2 * 3600000 } }, { date: 'd', set: {} }]), [null, null, null], 'over an hour, or no time saved: not shown');
  assertEqual(restGaps([{ date: 'd', set: { at: 0 } }, { date: 'd', set: { at: 10 * 60000 } }, { date: 'd', set: { at: 10 * 60000 + 22 * 60000 + 35000 } }]), [null, 600000, null], 'a 10-minute rest shows; a 22:35 break does not');
  assert(previousSet(sessions, 'Squat', null, '2026-12-06').set.weight === 105, 'hint: newest set (not the future one)');
  assert(previousSet(sessions, 'Squat', { sessionId: 'b', ex: 0, idx: 0 }, '2026-12-06').set.weight === 100, 'editing a set: the one before it');
  assert(previousSet(sessions, 'Squat', { sessionId: 'old', ex: 0, idx: 0 }, '2026-12-06') === null, 'the very first set: nothing before');
  assert(previousSet(sessions, 'Deadlift', null, '2026-12-06') === null, 'new exercise: no hint');
});

await test('Sessions tab: one row per day, several sessions on a day are shown together', () => {
  const sessions = [
    S('a', '2026-12-06', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 100 }] }], 10),
    S('b', '2026-12-06', 'lb', [{ name: 'squat', sets: [{ reps: 5, weight: 220 }] }, { name: 'Row', sets: [] }], 20),
    S('c', '2026-12-01', 'kg', [{ name: 'Bench', sets: [] }], 5),
  ];
  const days = groupDays(sessions);
  assertEqual(days.map((d) => d.date), ['2026-12-06', '2026-12-01'], 'newest day first');
  assertEqual(days[0].sessions.map((w) => w.id), ['a', 'b'], 'both sessions of the day');
  assertEqual(days[0].exercises, [{ name: 'Squat', sets: [{ reps: 5, weight: 100, unit: 'kg' }, { reps: 5, weight: 220, unit: 'lb' }] }, { name: 'Row', sets: [] }], 'same exercise merged, each set keeps its unit');
  assert(sessions[1].exercises[0].sets[0].unit === undefined, 'stored sessions not changed');
});

await test('Logging a set: its time is saved, and it goes into the day\'s newest session', () => {
  const opts = { clientId: 'c', name: 'Squat', set: { reps: 5, weight: 100, at: 1765000000000 }, unit: 'kg', today: '2026-12-06', newId: () => 'n', now: 50 };
  const morning = S('m', '2026-12-06', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 90 }] }], 10);
  const evening = S('e', '2026-12-06', 'kg', [{ name: 'Row', sets: [] }], 20);
  const added = addSetToToday([morning, evening], opts);
  assert(added.id === 'e', 'newest session of the day');
  assertEqual(added.exercises[1], { name: 'Squat', sets: [{ reps: 5, weight: 100, at: 1765000000000 }] }, 'time kept');
  const fresh = addSetToToday([], { ...opts, set: { reps: 5, weight: 100 } });
  assert(!('at' in fresh.exercises[0].sets[0]), 'no time given: none added');
});

await test('Snapshots: a day\'s sets for one client count as one change', async () => {
  await freshDb();
  await seed(sampleData('k'));
  await takeAutoSnapshot('Client added', 'k-c1');
  const first = await takeAutoSnapshot('Sets logged', 'k-c1', 'sets:k-c1:2026-12-06');
  assert(first.coalesced === false, 'first set: a new snapshot');
  await db.put('workouts', { id: 'k-w9', clientId: 'k-c1', date: '2026-12-06', unit: 'kg', note: '', createdAt: 9, updatedAt: 9, exercises: [{ name: 'Row', sets: [{ reps: 8, weight: 40, at: 5 }] }] });
  const second = await takeAutoSnapshot('Sets logged', 'k-c1', 'sets:k-c1:2026-12-06');
  assert(second.coalesced === true, 'next set the same day: same snapshot');
  let snaps = await listAutoSnapshots();
  assert(snaps.length === 2, `still 2 snapshots (got ${snaps.length})`);
  assert(snaps[0].counts.workouts === 3 && snaps[1].counts.workouts === 2, 'the newest holds the latest sets, the older one is untouched');
  await takeAutoSnapshot('Client edited', 'k-c1');
  const third = await takeAutoSnapshot('Sets logged', 'k-c1', 'sets:k-c1:2026-12-06');
  assert(third.coalesced === false, 'after another change: a new snapshot again');
  snaps = await listAutoSnapshots();
  assert(snaps.length === 4, 'four snapshots');
});

await test('Validation: set times must be real times; sets without one are fine', () => {
  const ok = sampleData('t');
  ok.workouts[0].exercises[0].sets[0].at = 1765000000000;
  assert(validateBackup(wrap(ok)).ok, 'a set with a time');
  const d = sampleData('t');
  d.workouts[0].exercises[0].sets[0].at = '12:30';
  assert(!validateBackup(wrap(d)).ok, 'text time rejected');
  d.workouts[0].exercises[0].sets[0].at = -5;
  assert(!validateBackup(wrap(d)).ok, 'negative time rejected');
  d.workouts[0].exercises[0].sets[0].at = 0;
  assert(!validateBackup(wrap(d)).ok, 'zero time rejected');
});

await test('Old days with several sessions count as one day (compare, month totals, exercise list)', () => {
  const sessions = [
    S('m', '2026-12-05', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 100 }] }], 10),
    S('e', '2026-12-05', 'lb', [{ name: 'squat', sets: [{ reps: 5, weight: 220.46 }] }], 20),
    S('p', '2026-12-01', 'kg', [{ name: 'Squat', sets: [{ reps: 5, weight: 90 }] }], 5),
  ];
  const h = exerciseHistory(sessions, 'Squat', '2026-12-06');
  assertEqual(h.map((x) => [x.date, x.sessionId, x.sets.length]), [['2026-12-05', 'e', 2], ['2026-12-01', 'p', 1]], 'one entry per day');
  const c = compareLatest(h, 'kg', '2026-12-06');
  assert(c.sets.now === 2 && c.sets.before === 1, 'the latest day vs the day before, not two sessions of one day');
  assert(Math.abs(c.volume.now - 1000) < 0.01 && c.volume.before === 450, 'sets in lb converted on their own');
  assert(monthStats(sessions, 'kg', new Date(2026, 11, 6)).sessions === 2, 'month: 2 days, not 3 records');
  assert(loggedExercises(sessions, '2026-12-06')[0].count === 2, 'exercise list: done on 2 days');
});

// Builds a database exactly as the previous version (before one-exercise-at-a-time) left it.
function realisticV2Data() {
  const v1 = realisticV1Data();
  const workouts = [
    ...v1.workouts,
    // Two sessions on the same day (the old app allowed it), sets without times
    { id: 'w-4', clientId: 'm1abc-xyz1', date: '2026-12-05', unit: 'kg', note: 'Morning', createdAt: 1764920000000, updatedAt: 1764920000000,
      exercises: [{ name: 'Bench Press', sets: [{ reps: 8, weight: 45 }, { reps: 7, weight: 45 }] }] },
    { id: 'w-5', clientId: 'm1abc-xyz1', date: '2026-12-05', unit: 'lb', note: 'Evening top-up', createdAt: 1764950000000, updatedAt: 1764950000000,
      exercises: [{ name: 'bench press', sets: [{ reps: 10, weight: 95 }] }, { name: 'Plank', sets: [{ reps: 60, weight: null }] }] },
  ];
  const plans = [
    { id: 'p-1', clientId: 'm1abc-xyz1', name: 'Upper', exercises: ['Bench Press', 'Assisted pull-up', 'Plank'], order: 0, createdAt: 1764700000000, updatedAt: 1764700000000 },
    { id: 'p-2', clientId: 'm1abd-xyz2', name: 'Legs', exercises: ['Squat'], order: 0, createdAt: 1764700000001, updatedAt: 1764700000001 },
  ];
  const meta = [...v1.meta, { key: 'draft:m1abc-xyz1:w-2', value: { date: '2026-12-02', unit: 'kg', note: 'half edited', exercises: [{ name: 'bench press', sets: [{ reps: 8, weight: 47.5 }] }] } }];
  return { ...v1, workouts, plans, meta };
}

await test('Update: existing sessions, sets, workouts and settings are unchanged by the new logging', async () => {
  await freshDb();
  const v2 = realisticV2Data();
  const raw = await openRaw(2, (d) => {
    d.createObjectStore('clients', { keyPath: 'id' });
    d.createObjectStore('workouts', { keyPath: 'id' }).createIndex('clientId', 'clientId');
    d.createObjectStore('bodyweights', { keyPath: 'id' }).createIndex('clientId', 'clientId');
    d.createObjectStore('plans', { keyPath: 'id' }).createIndex('clientId', 'clientId');
    d.createObjectStore('meta', { keyPath: 'key' });
    d.createObjectStore('snapshots', { keyPath: 'id' });
  });
  await rawPutAll(raw, v2);
  raw.close();

  db.useDatabase(TEST_DB);
  for (const s of ['clients', 'workouts', 'bodyweights', 'plans', 'snapshots']) assertEqual(await db.getAll(s), v2[s], `${s} unchanged`);
  const byKey = (list) => [...list].sort((x, y) => (x.key < y.key ? -1 : 1));
  assertEqual(byKey(await db.getAll('meta')), byKey(v2.meta), 'settings and unsaved drafts unchanged');

  // Old sessions show up in the new screens.
  const sarah = await db.getByClient('workouts', 'm1abc-xyz1');
  const days = groupDays(sarah);
  assertEqual(days.map((d) => d.date), ['2026-12-05', '2026-12-02', '2026-11-28'], 'one row per day');
  assert(days[0].sessions.length === 2 && days[0].exercises.length === 2 && days[0].exercises[0].sets.length === 3, 'two old sessions on one day shown together');
  const bench = exerciseSets(sarah, 'bench press');
  assert(bench.length === 7 && restGaps(bench).every((g) => g === null), 'all old bench sets listed; no rest shown (no times saved)');

  // Logging a new set that day only adds to the newest session; everything else stays the same.
  const changed = addSetToToday(sarah, { clientId: 'm1abc-xyz1', name: 'Bench Press', set: { reps: 6, weight: 100, at: 1764960000000 }, unit: 'lb', today: '2026-12-05', newId: () => 'x', now: 1764960000000 });
  assert(changed.id === 'w-5', 'added to the evening session');
  await db.put('workouts', changed);
  const after = await db.getAll('workouts');
  assertEqual(after.filter((w) => w.id !== 'w-5'), v2.workouts.filter((w) => w.id !== 'w-5'), 'other sessions untouched');
  const w5 = after.find((w) => w.id === 'w-5');
  const was = v2.workouts.find((w) => w.id === 'w-5');
  assertEqual(w5.exercises[0].sets, [...was.exercises[0].sets, { reps: 6, weight: 100, at: 1764960000000 }], 'only the new set appended, with its time');
  assertEqual(w5.exercises[1], was.exercises[1], 'other exercise in that session untouched');
  assert(w5.note === was.note && w5.date === was.date && w5.createdAt === was.createdAt, 'note, date, creation time kept');
});

await test('Update check: the app\'s build name matches the service worker\'s cache name', async () => {
  const sw = await (await fetch('../sw.js', { cache: 'no-store' })).text();
  const app = await (await fetch('../js/app.js', { cache: 'no-store' })).text();
  const cache = sw.match(/const CACHE = '([^']+)'/)?.[1];
  const build = app.match(/const APP_BUILD = '([^']+)'/)?.[1];
  assert(cache && cache === build, `sw.js CACHE (${cache}) and app.js APP_BUILD (${build}) must be the same, or "Update ready" would show every time`);
  assert(!sw.includes('fonts/'), 'no font file to download: the iPhone system font is used');
});

await test('Default rest time is in backups; older backups keep the current one', async () => {
  await freshDb();
  await seed(sampleData('d'));
  assert((await buildBackup()).settings.restDefault === 60, 'not set yet: 60 s in the backup');
  await db.setMeta('restDefault', 45);
  const file = throughFile(await buildBackup());
  assert(file.settings.restDefault === 45, 'chosen value in the backup');
  await db.setMeta('restDefault', 120);
  await restoreBackup(file);
  assert((await db.getMeta('restDefault')) === 45, 'restored from the file');
  await undoLastImport();
  assert((await db.getMeta('restDefault')) === 120, 'undo puts the previous value back');
  const old = throughFile(wrap(sampleData('o'))); // no restDefault in the file
  await restoreBackup(old);
  assert((await db.getMeta('restDefault')) === 120, 'older file: setting unchanged');
  const odd = throughFile({ ...wrap(sampleData('o')), settings: { unit: 'kg', restDefault: 7 } });
  assert(validateBackup(odd).ok && validateBackup(odd).restDefault === null, 'an unknown value is ignored, not imported');
});

await test('Records: heavier or bigger sets get a trophy, ties and the first set do not', () => {
  const S = (id, date, sets, unit = 'kg') => ({ id, clientId: 'c', date, unit, createdAt: Date.parse(date), exercises: [{ name: 'Bench', sets }] });
  const sessions = [
    S('a', '2026-12-01', [{ reps: 10, weight: 20 }, { reps: 10, weight: 20 }]),
    S('b', '2026-12-03', [{ reps: 8, weight: 25 }, { reps: 10, weight: 20 }]),
    S('c', '2026-12-05', [{ reps: 12, weight: 20 }, { reps: 10, weight: 28 }]),
    S('d', '2026-12-09', [{ reps: 20, weight: 50 }]), // future: ignored
  ];
  const r = exerciseRecords(sessions, 'bench', 'kg', '2026-12-07');
  assertEqual([...r.prSets].sort(), ['b:0:0', 'c:0:0', 'c:0:1'], 'heavier (25, then 28 kg) and bigger set (12 × 20 = 240) are records; the 2nd 10 × 20 (a tie) is not');
  assertEqual([...r.prDays], ['2026-12-05'], 'only the day that beat every earlier day (520 > 400)');
  assertEqual(r.best.weight, { value: 28, date: '2026-12-05' }, 'heaviest weight');
  assertEqual(r.best.reps, { value: 12, date: '2026-12-05' }, 'most reps');
  assertEqual(r.best.dayVolume, { value: 520, date: '2026-12-05' }, 'best day volume');
  assertEqual(r.days.length, 3, 'chart has one point per past day');
  const lb = exerciseRecords([S('a', '2026-12-01', [{ reps: 5, weight: 100 }], 'lb'), S('b', '2026-12-02', [{ reps: 5, weight: 50 }])], 'Bench', 'kg', '2026-12-07');
  assertEqual([...lb.prSets], ['b:0:0'], 'weights in lb and kg are compared in the same unit (50 kg > 100 lb)');
});

await test('Exercise suggestions: client first, then the built-in list; short forms work', () => {
  const names = (known, q, o) => suggestExercises(known, q, o).map((m) => m.name);
  assert(EXERCISE_LIBRARY.length >= 150, 'a good-sized built-in list');
  assertEqual(names(['Supine Press'], ''), ['Supine Press'], 'empty box: only this client\'s exercises');
  assertEqual(names([], 'bench')[0], 'Barbell Bench Press', 'most common match first');
  assertEqual(names(['incline db press'], 'incline db')[0], 'incline db press', 'client\'s own name first, short form typed as-is');
  assert(names([], 'db curl').includes('Dumbbell Curl'), '"db" means dumbbell');
  assertEqual(names([], 'rdl')[0], 'Romanian Deadlift', '"rdl"');
  assert(!names([], 'lat', { exclude: ['Lat Pulldown'] }).includes('Lat Pulldown'), 'exercises already in the workout are left out');
  assertEqual(names(['Lat Pulldown'], 'lat pull').filter((n) => n === 'Lat Pulldown').length, 1, 'no duplicates between client and built-in list');
});

await test('Today summary: totals, session time, average rest, PRs and set details', () => {
  const t0 = Date.parse('2026-12-07T15:00:00');
  const at = (m) => t0 + m * 60000;
  const S = (id, date, exercises) => ({ id, clientId: 'c', date, unit: 'kg', createdAt: t0, exercises });
  const sessions = [
    S('old', '2026-12-05', [{ name: 'Supine Press', sets: [{ reps: 6, weight: 38, at: at(-2880) }] }]),
    S('a', '2026-12-07', [
      { name: 'incline db press', sets: [{ reps: 6, weight: 36, at: at(0) }, { reps: 5, weight: 36, at: at(4) }] },
      { name: 'Supine Press', sets: [{ reps: 6, weight: 40, at: at(10) }, { reps: 6, weight: 40, at: at(14) }] },
    ]),
  ];
  const d = daySummary(sessions, '2026-12-07', 'kg', '2026-12-07');
  assertEqual([d.sets, d.reps, d.exercises, d.volume], [4, 23, 2, 876], 'sets, reps, exercises, volume');
  assertEqual(d.sessionMs, 14 * 60000, 'first set to last set');
  assertEqual(d.avgRestMs, Math.round((14 * 60000) / 3), 'average gap between sets');
  assertEqual(d.prs, 1, '40 kg beats the earlier 38 kg; the repeat at 40 is not a new record');
  assertEqual(setsSummaryLines(d.details[0].sets, 'kg'), ['36 kg: 6, 5 rep'], 'same weight');
  assertEqual(setsSummaryLines(d.details[1].sets, 'kg'), ['2 sets: 6 rep 40 kg'], 'same reps and weight');
  assertEqual(setsSummaryLines([{ reps: 8, weight: 70 }, { reps: 7, weight: 75 }], 'kg'), ['8 rep 70 kg', '7 rep 75 kg'], 'mixed');
  const empty = daySummary(sessions, '2026-12-06', 'kg', '2026-12-07');
  assertEqual([empty.sets, empty.sessionMs, empty.avgRestMs], [0, null, null], 'a day with nothing');
});

await test('Live session: starts with the first set, ends with End or an hour idle, a new set carries it on', () => {
  const t0 = Date.parse('2026-12-07T15:00:00');
  const min = 60000;
  const ids = ['s1'];
  const newId = () => ids.shift() || 'x';
  assert(sessionStatus([], 'c', '2026-12-07', t0) === null, 'no sets: no session');
  let w = addSetToToday([], { clientId: 'c', name: 'Row', set: { reps: 10, weight: 50, at: t0 }, unit: 'kg', today: '2026-12-07', newId, now: t0 });
  let st = sessionStatus([w], 'c', '2026-12-07', t0 + 5 * min);
  assertEqual([st.live, st.startedAt, st.endedAt], [true, t0, null], 'first set starts it');
  assert(sessionStatus([w], 'c', '2026-12-07', t0 + SESSION_IDLE_MS + 1).live === false, 'an hour with no set: over');
  assert(sessionStatus([w], 'other', '2026-12-07', t0) === null, 'other clients are separate');
  w = { ...w, endedAt: t0 + 20 * min };
  st = sessionStatus([w], 'c', '2026-12-07', t0 + 21 * min);
  assertEqual([st.live, st.endedAt], [false, t0 + 20 * min], 'End closes it');
  const sum = daySummary([w], '2026-12-07', 'kg', '2026-12-07');
  assertEqual([sum.sessionMs, sum.endedAt], [20 * min, t0 + 20 * min], 'session time runs to End');
  w = addSetToToday([w], { clientId: 'c', name: 'Row', set: { reps: 8, weight: 50, at: t0 + 30 * min }, unit: 'kg', today: '2026-12-07', newId, now: t0 + 30 * min });
  st = sessionStatus([w], 'c', '2026-12-07', t0 + 31 * min);
  assertEqual([st.live, w.endedAt, w.exercises[0].sets.length], [true, undefined, 2], 'a set after End carries it on');
  assertEqual(daySummary([w], '2026-12-07', 'kg', '2026-12-07').sessionMs, 30 * min, 'then first set to last set again');
  const file = wrap(sampleData('x'));
  file.data.workouts[0].endedAt = t0;
  assert(validateBackup(throughFile(file)).ok, 'a saved end time is fine in a backup');
  file.data.workouts[0].endedAt = 'soon';
  const bad = validateBackup(throughFile(file));
  assert(!bad.ok && bad.errors.some((e) => e.includes('end time')), 'a broken end time is caught in a backup');
});

await test('Set notes: saved with the set, kept in backups, a broken note is caught', () => {
  const t0 = Date.parse('2026-12-08T15:00:00');
  const w = addSetToToday([], { clientId: 'c', name: 'Row', set: { reps: 10, weight: 50, at: t0, note: 'slow tempo' }, unit: 'kg', today: '2026-12-08', newId: () => 'n1', now: t0 });
  assertEqual(w.exercises[0].sets[0], { reps: 10, weight: 50, at: t0, note: 'slow tempo' }, 'note saved');
  const w2 = addSetToToday([w], { clientId: 'c', name: 'Row', set: { reps: 8, weight: 50, at: t0 + 1 }, unit: 'kg', today: '2026-12-08', newId: () => 'n2', now: t0 + 1 });
  assert(!('note' in w2.exercises[0].sets[1]), 'no note: no note field');
  const file = wrap(sampleData('x'));
  file.data.workouts[0].exercises[0].sets[0].note = 'left knee sore';
  const ok = validateBackup(throughFile(file));
  assert(ok.ok, (ok.errors || []).join('; '));
  file.data.workouts[0].exercises[0].sets[0].note = 'x'.repeat(301);
  const bad = validateBackup(throughFile(file));
  assert(!bad.ok && bad.errors.some((e) => e.includes('invalid note')), 'a too-long note is caught');
});

await test('Cloud backup: recovery code', async () => {
  const code = await makeCode();
  assert(/^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/.test(code), code);
  assertEqual(await readCode(code), code, 'reads back');
  assertEqual(await readCode(` ${code.toLowerCase().replace(/-/g, ' ')} `), code, 'any case, spaces instead of dashes');
  assertEqual(await readCode(code.replace(/0/g, 'O').replace(/1/g, 'l')), code, 'O = 0 and l = 1');
  let caught = 0;
  for (let i = 0; i < 24; i++) { // one wrong letter at each place
    const c = code.replace(/-/g, '').split(''); c[i] = c[i] === '7' ? '8' : '7';
    if ((await readCode(c.join(''))) == null) caught += 1;
  }
  assert(caught >= 22, `typing mistakes caught: ${caught} of 24`);
  assertEqual([await readCode(''), await readCode('ABCD'), await readCode(code + 'A')], [null, null, null], 'wrong length');
  assert((await makeCode()) !== code, 'a new one every time');
});

await test('Cloud backup: keys must never change between versions (old backups would be locked)', async () => {
  const code = await makeCode(new Uint8Array(14).map((_, i) => i * 17));
  const k = await keysFor(code);
  assertEqual([code, k.vault, k.token], ['008J-4CT4-ANK7-F24S-NAXW-SQBT', '97eb7d296f385ea1adf4e0ecd6ba0605', '05d03b91cabd41ba7b03a0ba9fe9a21495c2c0c4d2640723392efd83d74ceb24'], 'same code, same address and token');
  assertEqual(await unseal(k, 'data', 'AQH6Qvy3Q80uzrxgSQE/sKg2vfJq2VWFYR8fDbVx5+qbmikdLUtEPJRYpjcTKngRSWpo2vdFxTC5h7TT973AHOE3poYU/BbboOJ2AdLX'), { hello: 'Hương', n: 42.5 }, 'a copy sealed by version 2.1.0 still opens');
});

await test('Cloud backup: only the right code opens a copy, and nothing readable is sent', async () => {
  const a = await keysFor(await makeCode()); const b = await keysFor(await makeCode());
  const data = { clients: [{ name: 'Hương', phone: '0901234567' }], big: 'squat '.repeat(20000) };
  const sealed = await seal(a, 'data', data);
  assertEqual(await unseal(a, 'data', sealed), data, 'comes back the same');
  assert(sealed.length < 5000, `compressed: ${sealed.length} characters`);
  assert(!atob(sealed).includes('0901234567') && !atob(sealed).includes('squat'), 'nothing readable');
  assert((await seal(a, 'data', data)) !== sealed, 'never the same twice');
  const fails = async (fn) => { try { await fn(); return false; } catch { return true; } };
  assert(await fails(() => unseal(b, 'data', sealed)), 'another code cannot open it');
  assert(await fails(() => unseal(a, 'label', sealed)), 'data cannot pose as a label');
  const broken = sealed.slice(0, 60) + (sealed[60] === 'A' ? 'B' : 'A') + sealed.slice(61);
  assert(await fails(() => unseal(a, 'data', broken)), 'a changed copy is refused');
});

await test('Every kind of change to the records is noticed (cloud backup)', async () => {
  let n = 0; db.onDataChange(() => { n += 1; });
  try {
    await db.put('clients', { id: 'hook', name: 'Hook' }); await db.putMany('plans', [{ id: 'hp', clientId: 'hook', name: 'P', exercises: [] }]);
    await db.putWithMeta('workouts', { id: 'hw', clientId: 'hook', date: '2026-12-01', unit: 'kg', exercises: [] }, []); await db.del('workouts', 'hw');
    assertEqual(n, 4, 'put, putMany, putWithMeta, del');
    await db.setMeta('unit', await db.getMeta('unit', 'kg')); assertEqual(n, 4, 'settings do not count');
    await db.deleteClientCascade('hook'); assertEqual(n, 5, 'deleting a client counts');
  } finally { db.onDataChange(null); }
});

await test('Search ignores accents', () => {
  assertEqual(['Hương', 'Diệp Anh', 'Đức', ' Chị Linh '].map(foldText), ['huong', 'diep anh', 'duc', 'chi linh'], 'Vietnamese names');
  assert(foldText('Tăng cơ mông').includes(foldText('co mong')), 'part of a goal');
});

await test('Workouts: last done and which one was done last time', () => {
  const plans = [
    { id: 'A', name: 'Push', exercises: ['Bench', 'Shoulder press', 'Dips'] },
    { id: 'B', name: 'Pull', exercises: ['Row', 'Lat pulldown'] },
    { id: 'C', name: 'Legs', exercises: ['Squat', 'Leg press'] },
  ];
  const day = (date, names, planId) => ({ id: date + (planId || ''), clientId: 'c', date, unit: 'kg', ...(planId ? { planId } : {}),
    exercises: names.map((n) => ({ name: n, sets: [{ reps: 5, weight: 50 }] })) });
  const sessions = [day('2026-12-01', ['bench', 'Shoulder Press']), day('2026-12-03', ['Row', 'Curl']), day('2026-12-05', ['Squat'], 'C'), day('2026-12-07', ['Bench'], 'A')];
  const h = planHistory(plans, sessions, '2026-12-07');
  assertEqual([h.lastDone.get('A'), h.lastDone.get('B'), h.lastDone.get('C')], ['2026-12-07', '2026-12-03', '2026-12-05'], 'last done dates');
  assertEqual([h.todayId, h.lastId], ['A', 'C'], 'today = Push (tagged), last time = Legs (tagged)');
  const h2 = planHistory(plans, sessions.slice(0, 2), '2026-12-07');
  assertEqual([h2.todayId, h2.lastId], [null, 'B'], 'untagged: matched by exercises');
  assertEqual(planHistory(plans, [day('2026-12-06', ['Curl'])], '2026-12-07').lastId, null, 'no matching workout');
  assertEqual([h.nextId, h2.nextId], [null, 'C'], 'next: none once one is done today; else the one after the last (Pull → Legs)');
  assertEqual(planHistory(plans, [day('2026-12-05', ['Squat'], 'C')], '2026-12-07').nextId, 'A', 'after the last one: back to the first');
  assertEqual(planHistory(plans, [], '2026-12-07').nextId, 'A', 'never trained: the first one');
  assertEqual(planHistory(plans, [day('2026-12-03', ['Row'], 'B'), day('2026-12-06', ['Curl'])], '2026-12-07').nextId, 'C', 'a free day in between does not reset the order');
  assertEqual(planHistory([{ id: 'E', name: 'Empty', exercises: [] }], [], '2026-12-07').nextId, null, 'an empty workout is never suggested');
});

await test('Package: every training day uses one session; deleting it gives it back', () => {
  const day = (date, id = date, clientId = 'a', sets = [{ reps: 5, weight: 50 }]) => ({ id, clientId, date, unit: 'kg', exercises: [{ name: 'Squat', sets }] });
  const c = { id: 'a', pack: { bought: [{ id: 'p1', n: 10, date: '2026-12-01' }], adjust: 0, missed: [] } };
  const today = '2026-12-10';
  const s = [day('2026-11-30'), day('2026-12-01'), day('2026-12-03'), day('2026-12-03', 'evening'), day('2026-12-05', 'x', 'b'), day('2026-12-06', 'empty', 'a', []), day('2026-12-10'), day('2026-12-20')];
  const st = packStatus(c, s, today);
  assertEqual([st.used, st.left, st.total], [3, 7, 10], 'not counted: before the package, 2nd session of a day, other clients, no sets, future');
  assertEqual([st.days.map((d) => d.date), st.days[0].no, st.next, st.todayCounted], [['2026-12-10', '2026-12-03', '2026-12-01'], { no: 3, of: 10 }, { no: 4, of: 10 }, true], 'days');
  assertEqual(packStatus(c, s.slice(0, 2), today).left, 9, 'fewer logged days: given back');
  assertEqual([packStatus({ id: 'a' }, s, today), packStatus({ id: 'a', pack: { bought: [] } }, s, today)], [null, null], 'no package');
});

await test('Package: missed days, corrections, renewals and going over', () => {
  const day = (n) => ({ id: `d${n}`, clientId: 'a', date: `2026-12-${String(n).padStart(2, '0')}`, unit: 'kg', exercises: [{ name: 'Squat', sets: [{ reps: 5, weight: 50 }] }] });
  const today = '2026-12-28';
  const pack = (over = {}) => ({ id: 'a', pack: { bought: [{ id: 'p1', n: 5, date: '2026-12-01' }], adjust: 0, missed: [], ...over } });
  const s = [day(2), day(4), day(6)];
  let st = packStatus(pack({ missed: ['2026-12-05', '2026-12-06', '2026-11-20'] }), s, today);
  assertEqual([st.used, st.left, st.low, st.out], [4, 1, true, false], 'a missed day counts once, never on a day that was trained or before the package');
  assertEqual(st.days.find((d) => d.date === '2026-12-05'), { date: '2026-12-05', missed: true, no: { no: 3, of: 5 }, over: false }, 'numbered in order of date');
  // "2 left" typed by hand, whatever is logged
  for (const left of [0, 2, 5]) assertEqual(packStatus(pack({ adjust: adjustFor(packStatus(pack({ adjust: -9 }), s, today), left) }), s, today).left, left, `set to ${left} by hand`);
  st = packStatus(pack({ adjust: 1 }), s, today);
  assertEqual(st.days.map((d) => d.no.no), [4, 3, 2], 'one used before Liftly: numbering starts at 2');
  st = packStatus(pack({ adjust: -1 }), s, today);
  assertEqual(st.days.map((d) => [d.no?.no ?? null, d.over]), [[2, false], [1, false], [null, false]], 'one logged that does not count');
  st = packStatus(pack({ adjust: 4 }), s, today);
  assertEqual([st.left, st.out, st.next, st.days.map((d) => d.over), st.current.used], [-2, true, null, [true, true, false], 5], 'two over');
  // Renewed while 2 over: they come off the new package. Oldest package is used up first.
  st = packStatus(pack({ adjust: 4, bought: [{ id: 'p2', n: 10, date: '2026-12-20' }, { id: 'p1', n: 5, date: '2026-12-01' }] }), s, today);
  assertEqual([st.left, st.first, st.current.id, st.current.used, st.next], [8, '2026-12-01', 'p2', 2, { no: 3, of: 10 }], 'carried into the renewal');
  // Renewed early: what is left carries over
  st = packStatus(pack({ bought: [{ id: 'p1', n: 5, date: '2026-12-01' }, { id: 'p2', n: 10, date: '2026-12-05' }] }), s, today);
  assertEqual([st.left, st.current.id, st.packs.map((p) => p.used)], [12, 'p1', [3, 0]], '2 of the old + 10 new');
});

await test('Package: number boxes and size buttons', () => {
  assertEqual(['20', ' 7 ', '0', '501', '', '2.5', '-1', '1e2', 'x'].map((t) => readCount(t, 0, 500)), [20, 7, 0, null, null, null, null, null, null], 'numbers');
  assertEqual(readCount('0', 1, 500), null, 'at least 1');
  assertEqual(commonSizes([]), [10, 20, 30, 50], 'usual sizes');
  assertEqual(commonSizes([{ pack: { bought: [{ n: 24 }, { n: 24 }, { n: 12 }] } }, {}]), [10, 12, 20, 24], 'the ones used most come in');
});

await test('Package: in backups, restored exactly; older files have none; a broken one is caught; gone with the client', async () => {
  await freshDb();
  const data = sampleData('k');
  data.clients[0].pack = { bought: [{ id: 'p1', n: 20, date: '2026-12-01' }], adjust: 3, missed: ['2026-12-04'] };
  await seed(data);
  await takeAutoSnapshot('with a package');
  const file = throughFile(await buildBackup());
  assertEqual(file.data.clients.find((c) => c.id === 'k-c1').pack, data.clients[0].pack, 'in the file');
  await freshDb();
  await restoreBackup(file);
  assertEqual(await readAll(), data, 'restored exactly');
  assert(validateBackup(throughFile(wrap(sampleData('o')))).ok, 'an older file without packages');
  const p = (over) => ({ bought: [{ id: 'p', n: 10, date: '2026-12-01' }], adjust: 0, missed: [], ...over });
  assert(validPack(p()) && validPack({ bought: p().bought }), 'good ones');
  for (const bad of [null, [], {}, p({ bought: [] }), p({ bought: [{ id: 'p', n: 0, date: '2026-12-01' }] }), p({ bought: [{ id: 'p', n: 2.5, date: '2026-12-01' }] }), p({ bought: [{ id: 'p', n: 5, date: '2026-02-30' }] }),
    p({ bought: [...p().bought, ...p().bought] }), p({ adjust: 'x' }), p({ missed: ['soon'] }), p({ missed: 3 })]) assert(!validPack(bad), `accepted: ${JSON.stringify(bad)}`);
  file.data.clients.find((c) => c.id === 'k-c1').pack.bought[0].n = -4;
  assert(!validateBackup(file).ok, 'a broken package stops the restore');
  await db.deleteClientCascade('k-c1');
  assert(!JSON.stringify([await readAll(), await db.getAll('snapshots')]).includes('2026-12-04'), 'deleted with the client, also from snapshots');
});

await test('Backups keep set times; old backups without times still import', async () => {
  await freshDb();
  const data = sampleData('z');
  data.workouts[0].exercises[0].sets[0].at = 1765000000000;
  data.workouts[0].exercises[0].sets[1].at = 1765000092000;
  await seed(data);
  const file = throughFile(await buildBackup());
  assert(file.data.workouts.find((w) => w.id === 'z-w1').exercises[0].sets[1].at === 1765000092000, 'time in the backup file');
  await freshDb();
  await restoreBackup(file);
  assertEqual(await readAll(), data, 'times restored exactly');
  // An old backup (before set times existed)
  const old = sampleData('y');
  const oldFile = throughFile(wrap(old));
  assert(validateBackup(oldFile).ok, 'old file valid');
  await restoreBackup(oldFile);
  assertEqual(await readAll(), old, 'old file restored exactly, no times invented');
});

// ---------------------------------------------------------------------------

db.testHooks.failNextReplace = false;
await freshDb();
db.closeDB();
const failed = results.filter((r) => !r).length;
const resultEl = document.getElementById('result');
resultEl.textContent = failed ? `FAILED: ${failed} of ${results.length} tests` : `ALL ${results.length} TESTS PASSED`;
resultEl.className = failed ? 'fail' : 'pass';
