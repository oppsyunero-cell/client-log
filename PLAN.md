# Client Log — Plan

A mobile-first workout tracking app for one personal trainer managing multiple clients.
Clients do not log in. No accounts, no backend server. Installable web app (PWA) that works offline.

**Status:** Plan agreed. Building v1.

## Decisions so far

- **Phone:** iPhone (Safari / home-screen app).
- **Hosting:** GitHub Pages (free GitHub account).
- **Code:** plain HTML, CSS and JavaScript, no framework, no build step.
- **Data:** stored only on the phone (IndexedDB), with Export/Import backup files.
- **Scope:** small, reliable v1 first; extras move to v2 (see section 6).

---

## 1. Screens (v1)

### Look
Dark, native-iPhone style: black background, dark grey rounded cards, iPhone system font, large bold titles, one green accent (main buttons, selected tab), yellow for highlighted numbers such as volume.

### Always visible (bottom of every screen)
- **Client bar:** the current client's name with a ⌃⌄ switcher (opens a searchable client list), and a green **Today** pill that opens today’s session for the client. While the full session form is open, the pill becomes **Save**. This is the only client switcher.
- **Floating tab bar:** **Clients · Workouts · Sessions · Progress**; the selected tab is green. **Settings** is the ⚙ gear in the top-right corner.

### Names
- **Workout** = a saved plan of exercises for a client (Push, Pull, Legs, Upper, Lower).
- **Session** = one day’s logged training.

### Clients tab (main screen)
- **"Last backup: X days ago"** line at the top, with a **Back up now** button. It turns amber after 7 days, or if there has never been a backup.
- Warnings, when they apply: "Not installed — add to Home Screen first" and "Your phone hasn't agreed to keep this data permanently".
- Search box, then one card per client: name, goal, latest body weight, last workout.
- **+ New client**. A "Show archived" toggle shows archived clients.

### Client profile
- Name, optional phone and email, goals and coaching notes, with Edit.
- **Log workout** and **Add body weight** buttons.
- Recent workouts and body-weight entries.
- **Archive** hides a client. **Delete permanently** asks for confirmation, then deletes the client and all their records.

### Workouts tab (saved plans, for the selected client)
- The client’s workouts (name and exercise count), **+ New workout**, **Reorder** (↑ ↓), and **All exercises** (every exercise the client has logged).
- **Workout screen:** its exercises, each with when the client last did it (“Today · 3 sets”, “Yesterday”, “2w ago”, “Never”). Tap one, or **Start this workout** for the first, to open its exercise screen.
- **Edit workout:** rename, reorder exercises (↑ ↓), remove them, and add them with a search box that suggests names this client has logged before (or adds a new name). Delete workout.
- **Exercise screen (logging is one exercise at a time):** only this exercise for the selected client. A **Today** block with today’s sets (set number, time logged, rest since the previous set such as “rest 1:32”, large green reps, orange weight), the **Compared to previous** card (latest day vs the one before: sets, reps, volume, weight per rep, each with change and %; green ▲ better, red ▼ worse, grey no change), then earlier days grouped by date, newest first.
  - A big green floating **+** opens a small sheet: reps and weight, with the last set’s numbers as grey hints, **Same as last time**, the typo check, and **Save set**. The set is saved immediately, with its time.
  - Tap a set to change or delete it.
  - **‹ Previous** / **Next exercise ›** (one row, right under today’s sets, plus a small **Next ›** next to the title) move through the workout in order; the last exercise shows **Finish**.

### Sessions tab (for the selected client)
- Read-only summary: one row per day, grouped by month, newest first. All sets for a client on one day form that day’s session (days that already had several sessions are shown together; nothing stored is changed).
- Tap a day → its exercises → tap one → its exercise screen. Today’s day screen also has **Start a workout** and a search box to log any exercise.
- **Edit session** (date, note, all sets at once) and **+ Log a past day** use the full session form below.

### Rest timer
- Starts automatically after a set is saved, at the **Default rest time** for every exercise (Settings: 30 s, 45 s, 60 s, 90 s, 2 min, 3 min; default 60 s; included in backups). The pill shows the time and the full exercise name, and **Skip**; tap it for options: **−15 / +15** while running and quick lengths 60 / 90 / 120 / 180 s. These change only the current rest; the next set starts at the default again. (An older version remembered a length per exercise; those values are cleared.)

### Swipe on set rows (exercise screen: today and earlier days)
- Swipe left: red **Delete**. A long swipe or a tap on Delete deletes at once (no question), then an **Undo** toast shows for 5 s.
- Swipe right: green **Repeat**. A long swipe or a tap on Repeat logs the same reps and weight as a new set today and starts the rest timer.
- It only counts as a swipe after a clearly sideways move, so scrolling up and down never triggers it. A short swipe snaps the row open; tapping a set still opens it to edit.

### Look
- Font: **Inter** (variable), stored with the app, so it works offline; never loaded from the internet. Titles 600 with −0.02em, text and labels 400–500, nothing heavier than 600; big set numbers 600 with tabular figures.

### Updates
- Settings shows the app version. When a new version has been downloaded, a banner at the top says **Update ready · Tap to reload**.
- Shown as a pill with a progress ring above the bottom bar on every screen.
- Stored as start and end times, so it stays correct after the phone is locked or the app is in the background.
- At 0 with the app open: a short beep and the pill flashes. **iPhone can’t alert you while the app is closed or the screen is locked** (the pill says so).

### Session logger (full form)

### Session logger
- A banner that stays at the top: "Logging for: **Sarah M.**"
- Date (defaults to today).
- One card per exercise. The name field suggests exercise names used before.
- Each set is one row: **reps** and **weight**, with large − / + buttons.
- **+ Add set** copies the previous set's numbers. 🗑 removes a set or exercise.
- **Start this workout** shows last time’s numbers as grey hints in empty boxes (an empty box saves nothing), with a **Same as last time** button per set to copy them in. Exercises left completely empty aren’t saved.
- Tapping a number box that already has a number selects it all, so typing replaces it (never “8” + 10 = “810”).
- **Typo check on save:** if a set’s reps or weight is more than 3× or under 1/3 of the client’s previous value for that exercise (same set number), the app asks “This is much higher/lower than last time (X). Save anyway?”.
- Number boxes accept "." or "," as the decimal point (weights only); reps are whole numbers. An invalid entry shows a short message next to the box and blocks saving. It is never guessed or changed.
- **+ Add exercise**, optional note, **Save**.
- A draft is kept while typing, so an accidental refresh loses nothing.

### Progress tab (for the selected client)
- **Stats grid:** sessions, sets and volume this month, plus latest body weight.
- **Week strip:** Mon–Sun, trained days in green; ‹ › to step back through weeks.
- **Sessions tab** lists sessions grouped by month, each row showing date, exercise count and total volume (reps × weight).
- **Body weight:** list of entries (newest first) with the change from the previous entry, and **+ Add entry** (date, weight, optional note).
- **Exercises:** the client’s logged exercises; tap one for its Exercise history.
- Body weight and lifted weight are stored and shown completely separately.

### Settings
- Preferred unit: **kg / lb**.
- **Export backup**, **Import backup**, **Undo last import**.
- Storage status: installed or not, persistent storage granted or not.

## 2. Main flow at the gym

Open the app → tap the client chip → pick the client → **Workouts → Push → Start this workout** (or **Today** to pick any exercise) → tap **+**, enter reps and weight, **Save set** → rest timer runs → **+** again → **Next exercise ›** → **Finish**.

## 3. Tech choices

| Choice | What | Why |
|---|---|---|
| Code | Plain HTML, CSS and JavaScript, no framework, no build step | Every file is readable; no extra tools to install or maintain. |
| Offline | A service worker (saves a copy of the app on the phone) | The app opens even with no signal. |
| Installable | A web app manifest (name, icon, colours) | Lets the app be added to the iPhone home screen. |
| Hosting | GitHub Pages (free) | Git is already set up; updating is one command. |

**Units:** each weight is saved with the unit it was typed in. Screens convert to the preferred unit, so switching units never changes recorded values.

## 4. Data safety

### Where data lives
- **On the phone only**, in the browser's built-in database (IndexedDB). The website contains only the app's code.
- Every session, workout and weigh-in is tagged with its client; every screen shows only the selected client's records.
- **Database versions:** version 2 added the workouts store. The upgrade only adds it; existing records are not touched (a test opens a real-shaped version-1 database and checks every record survives). Sessions keep their original storage name (`workouts`) so no data needs converting.
- **Backup format 2** includes workouts (`plans`). Format-1 files (no workouts) still import.
- **Set times:** sets logged one at a time also store the time (`at`, optional). No conversion was needed: older sets simply have no time, and older backups still import. A test opens a real-shaped database from before this change (several sessions on one day, sets without times, workouts, drafts) and checks every record is unchanged and that a new set only appends to that day’s newest session.

### Storage loss (the phone's copy is not guaranteed)
iPhone storage for web apps is "best effort": iOS may clear it under storage pressure, and a lost or reset phone loses it. **Backups are the real safety net.**
- The app asks for **persistent storage** at start-up. If the phone says no (or doesn't support it), a warning is shown on the main screen and in Settings.
- **"Last backup: X days ago"** is always shown on the main screen.
- **Automatic snapshots:** after every change to a client, session, workout or body weight, the app saves a snapshot inside itself and keeps the last 10. All sets logged for one client on one day count as one change (that day’s snapshot is updated), so a workout doesn’t push out older snapshots. Settings → **Restore a snapshot** restores one all-or-nothing (with **Undo last restore**). Snapshots stay on the phone, so they don't replace backup files.
- **One-tap backup file:** "Back up now" opens the share sheet (choose Save to Files). If iPhone reports it was cancelled, the app asks "Did you save the file?" and only updates Last backup on Yes. **Download backup file** is a fallback.
- **Reminder:** after **10 changes or 7 days** since the last backup file, whichever comes first, the banner turns orange; the app asks at every 10th change and once a day on opening.
- **Never during training:** no backup popup while a rest timer runs or within 10 minutes of logging a set. A popup that comes due then waits until the Clients screen is shown, or the app is opened with no set logged in the last hour.
- The app warns if it is open in Safari instead of the installed home-screen app.

### Backups and privacy
- **No encryption in v1.** Backup files are plain JSON and **contain client data** (names, contact details, notes, workouts, body weight). The export screen says so.
- Files are named clearly: `client-log-backup-YYYY-MM-DD.json`.
- On iPhone, Export opens the share sheet → choose **Save to Files** (e.g. a private iCloud Drive folder). Don't send backups by email or messaging apps.
- `.gitignore` blocks `client-log-backup-*.json`, so a backup copied into the project folder can never be committed to GitHub.

### Import (restore)
1. **Validate the whole file first**: correct app and format version, every record has the required fields, dates and numbers are valid, no duplicate IDs, every workout and weigh-in points to a client in the file. If anything is wrong, nothing changes and the problems are listed.
2. **Auto-save current data**: a copy of what's on the phone is saved inside the app before restoring (**Undo last import** in Settings brings it back).
3. **All-or-nothing restore**: the data, the kg/lb setting and the new undo copy are all saved in a single database transaction. If any step fails, the phone keeps its existing data, setting and previous undo copy untouched. Undo works the same way.

### Testing
- `tests/` contains a test page that runs in a browser against a separate test database. It checks: validation rejects bad files, export → restore round-trip gives identical data, a failed restore leaves existing data unchanged, Undo last import works, client records stay separate, and unit conversion.

## 5. Delivery

- Step-by-step instructions (in README) for putting the app online with GitHub Pages and adding it to the iPhone home screen.
- **iPhone caution:** Safari and the home-screen app keep separate data. Install to the home screen first and only enter clients in the installed app.

## 6. Later (v2)

- Workout templates.
- Charts for body weight and exercise progress.
- Sample data (clearly labelled, removable).
- Possibly: encrypted backups.
