# Data model (Cloud Firestore)

Replaces the spreadsheet tabs: `Data` → players + stats, `Teams` → entries + lineups, `Totals` → computed live in the app.

```
admins/{uid}                                  # exists = admin (add in console only)

seasons/{seasonId}                            # e.g. "2026-27"
  name, entryOpen: bool, currentRound

  public/players                              # whole player pool in ONE document
    players: { <playerId>: { name, pos: QB|RB|WR|TE, team: "KC" } }

  public/teams                                # every NFL team in ONE document
    teams: { <TEAM>: { eliminatedRound: null | "wildcard" | ...,
                       kickoffs: { wildcard, divisional, ... } } }   # Timestamps; picks lock here

  live/{round}                                # ONE document per round
    stats: { <playerId>: { passYds, rushYds, rec, recYds, td, turnovers, manual?, source? } }
    revealed: { <uid>: { <TEAM>: { <slot>: playerId } } }   # copied by the sync at that team's kickoff
    revealedTeams: [TEAM, ...]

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

Standings are computed in the browser from the live documents and picks, so every stat shows on
everyone's screen within a second via Firestore listeners.

## Staying inside the free plan (built for 25+ people)

Firebase's free plan allows 50,000 document reads and 20,000 writes a day. The layout is bundled so
usage stays far below that:

| What | Reads |
|---|---|
| Opening the app (first time, or after 30+ min away) | about 45: season, players, teams, 4 round docs, ~25 entries, your picks |
| Reopening within 30 min | only what changed |
| A stat update during a game (sync every 10 s) | 1 per open app; one write per tick, only when a stat changed |
| Someone's picks unlocking at kickoff | 0 extra for players (copied into the round doc); ~1 per entry for the sync, once per team |

A heavy playoff Sunday with 25 people (10 opens each, 2 hours watching) is roughly 10-30k reads and
under 5k writes. ESPN is polled by one GitHub job (every 10 s during games), never by phones.
Other limits: GitHub Actions minutes are free for public repos; GitHub Pages and Firebase Auth are
nowhere near their limits at this size.

Multiplier colors (board, team pages, My Lineup) match the old spreadsheet: ×1 gray, ×2 blue `#0F9ED5`, ×3 green `#4EA72E`, ×4 gold `#FFC000`.
