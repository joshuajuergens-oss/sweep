// Drawing. Everything here renders from a player VIEW (never the full game
// state) into the page, so the same screen works for single-player, the
// online host and online guests. No game rules are decided here.
import { rankName, points, topRank, runLength, isLegal, capFor, poolOf, openDowns, cardsLeft } from './engine.js';

export const $ = id => document.getElementById(id);
export const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const SUITS = ['♠', '♥', '♦', '♣'];
const isRed = s => s === 1 || s === 2;
export const manyText = (k, r) => (k > 1 ? `${k} × ${rankName(r)}` : `a ${rankName(r)}`);
export const whoName = (view, i) => (i === view.seat ? 'You' : view.players[i].name);

// One line of the move log, worded for the person looking at this view.
export function eventText(view, ev) {
  if (ev.t === 'text') return ev.text;
  const me = ev.seat === view.seat, who = whoName(view, ev.seat), rn = rankName(ev.r);
  const still = me ? 'Still your' : 'Still their';
  switch (ev.t) {
    case 'round': return `Round ${ev.round}: ${who} start${me ? '' : 's'}.`;
    case 'play': return `${who} played ${manyText(ev.k, ev.r)}.`;
    case 'flip': return `${who} flipped a face-down ${rn}.`;
    case 'flipHigh': return `${who} flipped a ${rn}: too high, picked up ${ev.n}. ${still} turn.`;
    case 'flipAdd': return `${who} flipped a ${rn} and added ${manyText(ev.k, ev.r)} from ${me ? 'your' : 'their'} cards.`;
    case 'pickup': return `${who} put down ${ev.faceUp ? 'face-up ' : ''}${rn} and picked up ${ev.n}. ${still} turn.`;
    case 'sweep': return `${ev.ten ? '10' : 'Four of a kind'}: sweep! ${who} go${me ? '' : 'es'} again.`;
    case 'out': return `${who} went out!`;
    default: return '';
  }
}

export function cardHTML(c, cls = '', attrs = '', badge = '') {
  if (!c) return '';
  const ten = c.r === 10 ? ' ten' : '';
  return `<div class="card${isRed(c.s) ? ' red' : ''}${ten} ${cls}" ${attrs}><span class="r">${rankName(c.r)}</span><span class="s">${SUITS[c.s]}</span>${badge}</div>`;
}

// Seats of the other players, starting with the one after you (so play goes left to right).
export const otherSeats = view => Array.from({ length: view.n - 1 }, (_, j) => (view.seat + 1 + j) % view.n);

// ---- animations ----
function srcRect(view, seat) {
  const el = seat === view.seat ? $('hand') : $('opp').children[otherSeats(view).indexOf(seat)];
  return (el || $('mine')).getBoundingClientRect();
}
function ghost(c, cx, cy) {
  const d = document.createElement('div');
  d.className = 'gh'; d.innerHTML = cardHTML(c); document.body.appendChild(d);
  const r = d.firstChild.getBoundingClientRect();
  d.style.left = (cx - r.width / 2) + 'px'; d.style.top = (cy - r.height / 2) + 'px';
  return d;
}
export function runFx(view, f) {
  const pile = $('pile'), top = pile.querySelector('.card.top'), pr = (top || pile.querySelector('.emptyp') || pile).getBoundingClientRect();
  const s = srcRect(view, f.seat), sx = s.left + s.width / 2, sy = s.top + s.height / 2, px = pr.left + pr.width / 2, py = pr.top + pr.height / 2;
  const ease = 'cubic-bezier(.2,.8,.2,1)';
  if (f.t === 'play' && top) top.animate([{ transform: `translate(${sx - px}px,${sy - py}px) scale(.5) rotate(-25deg)`, opacity: 0.3 }, { transform: 'none', opacity: 1 }], { duration: 380, easing: ease });
  if (f.t === 'sweep') {
    const n = f.cards.length;
    f.cards.forEach((c, i) => {
      const g = ghost(c, px, py), o = i - (n - 1) / 2;
      g.animate([{ transform: i === n - 1 ? `translate(${sx - px}px,${sy - py}px) scale(.5)` : 'none', opacity: 1, offset: 0 }, { transform: 'none', opacity: 1, offset: 0.35 }, { transform: `translate(${o * 70}px,-180px) rotate(${o * 45}deg) scale(.6)`, opacity: 0 }], { duration: 750, easing: 'ease-out' }).onfinish = () => g.remove();
    });
  }
  if (f.t === 'pickup') {
    f.cards.forEach((c, i) => {
      const g = ghost(c, px, py);
      g.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${sx - px}px,${sy - py}px) scale(.35) rotate(${(i - 1) * 20}deg)`, opacity: 0.2 }], { duration: 500, delay: i * 60, easing: ease, fill: 'backwards' }).onfinish = () => g.remove();
    });
  }
}
export function toast() { const e = $('toast'); e.classList.add('show'); setTimeout(() => e.classList.remove('show'), 700); }

// ---- the table ----
// The row of other players scrolls sideways on a phone: keep the one whose turn it is in sight.
function followTurn(view, playing) {
  const opp = $('opp');
  if (!opp || !playing || view.turn === view.seat || opp.scrollWidth <= opp.clientWidth + 1) return;
  const el = opp.querySelector('.seat.on');
  if (!el) return;
  const o = opp.getBoundingClientRect(), r = el.getBoundingClientRect();
  if (r.left >= o.left && r.right <= o.right) return; // already fully in view
  const left = opp.scrollLeft + (r.left - o.left) - (o.width - r.width) / 2;
  const smooth = !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (opp.scrollTo) opp.scrollTo({ left: Math.max(0, left), behavior: smooth ? 'smooth' : 'auto' }); else opp.scrollLeft = Math.max(0, left);
}

// view: what this player sees. ui: {sel, hint (a bot action or null), busy (an action is on its way to the host),
//   roundLabel, seatTags: {[seat]: {text, off}}, notice: html or '' (shown under the rule line),
//   solo: the notice replaces the rule line even on your own turn,
//   locked: a bot is playing this seat for now, so the buttons are off}
export function renderTable(view, ui) {
  const me = view.players[view.seat], pile = view.pile, t = topRank(pile), rl = runLength(pile);
  const playing = view.phase === 'play', myTurn = playing && view.turn === view.seat, canAct = myTurn && !ui.busy && !ui.locked;
  const follow = view.follow && view.follow.seat === view.seat ? view.follow : null;
  const legal = r => isLegal(pile, r), sel = ui.sel, h = canAct ? ui.hint : null;
  const tags = ui.seatTags || {};

  $('rd').textContent = ui.roundLabel || `Round ${view.round} of ${view.rounds}`;
  $('opp').innerHTML = otherSeats(view).map(i => {
    const p = view.players[i], tag = tags[i], left = cardsLeft(p);
    return `<div class="seat${view.turn === i && playing ? ' on' : ''}${tag && tag.off ? ' off' : ''}" data-seat="${i}"><div class="nm"><span class="who"><span class="nmt">${esc(p.name)}</span>${tag ? `<i class="tg${tag.off ? ' off' : ''}">${esc(tag.text)}</i>` : ''}</span><span class="sc">${p.score}</span></div>
    <div class="ct">${p.handCount} in hand · ${left} left</div>
    <div class="ups">${p.up.map((u, k) => (u ? `<div class="mini${isRed(u.s) ? ' red' : ''}">${rankName(u.r)}</div>` : p.down[k] ? '<div class="mini back"></div>' : '<div class="mini gone"></div>')).join('')}<span class="lft">${left} left</span></div></div>`;
  }).join('');
  followTurn(view, playing);

  const under = pile.slice(-5, -1), tc = pile[pile.length - 1];
  $('pile').innerHTML = tc
    ? `<div class="under">${under.map(c => cardHTML(c, 'small')).join('')}</div>${cardHTML(tc, 'top')}<div class="pc">Top card${rl > 1 ? ` · ${rl} in a row` : ''}<br>${pile.length} in pile<br><button class="seeall" id="seeall">See all ${pile.length}</button></div>`
    : '<div class="emptyp">Empty</div>';

  let rule = t === null ? 'Empty pile: <b>anything goes</b>' : `Play <b>${rankName(t)} or lower</b>, or a <b>10</b>`;
  if (t !== null && t !== 10 && rl >= 2) rule += `<span class="sw"> · ${4 - rl} more ${rankName(t)} sweeps</span>`;
  if (playing) rule = (myTurn ? '<b>Your turn.</b> ' : `${esc(whoName(view, view.turn))}'s turn. `) + rule;
  if (follow) rule = `<b>You flipped a ${rankName(follow.r)}.</b> Add your matching ${rankName(follow.r)}s, or tap Done.`;
  if (h && h.type === 'pickup') rule += ` · Hint: <b>pick up with your ${rankName(h.rank)}</b>`;
  $('rule').innerHTML = rule;
  $('netbar').innerHTML = ui.notice || '';
  $('netbar').classList.toggle('show', !!ui.notice);
  $('table').classList.toggle('note', !!ui.notice); // phones: the pile gets smaller to make room for the notice
  $('table').classList.toggle('solo', !!ui.notice && (!myTurn || !!ui.solo)); // the notice takes the rule line's place
  $('log').innerHTML = view.log.map(l => `<div>${esc(eventText(view, l))}</div>`).join('');
  $('mysc').textContent = `${me.score} pts`;
  $('myct').textContent = `${cardsLeft(me)} cards left`;
  $('mine').classList.toggle('on', myTurn);

  const downs = openDowns(me);
  const hintRank = h && h.type !== 'flip' ? h.rank : null;
  $('stacks').innerHTML = me.up.map((u, i) => {
    const d = me.down[i];
    if (!u && !d) return '<div class="slot empty"></div>';
    const canFlip = myTurn && !ui.locked && !u && d;
    const back = d ? `<div class="card back${canFlip ? ' glow' : ''}${h && h.type === 'flip' && canFlip ? ' hint' : ''}" data-down="${i}" role="button" aria-label="Flip face-down card"></div>` : '';
    const upc = u ? cardHTML(u, `up${sel && sel.r === u.r ? ' sel' : ''}${hintRank === u.r ? ' hint' : ''}`, `data-r="${u.r}" role="button"`) : '';
    return `<div class="slot">${back}${upc}</div>`;
  }).join('');

  const g = {};
  for (const c of me.hand) (g[c.r] = g[c.r] || []).push(c);
  const ranks = Object.keys(g).map(Number).sort((a, b) => b - a);
  $('hand').innerHTML = ranks.length
    ? ranks.map(r => cardHTML(g[r][0], `${sel && sel.r === r ? 'sel' : ''}${myTurn && !legal(r) ? ' high' : ''}${hintRank === r ? ' hint' : ''}`, `data-r="${r}" role="button"`, g[r].length > 1 ? `<span class="cn">×${g[r].length}</span>` : '')).join('')
    : `<div style="color:var(--dim);font-size:14px;padding:8px">${downs.length ? 'Hand empty: flip a face-down card.' : 'No cards in hand.'}</div>`;

  const pl = poolOf(me), tot = sel ? capFor(pile, sel.r, pl[sel.r] || 0) : 0;
  const play = $('play');
  play.disabled = !canAct || !sel;
  play.classList.toggle('pk', !!(sel && sel.pick));
  play.textContent = !myTurn ? 'Waiting…' : ui.locked ? 'A bot is playing' : ui.busy ? 'Sending…' : sel ? (sel.pick ? `Put ${rankName(sel.r)} down, pick up ${pile.length + 1}` : `Play ${manyText(sel.k, sel.r)}`) : 'Tap a card';
  $('minus').style.display = $('plus').style.display = sel && !sel.pick && tot > 1 ? '' : 'none';
  $('minus').disabled = !sel || sel.k <= 1;
  $('plus').disabled = !sel || sel.k >= tot;
  $('hint').disabled = !canAct;
  $('hint').textContent = follow ? 'Done' : 'Hint';
  if (follow && sel && canAct) play.textContent = `Also play ${manyText(sel.k, follow.r)}`;
}

// ---- table designs ----
export const THEMES = [['classic', 'Classic'], ['space', 'Space'], ['west', 'Wild West'], ['golf', 'Golf']];
const THEME_COLOR = { classic: '#083a26', space: '#0a0d24', west: '#5e3a1e', golf: '#368c41' };
export function applyTheme(theme) {
  const t = THEME_COLOR[theme] ? theme : 'classic', root = document.documentElement;
  for (const [k] of THEMES) root.classList.toggle('th-' + k, k === t && k !== 'classic');
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', THEME_COLOR[t]);
}
export const themeSegHTML = cur => `<label>Table design</label>${segHTML('theme', THEMES, THEME_COLOR[cur] ? cur : 'classic', 'wrap')}`;

// ---- pieces of the pop-up screens ----
export const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
// Your place by total score (ties share a place) and whether someone else has the same total.
export function placeOf(view, seat = view.seat) {
  const me = view.players[seat].score;
  return { place: 1 + view.players.filter(p => p.score < me).length, tied: view.players.some((p, i) => i !== seat && p.score === me) };
}
// The cards you were left holding when the round ended, face-down ones included, with their points.
export function leftHTML(view) {
  const me = view.players[view.seat];
  const shown = me.downShown || [];
  const cards = [
    ...me.hand.map(c => ({ c, how: '' })),
    ...me.up.filter(Boolean).map(c => ({ c, how: 'face-up' })),
    ...shown.filter(Boolean).map(c => ({ c, how: 'face-down' })),
  ].sort((a, b) => points(b.c.r) - points(a.c.r) || b.c.r - a.c.r);
  const total = cards.reduce((a, x) => a + points(x.c.r), 0);
  if (!cards.length) return '<div class="leftbox"><b>You went out: 0 points this hand.</b></div>';
  return `<div class="leftbox"><div class="lefthd"><b>Your cards left</b><span class="lefttot">${total} point${total === 1 ? '' : 's'}</span></div>
  <div class="leftcards">${cards.map(x => `<div class="lc${x.how === 'face-down' ? ' wasdown' : ''}">${cardHTML(x.c, 'small')}<span class="lp">${points(x.c.r)}</span>${x.how === 'face-down' ? '<span class="lh">was down</span>' : ''}</div>`).join('')}</div></div>`;
}
export function scoreTableHTML(view, showLast) {
  const rows = view.players.map((p, i) => ({ p, i })).sort((a, b) => a.p.score - b.p.score);
  return `<table><tr><th>Player</th>${showLast ? '<th class="n">This round</th>' : ''}<th class="n">Total</th></tr>${rows.map(({ p, i }) => `<tr class="${i === view.seat ? 'me' : ''}"><td>${esc(whoName(view, i))}</td>${showLast ? `<td class="n">${p.last ?? ''}</td>` : ''}<td class="n">${p.score}</td></tr>`).join('')}</table>`;
}
export const RULES_HTML = `<details><summary>How to play</summary><ul>
<li>5 decks. Everyone gets 11 cards, 4 face-down and 4 face-up on top of them.</li>
<li>Play one or more cards of one rank that are the <b>same or lower</b> than the top card (aces low). Empty pile: anything.</li>
<li>A <b>10</b> goes on anything and sweeps the pile. <b>Four of a kind</b> in a row on top also sweeps, counting what's already there: on one 4 you play three 4s, never more. At most four of a rank go down at once. A sweep gives you another turn.</li>
<li>Face-up cards can be played any time. A face-down card can be flipped once the card above it is gone; if it's too high you pick up the pile and it. If it can go down and you hold the same card, you can play those with it.</li>
<li>To pick up, you put down a card that's too high and take the whole pile with it. Use a face-up card for this and the card below it opens up. You can't pick up without a too-high card. After picking up it's still your turn, on an empty pile.</li>
<li>First out ends the round. Everyone else scores the cards they still have: 10 = 20, J/Q/K = 10, others their number. 10 rounds, lowest total wins.</li>
</ul><p style="margin:8px 0 0">Tips from the simulations: flip a face-down card when the pile is empty, and add your matching cards to it; if the pile is only 1 or 2 cards, pick it up with a face-up card that's too high and lead again; otherwise play your highest legal card, all copies; flip a face-down card before picking up a big pile; save 10s until someone is down to about 6 cards.</p></details>`;
export function segHTML(name, vals, cur, cls = '') {
  return `<div class="seg ${cls}" data-seg="${name}">${vals.map(([v, l]) => `<button data-v="${v}" class="${String(v) === String(cur) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
}
export function pileHTML(view) {
  const cs = view.pile.slice().reverse();
  return `<h2>The pile</h2><p>${cs.length} card${cs.length === 1 ? '' : 's'}, top card first.</p>
  <div class="pilegrid">${cs.map((c, i) => cardHTML(c, i === 0 ? 'ptop' : '')).join('')}</div>
  <button class="big" id="closepile">Back to game</button>`;
}
export function historyHTML(rows, note) {
  const wins = rows.filter(r => r.won).length;
  const game = r => (r.online ? `Online, ${esc(r.players)} players` : `${esc(r.bots)} ${esc(r.level)}`);
  return `<h2>Past matches</h2><p>${rows.length ? `${wins} won of ${rows.length}. ` : ''}${note}</p>` +
    (rows.length ? `<table><tr><th>When</th><th>Who</th><th>Game</th><th class="n">Score</th><th class="n">Place</th></tr>${rows.map(r => `<tr class="${r.won ? 'me' : ''}"><td>${esc(String(r.date || '').split(',')[0])}</td><td>${esc(r.player)}</td><td>${game(r)}</td><td class="n">${esc(r.myScore)}</td><td class="n">${r.won ? 'Won' : esc(r.place)}</td></tr>`).join('')}</table>` : '<p>No finished matches yet.</p>') +
    '<button class="big" id="histback">Back</button>';
}
export const showBox = html => { $('box').innerHTML = html; $('ov').classList.add('show'); };
export const hideBox = () => $('ov').classList.remove('show');
