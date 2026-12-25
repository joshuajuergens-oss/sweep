// Sweep bots. A bot only ever gets a player VIEW (made by the engine for one seat), exactly
// what a human in that seat could see, and answers with one action as data.
// Levels: easy, normal, sharp (the simulator's best fixed strategy) and
// expert (Monte Carlo: tries each move in many guessed futures).
import { topRank, runLength, isLegal, capFor, poolOf, openDowns, cardsLeft, followMax, points } from './engine.js';

export const BOT_LEVELS = ['easy', 'normal', 'sharp', 'expert'];
export const BOT_NAMES = ['Mira', 'Oskar', 'Juno', 'Felix', 'Tess', 'Rook', 'Ivy', 'Bram', 'Nell'];

export function pickBotNames(k, rng = Math.random, taken = []) {
  const a = BOT_NAMES.filter(n => !taken.includes(n));
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, k);
}

const clockNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// view: the bot's own view. level: one of BOT_LEVELS.
// opt: { rng, budgetMs (expert thinking time), now } - all optional.
export function chooseAction(view, level = 'expert', opt = {}) {
  const rng = opt.rng || Math.random;
  const pick = a => a[Math.floor(rng() * a.length)];
  const me = view.players[view.seat], pile = view.pile;
  if (view.follow && view.follow.seat === view.seat) return { type: 'add', count: followMax(view) };
  if (level === 'expert') return expertMove(view, rng, opt);

  const pl = poolOf(me), t = topRank(pile), rl = runLength(pile), downs = openDowns(me), ranks = Object.keys(pl).map(Number);
  const legal = r => isLegal(pile, r), cap = (r, have) => capFor(pile, r, have);
  if (!ranks.length) return { type: 'flip', index: pick(downs) };
  const high = ranks.filter(r => !legal(r));
  if (level === 'easy') {
    const o = ranks.filter(legal);
    if (!o.length) return { type: 'pickup', rank: pick(high) };
    const r = pick(o);
    return { type: 'play', rank: r, count: rng() < 0.5 ? cap(r, pl[r]) : 1 };
  }
  const sharp = level === 'sharp';
  if (t !== null && t !== 10 && pl[t] && pl[t] + rl >= 4) return { type: 'play', rank: t, count: 4 - rl };
  if (sharp && t === null && downs.length) return { type: 'flip', index: pick(downs) };
  const danger = sharp && view.players.some((q, j) => j !== view.seat && cardsLeft(q) <= 6);
  if (danger && pl[10]) return { type: 'play', rank: 10, count: 1 };
  if (sharp && t !== null && pile.length <= 2 && high.length) {
    const uh = me.up.filter(u => u && !legal(u.r)).map(u => u.r);
    return { type: 'pickup', rank: uh.length ? Math.max(...uh) : Math.max(...high) };
  }
  const lg = ranks.filter(r => r !== 10 && legal(r));
  if (lg.length) { const r = Math.max(...lg); return { type: 'play', rank: r, count: cap(r, pl[r]) }; }
  if (pl[10]) return { type: 'play', rank: 10, count: 1 };
  if (sharp && downs.length) return { type: 'flip', index: pick(downs) };
  const upHigh = me.up.filter(u => u && !legal(u.r)).map(u => u.r);
  return { type: 'pickup', rank: sharp && upHigh.length ? Math.max(...upHigh) : Math.max(...high) };
}

// ---- Expert: a light rank-count copy of the round, hidden cards re-dealt at random from what this seat cannot see ----
function lightFrom(view, rng) {
  const n = view.n, H = [], U = [], D = [];
  const seen = new Array(14).fill(0);
  for (const c of view.players[view.seat].hand) seen[c.r]++;
  for (const p of view.players) for (const u of p.up) if (u) seen[u.r]++;
  for (const c of view.pile) seen[c.r]++;
  const gone = view.gone || [];
  const unk = [];
  for (let r = 1; r <= 13; r++) { const k = 20 - seen[r] - (gone[r] || 0); for (let i = 0; i < k; i++) unk.push(r); }
  for (let i = unk.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const x = unk[i]; unk[i] = unk[j]; unk[j] = x; }
  let q = 0;
  view.players.forEach((p, i) => {
    const h = new Array(14).fill(0);
    if (i === view.seat) for (const c of p.hand) h[c.r]++;
    else for (let k = 0; k < p.handCount; k++) h[unk[q++] || 1]++;
    H.push(h); U.push(p.up.map(u => (u ? u.r : 0))); D.push(p.down.map(d => (d ? (unk[q++] || 1) : 0)));
  });
  return { n, H, U, D, pile: view.pile.map(c => c.r) };
}
const Lleft = (L, i) => L.H[i].reduce((a, b) => a + b, 0) + L.U[i].filter(Boolean).length + L.D[i].filter(Boolean).length;
const Lpts = (L, i) => { let s = 0; L.H[i].forEach((c, r) => { s += c * points(r); }); L.U[i].forEach(r => { if (r) s += points(r); }); L.D[i].forEach(r => { if (r) s += points(r); }); return s; };
function Ltop(L) { const t = L.pile.length ? L.pile[L.pile.length - 1] : 0; let rl = 0; for (let i = L.pile.length - 1; i >= 0 && L.pile[i] === t; i--) rl++; return [t, rl]; }
function Lpool(L, p) { const c = L.H[p].slice(); for (const r of L.U[p]) if (r) c[r]++; return c; }
function Ltake(L, p, r, k) { for (let j = 0; j < 4 && k; j++) if (L.U[p][j] === r) { L.U[p][j] = 0; k--; } L.H[p][r] -= k; }
// one action; returns 1 = same player continues, 0 = turn over, 2 = player went out
function Lact(L, p, m, rng) {
  const [t, rl] = Ltop(L), legal = r => r === 10 || !t || r <= t;
  let r, k;
  if (m.a === 'pickup') { Ltake(L, p, m.r, 1); for (const x of L.pile) L.H[p][x]++; L.H[p][m.r]++; L.pile = []; return 1; }
  if (m.a === 'blind') {
    const o = []; L.D[p].forEach((d, j) => { if (d && !L.U[p][j]) o.push(j); });
    const j = o[Math.floor(rng() * o.length)]; r = L.D[p][j]; L.D[p][j] = 0;
    if (!legal(r)) { for (const x of L.pile) L.H[p][x]++; L.H[p][r]++; L.pile = []; return 1; }
    L.pile.push(r); k = 1;
    if (r !== 10) { const pl = Lpool(L, p), ex = Math.min(pl[r], r === t ? 4 - rl - 1 : 3); if (ex > 0) { Ltake(L, p, r, ex); for (let i = 0; i < ex; i++) L.pile.push(r); k += ex; } }
  } else { r = m.r; k = m.k; Ltake(L, p, r, k); for (let i = 0; i < k; i++) L.pile.push(r); }
  const swept = r === 10 || (r === t && rl + k >= 4) || (r !== t && k >= 4);
  if (Lleft(L, p) === 0) return 2;
  if (swept) { L.pile = []; return 1; }
  return 0;
}
function Lpolicy(L, p) { // the "sharp" strategy
  const pl = Lpool(L, p), [t, rl] = Ltop(L), legal = r => r === 10 || !t || r <= t;
  const downs = L.D[p].some((d, j) => d && !L.U[p][j]);
  let any = false, hi = 0, lg = 0, uh = 0;
  for (let r = 1; r <= 13; r++) if (pl[r]) { any = true; if (!legal(r)) hi = Math.max(hi, r); else if (r !== 10) lg = Math.max(lg, r); }
  for (const r of L.U[p]) if (r && !legal(r)) uh = Math.max(uh, r);
  if (!any) return { a: 'blind' };
  if (t && t !== 10 && pl[t] && pl[t] + rl >= 4) return { a: 'play', r: t, k: 4 - rl };
  if (!t && downs) return { a: 'blind' };
  let danger = false; for (let j = 0; j < L.n; j++) if (j !== p && Lleft(L, j) <= 6) danger = true;
  if (danger && pl[10]) return { a: 'play', r: 10, k: 1 };
  if (t && L.pile.length <= 2 && hi) return { a: 'pickup', r: uh || hi };
  if (lg) return { a: 'play', r: lg, k: Math.min(pl[lg], lg === t ? 4 - rl : 4) };
  if (pl[10]) return { a: 'play', r: 10, k: 1 };
  if (downs) return { a: 'blind' };
  return { a: 'pickup', r: uh || hi };
}
function Lfinish(L, p, first, rng) { // play out the round; returns points for each player
  let res = Lact(L, p, first, rng), steps = 0;
  while (steps++ < 4000) {
    if (res === 2) break;
    if (res === 0) p = (p + 1) % L.n;
    res = Lact(L, p, Lpolicy(L, p), rng);
  }
  return L.H.map((_, i) => Lpts(L, i));
}
function expertMove(view, rng, opt) {
  const seat = view.seat, me = view.players[seat], pile = view.pile;
  const pl = poolOf(me), ranks = Object.keys(pl).map(Number), downs = openDowns(me);
  const pick = a => a[Math.floor(rng() * a.length)];
  const out = m => (m.a === 'blind' ? { type: 'flip', index: pick(downs) } : m.a === 'pickup' ? { type: 'pickup', rank: m.r } : { type: 'play', rank: m.r, count: m.k });
  if (!ranks.length) return { type: 'flip', index: pick(downs) };
  const c = [];
  for (const r of ranks) if (r !== 10 && isLegal(pile, r)) { const k = capFor(pile, r, pl[r]); c.push({ a: 'play', r, k }); if (k > 1) c.push({ a: 'play', r, k: 1 }); }
  if (pl[10]) c.push({ a: 'play', r: 10, k: 1 });
  if (downs.length) c.push({ a: 'blind' });
  for (const r of ranks) if (!isLegal(pile, r)) c.push({ a: 'pickup', r });
  if (c.length === 1) return out(c[0]);
  const now = opt.now || clockNow;
  const sum = c.map(() => 0), cnt = c.map(() => 0), end = now() + (opt.budgetMs === undefined ? 200 : opt.budgetMs);
  let it = 0;
  while (it < c.length * 400 && (it < c.length * 12 || now() < end)) {
    const i = it % c.length, L = lightFrom(view, rng), sc = Lfinish(L, seat, c[i], rng);
    let o = 0; for (let j = 0; j < L.n; j++) if (j !== seat) o += sc[j];
    sum[i] += sc[seat] - o / (L.n - 1); cnt[i]++; it++;
  }
  let b = 0; for (let i = 1; i < c.length; i++) if (sum[i] / cnt[i] < sum[b] / cnt[b]) b = i;
  return out(c[b]);
}
