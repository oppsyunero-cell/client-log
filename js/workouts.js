// workouts.js — calculations for sessions, exercises and workout plans (kept separate so they can be tested).

import { convert } from './units.js';
import { todayStr, parseDate } from './util.js';

// The client's most recent workout: latest date, and if two share a date, the one saved last.
export function latestWorkout(workouts) {
  let best = null;
  for (const w of workouts) {
    if (!best || w.date > best.date || (w.date === best.date && (w.createdAt || 0) > (best.createdAt || 0))) best = w;
  }
  return best;
}

// A new, unsaved workout that copies the exercises, sets, reps and weights of an
// earlier one. The date becomes today and the note starts empty.
// It's a full copy, so changing it never changes the original workout.
export function repeatWorkoutData(workout, today) {
  return {
    date: today,
    unit: workout.unit,
    note: '',
    repeatedFrom: workout.date,
    exercises: workout.exercises.map((e) => ({
      name: e.name,
      sets: e.sets.map((s) => ({ reps: s.reps, weight: s.weight })),
    })),
  };
}

export function setCount(workout) {
  return workout.exercises.reduce((n, e) => n + e.sets.length, 0);
}

// Volume = reps × weight, added up over every set, in the unit asked for.
// Sets without a weight (e.g. push-ups) or without reps add nothing.
export function workoutVolume(workout, unit) {
  let total = 0;
  for (const e of workout.exercises) {
    for (const s of e.sets) {
      if (s.reps != null && s.weight != null) total += s.reps * convert(s.weight, workout.unit, unit);
    }
  }
  return total;
}

// Groups a newest-first list of workouts by month:
// [{ key: '2026-12', label: 'December 2026', items: [...] }, ...]
export function groupByMonth(workouts) {
  const groups = [];
  for (const w of workouts) {
    const key = w.date.slice(0, 7);
    let group = groups[groups.length - 1];
    if (!group || group.key !== key) {
      group = { key, label: parseDate(`${key}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }), items: [] };
      groups.push(group);
    }
    group.items.push(w);
  }
  return groups;
}

// Sessions, sets and volume for the current calendar month, up to today
// (a workout dated later this month hasn't happened yet, so it isn't counted).
export function monthStats(workouts, unit, now = new Date()) {
  const today = todayStr(now);
  const month = today.slice(0, 7);
  const inMonth = workouts.filter((w) => w.date.startsWith(month) && w.date <= today);
  return {
    sessions: new Set(inMonth.map((w) => w.date)).size, // one session per day (several on one day count once)
    sets: inMonth.reduce((n, w) => n + setCount(w), 0),
    volume: inMonth.reduce((v, w) => v + workoutVolume(w, unit), 0),
  };
}

// The Monday that starts the week containing `date`.
export function weekStart(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

// Seven days (Mon–Sun) for the week strip. offset 0 = this week, -1 = last week...
export function weekStrip(workouts, offset = 0, now = new Date()) {
  const start = weekStart(now);
  start.setDate(start.getDate() + offset * 7);
  const trained = new Set(workouts.map((w) => w.date));
  const today = todayStr(now);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const date = todayStr(d);
    const future = date > today;
    // A workout dated in the future (possible if a date is typed ahead) is not shown or counted as trained yet.
    return { date, letter: 'MTWTFSS'[i], day: d.getDate(), trained: !future && trained.has(date), today: date === today, future };
  });
}

// ===================================================================
// Exercises and saved workout plans
// (In the app a logged "session" is stored in the workouts store; a saved
//  "workout" such as Push or Pull is a plan: { name, exercises: [names] }.)
// ===================================================================

// Exercise names are matched ignoring capital letters and extra spaces: "Bench Press" = "bench press ".
export const exerciseKey = (name) => String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();

// Sessions on or before today (a session dated in the future hasn't happened yet).
const pastSessions = (sessions, today) => sessions.filter((w) => w.date <= today);

const newestFirst = (a, b) => (a.date === b.date ? (b.createdAt || 0) - (a.createdAt || 0) : (a.date < b.date ? 1 : -1));

// Every exercise this client has logged: [{ key, name, count (sessions), lastDate }], sorted by name.
// `name` is the spelling used most recently. Future-dated sessions haven't happened yet, so they're left out.
export function loggedExercises(sessions, today = todayStr()) {
  const map = new Map();
  for (const w of pastSessions(sessions, today).sort(newestFirst)) {
    for (const e of w.exercises) {
      const key = exerciseKey(e.name);
      if (!key) continue;
      const cur = map.get(key);
      if (!cur) map.set(key, { key, name: e.name.trim(), dates: new Set([w.date]), lastDate: w.date });
      else cur.dates.add(w.date);
    }
  }
  // count = days it was done (one session per day)
  return [...map.values()].map(({ dates, ...x }) => ({ ...x, count: dates.size })).sort((a, b) => a.name.localeCompare(b.name));
}

// The date this exercise was last done (not counting future dates), or null for never.
export function lastDone(sessions, name, today = todayStr()) {
  const key = exerciseKey(name);
  let best = null;
  for (const w of pastSessions(sessions, today)) {
    if (w.exercises.some((e) => exerciseKey(e.name) === key) && (!best || w.date > best)) best = w.date;
  }
  return best;
}

// This exercise on every day up to today, newest first: [{ sessionId, date, unit, sets }].
// All its sets on one day are joined (one session per day), oldest first; sessionId is the
// day's newest session. Sets from a session in another unit carry their own `unit`.
export function exerciseHistory(sessions, name, today = todayStr()) {
  const key = exerciseKey(name);
  const byDate = new Map();
  for (const w of pastSessions(sessions, today).sort(oldestFirstByDay)) {
    const sets = w.exercises.filter((e) => exerciseKey(e.name) === key).flatMap((e) => e.sets);
    if (!sets.length && !w.exercises.some((e) => exerciseKey(e.name) === key)) continue;
    const entry = byDate.get(w.date);
    if (!entry) { byDate.set(w.date, { sessionId: w.id, date: w.date, unit: w.unit, sets: sets.map((s) => ({ ...s, unit: w.unit })) }); continue; }
    entry.sessionId = w.id;
    entry.sets.push(...sets.map((s) => ({ ...s, unit: w.unit })));
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
}
function oldestFirstByDay(a, b) { return a.date === b.date ? (a.createdAt || 0) - (b.createdAt || 0) : (a.date < b.date ? -1 : 1); }

// Numbers for one session of one exercise, in the unit asked for.
//   sets, reps (all sets), volume (reps × weight), perRep (volume ÷ reps of weighted sets).
export function exerciseNumbers(entry, unit) {
  let reps = 0;
  let weightedReps = 0;
  let volume = 0;
  for (const s of entry.sets) {
    if (s.reps != null) reps += s.reps;
    if (s.reps != null && s.weight != null) {
      weightedReps += s.reps;
      volume += s.reps * convert(s.weight, s.unit || entry.unit, unit);
    }
  }
  return { sets: entry.sets.length, reps, volume, perRep: weightedReps ? volume / weightedReps : null };
}

// "Compared to previous": the latest session with sets vs the one before it (future dates ignored).
// Returns null if there aren't two to compare. For each number:
//   { now, before, diff, pct (null if before was 0), dir: 'up' | 'down' | 'same' }
// Higher is better for all four numbers.
export function compareLatest(history, unit, today = todayStr()) {
  const done = history.filter((h) => h.date <= today && h.sets.length);
  if (done.length < 2) return null;
  const a = exerciseNumbers(done[0], unit);
  const b = exerciseNumbers(done[1], unit);
  const one = (now, before, decimals) => {
    if (now == null || before == null) return { now, before, diff: null, pct: null, dir: 'same' };
    const f = 10 ** decimals;
    const diff = Math.round((now - before) * f) / f;
    return { now, before, diff, pct: before ? Math.round(((now - before) / before) * 100) : null, dir: diff > 0 ? 'up' : diff < 0 ? 'down' : 'same' };
  };
  return {
    latestDate: done[0].date,
    previousDate: done[1].date,
    sets: one(a.sets, b.sets, 0),
    reps: one(a.reps, b.reps, 0),
    volume: one(a.volume, b.volume, 0),
    perRep: one(a.perRep, b.perRep, 1),
  };
}

const roundTo = (v, decimals) => Math.round(v * 10 ** decimals) / 10 ** decimals;

// A new, unsaved session started from a saved workout plan: its exercises in order,
// each with one EMPTY set per set done last time. Last time's numbers are kept as a
// `hint` (shown greyed out in the boxes), never as real values: an empty box saves nothing,
// and typing never adds to an old number. (No history: one empty set without a hint.)
// Uses the unit of the most recent of those earlier sessions, so copied numbers stay exact
// (any in the other unit are converted, to 1 decimal place).
export function startFromPlan(plan, sessions, today, fallbackUnit) {
  const past = pastSessions(sessions, today).sort(newestFirst);
  const lastFor = (name) => {
    const key = exerciseKey(name);
    for (let i = 0; i < past.length; i++) {
      const sets = past[i].exercises.filter((e) => exerciseKey(e.name) === key).flatMap((e) => e.sets);
      if (sets.length) return { unit: past[i].unit, sets, age: i }; // age 0 = the newest session
    }
    return null;
  };
  const found = plan.exercises.map(lastFor);
  const newest = found.filter(Boolean).sort((a, b) => a.age - b.age)[0];
  const unit = newest ? newest.unit : fallbackUnit;
  return {
    date: today,
    unit,
    note: '',
    fromPlan: plan.name,
    exercises: plan.exercises.map((name, i) => ({
      name,
      planned: true, // from the workout: left out on save if nothing was entered
      sets: found[i]
        ? found[i].sets.map((s) => ({
          reps: null,
          weight: null,
          hint: {
            reps: s.reps,
            weight: s.weight == null ? null : (found[i].unit === unit ? s.weight : roundTo(convert(s.weight, found[i].unit, unit), 1)),
          },
        }))
        : [{ reps: null, weight: null }],
    })),
  };
}

// Adds one set of an exercise to today's session for this client. Returns the session to save:
// today's existing session (the most recently created) with the set added, or a new session.
export function addSetToToday(sessions, { clientId, name, set, unit, today, newId, now }) {
  const todays = sessions.filter((w) => w.clientId === clientId && w.date === today)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (!todays.length) {
    return { id: newId(), clientId, date: today, unit, note: '', createdAt: now, updatedAt: now, exercises: [{ name: name.trim(), sets: [{ ...set }] }] };
  }
  const w = JSON.parse(JSON.stringify(todays[0]));
  const weight = set.weight == null || w.unit === unit ? set.weight : roundTo(convert(set.weight, unit, w.unit), 2);
  const key = exerciseKey(name);
  let ex = null;
  for (const e of w.exercises) if (exerciseKey(e.name) === key) ex = e; // the last matching one
  if (!ex) { ex = { name: name.trim(), sets: [] }; w.exercises.push(ex); }
  ex.sets.push({ reps: set.reps, weight, ...(set.at != null ? { at: set.at } : {}), ...(set.note ? { note: set.note } : {}) });
  delete w.endedAt; // a set after "End" carries the session on
  w.updatedAt = now;
  return w;
}

// ===================================================================
// Live session: starts with the first set of the day, ends with "End" (or after an hour idle)
// ===================================================================

export const SESSION_IDLE_MS = 60 * 60 * 1000; // no set for an hour: the session is over

// The client's session today (the one new sets go into, as in addSetToToday), or null.
// { session, startedAt (first set), lastAt (last set), endedAt, live }
export function sessionStatus(sessions, clientId, today, now) {
  const todays = sessions.filter((w) => w.clientId === clientId && w.date === today);
  if (!todays.length) return null;
  const times = [];
  for (const w of todays) for (const e of w.exercises) for (const st of e.sets) if (st.at != null) times.push(st.at);
  if (!times.length) return null;
  const session = [...todays].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  const startedAt = Math.min(...times);
  const lastAt = Math.max(...times);
  const endedAt = todays.reduce((m, w) => (w.endedAt != null && w.endedAt > (m ?? 0) ? w.endedAt : m), null);
  const live = session.endedAt == null && now - lastAt < SESSION_IDLE_MS;
  return { session, startedAt, lastAt, endedAt: session.endedAt == null ? null : endedAt, live };
}

// ===================================================================
// "Much higher / lower than last time" check, before saving
// ===================================================================

export const UNUSUAL_FACTOR = 3;

// The sets of this exercise from the client's previous session, as { unit, sets }, or null if never
// done before. "Previous" = an earlier date, or the same date but saved before this session
// (`createdAt`; a new session has none, so every other session that day counts as earlier).
export function previousSets(sessions, name, { date, excludeId = null, createdAt = Infinity }) {
  const key = exerciseKey(name);
  const earlier = sessions.filter((w) => w.id !== excludeId
    && (w.date < date || (w.date === date && (w.createdAt || 0) < createdAt))).sort(newestFirst);
  for (const w of earlier) {
    const sets = w.exercises.filter((e) => exerciseKey(e.name) === key).flatMap((e) => e.sets);
    if (sets.length) return { unit: w.unit, sets };
  }
  return null;
}

// Finds numbers that look like typos: a set's reps or weight more than 3× or less than 1/3
// of the same set last time (set 1 vs set 1...; extra sets are compared with last time's last set).
// `exercises` are in `unit`. Returns [{ exercise, set (0-based), field: 'reps'|'weight',
// value, previous (in `unit`), direction: 'higher'|'lower' }].
export function unusualSets(exercises, unit, sessions, { date, excludeId = null, createdAt = Infinity }) {
  const out = [];
  for (const ex of exercises) {
    const prev = previousSets(sessions, ex.name, { date, excludeId, createdAt });
    if (!prev) continue;
    ex.sets.forEach((s, j) => {
      const p = prev.sets[Math.min(j, prev.sets.length - 1)];
      for (const field of ['reps', 'weight']) {
        const value = s[field];
        let previous = p[field];
        if (value == null || previous == null || value <= 0 || previous <= 0) continue;
        if (field === 'weight') previous = roundTo(convert(previous, prev.unit, unit), 2);
        if (value > previous * UNUSUAL_FACTOR) out.push({ exercise: ex.name, set: j, field, value, previous, direction: 'higher' });
        else if (value * UNUSUAL_FACTOR < previous) out.push({ exercise: ex.name, set: j, field, value, previous, direction: 'lower' });
      }
    });
  }
  return out;
}

// ===================================================================
// One exercise at a time: sets of a day, rest between sets, days
// ===================================================================

const oldestFirst = (a, b) => (a.date === b.date ? (a.createdAt || 0) - (b.createdAt || 0) : (a.date < b.date ? -1 : 1));

// Every set of one exercise, oldest first, with where it is stored (so it can be edited):
// [{ sessionId, date, ex (exercise index), idx (set index), set, unit }].
// New sets are added to the end of the day's newest session, so this order is the order they were logged.
export function exerciseSets(sessions, name, date = null) {
  const key = exerciseKey(name);
  const out = [];
  for (const w of [...sessions].filter((x) => date == null || x.date === date).sort(oldestFirst)) {
    w.exercises.forEach((e, ex) => {
      if (exerciseKey(e.name) !== key) return;
      e.sets.forEach((set, idx) => out.push({ sessionId: w.id, date: w.date, ex, idx, set, unit: w.unit }));
    });
  }
  return out;
}

export const MAX_REST_SHOWN = 10 * 60 * 1000; // gaps over 10 minutes are a break, not "rest"

// Rest before each set = time since the previous set of the same exercise that day.
// Returns milliseconds, or null (first set, a set without a saved time, or a gap over 10 minutes).
export function restGaps(items) {
  return items.map((it, i) => {
    const prev = items[i - 1];
    if (!prev || prev.date !== it.date || it.set.at == null || prev.set.at == null) return null;
    const gap = it.set.at - prev.set.at;
    return gap > 0 && gap <= MAX_REST_SHOWN ? gap : null;
  });
}

// The set logged just before `target` ({ sessionId, ex, idx }) for this exercise, up to `today`,
// or the newest one if target is null. { set, unit } or null. Used by the typo check.
export function previousSet(sessions, name, target = null, today = todayStr()) {
  const items = exerciseSets(pastSessions(sessions, today), name);
  if (!target) return items.length ? items[items.length - 1] : null;
  const i = items.findIndex((it) => it.sessionId === target.sessionId && it.ex === target.ex && it.idx === target.idx);
  return i > 0 ? items[i - 1] : null;
}

// All sessions of a client grouped by day (all sets on one day form that day's session),
// newest first: [{ date, sessions (oldest first), exercises: [{ name, sets }] }].
export function groupDays(sessions) {
  const map = new Map();
  for (const w of [...sessions].sort(oldestFirst)) {
    if (!map.has(w.date)) map.set(w.date, { date: w.date, sessions: [], exercises: [] });
    const day = map.get(w.date);
    day.sessions.push(w);
    for (const e of w.exercises) {
      const key = exerciseKey(e.name);
      let ex = day.exercises.find((x) => exerciseKey(x.name) === key);
      if (!ex) { ex = { name: e.name.trim(), sets: [] }; day.exercises.push(ex); }
      ex.sets.push(...e.sets.map((s) => ({ ...s, unit: w.unit })));
    }
  }
  return [...map.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
}

// ===================================================================
// Records and chart for one exercise (Sets / Chart / Records tabs)
// ===================================================================

// Personal records for one exercise, up to `today`, in `unit`.
//   prSets: Set of "sessionId:ex:idx" for sets that beat every earlier set of this exercise,
//           by heavier weight or bigger set volume (reps × weight). The very first set isn't a record.
//   prDays: Set of dates whose total volume beat every earlier day (the first day isn't a record).
//   best:   { weight, reps, setVolume, dayVolume }, each { value, date } or null.
//   days:   [{ date, topWeight, volume }] oldest first, for the chart (days with sets only).
export function exerciseRecords(sessions, name, unit, today = todayStr()) {
  const items = exerciseSets(pastSessions(sessions, today), name);
  const prSets = new Set();
  const prDays = new Set();
  const best = { weight: null, reps: null, setVolume: null, dayVolume: null };
  const byDay = new Map();
  let maxW = null;
  let maxV = null;
  let seen = 0;
  for (const it of items) {
    const { reps, weight } = it.set;
    const w = weight == null ? null : convert(weight, it.unit, unit);
    const v = reps != null && w != null ? reps * w : null;
    if (seen > 0 && ((w != null && maxW != null && w > maxW) || (v != null && maxV != null && v > maxV))) {
      prSets.add(`${it.sessionId}:${it.ex}:${it.idx}`);
    }
    if (w != null && (maxW == null || w > maxW)) maxW = w;
    if (v != null && (maxV == null || v > maxV)) maxV = v;
    if (reps != null || w != null) seen += 1;
    if (w != null && (!best.weight || w > best.weight.value)) best.weight = { value: w, date: it.date };
    if (reps != null && (!best.reps || reps > best.reps.value)) best.reps = { value: reps, date: it.date };
    if (v != null && (!best.setVolume || v > best.setVolume.value)) best.setVolume = { value: v, date: it.date, reps, weight: w };
    const d = byDay.get(it.date) || { date: it.date, topWeight: null, volume: 0, sets: 0 };
    if (w != null && (d.topWeight == null || w > d.topWeight)) d.topWeight = w;
    if (v != null) d.volume += v;
    d.sets += 1;
    byDay.set(it.date, d);
  }
  const days = [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  let maxDay = null;
  days.forEach((d, i) => {
    if (i > 0 && d.volume > 0 && (maxDay == null || d.volume > maxDay)) prDays.add(d.date);
    if (maxDay == null || d.volume > maxDay) maxDay = d.volume;
    if (d.volume > 0 && (!best.dayVolume || d.volume > best.dayVolume.value)) best.dayVolume = { value: d.volume, date: d.date };
  });
  return { prSets, prDays, best, days: days.map(({ date, topWeight, volume }) => ({ date, topWeight, volume })) };
}

// ===================================================================
// Today summary (one client, one day): the stats grid on the Today screen
// ===================================================================

// { sets, reps, exercises, volume, startedAt, sessionMs, avgRestMs, prs, details }
//   sessionMs: first set → "End" if the session was ended, else first set → last set
//              (null if fewer than 2 timed sets and not ended)
//   avgRestMs: average gap between consecutive sets that day, any exercise (gaps over 10 minutes left out)
//   prs: sets that day that beat every earlier set of the same exercise (see exerciseRecords)
//   details: [{ name, sets: [{ reps, weight }] }] in the order first done, weights in `unit`
export function daySummary(sessions, date, unit, today = todayStr()) {
  const day = sessions.filter((w) => w.date === date);
  const order = [];
  const byName = new Map();
  const timed = [];
  for (const w of day) {
    w.exercises.forEach((e, ex) => {
      const key = exerciseKey(e.name);
      if (!key) return;
      if (!byName.has(key)) { byName.set(key, { name: e.name.trim(), sets: [], first: Infinity }); order.push(key); }
      const d = byName.get(key);
      e.sets.forEach((s, idx) => {
        if (s.reps == null && s.weight == null) return;
        const weight = s.weight == null ? null : convert(s.weight, w.unit, unit);
        d.sets.push({ reps: s.reps ?? null, weight, at: s.at ?? null, ref: `${w.id}:${ex}:${idx}` });
        if (s.at != null) { timed.push(s.at); d.first = Math.min(d.first, s.at); }
      });
    });
  }
  const details = order.map((k) => byName.get(k)).filter((d) => d.sets.length)
    .sort((a, b) => (a.first === b.first ? 0 : a.first - b.first));
  let sets = 0; let reps = 0; let volume = 0; let prs = 0;
  for (const d of details) {
    const rec = exerciseRecords(sessions, d.name, unit, today);
    for (const s of d.sets) {
      sets += 1;
      if (s.reps != null) reps += s.reps;
      if (s.reps != null && s.weight != null) volume += s.reps * s.weight;
      if (rec.prSets.has(s.ref)) prs += 1;
    }
    d.sets.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  }
  timed.sort((a, b) => a - b);
  const ends = day.map((w) => w.endedAt).filter((t) => typeof t === 'number');
  const endedAt = ends.length && day.every((w) => w.endedAt != null || !w.exercises.some((e) => e.sets.some((st) => st.at != null)))
    ? Math.max(...ends) : null;
  const gaps = [];
  for (let i = 1; i < timed.length; i++) {
    const g = timed[i] - timed[i - 1];
    if (g > 0 && g <= MAX_REST_SHOWN) gaps.push(g);
  }
  return {
    sets, reps, exercises: details.length, volume,
    startedAt: timed.length ? timed[0] : null,
    endedAt,
    sessionMs: timed.length && endedAt != null && endedAt >= timed[timed.length - 1] ? endedAt - timed[0]
      : timed.length >= 2 ? timed[timed.length - 1] - timed[0] : null,
    avgRestMs: gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null,
    prs,
    details: details.map((d) => ({ name: d.name, sets: d.sets.map(({ reps: r, weight }) => ({ reps: r, weight })) })),
  };
}

// Short text for one exercise's sets, like "40 kg: 6, 5 rep" or "2 sets: 6 rep 40 kg".
// Returns lines (mixed weights get one line per set).
export function setsSummaryLines(sets, unit, fmt = (n) => String(n)) {
  if (!sets.length) return [];
  const w = (x) => (x == null ? '' : ` ${fmt(x)} ${unit}`);
  const sameW = sets.every((s) => s.weight === sets[0].weight);
  const sameR = sets.every((s) => s.reps === sets[0].reps);
  const r = (x) => (x == null ? '—' : x);
  if (sets.length > 1 && sameW && sameR) return [`${sets.length} sets: ${r(sets[0].reps)} rep${w(sets[0].weight)}`];
  if (sets.length > 1 && sameW) return [`${sets[0].weight == null ? '' : `${fmt(sets[0].weight)} ${unit}: `}${sets.map((s) => r(s.reps)).join(', ')} rep`];
  return sets.map((s) => `${r(s.reps)} rep${w(s.weight)}`);
}

// ===================================================================
// Saved workouts: when each was last done, and which one the client did last time
// ===================================================================
// A day counts as a workout if the session was logged through it (planId), or if at least half of
// the workout's exercises were logged that day (older sessions don't say which workout they were).
export function planHistory(plans, sessions, today) {
  const days = new Map(); // date -> { keys, planIds }
  for (const w of sessions) {
    const d = days.get(w.date) || { keys: new Set(), planIds: new Set() };
    for (const e of w.exercises) if (e.sets.length) d.keys.add(exerciseKey(e.name));
    if (w.planId) d.planIds.add(w.planId);
    days.set(w.date, d);
  }
  const dates = [...days.keys()].filter((dt) => days.get(dt).keys.size).sort().reverse(); // newest first
  const match = (p, d) => {
    if (d.planIds.has(p.id)) return Infinity;
    const keys = [...new Set(p.exercises.map(exerciseKey))];
    const n = keys.filter((k) => d.keys.has(k)).length;
    return keys.length && n >= Math.max(1, Math.ceil(keys.length / 2)) ? n : 0;
  };
  const lastDone = new Map();
  for (const p of plans) {
    const date = dates.find((dt) => match(p, days.get(dt)) > 0);
    if (date) lastDone.set(p.id, date);
  }
  const best = (date) => {
    if (!date) return null;
    let id = null; let top = 0;
    for (const p of plans) { const m = match(p, days.get(date)); if (m > top) { top = m; id = p.id; } }
    return id;
  };
  const todayId = best(dates.includes(today) ? today : null);
  const lastId = best(dates.find((dt) => dt < today)); // the last day before today
  // Next = the one after the last one done, in the list's order (FB 1 → FB 2 → FB 1). If the last day
  // wasn't a saved workout: after the most recent one that was. Nothing if one was already done today.
  let nextId = null;
  const usable = plans.filter((p) => p.exercises.length);
  if (!todayId && usable.length) {
    const recent = lastId ?? [...lastDone.entries()].sort((a, b) => (a[1] < b[1] ? 1 : -1))[0]?.[0];
    const i = usable.findIndex((p) => p.id === recent);
    nextId = usable[(i + 1) % usable.length].id; // never done any: the first one
  }
  return { lastDone, todayId, lastId, nextId };
}
