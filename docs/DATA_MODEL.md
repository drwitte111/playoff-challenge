# Data model (Cloud Firestore)

Replaces the spreadsheet tabs: `Data` → players + stats, `Teams` → entries + lineups, `Totals` → computed live in the app.

```
admins/{uid}                                  # exists = admin (add in console only)
secrets/github                                # { token }: admin-only; the Admin tab's one-tap Start/Stop tracker

seasons/{seasonId}                            # e.g. "2026-27"
  name, entryOpen: bool, lineupsOpen?: bool, startedAt?, currentRound, seasonOver?: true
                                              # lineupsOpen: set by Admin > Teams & players > "Start the league".
                                              # Until then people can join but only the commissioner can write picks,
                                              # and the playoff field can still be reloaded. Afterwards the teams are fixed.
                                              # currentRound moves on by itself when its last game ends
  field?: { teams: [{team, conf, seed, clinched}], loadedAt }
                                              # set by Admin > Teams & players > "Load current playoff picture":
                                              # ESPN's 14 seeded teams replace the pool; other teams and picks from them are removed.
                                              # Once a Wild Card game has kicked off the button only adds new players.

  public/players                              # whole player pool in ONE document
    players: { <playerId>: { name, pos: QB|RB|WR|TE|K|DEF, team: "KC" } }   # one DEF per team ("Chiefs D/ST")

  public/teams                                # every NFL team in ONE document
    teams: { <TEAM>: { eliminatedRound: null | "wildcard" | ...,
                       kickoffs: { wildcard, divisional, ... },      # Timestamps; picks lock here
                       opponents: { wildcard: "BUF", ... } } }       # for the Stats matchup filter

  public/sync                                 # the tracker's heartbeat (Admin tab indicator)
    state: running | starting | stopped, mode: auto | manual, startedAt, heartbeatAt,
    detail, runId, runUrl, stoppedAt, reason, requestedAt

  live/{round}                                # ONE document per round
    stats: { <playerId>: { passYds, rushYds, rec, recYds, td, turnovers, manual?, source?,
                           xp, xpMiss, fg, fgYds, fgMiss19,                                   # kickers
                           sacks, defInt, fumRec, ff, safety, blk, dstTd, ptsAllowed, ydsAllowed } }   # defenses
    revealed: { <uid>: { <TEAM>: { <slot>: playerId } } }   # copied by the sync at that team's kickoff
    revealedTeams: [TEAM, ...]                              # taken back if that kickoff moves later or is cleared

  entries/{uid}                               # one per participant (replaces Google Form)
    teamName, ownerName, createdAt, test?: true, paid?: bool   # paid: commissioner-only (Admin > Entries); shows a green $ badge

    picks/{round}_{TEAM}                      # e.g. "divisional_KC": that team's players in the lineup
      slots: { QB?, RB1?, RB2?, WR1?, WR2?, TE?, FLEX?, K?, DEF? }   # playerIds (ids end in "-<team>")
      updatedAt
```

## Who can do what (`firestore.rules`)

| Action | Who |
|---|---|
| Read anything | Any signed-in user |
| Create own entry | Signed-in user, while `entryOpen` is true |
| Rename own team | Owner |
| Set / change a pick | Owner, in the current round only, until that player's team kicks off |
| See someone else's pick | Everyone, once that player's team kicks off, or once the round is over (the app hides them from the commissioner too; the database still lets admins read them so the Entries tab can show who has submitted) |
| GitHub key for the tracker button | Admin only |
| Players, stats, team results, kickoff times | Admin only |
| Make someone admin | Firebase console only |

Rules also check every pick against the player pool: the player exists, is on the bucket's team,
plays a position the slot allows, and is not used twice. They can't compare one team's bucket with
another's, so if two buckets fill the same slot the player whose game kicked off first counts
(`mergeBuckets` in `src/picks.js`).

## Rounds

Only the current round's lineup can be changed. When every game of the round is final the sync
(`finishRound` in `scripts/admin.mjs`) marks the losers out, makes the finished round's remaining
hidden picks public (Wild Card bye teams never kick off, so their picks are only revealed here),
copies each lineup's players whose teams are still alive into the next round, and moves
`currentRound` on. A player from a bye team picked in the Wild Card scores nothing that week and is
at x2 in the Divisional round.

## Scoring (`src/scoring.js`)

- Pass yds /25, rush yds /10, rec yds /10, 1 per reception, 6 per TD, -2 per INT/fumble lost
- +5 each for 100+ rush, 100+ rec, 300+ pass
- Kicker: 0.1 per yard of each made field goal, 1 per extra point, -1 per missed extra point, -1 for a field goal missed from under 20 yards
- Defense / special teams: sack 1, interception 2, fumble recovery 1, forced fumble 1, safety 2, blocked kick 1, touchdown 6;
  points allowed 0 / 1-6 / 7-13 / 14-20 / 21-27 / 28-34 / 35+ = 10 / 7 / 4 / 1 / 0 / -1 / -4;
  total yards allowed <100 / 100-199 / 200-299 / 300-549 / 550+ = 15 / 5 / 2 / 0 / -1
- Where the numbers come from (`src/espn.js`): kicker lines and team totals from ESPN's box score, field goal distances from
  its scoring summary, forced fumbles, blocked kicks and safeties from its play-by-play. Points allowed is the opponent's score.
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
