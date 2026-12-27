// Sweep rules engine.
// Pure: no DOM, no timers, no network, no globals. The whole game is one plain
// JSON-serializable object ("state"). Actions are data:
//   {type:'play',   rank, count}   play `count` cards of one rank (face-up cards first, then hand)
//   {type:'flip',   index}         flip the face-down card in slot `index` (blind)
//   {type:'add',    count}         after a flip that could go down: add 0..max matching cards
//   {type:'pickup', rank}          put down a too-high card and take the pile (still your turn)
// applyAction(state, seat, action) validates and applies one action in place.
// viewFor(state, seat) is the only thing a player (or bot) is ever allowed to see.

export const ENGINE_VERSION = 2;
export const DECKS = 5, HAND = 11, DOWN = 4, UP = 4, ROUNDS = 10, MIN_PLAYERS = 3, MAX_PLAYERS = 10;

const RANK_NAMES = { 1: 'A', 11: 'J', 12: 'Q', 13: 'K' };
export const rankName = r => RANK_NAMES[r] || String(r);
export const points = r => (r === 10 ? 20 : r > 10 ? 10 : r);

// ---- seeded random numbers (mulberry32); the generator state lives in state.rng ----
export function hashSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) return seed | 0;
  const s = String(seed);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h | 0;
}
function nextRandom(state) {
  state.rng = (state.rng + 0x6D2B79F5) | 0;
  let t = state.rng;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
// `entropy` (optional): a list of 32-bit numbers to draw from instead of the seeded generator.
// The online host passes fresh crypto.getRandomValues numbers for every deal, so a guest
// cannot work the deck out from the cards they see (a 32-bit seed could be searched).
const randomInt = (state, n, entropy) => (entropy && entropy.length
  ? Math.floor(((entropy.pop() >>> 0) / 4294967296) * n)
  : Math.floor(nextRandom(state) * n));
const cleanEntropy = e => (Array.isArray(e) ? e.filter(x => typeof x === 'number' && Number.isFinite(x)) : null);
export const DEAL_ENTROPY = 261; // numbers needed for one deal (260-card shuffle + who starts)
// A stand-alone generator with the same algorithm, for bots and tests.
export function makeRng(seed) {
  const box = { rng: hashSeed(seed) };
  return () => nextRandom(box);
}

// ---- helpers that work on a full state player AND on a view player ----
export const topRank = pile => (pile.length ? pile[pile.length - 1].r : null);
export function runLength(pile) {
  const t = topRank(pile);
  let k = 0;
  for (let i = pile.length - 1; i >= 0 && pile[i].r === t; i--) k++;
  return k;
}
export const isLegal = (pile, r) => r === 10 || topRank(pile) === null || r <= topRank(pile);
// How many cards of rank r may go down at once when you hold `have` of them.
export const capFor = (pile, r, have) => Math.min(have, r === 10 ? have : r === topRank(pile) ? 4 - runLength(pile) : 4);
// Rank counts of the cards a player can choose to play: hand + face-up. (Needs player.hand.)
export function poolOf(player) {
  const c = {};
  for (const x of player.hand) c[x.r] = (c[x.r] || 0) + 1;
  for (const x of player.up) if (x) c[x.r] = (c[x.r] || 0) + 1;
  return c;
}
// Slots whose face-down card can be flipped (the face-up card above it is gone).
export const openDowns = player => player.down.map((x, i) => (x && !player.up[i] ? i : -1)).filter(i => i >= 0);
export const handSize = player => (player.hand ? player.hand.length : player.handCount);
export const cardsLeft = player => handSize(player) + player.up.filter(Boolean).length + player.down.filter(Boolean).length;
const cardPoints = player => [...player.hand, ...player.up, ...player.down].filter(Boolean).reduce((a, c) => a + points(c.r), 0);

// ---- match and round set-up ----
export function createMatch({ players, rounds = ROUNDS, seed, id = null, entropy = null } = {}) {
  if (!Array.isArray(players) || players.length < MIN_PLAYERS || players.length > MAX_PLAYERS) {
    throw new Error(`Sweep needs ${MIN_PLAYERS} to ${MAX_PLAYERS} players`);
  }
  const state = {
    v: ENGINE_VERSION, id, n: players.length, rounds, round: 0, starter: 0, turn: 0,
    phase: 'play', winner: null,
    players: players.map(p => ({ name: String(p.name), bot: !!p.bot, score: 0, last: null, hand: [], down: [], up: [] })),
    pile: [], gone: new Array(14).fill(0), follow: null, log: [], last: null, seq: 0, history: [],
    rng: hashSeed(seed === undefined || seed === null ? Math.floor(Math.random() * 4294967296) : seed),
  };
  const ent = cleanEntropy(entropy);
  state.starter = randomInt(state, state.n, ent);
  startRound(state, ent);
  return state;
}
function freshDeck(state, entropy) {
  const d = [];
  for (let k = 0; k < DECKS; k++) for (let s = 0; s < 4; s++) for (let r = 1; r <= 13; r++) d.push({ r, s });
  for (let i = d.length - 1; i > 0; i--) { const j = randomInt(state, i + 1, entropy); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
function startRound(state, entropy) {
  state.round++;
  const d = freshDeck(state, entropy); // the undealt rest of the deck is out of the game and never stored
  for (const p of state.players) { p.hand = d.splice(0, HAND); p.down = d.splice(0, DOWN); p.up = d.splice(0, UP); p.last = null; }
  state.pile = []; state.gone = new Array(14).fill(0);
  state.turn = (state.starter + state.round - 1) % state.n;
  state.follow = null; state.phase = 'play'; state.winner = null;
  state.seq++; state.last = { seq: state.seq, t: 'deal' };
  state.log = [{ t: 'round', round: state.round, seat: state.turn }];
}
export function nextRound(state, { entropy = null } = {}) {
  if (state.phase !== 'roundEnd') return { ok: false, error: 'not-round-end' };
  startRound(state, cleanEntropy(entropy));
  return { ok: true };
}

// ---- actions ----
const say = (state, ev) => { state.log.unshift(ev); state.log = state.log.slice(0, 2); };
const isInt = x => Number.isInteger(x);
const fail = error => ({ ok: false, error });

function takeCards(player, r, k) {
  const cards = [];
  for (let i = 0; i < UP && cards.length < k; i++) if (player.up[i] && player.up[i].r === r) { cards.push(player.up[i]); player.up[i] = null; }
  for (let i = player.hand.length - 1; i >= 0 && cards.length < k; i--) if (player.hand[i].r === r) cards.push(player.hand.splice(i, 1)[0]);
  return cards;
}
// state.seq counts applied actions; state.last describes the newest move for animations (its seq says which action it belongs to).
function setLast(state, last) { state.last = { seq: state.seq + 1, ...last }; }

function endRound(state, w) {
  for (const p of state.players) { p.last = cardPoints(p); p.score += p.last; }
  state.history.push({ winner: w, pts: state.players.map(p => p.last) });
  state.winner = w;
  state.phase = state.round >= state.rounds ? 'matchEnd' : 'roundEnd';
  say(state, { t: 'out', seat: w });
}
// Called after cards of rank r went on the pile: k cards this turn, on a pile whose top was `prev` with a run of `run`.
function afterPlay(state, seat, r, k, prev, run) {
  const swept = r === 10 || (r === prev && run + k >= 4) || (r !== prev && k >= 4);
  const out = cardsLeft(state.players[seat]) === 0;
  setLast(state, swept ? { t: 'sweep', seat, cards: state.pile.slice(-4).map(c => ({ r: c.r, s: c.s })), out } : { t: 'play', seat });
  if (swept) for (const c of state.pile) state.gone[c.r]++;
  if (out) { if (swept) state.pile = []; endRound(state, seat); return; }
  if (swept) { state.pile = []; say(state, { t: 'sweep', seat, ten: r === 10 }); }
  else state.turn = (state.turn + 1) % state.n;
}
function takePile(state, seat, extra) {
  const p = state.players[seat];
  const cards = [...state.pile.slice(-2), extra].map(c => ({ r: c.r, s: c.s }));
  p.hand.push(...state.pile, extra);
  state.pile = [];
  setLast(state, { t: 'pickup', seat, cards });
}

export function applyAction(state, seat, action) {
  const result = perform(state, seat, action);
  if (result.ok) state.seq++;
  return result;
}
function perform(state, seat, action) {
  if (!state || state.phase !== 'play') return fail('not-playing');
  if (!isInt(seat) || seat < 0 || seat >= state.n) return fail('bad-seat');
  if (seat !== state.turn) return fail('not-your-turn');
  if (!action || typeof action !== 'object') return fail('bad-action');
  const p = state.players[seat], pile = state.pile;

  if (state.follow) {
    if (action.type !== 'add') return fail('must-add-or-pass');
    const f = state.follow, max = capFor(pile, f.r, poolOf(p)[f.r] || 0);
    if (!isInt(action.count) || action.count < 0 || action.count > max) return fail('bad-count');
    state.follow = null;
    if (action.count) { pile.push(...takeCards(p, f.r, action.count)); say(state, { t: 'flipAdd', seat, r: f.r, k: action.count }); }
    afterPlay(state, seat, f.r, 1 + action.count, f.prev, f.run);
    return { ok: true };
  }

  if (action.type === 'play') {
    const r = action.rank, k = action.count;
    if (!isInt(r) || r < 1 || r > 13) return fail('bad-rank');
    const have = poolOf(p)[r] || 0;
    if (!have) return fail('no-such-card');
    if (!isLegal(pile, r)) return fail('too-high');
    if (!isInt(k) || k < 1 || k > capFor(pile, r, have)) return fail('bad-count');
    const prev = topRank(pile), run = runLength(pile);
    pile.push(...takeCards(p, r, k));
    say(state, { t: 'play', seat, r, k });
    afterPlay(state, seat, r, k, prev, run);
    return { ok: true };
  }

  if (action.type === 'flip') {
    const i = action.index;
    if (!isInt(i) || i < 0 || i >= DOWN || !p.down[i]) return fail('no-such-card');
    if (p.up[i]) return fail('covered');
    const c = p.down[i], prev = topRank(pile), run = runLength(pile);
    p.down[i] = null;
    if (isLegal(pile, c.r)) {
      pile.push(c);
      say(state, { t: 'flip', seat, r: c.r });
      const more = c.r === 10 ? 0 : capFor(pile, c.r, poolOf(p)[c.r] || 0);
      if (!more) afterPlay(state, seat, c.r, 1, prev, run);
      else state.follow = { seat, r: c.r, prev, run };
    } else {
      const n = pile.length;
      takePile(state, seat, c);
      say(state, { t: 'flipHigh', seat, r: c.r, n: n + 1 });
    }
    return { ok: true };
  }

  if (action.type === 'pickup') {
    const r = action.rank;
    if (!isInt(r) || r < 1 || r > 13) return fail('bad-rank');
    if (!(poolOf(p)[r] > 0)) return fail('no-such-card');
    if (isLegal(pile, r)) return fail('not-too-high');
    let c = null, faceUp = false;
    for (let i = 0; i < UP && !c; i++) if (p.up[i] && p.up[i].r === r) { c = p.up[i]; p.up[i] = null; faceUp = true; }
    if (!c) c = p.hand.splice(p.hand.findIndex(x => x.r === r), 1)[0];
    const n = pile.length;
    takePile(state, seat, c);
    say(state, { t: 'pickup', seat, r, n: n + 1, faceUp });
    return { ok: true };
  }

  return fail('bad-action');
}

// Pure version: never touches the state you pass in.
export function reduce(state, seat, action) {
  const next = JSON.parse(JSON.stringify(state));
  const result = applyAction(next, seat, action);
  return { state: result.ok ? next : state, ...result };
}

// ---- what one player may see ----
// Built by copying an explicit list of public fields. Never includes: other
// hands, any face-down card (not even your own while the round is on: they are blind;
// after the round your own leftover face-down cards are shown as downShown), the deck, the RNG.
const copyCard = c => (c ? { r: c.r, s: c.s } : null);
export function viewFor(state, seat) {
  return {
    v: state.v, id: state.id, seat, n: state.n, rounds: state.rounds, round: state.round,
    turn: state.turn, phase: state.phase, winner: state.winner, seq: state.seq,
    pile: state.pile.map(copyCard),
    gone: state.gone.slice(),
    follow: state.follow ? { seat: state.follow.seat, r: state.follow.r } : null,
    log: state.log.map(e => ({ ...e })),
    last: state.last ? { ...state.last, cards: state.last.cards ? state.last.cards.map(copyCard) : undefined } : null,
    history: state.history.map(h => ({ winner: h.winner, pts: h.pts ? h.pts.slice() : null })),
    players: state.players.map((p, i) => {
      const pub = {
        name: p.name, bot: p.bot, score: p.score, last: p.last,
        handCount: p.hand.length, up: p.up.map(copyCard), down: p.down.map(Boolean),
      };
      if (i === seat) {
        pub.hand = p.hand.map(copyCard);
        // Once the round is over your face-down cards are counted, so you get to see what they were.
        if (state.phase !== 'play') pub.downShown = p.down.map(copyCard);
      }
      return pub;
    }),
  };
}

// How many matching cards the player in this view may add after their flip.
export function followMax(view) {
  if (!view.follow || view.follow.seat !== view.seat) return 0;
  return capFor(view.pile, view.follow.r, poolOf(view.players[view.seat])[view.follow.r] || 0);
}

// Every action the player in this view could take right now (used by tests and as a bot safety net).
export function legalActions(view) {
  if (view.phase !== 'play' || view.turn !== view.seat) return [];
  const me = view.players[view.seat], out = [];
  if (view.follow) { for (let k = 0, m = followMax(view); k <= m; k++) out.push({ type: 'add', count: k }); return out; }
  const pool = poolOf(me);
  for (const key of Object.keys(pool)) {
    const r = Number(key);
    if (isLegal(view.pile, r)) for (let k = 1, m = capFor(view.pile, r, pool[r]); k <= m; k++) out.push({ type: 'play', rank: r, count: k });
    else out.push({ type: 'pickup', rank: r });
  }
  for (const i of openDowns(me)) out.push({ type: 'flip', index: i });
  return out;
}
