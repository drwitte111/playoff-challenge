// Lineup buckets ("<round>_<TEAM>" documents), shared by the app and scripts/admin.mjs.
import { ROUNDS } from './scoring.js';

// One lineup from a round's buckets. The rules lock each NFL team's bucket separately, so two
// buckets can hold the same slot. The player whose game kicked off first counts: a second one
// can't be used to wait for a result and then choose. (No kickoff, e.g. a bye, sorts last.)
//   buckets: [[TEAM, {slot: pid}]]   kickoffMs(TEAM) -> ms | null   ->  {slot: pid}
export function mergeBuckets(buckets, kickoffMs) {
  const at = (team) => kickoffMs(team) ?? Infinity;
  const out = {};
  const order = [...buckets].sort(([a], [b]) => (at(a) === at(b) ? (a < b ? -1 : 1) : at(a) - at(b)));
  for (const [, slots] of order) {
    for (const [slot, pid] of Object.entries(slots || {})) if (pid && !out[slot]) out[slot] = pid;
  }
  return out;
}

// Which teams' picks to publish for a round, and which to take back because their kickoff was
// moved later or cleared after they were published (people can change those picks again).
//   teams: [TEAM]   shown: Set(TEAM) already published
//   A finished round is never taken back: finishRound publishes its bye teams, which have no kickoff.
export function revealPlan({ round, teams, shown, kickoffMs, currentRound, seasonOver = false, now = Date.now() }) {
  const kicked = (t) => { const k = kickoffMs(t); return k != null && k <= now; };
  const over = seasonOver || ROUNDS.indexOf(round) < ROUNDS.indexOf(currentRound);
  return { over, show: teams.filter((t) => !shown.has(t) && kicked(t)), hide: over ? [] : [...shown].filter((t) => !kicked(t)) };
}
