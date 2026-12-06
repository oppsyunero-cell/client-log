// workouts.js — workout calculations (kept separate so they can be tested).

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
    sessions: inMonth.length,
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
