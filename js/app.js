// The app: ties engine, bots, storage, screen and (optionally) online play
// together. It talks to every kind of game through one small "session" shape:
//   { kind, view(), act(action), nextRound(), info(), canDeal, pause(), resume(), stop() }
// so single-player, hosting and joining all use the same screen code.
// `online` is injected (see main.js); without it this is the single-player game.
import { createMatch, topRank, isLegal, capFor, poolOf, cardsLeft, followMax } from './engine.js';
import { chooseAction, pickBotNames } from './bots.js';
import { Table } from './table.js';
import { $, esc, renderTable, runFx, toast, whoName, scoreTableHTML, leftHTML, placeOf, ordinal, RULES_HTML, segHTML, pileHTML, historyHTML, showBox, hideBox, applyTheme, themeSegHTML } from './ui.js';

export function startApp({ storage, online = null }) {
  const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const opts = { n: 4, level: 'expert', speed: 'normal', big: false, anim: !reduceMotion, name: '', mode: 'bots', theme: 'classic' };
  const ui = { sel: null, hintOn: false, hint: null, busy: false, seenSeq: null, seenId: null, overlay: null, autoKey: null, joinCode: '', botDelay: null, histFrom: 'setup' };
  let session = null, busyTimer = null;
  const newId = () => 'm' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);

  const applyBig = () => {
    document.documentElement.classList.toggle('lg', !!opts.big);
    const b = $('bigbtn');
    if (b) { b.classList.toggle('on', !!opts.big); b.setAttribute('aria-pressed', String(!!opts.big)); }
  };
  const saveOpts = () => storage.saveOpts(opts);

  // ---- sessions ----
  function localSession(game) {
    const table = new Table({
      state: game.state, level: game.level, speed: game.speed, delayMs: ui.botDelay,
      onChange: () => { storage.saveGame({ state: table.state, level: table.level, speed: table.speed }); sessionUpdate(); },
    });
    return {
      kind: 'local', table, canDeal: true,
      view: () => table.view(0), act: a => table.act(0, a), nextRound: () => table.nextRound(),
      info: () => null, pause: () => table.pause(), resume: () => table.resume(), stop: () => table.stop(),
    };
  }
  function setSession(s) {
    if (session) session.stop();
    session = s;
    Object.assign(ui, { sel: null, hintOn: false, hint: null, busy: false, seenSeq: null, seenId: null, overlay: null, autoKey: null });
    hideBox();
  }
  function newLocalMatch() {
    const names = pickBotNames(opts.n - 1);
    const state = createMatch({ players: [{ name: 'You', bot: false }, ...names.map(name => ({ name, bot: true }))], id: newId() });
    setSession(localSession({ state, level: opts.level, speed: opts.speed }));
    storage.saveGame({ state, level: opts.level, speed: opts.speed });
    refresh();
    session.table.schedule();
  }
  function resumeLocal(game) {
    if (!game.state.id) game.state.id = game.savedId || newId();
    setSession(localSession(game));
    refresh();
    session.table.schedule();
  }
  function setRoomInUrl(code) {
    try {
      const u = new URL(location.href);
      if (code) u.searchParams.set('room', code); else u.searchParams.delete('room');
      history.replaceState(null, '', u);
    } catch (e) { /* file:// or sandboxed: the link just is not updated */ }
  }
  function hostRoom(saved) {
    setSession(online.host({ name: opts.name, n: opts.n, level: opts.level, speed: opts.speed, saved, botDelayMs: ui.botDelay, onUpdate: sessionUpdate }));
    refresh();
  }
  function joinRoom(code, name, token) {
    setSession(online.join({ code, name: (name || '').trim() || 'Player', token, onUpdate: sessionUpdate }));
    setRoomInUrl(code);
    refresh();
  }
  function leaveOnline() {
    if (session && session.leave) session.leave();
    session = null;
    setRoomInUrl(null);
    Object.assign(ui, { overlay: null, autoKey: null, sel: null });
    showSetup();
  }

  // ---- finished matches ----
  const savedIds = new Set();
  function saveMatch(view, info) {
    const id = (view.id || 'm0') + (info ? '-s' + view.seat : '');
    if (savedIds.has(id)) return;
    savedIds.add(id);
    if (storage.hasMatch(id)) return;
    const seat = view.seat, sc = view.players.map(p => p.score), me = sc[seat], rest = sc.filter((_, i) => i !== seat);
    const hist = session.table ? session.table.state.history : view.history;
    const d = new Date();
    const rec = {
      id, at: d.getTime(), date: d.toLocaleString(), player: (opts.name || '').trim() || 'Unnamed',
      bots: view.players.filter(p => p.bot).length, level: info ? info.room.level : session.table.level, rounds: view.rounds,
      myScore: me, place: 1 + sc.filter(x => x < me).length, won: me === Math.min(...sc),
      botBest: Math.min(...rest), botAvg: Math.round(rest.reduce((a, b) => a + b, 0) / rest.length),
      scores: view.players.map((p, i) => ({ name: i === seat ? 'You' : p.name, score: p.score })),
      myRoundPts: hist.map(h => (h.pts ? h.pts[seat] : h.mine)), roundWinners: hist.map(h => whoName(view, h.winner)),
    };
    if (info) Object.assign(rec, { online: true, players: view.n, room: info.code });
    storage.addMatch(rec);
  }

  // ---- drawing ----
  function sessionUpdate() { ui.busy = false; clearTimeout(busyTimer); refresh(); }
  function seatExtras(view, info) {
    const out = { roundLabel: '', seatTags: {}, notice: '', solo: false, locked: false };
    if (!info || !info.room) return out;
    const seats = info.room.seats;
    out.roundLabel = `Round ${view.round}/${view.rounds} · ${info.code}`;
    seats.forEach((s, i) => {
      if (s.kind !== 'guest') return;
      if (s.auto) out.seatTags[i] = { text: 'bot', off: false };
      else if (!s.connected) out.seatTags[i] = { text: 'away', off: true };
    });
    const t = seats[view.turn], mine = seats[view.seat];
    out.locked = !!(mine && mine.auto); // the host gave my seat to a bot: my buttons are off until I get it back
    // Notices are kept to one short line (long names are shortened with …) so they always fit under the pile on a phone.
    if (info.isHost && info.status !== 'online') out.notice = '<span class="warn" title="Others can\'t join or reconnect until the game service is back.">No connection: others can\'t rejoin. Retrying…</span>';
    else if (mine && mine.auto) { out.notice = '<span>A bot is playing for you. Ask the host for your seat back.</span>'; out.solo = true; }
    else if (view.phase === 'play' && t && t.kind === 'guest' && !t.connected && !t.auto) {
      out.notice = `<span class="wt"><span>Waiting for</span><b>${esc(t.name)}</b><span>to reconnect…</span></span>` + (info.isHost ? `<button data-auto="1" data-seat="${view.turn}">Let a bot play for ${esc(t.name)}</button>` : '');
      out.solo = true;
    } else if (session.rejected && session.rejected()) out.notice = '<span>That move was not allowed. Try again.</span>';
    return out;
  }
  function refresh() {
    const view = session ? session.view() : null, info = session ? session.info() : null;
    if (view) {
      if (view.phase === 'matchEnd') saveMatch(view, info);
      const myTurn = view.phase === 'play' && view.turn === view.seat;
      const follow = view.follow && view.follow.seat === view.seat ? view.follow : null;
      if (!myTurn) { ui.sel = null; ui.hintOn = false; }
      if (follow && !(ui.sel && ui.sel.follow)) ui.sel = { r: follow.r, k: followMax(view), follow: true };
      if (!follow && ui.sel && ui.sel.follow) ui.sel = null;
      if (!(myTurn && ui.hintOn && !ui.busy)) ui.hint = null;
      else if (!ui.hint) ui.hint = chooseAction(view, 'expert');
      renderTable(view, { sel: ui.sel, hint: ui.hint, busy: ui.busy, ...seatExtras(view, info) });
      const f = view.last;
      if (ui.seenSeq !== null && ui.seenId === view.id && view.seq > ui.seenSeq && f && f.seq === view.seq && f.t !== 'deal') {
        if (opts.anim) { try { runFx(view, f); } catch (e) { /* animation is optional */ } }
        if (f.t === 'sweep' && !f.out) toast();
      }
      ui.seenSeq = view.seq; ui.seenId = view.id;
    }
    autoOverlay(view, info);
  }

  // ---- pop-up screens ----
  // Screens the game state asks for by itself (lobby, round end, connection trouble). Menus the player opens are "manual".
  function autoKeyFor(view, info) {
    if (!session) return null;
    if (info) {
      const k = online.screenKey(info);
      if (k) return k;
    }
    if (view && view.phase === 'roundEnd') return 'roundEnd:' + view.round;
    if (view && view.phase === 'matchEnd') return 'matchEnd:' + view.id;
    return null;
  }
  function autoOverlay(view, info) {
    const key = autoKeyFor(view, info);
    if (key !== ui.autoKey) {
      ui.autoKey = key;
      if (key) { showAuto(key, view, info); ui.overlay = 'auto'; }
      else if (ui.overlay === 'auto') { hideBox(); ui.overlay = null; }
    } else if (key === 'lobby' && ui.overlay === 'auto') liveUpdate(online.liveHTML('lobby', info, view));
    if (ui.overlay === 'room' && info && info.room) liveUpdate(online.liveHTML('room', info, view));
  }
  // The lobby and the online Menu stay open while the game goes on underneath. Redraw only their
  // "live" part, and only when it really changed: a full redraw on every bot move would reset the
  // armed leave button, close "How to play" and could swallow a tap.
  function liveUpdate(html) {
    const el = $('live');
    if (!el || ui.live === html) return;
    ui.live = html; el.innerHTML = html;
  }
  function showAuto(key, view, info) {
    const kind = key.split(':')[0];
    if (kind === 'roundEnd') {
      showBox(`<h2>${view.winner === view.seat ? 'You went out!' : esc(whoName(view, view.winner)) + ' went out'}</h2><p>Round ${view.round} of ${view.rounds} done.</p>${leftHTML(view)}${scoreTableHTML(view, true)}` +
        (session.canDeal ? '<button class="big" id="nextr">Next round</button>' : '<p>Waiting for the host to start the next round…</p>'));
    } else if (kind === 'matchEnd') {
      const best = Math.min(...view.players.map(p => p.score)), won = view.players[view.seat].score === best;
      const first = view.players.findIndex(p => p.score === best);
      const { place, tied } = placeOf(view);
      const head = place === 1 ? (tied ? 'You tied for 1st!' : 'You finished 1st!') : `You finished ${tied ? 'tied for ' : ''}${ordinal(place)}`;
      showBox(`<h2>${head}</h2><p class="placesub">${won ? 'You win the match' : esc(whoName(view, first)) + ' wins'} · out of ${view.n} players, after ${view.rounds} rounds.</p>` +
        `${leftHTML(view)}${scoreTableHTML(view, true)}` +
        (!info ? '<p class="ask">Play again?</p><button class="big" id="again">Yes, play again</button><button class="ghost" id="opts">Change settings</button>'
          : info.isHost ? '<p class="ask">Play again?</p><button class="big" id="again">Yes, play again</button><button class="ghost" id="leave">Close game</button>'
            : '<p>Waiting for the host to start a new match…</p><button class="ghost" id="leave">Leave game</button>'));
    } else {
      showBox(online.screenHTML(key, info));
      ui.live = kind === 'lobby' ? online.liveHTML('lobby', info, view) : null;
    }
  }
  function openManual(kind, html) {
    if (session) session.pause();
    ui.overlay = kind;
    showBox(html);
  }
  function closeManual() {
    hideBox();
    ui.overlay = null; ui.autoKey = null;
    if (session) session.resume();
    refresh();
  }
  function showSetup() {
    const mode = online ? opts.mode : 'bots';
    const canResume = session ? true : !!storage.loadGame();
    const intro = mode === 'host' ? 'Play with friends, each on their own phone or tablet. Seats nobody takes are played by bots.'
      : mode === 'join' ? 'Type the 4-letter code the host gave you.'
        : 'You against the bots. Ten rounds, lowest score wins.';
    const sizes = [[3, '3'], [4, '4'], [5, '5'], [6, '6'], [8, '8'], [10, '10']];
    const skill = `<label>Bot skill</label>${segHTML('level', [['easy', 'Easy'], ['normal', 'Normal'], ['sharp', 'Sharp'], ['expert', 'Expert']], opts.level)}
  <label>Bot speed</label>${segHTML('speed', [['slow', 'Slow'], ['normal', 'Normal'], ['fast', 'Fast']], opts.speed)}`;
    const look = `${themeSegHTML(opts.theme)}<label>Number size</label>${segHTML('big', [['false', 'Normal'], ['true', 'Large']], opts.big)}
  <label>Card animations</label>${segHTML('anim', [['true', 'On'], ['false', 'Off']], opts.anim)}`;
    const body = mode === 'host' ? `<label>Seats (people + bots)</label>${segHTML('n', sizes, opts.n)}${skill}${look}<button class="big" id="hostgo">Create online game</button>`
      : mode === 'join' ? `<label for="joincode">Game code</label><input id="joincode" class="txt codein" maxlength="4" placeholder="ABCD" value="${esc(ui.joinCode)}" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false">${look}<button class="big" id="joingo">Join game</button>`
        : `<label>Players (you + bots)</label>${segHTML('n', sizes, opts.n)}${skill}${look}<button class="big" id="start">New match</button>`;
    openManual('setup', `<h2>Sweep</h2><p>${intro}</p>
  <label for="pname">Who's playing?</label><input id="pname" class="txt" maxlength="24" placeholder="Your name" value="${esc(opts.name || '')}" autocomplete="off">
  ${online ? segHTML('mode', [['bots', 'Play vs bots'], ['host', 'Host online game'], ['join', 'Join with code']], mode, 'wrap').replace('<div', '<label>How do you want to play?</label><div') : ''}
  ${body}${canResume ? '<button class="ghost" id="resume">Back to game</button>' : ''}<button class="ghost" id="hist">Past matches</button>${RULES_HTML}`);
  }
  async function showHistory() {
    ui.histFrom = ui.overlay === 'room' ? 'room' : 'setup';
    openManual('history', '<h2>Past matches</h2><p>Loading…</p>');
    const { rows, source } = await storage.listMatches();
    if (ui.overlay !== 'history') return;
    const note = source === 'account' ? 'Saved to your account, so Claude can see them too.' : source === 'device-fallback' ? 'Could not reach your account; showing this phone only.' : 'Saved on this phone.';
    showBox(historyHTML(rows, note));
  }
  function showMenu() {
    const info = session && session.info();
    if (info && info.room) { openManual('room', online.roomHTML(info, session.view(), opts)); ui.live = online.liveHTML('room', info, session.view()); }
    else showSetup();
  }

  // ---- playing ----
  const myTurnView = () => {
    const v = session && !ui.busy ? session.view() : null;
    if (!v || v.phase !== 'play' || v.turn !== v.seat) return null;
    const info = session.info(), mine = info && info.room && info.room.seats[v.seat];
    return mine && mine.auto ? null : v; // a bot is playing my seat
  };
  function doAct(action) {
    Object.assign(ui, { sel: null, hintOn: false, hint: null });
    const res = session.act(action);
    if (res && res.pending) { // online guest: wait for the host's answer
      ui.busy = true;
      clearTimeout(busyTimer);
      busyTimer = setTimeout(() => { ui.busy = false; refresh(); }, 5000);
      refresh();
    } else if (!res || !res.ok) refresh();
  }
  function select(r) {
    const v = myTurnView();
    if (!v || v.follow) return;
    const tot = poolOf(v.players[v.seat])[r];
    if (!tot) return;
    // 10s start at one (they sweep anything, so you rarely want to spend them all); use + to add more
    ui.sel = ui.sel && ui.sel.r === r ? null : isLegal(v.pile, r) ? { r, k: r === 10 ? 1 : capFor(v.pile, r, tot) } : { r, k: 1, pick: true };
    refresh();
  }
  function playSelected() {
    const v = myTurnView(), sel = ui.sel;
    if (!v || !sel) return;
    if (v.follow) doAct({ type: 'add', count: sel.k });
    else if (sel.pick) doAct({ type: 'pickup', rank: sel.r });
    else doAct({ type: 'play', rank: sel.r, count: sel.k });
  }

  // ---- events ----
  document.addEventListener('input', e => {
    if (e.target.id === 'pname') { opts.name = e.target.value; saveOpts(); }
    if (e.target.id === 'joincode' && online) { ui.joinCode = online.cleanCode(e.target.value); if (e.target.value !== ui.joinCode) e.target.value = ui.joinCode; }
  });
  document.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'joincode') { const b = $('joingo'); if (b) b.click(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && session && session.wake) session.wake(); });
  document.addEventListener('click', e => {
    const b = e.target.closest('button,[data-r],[data-down]');
    if (!b) return;
    const sg = b.closest('[data-seg]');
    if (sg && b.dataset.v !== undefined) {
      const k = sg.dataset.seg;
      opts[k] = k === 'n' ? +b.dataset.v : (k === 'big' || k === 'anim') ? b.dataset.v === 'true' : b.dataset.v;
      applyBig(); applyTheme(opts.theme); saveOpts();
      if (k === 'mode') return showSetup();
      sg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      if (k === 'big' && session && session.view()) refresh();
      return;
    }
    const id = b.id;
    if (id === 'start') return newLocalMatch();
    if (id === 'again') { if (session && session.again) session.again(); else newLocalMatch(); return; }
    if (id === 'resume') { if (session) closeManual(); else { const g = storage.loadGame(); if (g) resumeLocal(g); } return; }
    if (id === 'nextr') { if (session) session.nextRound(); return; }
    if (id === 'opts') return showSetup();
    if (id === 'hist') { showHistory(); return; }
    if (id === 'histback') { ui.overlay = null; if (ui.histFrom === 'room') showMenu(); else showSetup(); return; }
    if (id === 'bigbtn') { opts.big = !opts.big; applyBig(); saveOpts(); return refresh(); }
    if (id === 'seeall') { const v = session && session.view(); if (v) openManual('pile', pileHTML(v)); return; }
    if (id === 'closepile') return closeManual();
    if (id === 'menu') return showMenu();
    // online
    if (id === 'hostgo' && online) return hostRoom(null);
    if (id === 'joingo' && online) {
      const code = online.cleanCode(($('joincode') || {}).value || ui.joinCode);
      if (code.length < 4) { const i = $('joincode'); if (i) i.focus(); return; }
      ui.joinCode = code;
      return joinRoom(code, opts.name, null);
    }
    if (id === 'retryjoin' && session && session.kind === 'guest') return joinRoom(session.info().code, opts.name, null);
    if (id === 'endok') { opts.mode = 'join'; return leaveOnline(); }
    if (id === 'leave') {
      const info = session && session.info();
      if (info && info.room && info.room.started && info.status === 'online' && !b.dataset.armed) { b.dataset.armed = '1'; b.textContent = info.isHost ? 'Tap again to close the game for everyone' : 'Tap again to leave'; return; }
      return leaveOnline();
    }
    if (id === 'startgame' && session && session.start) return session.start();
    if (id === 'copylink' || id === 'sharebtn') { online.share(id === 'sharebtn', session.info().code, b); return; }
    if (b.dataset.kick !== undefined && session && session.kick) return session.kick(+b.dataset.kick);
    if (b.dataset.auto !== undefined && session && session.setAuto) return session.setAuto(+b.dataset.seat, b.dataset.auto === '1');
    // the table
    const v = myTurnView();
    if (!v) return;
    if (id === 'play') return playSelected();
    if (id === 'minus' && ui.sel) { ui.sel.k = Math.max(1, ui.sel.k - 1); return refresh(); }
    if (id === 'plus' && ui.sel) { ui.sel.k = Math.min(capFor(v.pile, ui.sel.r, poolOf(v.players[v.seat])[ui.sel.r] || 0), ui.sel.k + 1); return refresh(); }
    if (id === 'hint') { if (v.follow) return doAct({ type: 'add', count: 0 }); ui.hintOn = !ui.hintOn; return refresh(); }
    if (b.dataset.down !== undefined) { const i = +b.dataset.down; if (!v.follow && !v.players[v.seat].up[i]) doAct({ type: 'flip', index: i }); return; }
    if (b.dataset.r !== undefined) select(+b.dataset.r);
  });

  // ---- start-up ----
  function boot(d) {
    setTimeout(applyBig, 0);
    Object.assign(opts, storage.loadOpts());
    if (d && d.opts) Object.assign(opts, d.opts);
    if (!online) opts.mode = 'bots';
    applyBig(); applyTheme(opts.theme);
    if (online) {
      let room = '';
      try { room = online.cleanCode(new URL(location.href).searchParams.get('room')); } catch (e) { /* no link */ }
      const hosted = storage.loadHostRoom(), seat = storage.loadGuestSession();
      if (hosted && (!room || room === hosted.code)) return hostRoom(hosted);
      if (seat && (!room || room === seat.code)) return joinRoom(seat.code, seat.name, seat.token);
      if (room.length === 4) { opts.mode = 'join'; ui.joinCode = room; return showSetup(); }
    }
    const saved = (d && d.game) || storage.loadGame();
    if (saved && saved.state && saved.state.players) resumeLocal(saved);
    else showSetup();
  }

  // hooks for automated tests (and for poking at the game from the console)
  const tableOf = () => (session && (session.table || (session.room && session.room.table))) || null;
  window.__test = {
    lv: null,
    step() { const t = tableOf(), s = t.state; t.stepBot(window.__test.lv ? window.__test.lv[s.turn] : (s.turn % 2 ? 'sharp' : 'easy')); return s.phase; },
    // every dealt card: in the pile, with a player, or swept away
    count() { const s = tableOf().state; return s.pile.length + s.players.reduce((a, p) => a + cardsLeft(p), 0) + s.gone.reduce((a, b) => a + b, 0); },
    next() { session.nextRound(); },
    S: () => (tableOf() ? tableOf().state : null),
    view: () => (session ? session.view() : null),
    info: () => (session ? session.info() : null),
    kind: () => (session ? session.kind : null),
    suggest: level => { const v = session.view(); return v ? chooseAction(v, level || 'sharp', { budgetMs: 0 }) : null; },
    setDelay(ms) { ui.botDelay = ms; const t = tableOf(); if (t) { t.delayMs = ms; t.budgetMs = 0; t.schedule(); } },
    topRank: () => { const v = session.view(); return v ? topRank(v.pile) : null; },
    session: () => session,
    refresh: () => refresh(),
  };

  const hot = globalThis.claude && globalThis.claude.hot;
  if (hot && hot.snapshot) hot.snapshot(() => ({ game: session && session.kind === 'local' ? { state: session.table.state, level: session.table.level, speed: session.table.speed } : null, opts }));
  if (hot && hot.ready) hot.ready(boot); else boot((hot && hot.data) || {});
}
