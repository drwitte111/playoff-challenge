# NFL Playoff Challenge

**Live site:** https://drwitte111.github.io/playoff-challenge/

Playoff fantasy pool: participants sign in with Google, set a lineup each round, and watch standings update live.
Replaces the Google Form + spreadsheet workflow.

## How it works
- **Players:** sign in → Join (team name) → My Lineup → pick 8 → Save. Lineups lock at each round's first kickoff; everyone's picks appear then.
- **Commissioner (Admin tab):**
  - *Season*: open/close signups, set current round, set lock times
  - *Players & teams*: paste the player pool (`Name, POS, TEAM` per line), mark NFL teams eliminated
  - *Stats*: type each player's stat line; standings update for everyone instantly
  - *Entries*: see who hasn't submitted a lineup

## Tech
- Static site (Vite, vanilla JS) on GitHub Pages; deploys on every push to `main`
- Firebase Auth (Google) + Cloud Firestore for data; security in `firestore.rules`
- Setup: [docs/FIREBASE_SETUP.md](docs/FIREBASE_SETUP.md) · Data model: [docs/DATA_MODEL.md](docs/DATA_MODEL.md) · Scoring: `src/scoring.js`
