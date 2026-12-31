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
  // One hung request must not stall the tracker.
  const r = await fetch(url, { signal: AbortSignal.timeout?.(10e3) });
  if (!r.ok) throw new Error(`ESPN ${r.status} for ${url}`);
  return r.json();
}

// The 14 teams in playoff position right now (seeds 1-7 in each conference), from ESPN's standings.
//   -> [{ team: 'BUF', id: '2', conf: 'AFC', seed: 1, clinched: true }]
export async function fetchPlayoffField() {
  const d = await getJson('https://site.api.espn.com/apis/v2/sports/football/nfl/standings');
  const out = [];
  for (const c of d.children || []) {
    for (const e of c.standings?.entries || []) {
      const stat = (n) => (e.stats || []).find((s) => s.name === n);
      const seed = Number(stat('playoffSeed')?.value);
      if (seed >= 1 && seed <= 7) {
        out.push({ team: e.team.abbreviation, id: e.team.id, conf: c.abbreviation, seed, clinched: /^[xyz*]/i.test(stat('clincher')?.displayValue || '') });
      }
    }
  }
  if (out.length !== 14) throw new Error(`ESPN's standings listed ${out.length} playoff teams instead of 14. Try again later.`);
  return out.sort((a, b) => a.conf.localeCompare(b.conf) || a.seed - b.seed);
}

// One team's pool entries from its ESPN roster: QB/RB/WR/TE, kickers, and one defense ("Bills D/ST").
// Injured players are included (they may be back for the playoffs); practice squads are not.
//   team: abbreviation or ESPN team id  ->  { team: 'BUF', players: { <id>: {name, pos, team} } }
const ROSTER_POS = { QB: 'QB', RB: 'RB', FB: 'RB', WR: 'WR', TE: 'TE', PK: 'K', K: 'K' };
export async function fetchRoster(team) {
  const d = await getJson(`${BASE}/teams/${team}/roster`);
  const T = d.team?.abbreviation || String(team).toUpperCase();
  const players = {};
  const dst = `${d.team?.name || T} D/ST`;
  players[playerSlug(`${dst}-${T}`)] = { name: dst, pos: 'DEF', team: T };
  for (const g of d.athletes || []) {
    if (!['offense', 'specialTeam', 'injuredReserveOrOut'].includes(g.position)) continue;
    for (const a of g.items || []) {
      const pos = ROSTER_POS[a.position?.abbreviation];
      if (!pos || (a.status?.type && !['active', 'day-to-day'].includes(a.status.type))) continue;
      players[playerSlug(`${a.displayName}-${T}`)] = { name: a.displayName, pos, team: T };
    }
  }
  return { team: T, players };
}

// What loading a set of rosters does to the pool.
//   current: [{id, name, pos, team}]   rosters: [fetchRoster()]   picked: Set(player ids in someone's lineup)
//   addOnly: the playoffs are under way, so nothing is removed and no team is added.
// Before the playoffs: teams not in `rosters` leave the pool; a kept team's players are its
// current roster plus anyone already in a lineup.
export function planPool(current, rosters, picked = new Set(), addOnly = false) {
  const fresh = Object.assign({}, ...rosters.map((r) => r.players));
  const teamsIn = new Set(rosters.map((r) => r.team)), had = new Set(current.map((p) => p.team));
  const next = {};
  for (const p of current) {
    if (addOnly || (teamsIn.has(p.team) && (fresh[p.id] || picked.has(p.id)))) next[p.id] = { name: p.name, pos: p.pos, team: p.team };
  }
  let added = 0;
  for (const [id, p] of Object.entries(fresh)) {
    if (addOnly && !had.has(p.team)) continue;
    if (!next[id]) added++;
    next[id] = p;
  }
  return { players: next, added, dropped: current.filter((p) => !next[p.id]).length,
    addedTeams: addOnly ? [] : [...teamsIn].filter((t) => !had.has(t)).sort(),
    removedTeams: addOnly ? [] : [...had].filter((t) => !teamsIn.has(t)).sort() };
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
    timeSet: e.competitions?.[0]?.timeValid !== false, // false: the date is a midnight placeholder, not a kickoff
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

// "N.Hobbs" (play-by-play) against "Nate Hobbs" (box score).
const sameShort = (short, full) => {
  const m = /^([A-Za-z])[a-z]*\.\s*(.+)$/.exec(short.trim()); if (!m) return false;
  const f = looseName(full), last = looseName(m[2]);
  return f[0] === m[1].toLowerCase() && !!last && (` ${f}`).endsWith(` ${last}`);
};

export function parseBox(summary) {
  const out = new Map(); // `${team}|${athleteId}` -> line
  const roster = new Map(); // team -> Set(displayName), to tell which side a named player is on
  const kickers = new Map(); // team -> [line], most field goals first
  for (const side of summary.boxscore?.players || []) {
    const team = side.team.abbreviation;
    for (const cat of side.statistics || []) for (const a of cat.athletes || []) (roster.get(team) || roster.set(team, new Set()).get(team)).add(a.athlete.displayName);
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
        } else if (cat.name === 'kicking') {
          const pair = (key) => { const i = keys.indexOf(key); return i < 0 ? [0, 0] : String(a.stats[i]).split('/').map((x) => Number(x) || 0); };
          const [fg] = pair('fieldGoalsMade/fieldGoalAttempts'), [xp, xpAtt] = pair('extraPointsMade/extraPointAttempts');
          Object.assign(s, { xp, xpMiss: Math.max(0, (xpAtt || 0) - xp), fg, fgYds: 0, fgMiss19: 0 });
          (kickers.get(team) || kickers.set(team, []).get(team)).push(line);
        } else continue;
        out.set(k, line);
      }
    }
  }
  for (const list of kickers.values()) list.sort((a, b) => b.stats.fg - a.stats.fg);
  const kickerFor = (team, test) => { const l = kickers.get(team) || []; return l.find(test) || (l.length === 1 ? l[0] : null); };
  // Field goal distances come from the scoring summary ("Eddy Pineiro 25 Yd Field Goal").
  for (const sp of summary.scoringPlays || []) {
    if (sp.type?.text !== 'Field Goal Good') continue;
    const m = /^(.*?)\s+(\d+)\s*Yd Field Goal/i.exec(sp.text || ''); if (!m) continue;
    const k = kickerFor(sp.team?.abbreviation, (l) => looseName(l.name) === looseName(m[1]));
    if (k) k.stats.fgYds += Number(m[2]);
  }
  return [...out.values(), ...parseDefense(summary, roster, kickerFor)];
}

// One line per team for its defense / special teams, built from the other side's team totals,
// the scoring summary and the play-by-play (forced fumbles, blocked kicks, safeties).
function parseDefense(summary, roster, kickerFor) {
  const teams = summary.boxscore?.teams || [];
  if (teams.length !== 2) return [];
  const abbr = teams.map((t) => t.team.abbreviation), idOf = Object.fromEntries(teams.map((t) => [t.team.id, t.team.abbreviation]));
  const other = (t) => abbr.find((x) => x !== t);
  const score = Object.fromEntries((summary.header?.competitions?.[0]?.competitors || []).map((c) => [c.team.abbreviation, Number(c.score) || 0]));
  const stat = (t, name) => teams.find((x) => x.team.abbreviation === t).statistics.find((s) => s.name === name)?.displayValue ?? '0';
  const num = (t, name) => Number(String(stat(t, name)).split('-')[0]) || 0;
  const def = Object.fromEntries(abbr.map((t) => { const o = other(t); return [t, {
    sacks: num(o, 'sacksYardsLost'), defInt: num(o, 'interceptions'), fumRec: num(o, 'fumblesLost'), ff: 0, safety: 0, blk: 0,
    dstTd: num(t, 'defensiveTouchdowns'), ptsAllowed: score[o] ?? 0, ydsAllowed: num(o, 'totalYards'),
  }]; }));
  for (const sp of summary.scoringPlays || []) {
    const t = sp.team?.abbreviation;
    if (def[t] && (sp.scoringType?.name === 'safety' || /safety/i.test(sp.type?.text || ''))) def[t].safety++;
  }
  const home = teams.find((t) => t.homeAway === 'home')?.team.abbreviation, away = other(home);
  let prev = { home: 0, away: 0 };
  const plays = (summary.drives?.previous || []).concat(summary.drives?.current || []).flatMap((d) => (d.plays || []).map((p) => ({ p, offense: d.team?.abbreviation })));
  const seen = new Set();
  for (const { p, offense } of plays) {
    if (seen.has(p.id)) continue; seen.add(p.id);
    const type = p.type?.text || '';
    // An overturned play's text holds both rulings (only the one after "REVERSED" stands), and a
    // play wiped out by a penalty ("No Play") never happened.
    const ruling = (p.text || '').split(/\bREVERSED\b\.?/).pop().trim(), text = /\bNo Play\b/i.test(ruling) ? '' : ruling;
    const start = idOf[p.start?.team?.id] || offense;
    // Blocked field goal or punt: the kicking side has the ball, the other side blocked it.
    if (/^Blocked (Field Goal|Punt)/i.test(type) && def[other(start)]) def[other(start)].blk++;
    // Blocked extra point: the side that did not just score blocked it.
    if (/extra point is blocked/i.test(text)) {
      const scorer = (p.homeScore ?? 0) > prev.home ? home : (p.awayScore ?? 0) > prev.away ? away : start;
      if (def[other(scorer)]) def[other(scorer)].blk++;
    }
    // Forced fumbles: "FUMBLES (N.Hobbs)". The named player's side gets it; if the name is on
    // neither box score, the side without the ball (or, on a return, the side that had it).
    for (const m of text.matchAll(/FUMBLES \(([^)]+)\)/g)) {
      if (/^aborted/i.test(m[1])) continue;
      const sides = abbr.filter((t) => [...(roster.get(t) || [])].some((n) => sameShort(m[1], n)));
      const t = sides.length === 1 ? sides[0] : /Interception|Punt|Kickoff/i.test(type) ? start : other(start);
      if (def[t]) def[t].ff++;
    }
    // A missed field goal from under 20 yards costs the kicker a point.
    if (type === 'Field Goal Missed') {
      const m = /^(\S+)\s+(\d+) yard field goal/i.exec(text);
      const k = m && Number(m[2]) < 20 ? kickerFor(start, (l) => sameShort(m[1], l.name)) : null;
      if (k) k.stats.fgMiss19++;
    }
    if (p.homeScore != null) prev = { home: p.homeScore, away: p.awayScore };
  }
  return abbr.map((t) => ({ team: t, name: `${t} D/ST`, def: true, stats: def[t] }));
}

// Match box-score lines to pool players ({id, name, team}). Exact id first,
// then a looser name match within the team.
export function matchLines(lines, players) {
  const byId = new Map(players.map((p) => [p.id, p]));
  const loose = new Map(players.filter((p) => p.pos !== 'DEF').map((p) => [`${p.team}|${looseName(p.name)}`, p]));
  const defense = new Map(players.filter((p) => p.pos === 'DEF').map((p) => [p.team, p]));
  const matched = [];
  for (const l of lines) {
    const p = l.def ? defense.get(l.team)
      : byId.get(playerSlug(`${l.name}-${l.team}`)) || loose.get(`${l.team}|${looseName(l.name)}`);
    if (p) matched.push({ pid: p.id, ...l.stats });
  }
  return matched;
}

export const isRound = (r) => ROUNDS.includes(r);

// Start syncing this long before a kickoff (covers GitHub's scheduler running late).
export const LEAD_MINUTES = 105;

const FIELDS = ['passYds', 'rushYds', 'rec', 'recYds', 'td', 'turnovers',
  'xp', 'xpMiss', 'fg', 'fgYds', 'fgMiss19', // kickers
  'sacks', 'defInt', 'fumRec', 'ff', 'safety', 'blk', 'dstTd', 'ptsAllowed', 'ydsAllowed']; // defenses

// One sync pass. Writers are passed in so the app (client SDK) and the CLI
// (admin SDK) share the logic. Stats a commissioner typed by hand
// (manual: true) are never overwritten.
//   players: [{id, name, team}]   kickoffMs(team, round) -> ms | null
//   writeKickoff(team, round, date | null, opponent | null): date is null while ESPN has no time yet
//   stats: Map(`${round}_${pid}` -> doc)
//   finals: optional Map(gameId -> times read after it ended). A finished game
//   is read FINAL_CHECKS more times (late stat corrections), then skipped. If saving the
//   collected stats fails, clear the map so those games are read again.
//   A game whose box score can't be read is listed in `errors` and tried again next time; the
//   other games still sync.
export const FINAL_CHECKS = 5;
export async function syncOnce({ currentRound, players, kickoffMs, opponentOf = () => null, stats, writeKickoff, writeStat, weekNumber = null, finals = null }) {
  const week = await fetchWeek(currentRound, weekNumber);
  const res = { round: week.round, week: week.week, postseason: week.postseason, kickoffs: 0, stats: 0, games: [], allGames: week.games, errors: [] };
  if (!week.round) return res;
  const poolTeams = new Set(players.map((p) => p.team));
  for (const g of week.games) {
    const ours = g.teams.filter((t) => poolTeams.has(t));
    if (!ours.length) continue;
    res.games.push(g);
    for (const t of ours) {
      const opp = g.teams.find((x) => x !== t && x !== 'TBD') || null, at = g.timeSet ? g.date : null;
      if ((at && kickoffMs(t, week.round) !== at.getTime()) || (opp && opponentOf(t, week.round) !== opp)) { await writeKickoff(t, week.round, at, opp); res.kickoffs++; }
    }
    if (g.state === 'pre') continue;
    if (g.state === 'post' && finals) {
      if ((finals.get(g.id) || 0) >= FINAL_CHECKS) continue;
    }
    let lines;
    try { lines = matchLines(await fetchBox(g.id), players.filter((p) => ours.includes(p.team))); }
    catch (e) { res.errors.push(`${g.name}: ${e.message}`); continue; }
    if (g.state === 'post' && finals) finals.set(g.id, (finals.get(g.id) || 0) + 1);
    for (const { pid, ...s } of lines) {
      const id = `${week.round}_${pid}`, prev = stats.get(id);
      if (prev?.manual) continue;
      if (prev && FIELDS.every((f) => (prev[f] ?? null) === (s[f] ?? null) || (!prev[f] && !s[f] && !f.endsWith('Allowed')))) continue;
      await writeStat(id, { pid, round: week.round, ...s, source: 'espn' });
      res.stats++;
    }
  }
  const soon = Date.now() + LEAD_MINUTES * 60e3;
  res.active = res.games.some((g) => g.state === 'in' || (g.state === 'pre' && g.timeSet && g.date.getTime() <= soon)
    || (g.state === 'post' && finals && (finals.get(g.id) || 0) < FINAL_CHECKS));
  return res;
}
