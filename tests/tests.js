// Automated checks for the data layer: validation, backup/restore, undo, client separation.
// Open tests/ in a browser (via the local preview server) to run them.

import * as db from '../js/db.js';
import {
  APP_ID, FORMAT_VERSION, buildBackup, validateBackup, restoreBackup,
  undoLastImport, getImportSnapshotInfo, backupFileName, ValidationError,
  takeAutoSnapshot, listAutoSnapshots, restoreAutoSnapshot, backupStatus, markBackedUp, ensureBaselineSnapshot,
} from '../js/backup.js';
import { convert, fmtWeight, parseNumberInput } from '../js/units.js';
import { isDateStr, relativeDate } from '../js/util.js';
import {
  latestWorkout, repeatWorkoutData, workoutVolume, groupByMonth, monthStats, weekStrip, weekStart,
} from '../js/workouts.js';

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
  };
}

function wrap(data, unit = 'kg') {
  return { app: APP_ID, formatVersion: FORMAT_VERSION, exportedAt: new Date().toISOString(), settings: { unit }, data };
}

async function seed(data) {
  for (const s of ['clients', 'workouts', 'bodyweights']) for (const r of data[s]) await db.put(s, r);
}

async function readAll() {
  return { clients: await db.getAll('clients'), workouts: await db.getAll('workouts'), bodyweights: await db.getAll('bodyweights') };
}

// Backup file -> text -> back, exactly like saving and re-opening a real file.
const throughFile = (obj) => JSON.parse(JSON.stringify(obj));

// ---------------------------------------------------------------------------

await test('Unit conversion: kg <-> lb', () => {
  assert(Math.abs(convert(100, 'kg', 'lb') - 220.462) < 0.01, '100 kg should be about 220.46 lb');
  assert(Math.abs(convert(convert(72.5, 'kg', 'lb'), 'lb', 'kg') - 72.5) < 1e-9, 'round trip should be exact');
  assert(fmtWeight(102.5, 'kg') === '102.5 kg', 'same-unit formatting');
  assert(fmtWeight(100, 'kg', 'lb') === '220.5 lb', 'converted formatting');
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
  assertEqual(v.counts, { clients: 2, workouts: 2, bodyweights: 2 });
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

// --- Repeat last workout ---

await test('Repeat last workout: picks the most recent and makes an independent copy', () => {
  const data = sampleData('r');
  const older = { ...data.workouts[0], id: 'old', date: '2026-11-01' };
  const sameDayEarlier = { ...data.workouts[0], id: 'early', date: '2026-12-04', createdAt: 10 };
  const sameDayLater = { ...data.workouts[0], id: 'late', date: '2026-12-04', createdAt: 20, note: 'Heavy day' };
  const last = latestWorkout([older, sameDayLater, sameDayEarlier]);
  assert(last.id === 'late', 'latest date, then the one saved last');
  const copy = repeatWorkoutData(last, '2026-12-06');
  assert(copy.date === '2026-12-06', 'date is today');
  assert(copy.note === '', 'note starts empty');
  assert(copy.unit === last.unit, 'same unit');
  assert(!('id' in copy) && !('clientId' in copy), 'not linked to the old workout');
  assertEqual(copy.exercises, last.exercises, 'same exercises, sets, reps and weights');
  copy.exercises[0].sets[0].weight = 999;
  copy.exercises[0].name = 'Changed';
  assert(last.exercises[0].sets[0].weight === 100 && last.exercises[0].name === 'Squat', 'original unchanged');
  assert(latestWorkout([]) === null, 'no workouts -> nothing to repeat');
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

await test('Week strip: Monday to Sunday, marks trained days, steps back by week', () => {
  const now = new Date(2026, 11, 6); // a Sunday
  assert(weekStart(now).getDate() === 30 && weekStart(now).getMonth() === 10, 'week starts Mon 30 Nov');
  const days = weekStrip([{ date: '2026-12-01' }, { date: '2026-12-06' }, { date: '2026-11-24' }], 0, now);
  assertEqual(days.map((d) => d.date), ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
  assertEqual(days.map((d) => d.trained), [false, true, false, false, false, false, true]);
  assert(days[6].today && !days[5].today, 'today marked');
  const lastWeek = weekStrip([{ date: '2026-11-24' }], -1, now);
  assert(lastWeek[0].date === '2026-11-23' && lastWeek[1].trained, 'previous week');
  const monday = weekStrip([], 0, new Date(2026, 11, 7));
  assert(monday[0].date === '2026-12-07' && monday[0].today && monday[1].future, 'on a Monday the week starts today');
  const ahead = weekStrip([{ date: '2026-12-09' }], 0, new Date(2026, 11, 7));
  assert(ahead[2].future && !ahead[2].trained, 'a future-dated workout is not marked or counted as trained');
  assert(ahead.filter((d) => d.trained).length === 0, 'session-day count excludes future dates');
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
  assertEqual(Object.keys(file.data).sort(), ['bodyweights', 'clients', 'workouts']);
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

// ---------------------------------------------------------------------------

db.testHooks.failNextReplace = false;
await freshDb();
db.closeDB();
const failed = results.filter((r) => !r).length;
const resultEl = document.getElementById('result');
resultEl.textContent = failed ? `FAILED: ${failed} of ${results.length} tests` : `ALL ${results.length} TESTS PASSED`;
resultEl.className = failed ? 'fail' : 'pass';
