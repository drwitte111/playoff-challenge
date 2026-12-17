# Data model (Cloud Firestore)

Replaces the spreadsheet tabs: `Data` → players + stats, `Teams` → entries + lineups, `Totals` → computed live in the app.

```
admins/{uid}                                  # exists = admin (add in console only)

seasons/{seasonId}                            # e.g. "2026-27"
  name, entryOpen: bool, currentRound

  players/{playerId}                          # player pool (spreadsheet "Data" A:C)
    name, pos: QB|RB|WR|TE, team: "KC"

  nflTeams/{abbr}                             # spreadsheet "Data" N:O (W/L)
    eliminatedRound: null | "wildcard" | ...
    kickoffs: { wildcard, divisional, ... }   # Timestamps: this team's game start each round

  stats/{round}_{playerId}                    # one stat line per player per round
    passYds, rushYds, rec, recYds, td, turnovers

  entries/{uid}                               # one per participant (replaces Google Form)
    teamName, ownerName, createdAt, test?: true

    picks/{round}_{TEAM}                      # e.g. "divisional_KC": that team's players in the lineup
      slots: { QB?, RB1?, ..., FLEX? }        # playerIds (ids end in "-<team>")
      updatedAt
```

## Who can do what (`firestore.rules`)

| Action | Who |
|---|---|
| Read anything | Any signed-in user |
| Create own entry | Signed-in user, while `entryOpen` is true |
| Rename own team | Owner |
| Set / change a pick | Owner, until that player's team kicks off |
| See someone else's pick | Everyone, once that player's team kicks off (the app hides them from the commissioner too; the database still lets admins read them so the Entries tab can show who has submitted) |
| Players, stats, team results, kickoff times | Admin only |
| Make someone admin | Firebase console only |

Rules also check that a bucket only holds its own team's players. Position-to-slot checks (e.g. a WR in the QB slot) are done in the app.

## Scoring (`src/scoring.js`)

- Pass yds /25, rush yds /10, rec yds /10, 1 per reception, 6 per TD, -2 per INT/fumble lost
- +5 each for 100+ rush, 100+ rec, 300+ pass
- Multiplier: x1 when picked, +1 for each consecutive round the player stays in the lineup (max x4); swapping resets to x1

Standings are computed in the browser from `stats` + `lineups` (16 teams is tiny), so every
stat the admin enters shows on everyone's screen within a second via Firestore listeners.

Multiplier colors (board, team pages, My Lineup) match the old spreadsheet: ×1 gray, ×2 blue `#0F9ED5`, ×3 green `#4EA72E`, ×4 gold `#FFC000`.
