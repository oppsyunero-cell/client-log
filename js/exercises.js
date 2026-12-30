// exercises.js — built-in list of common gym exercises, for suggestions while typing.
// Stored with the app (works offline). A client's own exercise names always come first.

export const EXERCISE_LIBRARY = [
  // Chest
  'Barbell Bench Press', 'Incline Barbell Bench Press', 'Decline Barbell Bench Press', 'Close Grip Bench Press',
  'Dumbbell Bench Press', 'Incline Dumbbell Press', 'Decline Dumbbell Press', 'Dumbbell Fly', 'Incline Dumbbell Fly',
  'Machine Chest Press', 'Incline Machine Chest Press', 'Smith Machine Bench Press', 'Smith Machine Incline Press',
  'Cable Chest Fly', 'Low to High Cable Fly', 'High to Low Cable Fly', 'Machine Pec Fly', 'Pec Deck',
  'Push Up', 'Incline Push Up', 'Decline Push Up', 'Chest Dip', 'Dumbbell Pullover', 'Svend Press',
  // Back
  'Deadlift', 'Romanian Deadlift', 'Sumo Deadlift', 'Trap Bar Deadlift', 'Rack Pull',
  'Pull Up', 'Chin Up', 'Assisted Pull Up', 'Neutral Grip Pull Up',
  'Lat Pulldown', 'Close Grip Lat Pulldown', 'Wide Grip Lat Pulldown', 'Reverse Grip Lat Pulldown', 'Single Arm Lat Pulldown',
  'Straight Arm Pulldown', 'Machine Pullover', 'Machine Pulldown',
  'Barbell Row', 'Pendlay Row', 'Dumbbell Row', 'Single Arm Dumbbell Row', 'Chest Supported Dumbbell Row',
  'Seated Cable Row', 'Wide Grip Cable Row', 'Single Arm Cable Row', 'T-Bar Row', 'Machine Row',
  'Wide Grip Machine Row', 'Close Grip Machine Row', 'Chest Supported Machine Row', 'Inverted Row',
  'Back Extension', '45 Degree Back Extension', 'Good Morning', 'Superman',
  // Shoulders
  'Overhead Press', 'Seated Barbell Shoulder Press', 'Dumbbell Shoulder Press', 'Seated Dumbbell Shoulder Press',
  'Arnold Press', 'Machine Shoulder Press', 'Smith Machine Shoulder Press', 'Landmine Press',
  'Dumbbell Lateral Raise', 'Cable Lateral Raise', 'Machine Lateral Raise', 'Lean Away Lateral Raise',
  'Dumbbell Front Raise', 'Cable Front Raise', 'Plate Front Raise',
  'Rear Delt Fly', 'Reverse Pec Deck', 'Cable Rear Delt Fly', 'Bent Over Dumbbell Reverse Fly',
  'Face Pull', 'Upright Row', 'Cable Upright Row', 'Barbell Shrug', 'Dumbbell Shrug', 'Kelso Shrug', 'Machine Shrug',
  // Arms
  'Barbell Curl', 'EZ Bar Curl', 'Dumbbell Curl', 'Alternating Dumbbell Curl', 'Hammer Curl', 'Cable Hammer Curl',
  'Incline Dumbbell Curl', 'Preacher Curl', 'Machine Preacher Curl', 'Dumbbell Preacher Curl', 'Concentration Curl',
  'Cable Curl', 'Bayesian Cable Curl', 'Spider Curl', 'Reverse Curl', 'Wrist Curl', 'Reverse Wrist Curl',
  'Tricep Pushdown', 'Rope Tricep Pushdown', 'Straight Bar Tricep Pushdown', 'Unilateral Tricep Pushdown',
  'Overhead Triceps Extension', 'Cable Overhead Triceps Extension', 'Dumbbell Overhead Triceps Extension',
  'Skull Crusher', 'EZ Bar Skull Crusher', 'Dumbbell Skull Crusher', 'Tricep Kickback', 'Tricep Dip',
  'Bench Dip', 'Machine Tricep Extension', 'Diamond Push Up',
  // Legs
  'Back Squat', 'Front Squat', 'High Bar Squat', 'Low Bar Squat', 'Box Squat', 'Pause Squat', 'Goblet Squat',
  'Smith Machine Squat', 'Hack Squat', 'Pendulum Squat', 'Belt Squat', 'Leg Press', 'Single Leg Leg Press',
  'Bulgarian Split Squat', 'Split Squat', 'Walking Lunge', 'Reverse Lunge', 'Dumbbell Lunge', 'Barbell Lunge',
  'Step Up', 'Leg Extension', 'Single Leg Leg Extension', 'Lying Leg Curl', 'Seated Leg Curl', 'Standing Leg Curl',
  'Nordic Hamstring Curl', 'Stiff Leg Deadlift', 'Single Leg Romanian Deadlift', 'Dumbbell Romanian Deadlift',
  'Hip Thrust', 'Barbell Hip Thrust', 'Machine Hip Thrust', 'Glute Bridge', 'Single Leg Glute Bridge',
  'Cable Kickback', 'Glute Kickback Machine', 'Hip Abduction Machine', 'Hip Adduction Machine', 'Cable Hip Abduction',
  'Standing Calf Raise', 'Seated Calf Raise', 'Leg Press Calf Raise', 'Smith Machine Calf Raise', 'Single Leg Calf Raise',
  'Sissy Squat', 'Wall Sit', 'Kettlebell Swing', 'Sled Push', 'Sled Pull',
  // Core
  'Plank', 'Side Plank', 'Crunch', 'Cable Crunch', 'Machine Crunch', 'Decline Crunch', 'Sit Up', 'Russian Twist',
  'Hanging Leg Raise', 'Hanging Knee Raise', 'Lying Leg Raise', 'Captain’s Chair Leg Raise', 'Ab Wheel Rollout',
  'Dead Bug', 'Bird Dog', 'Mountain Climber', 'Pallof Press', 'Cable Woodchopper', 'Bicycle Crunch', 'Hollow Hold', 'Dead Hang',
  'V-Up', 'Toes to Bar', 'Dragon Flag', 'Farmer’s Carry', 'Suitcase Carry',
  // Olympic, power and full body
  'Power Clean', 'Hang Clean', 'Clean and Jerk', 'Snatch', 'Hang Snatch', 'Push Press', 'Thruster',
  'Burpee', 'Box Jump', 'Jump Squat', 'Broad Jump', 'Medicine Ball Slam', 'Wall Ball', 'Battle Ropes',
  'Turkish Get Up', 'Kettlebell Goblet Squat', 'Kettlebell Clean', 'Kettlebell Press',
  // Cardio machines
  'Treadmill', 'Incline Walk', 'Stationary Bike', 'Rowing Machine', 'Elliptical', 'Stair Climber', 'Assault Bike', 'Jump Rope',
];

// Common short forms trainers type.
const ALIASES = { db: 'dumbbell', bb: 'barbell', kb: 'kettlebell', ohp: 'overhead press', rdl: 'romanian deadlift', sldl: 'stiff leg deadlift', bss: 'bulgarian split squat', tri: 'tricep' };

// Lowercase, no accents or punctuation, so "triceps" ≈ "tricep" and "Pull-up" ≈ "pull up".
export function normalizeName(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/[’'`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\btriceps\b/g, 'tricep').replace(/\bpullup\b/g, 'pull up')
    .replace(/\bpushup\b/g, 'push up').replace(/\bchinup\b/g, 'chin up');
}

function queryWords(query) {
  return normalizeName(query).split(' ').filter(Boolean);
}

// How well a name matches the typed words: -1 = no match; higher = better.
// A short form ("db") matches either itself or what it stands for ("dumbbell").
function score(name, words) {
  const n = normalizeName(name);
  const nameWords = n.split(' ');
  const one = (w) => {
    if (nameWords.some((x) => x === w)) return 3;
    if (nameWords.some((x) => x.startsWith(w))) return 2;
    return n.includes(w) ? 1 : -1;
  };
  let total = 0;
  for (const w of words) {
    let s = one(w);
    if (s < 0 && ALIASES[w]) {
      const parts = ALIASES[w].split(' ').map(one);
      s = parts.every((x) => x >= 0) ? Math.min(...parts) : -1;
    }
    if (s < 0) return -1;
    total += s;
  }
  return total;
}

// Suggestions for what's typed: this client's own exercises first, then the built-in list.
// `known`: names the client has used; `exclude`: names to leave out (e.g. already in the workout).
// Empty query: only the client's own names (the built-in list is too long to show in full).
// Returns [{ name, mine }].
export function suggestExercises(known, query, { exclude = [], limit = 8 } = {}) {
  const words = queryWords(query);
  const skip = new Set(exclude.map(normalizeName));
  const seen = new Set();
  const pick = (list, mine) => {
    const out = [];
    list.forEach((name, i) => {
      const key = normalizeName(name);
      if (!key || skip.has(key) || seen.has(key)) return;
      const s = words.length ? score(name, words) : (mine ? 0 : -1);
      if (s < 0) return;
      seen.add(key);
      out.push({ name, mine, s, i });
    });
    return out.sort((a, b) => b.s - a.s || a.i - b.i); // best match, then most common (list order)
  };
  const mine = pick(known, true);
  const lib = words.length ? pick(EXERCISE_LIBRARY, false) : [];
  return [...mine, ...lib].slice(0, words.length ? limit : 12).map(({ name, mine: m }) => ({ name, mine: m }));
}
