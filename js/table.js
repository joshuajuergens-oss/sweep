// The table: owns one engine state and runs it. Used by single-player games
// and by the online host. Seats marked "auto" are played by a bot after a
// short delay; the bot is handed that seat's VIEW, never the state.
import { applyAction, nextRound, viewFor, legalActions } from './engine.js';
import { chooseAction } from './bots.js';

export const BOT_DELAY = { slow: 1300, normal: 750, fast: 300 };

export class Table {
  // state: engine state. auto: array of booleans (true = a bot plays this seat).
  // onChange(): called after every change. timers: {set, clear} (swappable for tests).
  constructor({ state, level = 'expert', speed = 'normal', auto, onChange, rng, delayMs = null, budgetMs, timers, entropy = null }) {
    this.state = state; this.level = level; this.speed = speed;
    this.auto = auto ? auto.slice() : state.players.map(p => p.bot);
    this.onChange = onChange || (() => {});
    this.rng = rng || Math.random;
    this.delayMs = delayMs; this.budgetMs = budgetMs;
    this.entropy = entropy; // optional () => numbers for the next deal (see engine.js)
    this.timers = timers || { set: (f, ms) => setTimeout(f, ms), clear: id => clearTimeout(id) };
    this.timer = null; this.paused = false;
  }
  view(seat) { return viewFor(this.state, seat); }
  // A person (or the network) plays for `seat`. Returns the engine's {ok, error}.
  act(seat, action) {
    const res = applyAction(this.state, seat, action);
    if (res.ok) this.changed();
    return res;
  }
  nextRound() {
    const res = nextRound(this.state, { entropy: this.entropy ? this.entropy() : null });
    if (res.ok) this.changed();
    return res;
  }
  setAuto(seat, on) { this.auto[seat] = !!on; this.schedule(); }
  changed() { this.onChange(); this.schedule(); }
  pause() { this.paused = true; this.timers.clear(this.timer); this.timer = null; }
  resume() { this.paused = false; this.schedule(); }
  stop() { this.pause(); }
  botTurn() { const s = this.state; return s.phase === 'play' && this.auto[s.turn]; }
  schedule() {
    this.timers.clear(this.timer); this.timer = null;
    if (this.paused || !this.botTurn()) return;
    const ms = this.delayMs !== null ? this.delayMs : (BOT_DELAY[this.speed] || 750);
    this.timer = this.timers.set(() => { this.timer = null; if (!this.paused && this.botTurn()) this.stepBot(); }, ms);
  }
  // One bot action for the seat whose turn it is (whoever it is: also used by tests to fast-forward).
  stepBot(level) {
    const s = this.state, seat = s.turn, view = viewFor(s, seat);
    let action;
    try { action = chooseAction(view, level || this.level, { rng: this.rng, budgetMs: this.budgetMs !== undefined ? this.budgetMs : (this.speed === 'fast' ? 120 : 200) }); } catch (e) { action = null; }
    let res = action ? applyAction(s, seat, action) : { ok: false };
    if (!res.ok) { // safety net: a bot must never leave the game stuck
      const all = legalActions(view);
      if (all.length) res = applyAction(s, seat, all[Math.floor(this.rng() * all.length)]);
    }
    if (res.ok) this.changed();
    return res;
  }
}
