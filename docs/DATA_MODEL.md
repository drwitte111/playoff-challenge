# Data model (Cloud Firestore)

Replaces the spreadsheet tabs: `Data` → players + stats, `Teams` → entries + lineups, `Totals` → computed live in the app.

```
admins/{uid}                                  # exists = admin (add in console only)

seasons/{seasonId}                            # e.g. "2026-27"
  name, entryOpen: bool, currentRound
  locks: { wildcard, divisional, conference, superbowl }   # Timestamps: first kickoff of each round

  players/{playerId}                          # player pool (spreadsheet "Data" A:C)
    name, pos: QB|RB|WR|TE, team: "KC"

  nflTeams/{abbr}                             # spreadsheet "Data" N:O (W/L)
    eliminatedRound: null | "wildcard" | ...

  stats/{round}_{playerId}                    # one stat line per player per round
    passYds, rushYds, rec, recYds, td, turnovers

  entries/{uid}                               # one per participant (replaces Google Form)
    teamName, ownerName, createdAt

    lineups/{round}                           # wildcard | divisional | conference | superbowl
      slots: { QB, RB1, RB2, WR1, WR2, TE1, TE2, FLEX }   # playerIds
      updatedAt
```

## Who can do what (`firestore.rules`)

| Action | Who |
|---|---|
| Read anything | Any signed-in user |
| Create own entry | Signed-in user, while `entryOpen` is true |
| Rename own team | Owner |
| Set own lineup | Owner, until that round's lock time |
| See someone else's lineup | Everyone, after that round locks |
| Players, stats, team results, lock times | Admin only |
| Make someone admin | Firebase console only |

Position-to-slot checks (e.g. a WR in the QB slot) are done in the app, not the rules.

## Scoring (`src/scoring.js`)

- Pass yds /25, rush yds /10, rec yds /10, 1 per reception, 6 per TD, -2 per INT/fumble lost
- +5 each for 100+ rush, 100+ rec, 300+ pass
- Multiplier: x1 when picked, +1 for each consecutive round the player stays in the lineup (max x4); swapping resets to x1

Standings are computed in the browser from `stats` + `lineups` (16 teams is tiny), so every
stat the admin enters shows on everyone's screen within a second via Firestore listeners.
