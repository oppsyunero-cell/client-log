# Client Log — Plan

A mobile-first workout tracking app for one personal trainer managing multiple clients.
Clients do not log in. No accounts, no backend server. Installable web app (PWA) that works offline.

**Status:** Plan only — nothing built yet.

## Decisions so far

- **Phone:** iPhone (Safari / home-screen app).
- **Hosting:** GitHub Pages (free GitHub account).
- **Code:** plain HTML, CSS and JavaScript, no framework, no build step.
- **Data:** stored only on the phone (IndexedDB), with Export/Import backup files.

---

## 1. Screens

### Always visible
- **Top bar:** the selected client's name in a coloured chip, e.g. "● Sarah M. ▾". Tap it to open a quick switcher (search box plus recent clients). Two taps switch clients from any screen.
- **Bottom bar:** three large buttons, **Clients · Workouts · Progress**, within easy thumb reach. Settings sits behind a ⚙ icon in the top corner.
- **Backup banner:** appears if there has been no backup in 7 days.

### Clients tab
- Search box, then one card per client showing name, goal, latest body weight and last workout ("Legs, 3 days ago").
- **+ New client** button. A "Show archived" toggle shows archived clients.
- Tapping a card selects that client and opens their profile.

### Client profile
- Name, optional phone and email, goals and coaching notes, with an Edit button.
- Two large buttons: **Log workout** and **Add body weight**.
- Recent workouts and body-weight entries, with links to full history and progress.
- **Archive** hides a client without deleting them. A separate **Delete permanently** asks for confirmation first.

### Workouts tab (for the selected client)
- Workout history, newest first. Tap one to view, edit or copy it.
- **Start workout** offers four starting points: *Blank*, *Repeat last workout*, *From a template*, or *Copy an earlier workout*.

### Workout logger
- A banner that stays at the top while scrolling: "Logging for: **Sarah M.**"
- Date (defaults to today).
- One card per exercise. The name field suggests exercises used before.
- Each set is one row: **reps** and **weight**, with large − / + buttons so the keyboard is rarely needed.
- **+ Add set** copies the previous set's numbers. Swipe or tap 🗑 to remove a set or exercise.
- **+ Add exercise**, an optional note, then **Save**. Also **Save as template**.
- A draft is kept while typing, so an accidental refresh or phone call mid-session loses nothing.

### Progress tab (for the selected client)
- **Body weight:** a simple line chart, a list of entries, and **+ Add entry** (date, weight, optional note).
- **Exercises:** pick an exercise to see a chart of the heaviest weight lifted in each session, plus a table of every session.
- Body weight and lifted weight are stored and shown completely separately.

### Settings
- Preferred unit: **kg / lb**.
- **Export backup** and **Import backup**, with the date of the last backup.
- Storage status: whether the phone agreed to keep the data permanently.
- **Load sample data / Remove sample data** (see section 4).

## 2. Main flow at the gym

Open the app → tap the client chip → pick the client → **Workouts → Start workout → Repeat last** → adjust numbers with +/− → **Save**. About 5 taps before logging.

## 3. Tech choices

| Choice | What | Why |
|---|---|---|
| Code | Plain HTML, CSS and JavaScript, no framework, no build step | Every file is readable; no extra tools to install or maintain. |
| Offline | A service worker (a small script that saves a copy of the app on the phone) | The app opens even with no signal. |
| Installable | A web app manifest (name, icon, colours) | Lets the app be added to the iPhone home screen. |
| Charts | Simple hand-drawn SVG charts | No outside libraries, so offline stays reliable. |
| Hosting | GitHub Pages (free) | Git is already set up; updating the app is one command. |

**Units:** each weight is saved with the unit it was typed in (e.g. "60 kg"). Screens convert it to the preferred unit, so switching units never changes or rounds recorded values.

## 4. Where the data lives and how it stays safe

- **On the phone only**, in the browser's built-in database (IndexedDB). The website contains only the app's code. No client information is sent to GitHub or anywhere else.
- **Separate clients:** every workout and weigh-in is tagged with its client, and every screen shows only the selected client's records.
- **Persistent storage:** the app asks the phone not to clear its data when space runs low. Settings shows whether the phone agreed.
- **Backups:** **Export** downloads a file like `client-log-backup-2026-12-06.json`. Keep it somewhere private (e.g. personal iCloud Drive), since it contains client details. **Import** restores from that file; it asks before replacing what's on the phone and suggests exporting first.
- **Sample data:** nothing loads by default. "Load sample data" creates records named with a "SAMPLE –" prefix and marked internally as samples. "Remove sample data" deletes only those and never touches real clients.

### iPhone-specific cautions
- Safari can delete data from websites that haven't been used for a while. Apps added to the home screen are protected from this.
- Data typed into Safari is kept separately from the home-screen app.
- **So: install the app to the home screen first, and only enter clients in the installed app.**

## 5. Delivery

- Step-by-step instructions for putting the app online with GitHub Pages and adding it to the iPhone home screen.
- A short README explaining the files.
