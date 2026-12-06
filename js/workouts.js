// workouts.js — small workout helpers (kept separate so they can be tested).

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
