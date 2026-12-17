# NFL Playoff Challenge

**Live site:** https://drwitte111.github.io/playoff-challenge/

Playoff fantasy pool: participants sign in with their name and a PIN, set a lineup each round, and watch standings update live.
Replaces the Google Form + spreadsheet workflow.

## How it works
- **Players:** "First time here" → name + PIN → Join (team name) → My Lineup → pick 8 → Save. Each pick locks when that player's game kicks off and is revealed on the **Board** at the same moment.
- **Commissioner (Admin tab):**
  - *Season*: open/close signups, set current round
  - *Teams & players*: kickoff time per team per round, mark NFL teams eliminated, paste the player pool (`Name, POS, TEAM` per line)
  - *Stats*: type each player's stat line; standings update for everyone instantly
  - *Entries*: see who hasn't submitted a lineup

## Tech
- Static site (Vite, vanilla JS) on GitHub Pages; deploys on every push to `main`
- Firebase Auth (name + PIN, stored as a private email/password login; see `src/names.js`) + Cloud Firestore for data; security in `firestore.rules`
- Setup: [docs/FIREBASE_SETUP.md](docs/FIREBASE_SETUP.md) · Data model: [docs/DATA_MODEL.md](docs/DATA_MODEL.md) · Scoring: `src/scoring.js`

## Commissioner commands
Run from a terminal signed in with `gcloud auth application-default login`:
```bash
npm run admin -- reset-pin "Name" 1234     # someone forgot their PIN
npm run admin -- make-admin "Name"         # add a commissioner
npm run admin -- create-user "Name" 1234   # create a login for someone
npm run admin -- load-players players.csv  # bulk-load "Name, POS, TEAM" lines
npm run admin -- reset-season              # wipe players, stats, kickoffs, entries, picks
npm run admin -- seed-test                 # 8 fake teams with picks, kickoffs and stats
npm run admin -- clear-test                # delete just the fake teams
npm run admin -- prep-sim data/players-2026-sim.csv BUF,SF   # fresh sim: new pool + 8 fake Wild Card teams (keeps real entries)
```

`data/players-2026-sim.csv`: QB/RB/WR/TE on the active rosters of the 14 teams in playoff position on Dec 17, 2026 (ESPN standings & rosters).
