// ESPN's public NFL feed: schedule (kickoff times) and box scores (stats).
// Shared by the commissioner's Live sync in the app and scripts/admin.mjs.
import { ROUNDS } from './scoring.js';

const BASE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
// Rules: "Touchdowns (All): 6 points" — a QB's passing TDs count too.
export const PASSING_TDS_COUNT = true;
// Postseason week number -> round (week 4 is the Pro Bowl).
const POSTSEASON_WEEKS = { 1: 'wildcard', 2: 'divisional', 3: 'conference', 5: 'superbowl' };
export const ROUND_WEEKS = { wildcard: 1, divisional: 2, conference: 3, superbowl: 5 };

export const playerSlug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// "Kenneth Walker III" / "Kenneth Walker" and "A.J. Brown" / "AJ Brown" match.
const looseName = (s) => s.toLowerCase().replace(/[.'’]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();

async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`ESPN ${r.status} for ${url}`);
  return r.json();
}

// This week's games. `round` is the playoff round for postseason weeks, or
// `fallbackRound` (the season's current round) otherwise, so a regular-season
// week can stand in for a round when testing.
// Pass `week` (regular season) to read a past week instead of the current one.
// seasonType 3 reads a playoff week (1 Wild Card, 2 Divisional, 3 Conference, 5 Super Bowl);
// year picks a past season (sims/tests).
export async function fetchWeek(fallbackRound, week = null, seasonType = 2, year = null) {
  const d = await getJson(week ? `${BASE}/scoreboard?seasontype=${seasonType}&week=${week}${year ? `&dates=${year}` : ''}` : `${BASE}/scoreboard`);
  const post = d.season?.type === 3;
  // Regular-season games only count when a past week is replayed on purpose (sims: --week N --round R).
  const round = post ? POSTSEASON_WEEKS[d.week?.number] || null : week ? fallbackRound : null;
  const games = (d.events || []).map((e) => ({
    id: e.id,
    name: e.shortName,
    date: new Date(e.date),
    state: e.status?.type?.state, // pre | in | post
    detail: e.status?.type?.shortDetail || '',
    teams: (e.competitions?.[0]?.competitors || []).map((c) => c.team.abbreviation),
    winner: (e.competitions?.[0]?.competitors || []).find((c) => c.winner)?.team.abbreviation || null,
  }));
  return { round, postseason: post, week: d.week?.number, games };
}

// Stat lines from one game's box score: [{ team, name, stats }]
export async function fetchBox(eventId) {
  const d = await getJson(`${BASE}/summary?event=${eventId}`);
  return parseBox(d);
}

export function parseBox(summary) {
  const out = new Map(); // `${team}|${athleteId}` -> line
  for (const side of summary.boxscore?.players || []) {
    const team = side.team.abbreviation;
    for (const cat of side.statistics || []) {
      const keys = cat.keys || [];
      for (const a of cat.athletes || []) {
        const k = `${team}|${a.athlete.id}`;
        const line = out.get(k) || { team, name: a.athlete.displayName,
          stats: { passYds: 0, rushYds: 0, rec: 0, recYds: 0, td: 0, turnovers: 0 } };
        const v = (key) => { const i = keys.indexOf(key); return i < 0 ? 0 : Number(a.stats[i]) || 0; };
        const s = line.stats;
        if (cat.name === 'passing') {
          s.passYds += v('passingYards');
          if (PASSING_TDS_COUNT) s.td += v('passingTouchdowns');
          s.turnovers += v('interceptions');
        } else if (cat.name === 'rushing') {
          s.rushYds += v('rushingYards'); s.td += v('rushingTouchdowns');
        } else if (cat.name === 'receiving') {
          s.rec += v('receptions'); s.recYds += v('receivingYards'); s.td += v('receivingTouchdowns');
        } else if (cat.name === 'fumbles') {
          s.turnovers += v('fumblesLost');
        } else if (cat.name === 'kickReturns') {
          s.td += v('kickReturnTouchdowns');
        } else if (cat.name === 'puntReturns') {
          s.td += v('puntReturnTouchdowns');
        } else continue;
        out.set(k, line);
      }
    }
  }
  return [...out.values()];
}

// Match box-score lines to pool players ({id, name, team}). Exact id first,
// then a looser name match within the team.
export function matchLines(lines, players) {
  const byId = new Map(players.map((p) => [p.id, p]));
  const loose = new Map(players.map((p) => [`${p.team}|${looseName(p.name)}`, p]));
  const matched = [];
  for (const l of lines) {
    const p = byId.get(playerSlug(`${l.name}-${l.team}`)) || loose.get(`${l.team}|${looseName(l.name)}`);
    if (p) matched.push({ pid: p.id, ...l.stats });
  }
  return matched;
}

export const isRound = (r) => ROUNDS.includes(r);

// Start syncing this long before a kickoff (covers GitHub's scheduler running late).
export const LEAD_MINUTES = 105;

const FIELDS = ['passYds', 'rushYds', 'rec', 'recYds', 'td', 'turnovers'];

// One sync pass. Writers are passed in so the app (client SDK) and the CLI
// (admin SDK) share the logic. Stats a commissioner typed by hand
// (manual: true) are never overwritten.
//   players: [{id, name, team}]   kickoffMs(team, round) -> ms | null
//   stats: Map(`${round}_${pid}` -> doc)
//   finals: optional Map(gameId -> times read after it ended). A finished game
//   is read FINAL_CHECKS more times (late stat corrections), then skipped.
export const FINAL_CHECKS = 5;
export async function syncOnce({ currentRound, players, kickoffMs, opponentOf = () => null, stats, writeKickoff, writeStat, weekNumber = null, finals = null }) {
  const week = await fetchWeek(currentRound, weekNumber);
  const res = { round: week.round, week: week.week, postseason: week.postseason, kickoffs: 0, stats: 0, games: [], allGames: week.games };
  if (!week.round) return res;
  const poolTeams = new Set(players.map((p) => p.team));
  for (const g of week.games) {
    const ours = g.teams.filter((t) => poolTeams.has(t));
    if (!ours.length) continue;
    res.games.push(g);
    for (const t of ours) {
      const opp = g.teams.find((x) => x !== t) || null;
      if (kickoffMs(t, week.round) !== g.date.getTime() || (opp && opponentOf(t, week.round) !== opp)) { await writeKickoff(t, week.round, g.date, opp); res.kickoffs++; }
    }
    if (g.state === 'pre') continue;
    if (g.state === 'post' && finals) {
      const n = finals.get(g.id) || 0;
      if (n >= FINAL_CHECKS) continue;
      finals.set(g.id, n + 1);
    }
    const lines = matchLines(await fetchBox(g.id), players.filter((p) => ours.includes(p.team)));
    for (const { pid, ...s } of lines) {
      const id = `${week.round}_${pid}`, prev = stats.get(id);
      if (prev?.manual) continue;
      if (prev && FIELDS.every((f) => (prev[f] || 0) === s[f])) continue;
      await writeStat(id, { pid, round: week.round, ...s, source: 'espn' });
      res.stats++;
    }
  }
  const soon = Date.now() + LEAD_MINUTES * 60e3;
  res.active = res.games.some((g) => g.state === 'in' || (g.state === 'pre' && g.date.getTime() <= soon)
    || (g.state === 'post' && finals && (finals.get(g.id) || 0) < FINAL_CHECKS));
  return res;
}
