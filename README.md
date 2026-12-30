# Liftly (formerly Client Log)

A workout and body-weight log for one personal trainer and many clients.
It runs in the phone's browser, installs on the home screen, and works offline.
There are no accounts and no server. **All client data stays on your phone.**

See [PLAN.md](PLAN.md) for the full plan and what's coming in v2.

---

## Names in the app

- **Workout**: a saved plan for a client, such as Push, Pull or Legs. Tap **Start this workout** to go through its exercises one at a time.
- **Session**: one day’s logged training. You don’t create it: every set you log for a client on a day forms that day’s session. The **Today** tab opens it.

## Logging at the gym

- Each exercise has its own screen: today’s sets at the top, earlier days below with **Compared to previous**. During a session it compares set for set (your first 2 sets with the first 2 last time); after **End** it compares the whole session.
- **Reps or time**: planks, holds and cardio machines ask for minutes and seconds (switch at the top of the set box). They get their own records and charts. Old sets saved as reps can be changed in one tap.
- **Rename or merge** (exercise → trophy tab): fixes a misspelled name everywhere at once, or joins two spellings into one history. Progress → Exercises points out names that look alike.
- Tap the big green **+** to log a set (reps and weight; last set’s numbers show as grey hints; **Same as last time** copies them). It is saved straight away, with the time.
- Tap a set to change or delete it. **Next exercise ›** and **‹ Previous** move through the workout.
- **Swipe a set** left for red **Delete** (deleted at once, with **Undo** for 5 seconds) or right for green **Repeat** (logs the same set again today, note included, and starts the rest timer; **Remove note** takes the copied note off). A short swipe shows the button; a long swipe does it straight away.
- A **rest timer** starts after each set at the **Default rest time** (Settings; 60 s unless changed), for every exercise. Tap the timer for −15 / +15 and other lengths; these change only the current rest. It keeps correct time if the phone locks, and beeps when it ends **only while the app is open**: iPhone doesn’t let web apps alert you when they are closed or the screen is locked.
- To change a session’s date or note, or log a past day, use **Edit session** / **Log a past day** (the full form).

## Session packages

- Open a client → **Add session package**: how many sessions they bought and when. Liftly fills in how many are left from the sessions already logged; change that number if some were done before you used Liftly.
- After that it counts by itself: **every day with at least one logged set uses one session**. Delete the sets and the session is given back. What's left shows in the client list, on **Today** and when you end a session: yellow at 3 or fewer, red when used up.
- Tap the package for the full record: every date that used a session, and each package bought. **Missed session** charges a late cancellation, **Fix the count** sets the number by hand, **Renew** adds a new package (sessions left over, or over the limit, carry on into it).
- Packages are part of every backup. How it counts: `js/packages.js`.

## Where your data lives

- Data is saved in your phone's built-in browser database (called **IndexedDB**), inside the installed app.
- The website (GitHub Pages) only delivers the app's code. It never receives client data.
- iPhone can clear web-app storage if the phone runs very low on space, and a lost phone loses everything on it.
  **Your backups are the real safety net.**

## Backups

- **Cloud backup (recommended):** Settings → **Turn on cloud backup**. Saves an encrypted copy by itself after every change. Save the
  24-letter **recovery code** outside the phone: it is the only key, and a lost code can't be replaced.
  New phone: install Liftly → **Restore from cloud backup** → enter the code. How it works: `worker/README.md`.

- **Back up now** (main screen or Settings) → in the share sheet choose **Save to Files** → pick a private folder (e.g. iCloud Drive → "Client Log Backups") → Save.
  If iPhone says it was cancelled, the app asks "Did you save the file?". Answer honestly: Last backup only updates on Yes.
  If the share sheet doesn't open, the app offers a normal download instead.
- **Automatic snapshots:** the app also saves a snapshot inside itself after every change (client, session, workout or body weight) and keeps the last 10 (Settings → **Undo a mistake**). They protect against mistakes, not against losing the phone, so keep making backup files.
- The file is named `client-log-backup-YYYY-MM-DD.json`. It contains client names, contact details, notes, sessions, workouts and body weight. **It is not encrypted.** Don't email it or send it in chat apps.
- Settings shows **"Last backup: X days ago"** (no reminders while cloud backup is working). It turns orange after 10 changes or 7 days, whichever comes first, and the app reminds you.
- **Import:** Settings → **Import backup…** → choose the file. The app checks the whole file first, saves your current data, then replaces everything in one go. If anything is wrong, nothing changes.
- **Undo last restore** (in Settings) puts back what was in the app before the last import or snapshot restore.
- Backup files are listed in `.gitignore`, so even if one ends up in this folder, git will never upload it.

---

## Put it online for free (GitHub Pages)

You only do this once.

1. **Create a GitHub account** at <https://github.com> (free), if you haven't already.
2. **Create an empty repository:** click **+** (top right) → **New repository**.
   - Name: `client-log`
   - Visibility: **Public** (free GitHub Pages needs this; the code contains no client data).
   - Do **not** tick "Add a README". Click **Create repository**.
3. **Upload the code.** In a terminal in this folder, run:
   ```
   git remote add origin https://github.com/oppsyunero-cell/client-log.git
   git push -u origin main
   ```
   A browser window will ask you to sign in to GitHub the first time.
4. **Turn on Pages:** on the repository page go to **Settings → Pages**.
   Under "Build and deployment", set **Source: Deploy from a branch**, **Branch: main**, folder **/ (root)**, then **Save**.
5. Wait 1–2 minutes. Your app will be at:
   **https://oppsyunero-cell.github.io/client-log/**

## Install it on your iPhone

1. Open **Safari** (it must be Safari) and go to `https://oppsyunero-cell.github.io/client-log/`.
2. Tap the **Share** button (square with an arrow), scroll down, tap **Add to Home Screen**, then **Add**.
3. **Open Client Log from the home-screen icon.** From now on, always use the icon, not Safari.
   On iPhone, Safari and the home-screen app keep **separate** data.
4. In the app, open **Settings** (⚙ top-right) and check "Storage on this phone":
   it should say it's running as an installed app.
5. **Test a backup once:** add a client, tap **Back up now** → Save to Files.
   Then **Import backup…** that same file and confirm the client is still there.
6. Turn on airplane mode and open the app to confirm it works offline.

## Updating the app later

After changing files, run:
```
git add -A
git commit -m "Describe the change"
git push
```
GitHub Pages updates in a minute or two. The phone shows the new version the **second** time you open the app
(the first open uses the saved offline copy and downloads the update in the background).
If you add or rename app files, also update the file list and version in `sw.js`.

---

## Preview and test on your computer

Requires [Node.js](https://nodejs.org) (free).

```
node serve.mjs
```
- App: <http://localhost:8080>
- Automated data-safety tests: <http://localhost:8080/tests/> (uses a separate test database)

Data you enter in the computer preview stays in that browser only.

## Files

| File | What it does |
|---|---|
| `index.html` | The page: top bar, bottom navigation, and where screens are drawn |
| `css/styles.css` | Look and layout (phone first, large buttons) |
| `js/app.js` | All screens and what happens when you tap things |
| `js/db.js` | Saving and loading data on the phone (IndexedDB) |
| `js/cloud.js` | Encrypted cloud backup: recovery code, encryption, talking to the server |
| `js/backup.js` | Export, import checks, all-or-nothing restore, undo |
| `js/units.js` | kg / lb conversion for display, and strict number-box checking |
| `js/util.js` | Small helpers for dates and safe text |
| `js/timed.js` | Sets measured in seconds |
| `js/names.js` | Renaming and merging exercises, spotting look-alike names |
| `js/workouts.js` | Session and exercise calculations: volume, stats, days, sets per exercise, rest between sets, Compared to previous |
| `js/timer.js` | Rest timer arithmetic (worked out from timestamps) |
| `sw.js` | Service worker: keeps the app working offline |
| `manifest.webmanifest` | App name, icon and colours for "Add to Home Screen" |
| `icons/` | App icons (made by `tools/make-icons.mjs`) |
| `tests/` | Automated tests for the data and backup logic |
| `serve.mjs` | Local preview server for your computer |

## Rest alert when the app is closed

The `worker/` folder is a small free Cloudflare service that sends a "Rest over" notification
when you leave the app during a rest. It needs a one-time setup: see `worker/README.md`.
Until then, Settings shows "Not set up yet" and everything else works as before.
