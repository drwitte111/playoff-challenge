// Scoring per NFL_Playoff_Challenge_Rules.docx
export const ROUNDS = ['wildcard', 'divisional', 'conference', 'superbowl'];
export const SLOTS = ['QB', 'RB1', 'RB2', 'WR1', 'WR2', 'TE1', 'TE2', 'FLEX'];
export const SLOT_POSITIONS = {
  QB: ['QB'], RB1: ['RB'], RB2: ['RB'], WR1: ['WR'], WR2: ['WR'],
  TE1: ['TE'], TE2: ['TE'], FLEX: ['RB', 'WR', 'TE'],
};

export function basePoints(s = {}) {
  const passYds = s.passYds || 0, rushYds = s.rushYds || 0, recYds = s.recYds || 0;
  let pts = passYds / 25 + rushYds / 10 + recYds / 10
    + (s.rec || 0) + (s.td || 0) * 6 - (s.turnovers || 0) * 2;
  if (rushYds >= 100) pts += 5;
  if (recYds >= 100) pts += 5;
  if (passYds >= 300) pts += 5;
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
