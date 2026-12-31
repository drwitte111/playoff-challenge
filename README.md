# NFL Playoff Challenge

**Live site:** https://drwitte111.github.io/playoff-challenge/

Playoff fantasy pool: participants sign in with their name and a PIN, set a lineup each round, and watch standings update live.
Replaces the Google Form + spreadsheet workflow.

## How it works
- **Players:** "First time here" → name + PIN → Join (team name) → My Lineup → fill 9 slots → Save. Each pick locks when that player's game kicks off and is revealed on the **Board** at the same moment.
- **Commissioner (Admin tab):**
  - *Season*: open/close signups, set current round
  - *Teams & players*: kickoff time per team per round, mark NFL teams eliminated, paste the player pool (`Name, POS, TEAM` per line)
  - *Stats*: stats arrive automatically from ESPN every 10 seconds during games via the **ESPN live sync** GitHub workflow (`.github/workflows/espn-sync.yml`: wakes every 15 minutes, or start it from the Admin tab's tracker card; keyless Google access, Firestore only). As a backup, **Live sync** in the app pulls box-score stats and kickoff times from ESPN every minute while the commissioner has the app open (`src/espn.js`). Any row can be typed by hand instead; hand-typed rows are never overwritten. Standings update for everyone instantly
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
npm run admin -- reset-season              # wipe players, stats, kickoffs, entries, picks; lineups closed until the league is started
npm run admin -- seed-test                 # 8 fake teams with picks, kickoffs and stats
npm run admin -- clear-test                # delete just the fake teams
npm run admin -- prep-sim data/players-2026-sim.csv BUF,SF   # fresh sim: new pool + 8 fake Wild Card teams (keeps real entries)
npm run admin -- sync-espn [--watch]       # pull kickoffs + stats from ESPN once (or every minute)
npm run admin -- load-field [--apply]      # the Admin tab's "Load current playoff picture": 14 seeded teams replace the pool
                                           # (lineups stay closed until "Start the league" is pressed on the Admin tab)
npm run admin -- add-team LAC              # add a team's QB/RB/WR/TE, kicker and defense from its ESPN roster
npm run admin -- advance-round             # finish the current round now if all its games are final (normally automatic)
npm run admin -- reseed-test SF,LAC        # replace the fake teams; each gets 2-3 players from those teams
```

`data/players-2026-sim.csv`: QB/RB/WR/TE on the active rosters of the 14 teams in playoff position on Dec 17, 2026 (ESPN standings & rosters), plus LAC for the Dec 17 Thursday-night test.

ESPN sync and rounds: during the playoffs, ESPN's postseason week sets the round (Wild Card, Divisional, Conference, Super Bowl). Regular-season games are ignored unless a week is replayed on purpose (`sync-espn --week N --round R`). When a round's last game is final, the sync moves the pool to the next round and carries surviving players over. Passing TDs count 6 like every TD (`PASSING_TDS_COUNT` in `src/espn.js`). Node's fetch behind a proxy needs `NODE_USE_ENV_PROXY=1`.
