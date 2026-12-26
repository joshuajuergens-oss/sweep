// The online room, host side. The host device is the only place the full game
// state exists. Guests send actions; the host checks every one with the engine
// (the seat comes from the connection, never from the message) and then sends
// each guest ONLY that guest's own view. Nothing else ever leaves this device.
import { createMatch, DEAL_ENTROPY } from '../engine.js';
import { Table } from '../table.js';
import { pickBotNames } from '../bots.js';
import { makeRoomCode } from './transport.js';

export const PROTOCOL = 1;
export const NET_TIMING = { pingMs: 2500, deadMs: 9000, checkMs: 2000, retryMs: 2000, helloMs: 8000 };

export function randomToken() {
  const a = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(a);
  else for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
// Fresh, unguessable numbers for one deal (null where there is no crypto: the seeded generator is used).
export function dealEntropy() {
  if (typeof crypto === 'undefined' || !crypto.getRandomValues) return null;
  return Array.from(crypto.getRandomValues(new Uint32Array(DEAL_ENTROPY)));
}
export const cleanName = (name, fallback) => String(name === undefined || name === null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, 24) || fallback;

// Only well-formed actions reach the engine; unknown fields are dropped.
export function cleanAction(a) {
  if (!a || typeof a !== 'object') return null;
  const int = x => (Number.isInteger(x) ? x : null);
  if (a.type === 'play') return { type: 'play', rank: int(a.rank), count: int(a.count) };
  if (a.type === 'pickup') return { type: 'pickup', rank: int(a.rank) };
  if (a.type === 'flip') return { type: 'flip', index: int(a.index) };
  if (a.type === 'add') return { type: 'add', count: int(a.count) };
  return null;
}

export class HostRoom {
  // makeTransport(): a fresh transport. save(snapshot|null): keeps the room on this device.
  // saved: a snapshot from save() to bring a room back after a reload.
  constructor({ makeTransport, name = 'Host', n = 4, level = 'expert', speed = 'normal', save, saved, onUpdate, timing, rng, entropy, botDelayMs = null, botBudgetMs }) {
    this.makeTransport = makeTransport;
    this.save = save || (() => {});
    this.onUpdate = onUpdate || (() => {});
    this.timing = { ...NET_TIMING, ...timing };
    this.rng = rng || Math.random;
    // Deals use crypto numbers; a test that passes its own rng gets repeatable deals instead.
    this.entropy = entropy !== undefined ? entropy : (rng ? null : dealEntropy);
    this.botDelayMs = botDelayMs; this.botBudgetMs = botBudgetMs;
    this.transport = null; this.table = null; this.net = 'connecting'; this.closed = false; this.error = null;
    this.peers = new Map(); // peerId -> seat index
    this.checkTimer = null; this.retryTimer = null; this.openTries = 0; this.lastCheck = 0;
    if (saved) {
      this.code = saved.code; this.n = saved.n; this.level = saved.level; this.speed = saved.speed; this.started = !!saved.started;
      this.resumed = true;
      this.seats = saved.seats.map(s => {
        // "left" = this guest tapped Leave during the match: no ticket exists for the seat any more, so a bot
        // keeps it for good. (A started game's guest seat without a ticket can only be that, also in older saves.)
        const left = s.kind === 'guest' && (!!s.left || (this.started && !s.token));
        return { kind: s.kind, name: s.name, token: left ? null : s.token || null, auto: left || !!s.auto, autoByDrop: !left && !!s.autoByDrop, left, peer: null, connected: s.kind === 'host', seen: 0 };
      });
      if (saved.state) this.makeTable(saved.state);
    } else {
      this.code = makeRoomCode(this.rng); this.n = n; this.level = level; this.speed = speed; this.started = false; this.resumed = false;
      this.seats = [];
      for (let i = 0; i < n; i++) this.seats.push({ kind: i ? 'open' : 'host', name: i ? '' : cleanName(name, 'Host'), token: null, auto: false, autoByDrop: false, left: false, peer: null, connected: !i, seen: 0 });
    }
  }

  // ---- connection ----
  async open() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.net = 'connecting'; this.error = null;
    const t = this.makeTransport();
    t.onPeerJoin(() => {});
    t.onPeerLeave(id => this.peerLeft(id));
    t.onMessage((id, msg) => this.receive(id, msg));
    if (t.onDown) t.onDown(() => { if (this.transport === t) this.reopenSoon(); });
    // The service that lets new devices find the room went away or came back. The guests who are
    // already in keep their direct links, so nobody is dropped: only the warning is shown.
    if (t.onStatus) t.onStatus(status => {
      if (this.closed || this.transport !== t || !this.everOpenThis) return;
      const net = status === 'online' ? 'online' : 'offline';
      if (net === this.net) return;
      this.net = net; this.error = net === 'online' ? null : 'network';
      this.update();
    });
    this.everOpenThis = false;
    this.transport = t;
    try {
      await t.connect({ role: 'host', code: this.code });
    } catch (e) {
      if (this.closed || this.transport !== t) return;
      t.close();
      this.openTries++;
      if (e.code === 'code-taken' && !this.resumed && !this.started && this.openTries < 8) { this.code = makeRoomCode(this.rng); return this.open(); }
      // A room that comes back after a reload may find its old code still registered for a moment: keep trying.
      this.net = 'offline'; this.error = e.code || 'network';
      this.onUpdate();
      this.reopenSoon();
      return;
    }
    if (this.closed || this.transport !== t) { t.close(); return; }
    this.openTries = 0; this.net = 'online'; this.error = null; this.everOpen = true; this.everOpenThis = true;
    clearInterval(this.checkTimer);
    this.lastCheck = Date.now();
    this.checkTimer = setInterval(() => this.checkAlive(), this.timing.checkMs);
    this.persist(); this.onUpdate();
  }
  reopenSoon() {
    if (this.closed) return;
    if (this.transport) { try { this.transport.close(); } catch (e) { /* gone */ } }
    for (const [id, i] of this.peers) { this.peers.delete(id); this.dropSeat(i); }
    this.net = 'offline'; this.onUpdate();
    clearTimeout(this.retryTimer);
    // Pause longer after every failed try in a row (2, 4, 8, 16 s with the normal timing): a host with
    // no internet must not hammer the free service.
    this.retryTimer = setTimeout(() => this.open(), this.timing.retryMs * Math.min(2 ** Math.max(0, this.openTries - 1), 8));
  }
  close() {
    if (this.closed) return;
    for (const id of this.peers.keys()) this.send(id, { t: 'bye', reason: 'closed' });
    this.closed = true;
    clearInterval(this.checkTimer); clearTimeout(this.retryTimer);
    if (this.table) this.table.stop();
    const t = this.transport;
    setTimeout(() => { if (t) t.close(); }, 150); // let the goodbyes leave first
    this.save(null);
  }
  // Stop without telling anyone and without deleting the saved room (page is going away / tests).
  halt() {
    this.closed = true;
    clearInterval(this.checkTimer); clearTimeout(this.retryTimer);
    if (this.table) this.table.stop();
    if (this.transport) this.transport.close();
  }
  send(id, msg) { if (this.transport) this.transport.send(id, msg); }

  // ---- seats ----
  dropSeat(i) {
    const s = this.seats[i];
    if (!s || s.kind !== 'guest') return;
    s.connected = false; s.peer = null;
  }
  peerLeft(id) {
    if (!this.peers.has(id)) return;
    const i = this.peers.get(id);
    this.peers.delete(id);
    if (this.seats[i].peer === id) { this.dropSeat(i); this.update(); }
  }
  checkAlive() {
    const now = Date.now(); let changed = false;
    // If this check is very late, the host device itself was asleep (screen lock, tab in the
    // background): the guests' pings are still waiting to be read, so nobody is dropped this round.
    const slept = this.lastCheck && now - this.lastCheck > this.timing.checkMs * 3;
    this.lastCheck = now;
    if (slept) { for (const i of this.peers.values()) this.seats[i].seen = now; return; }
    for (const [id, i] of this.peers) {
      if (now - this.seats[i].seen > this.timing.deadMs) { this.peers.delete(id); if (this.seats[i].peer === id) { this.dropSeat(i); changed = true; } }
    }
    if (changed) this.update();
  }
  bind(id, i) {
    const s = this.seats[i];
    if (s.peer && s.peer !== id) { this.send(s.peer, { t: 'bye', reason: 'replaced' }); this.peers.delete(s.peer); }
    s.peer = id; s.connected = true; s.seen = Date.now();
    this.peers.set(id, i);
    if (s.auto && s.autoByDrop) this.applyAuto(i, false); // they are back: the bot steps aside
    this.send(id, { t: 'welcome', v: PROTOCOL, seat: i, token: s.token, code: this.code });
    this.update();
  }
  receive(id, msg) {
    if (this.closed || !msg || typeof msg !== 'object') return;
    const known = this.peers.has(id), seat = known ? this.peers.get(id) : -1;
    if (known) this.seats[seat].seen = Date.now();
    // A ping from a connection the host no longer counts as seated (it was dropped by the heartbeat
    // check) must NOT get a pong: the guest would think all is well and wait forever. "not-joined"
    // makes it reconnect with its seat token.
    if (msg.t === 'ping') { this.send(id, known ? { t: 'pong' } : { t: 'error', code: 'not-joined' }); return; }
    if (msg.t === 'hello') {
      const token = typeof msg.token === 'string' ? msg.token : null;
      const back = token ? this.seats.findIndex(s => s.kind === 'guest' && s.token === token) : -1;
      if (back >= 0) return this.bind(id, back);
      if (known) return this.bind(id, seat);
      if (this.started) return this.send(id, { t: 'error', code: 'started' });
      const free = this.seats.findIndex(s => s.kind === 'open');
      if (free < 0) return this.send(id, { t: 'error', code: 'full' });
      Object.assign(this.seats[free], { kind: 'guest', name: cleanName(msg.name, 'Player ' + (free + 1)), token: randomToken(), auto: false, autoByDrop: false, left: false });
      return this.bind(id, free);
    }
    if (!known) { this.send(id, { t: 'error', code: 'not-joined' }); return; }
    if (msg.t === 'leave') {
      this.peers.delete(id);
      const s = this.seats[seat];
      if (!this.started) Object.assign(s, { kind: 'open', name: '', token: null, peer: null, connected: false, auto: false, autoByDrop: false, left: false });
      else { this.dropSeat(seat); s.token = null; this.applyAuto(seat, true); s.autoByDrop = false; s.left = true; }
      this.update();
      return;
    }
    if (msg.t === 'act') {
      let res;
      if (!this.started || !this.table) res = { ok: false, error: 'not-started' };
      else if (this.seats[seat].auto) res = { ok: false, error: 'bot-is-playing' };
      else {
        const action = cleanAction(msg.action);
        res = action ? this.table.act(seat, action) : { ok: false, error: 'bad-action' };
      }
      if (!res.ok) { this.send(id, { t: 'error', code: 'rejected', reason: res.error }); this.sendState(seat); }
    }
  }

  // Host frees a seat in the lobby (a guest who joined and then vanished, or the wrong person).
  kick(i) {
    const s = this.seats[i];
    if (this.started || !s || s.kind !== 'guest') return;
    if (s.peer) { this.send(s.peer, { t: 'bye', reason: 'removed' }); this.peers.delete(s.peer); }
    Object.assign(s, { kind: 'open', name: '', token: null, peer: null, connected: false, auto: false, autoByDrop: false, left: false });
    this.update();
  }

  // ---- what guests are told ----
  roomInfo() {
    return {
      code: this.code, n: this.n, level: this.level, speed: this.speed, started: this.started, net: this.net,
      seats: this.seats.map(s => ({ name: s.name, kind: s.kind, connected: s.kind === 'host' || (s.kind === 'guest' && s.connected), auto: !!s.auto, left: !!s.left })),
    };
  }
  sendState(i) {
    const s = this.seats[i];
    if (s.kind !== 'guest' || !s.peer) return;
    // table.view(i) is the ONLY game data a guest gets: built for seat i by engine.viewFor.
    this.send(s.peer, { t: 'state', seat: i, room: this.roomInfo(), view: this.table ? this.table.view(i) : null });
  }
  update() {
    if (this.closed) return;
    for (let i = 0; i < this.seats.length; i++) this.sendState(i);
    this.persist();
    this.onUpdate();
  }
  persist() {
    if (this.closed) return;
    this.save({
      v: 1, at: Date.now(), code: this.code, n: this.n, level: this.level, speed: this.speed, started: this.started,
      seats: this.seats.map(s => ({ kind: s.kind, name: s.name, token: s.token, auto: s.auto, autoByDrop: s.autoByDrop, left: !!s.left })),
      state: this.table ? this.table.state : null,
    });
  }

  // ---- the game ----
  makeTable(state) {
    if (this.table) this.table.stop();
    this.table = new Table({
      state, level: this.level, speed: this.speed, rng: this.rng, delayMs: this.botDelayMs, budgetMs: this.botBudgetMs,
      auto: this.seats.map(s => s.kind === 'bot' || !!s.auto), entropy: this.entropy,
      onChange: () => this.update(),
    });
    this.table.schedule();
  }
  newMatch() {
    const state = createMatch({
      players: this.seats.map(s => ({ name: s.name, bot: s.kind === 'bot' })),
      id: 'm' + Date.now() + '-' + randomToken().slice(0, 6),
      seed: Math.floor(this.rng() * 4294967296), entropy: this.entropy ? this.entropy() : null,
    });
    this.makeTable(state);
    this.update();
  }
  start() {
    if (this.started) return;
    const taken = this.seats.map(s => s.name);
    const names = pickBotNames(this.seats.filter(s => s.kind === 'open').length, this.rng, taken);
    for (const s of this.seats) if (s.kind === 'open') { s.kind = 'bot'; s.name = names.shift() || 'Bot'; }
    this.started = true;
    this.newMatch();
  }
  again() { if (this.started && this.table && this.table.state.phase === 'matchEnd') this.newMatch(); }
  view() { return this.table ? this.table.view(0) : null; }
  act(action) { return this.table ? this.table.act(0, action) : { ok: false, error: 'not-started' }; }
  nextRound() { return this.table ? this.table.nextRound() : { ok: false }; }
  applyAuto(i, on) {
    const s = this.seats[i];
    s.auto = !!on; s.autoByDrop = !!on && !s.connected;
    if (this.table) this.table.setAuto(i, s.kind === 'bot' || s.auto);
  }
  // Host hands a guest's seat to a bot, or back. A seat whose player left for good stays with the bot:
  // nobody holds a ticket for it, so giving it "back" would leave the game waiting forever.
  setAuto(i, on) {
    const s = this.seats[i];
    if (!s || s.kind !== 'guest' || !this.started || (s.left && !on)) return;
    this.applyAuto(i, on);
    this.update();
  }
}
