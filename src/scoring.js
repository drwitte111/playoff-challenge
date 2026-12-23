// Scoring per NFL_Playoff_Challenge_Rules.docx
export const ROUNDS = ['wildcard', 'divisional', 'conference', 'superbowl'];
export const SLOTS = ['QB', 'RB1', 'RB2', 'WR1', 'WR2', 'TE1', 'TE2', 'FLEX', 'K', 'DEF'];
export const SLOT_POSITIONS = {
  QB: ['QB'], RB1: ['RB'], RB2: ['RB'], WR1: ['WR'], WR2: ['WR'],
  TE1: ['TE'], TE2: ['TE'], FLEX: ['RB', 'WR', 'TE'], K: ['K'], DEF: ['DEF'],
};
export const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];

// Team defense / special teams: points for points allowed and for total yards allowed.
export function pointsAllowedPts(n) {
  return n <= 0 ? 10 : n <= 6 ? 7 : n <= 13 ? 4 : n <= 20 ? 1 : n <= 27 ? 0 : n <= 34 ? -1 : -4;
}
export function yardsAllowedPts(n) {
  return n < 100 ? 15 : n < 200 ? 5 : n < 300 ? 2 : n < 550 ? 0 : -1;
}

export function basePoints(s = {}) {
  const passYds = s.passYds || 0, rushYds = s.rushYds || 0, recYds = s.recYds || 0;
  let pts = passYds / 25 + rushYds / 10 + recYds / 10
    + (s.rec || 0) + (s.td || 0) * 6 - (s.turnovers || 0) * 2;
  if (rushYds >= 100) pts += 5;
  if (recYds >= 100) pts += 5;
  if (passYds >= 300) pts += 5;
  // Kicker: 1 per extra point, -1 per missed extra point, 0.1 per yard of each made field goal
  // (a 45-yarder is 4.5), -1 for a miss from under 20 yards.
  pts += (s.xp || 0) - (s.xpMiss || 0) + (s.fgYds || 0) * 0.1 - (s.fgMiss19 || 0);
  // Defense / special teams: sack 1, interception 2, fumble recovery 1, forced fumble 1,
  // safety 2, blocked kick 1, touchdown 6, plus points-allowed and yards-allowed tiers.
  pts += (s.sacks || 0) + (s.defInt || 0) * 2 + (s.fumRec || 0) + (s.ff || 0)
    + (s.safety || 0) * 2 + (s.blk || 0) + (s.dstTd || 0) * 6;
  if (s.ptsAllowed != null) pts += pointsAllowedPts(s.ptsAllowed);
  if (s.ydsAllowed != null) pts += yardsAllowedPts(s.ydsAllowed);
  return Math.round(pts * 100) / 100;
}

// Multiplier: x1 when first picked; +1 for each consecutive round the same
// player stays in the lineup (max x4 in the Super Bowl). Swapping resets to x1.
export function multiplierFor(lineupsByRound, slot, roundIdx) {
  const pid = lineupsByRound[ROUNDS[roundIdx]]?.slots?.[slot];
  if (!pid) return 0;
  let m = 1;
  for (let r = roundIdx - 1; r >= 0; r--) {
    const prev = lineupsByRound[ROUNDS[r]]?.slots || {};
    if (Object.values(prev).includes(pid)) m++; else break;
  }
  return m;
}
