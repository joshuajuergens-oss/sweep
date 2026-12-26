// The online room, guest side. A guest holds no game state of its own: it
// shows the view the host sends and sends its own actions back. It keeps a
// seat token so a reload or a locked screen gets the same seat again.
import { NET_TIMING, PROTOCOL } from './host.js';

export class GuestClient {
  // session: {code, name, token?}. saveSession(session|null) stores it on this device.
  constructor({ makeTransport, code, name, token = null, saveSession, onUpdate, timing }) {
    this.makeTransport = makeTransport;
    this.code = code; this.name = name; this.token = token;
    this.saveSession = saveSession || (() => {});
    this.onUpdate = onUpdate || (() => {});
    this.timing = { ...NET_TIMING, ...timing };
    this.status = 'connecting'; // connecting | online | reconnecting | ended
    this.error = null;          // why it ended: no-room | full | started | closed | network | replaced | removed
    this.seat = null; this.room = null; this.viewData = null;
    this.rejected = null;       // last action the host refused (for a short message)
    this.lastSeq = null;
    this.transport = null; this.everJoined = !!token; this.tries = 0;
    this.pingTimer = null; this.retryTimer = null; this.helloTimer = null; this.heard = 0; this.closed = false;
  }
  view() { return this.viewData; }
  start() { this.connect(); return this; }

  async connect() {
    if (this.closed) return;
    this.stopTimers();
    if (this.transport) this.transport.close();
    const t = this.makeTransport();
    this.transport = t;
    t.onMessage((from, msg) => { if (this.transport === t) this.receive(msg); });
    t.onPeerLeave(() => { if (this.transport === t) this.lost(); });
    t.onPeerJoin(() => {});
    if (t.onDown) t.onDown(() => { if (this.transport === t) this.lost(); });
    try {
      await t.connect({ role: 'guest', code: this.code });
    } catch (e) {
      if (this.closed || this.transport !== t) return;
      t.close();
      // First try with no seat yet: say what is wrong. Otherwise the host may just be away for a moment: keep trying.
      if (!this.everJoined) return this.end(e.code === 'no-room' ? 'no-room' : 'network');
      return this.retry();
    }
    if (this.closed || this.transport !== t) { t.close(); return; }
    this.heard = Date.now();
    t.send('host', { t: 'hello', v: PROTOCOL, name: this.name, token: this.token });
    this.helloTimer = setTimeout(() => { if (this.transport === t && this.status !== 'online') this.lost(); }, this.timing.helloMs);
    this.pingTimer = setInterval(() => this.beat(), this.timing.pingMs);
  }
  beat() {
    if (this.closed || !this.transport) return;
    if (Date.now() - this.heard > this.timing.deadMs) return this.lost();
    this.transport.send('host', { t: 'ping' });
  }
  // Call when the page becomes visible again (a phone waking up): notice a dead link at once.
  wake() { if (!this.closed && this.status === 'online' && Date.now() - this.heard > this.timing.deadMs) this.lost(); }
  lost() {
    if (this.closed || this.status === 'ended') return;
    if (!this.everJoined) return this.end('network');
    this.retry();
  }
  retry() {
    this.stopTimers();
    if (this.transport) { this.transport.close(); this.transport = null; }
    this.status = 'reconnecting'; this.tries++;
    this.onUpdate();
    this.retryTimer = setTimeout(() => this.connect(), Math.min(this.timing.retryMs * Math.min(this.tries, 3), 6000));
  }
  receive(msg) {
    if (this.closed || !msg || typeof msg !== 'object') return;
    this.heard = Date.now();
    if (msg.t === 'welcome') {
      clearTimeout(this.helloTimer);
      this.seat = msg.seat; this.token = msg.token; this.everJoined = true; this.tries = 0;
      this.status = 'online'; this.error = null;
      this.saveSession({ code: this.code, name: this.name, token: this.token });
      this.onUpdate();
    } else if (msg.t === 'state') {
      const seq = msg.view ? msg.view.seq : null;
      if (seq !== this.lastSeq) this.rejected = null; // the game moved on: forget the last refusal
      this.lastSeq = seq;
      this.seat = msg.seat; this.room = msg.room; this.viewData = msg.view;
      if (this.status !== 'online' && this.token) { this.status = 'online'; this.tries = 0; }
      this.onUpdate();
    } else if (msg.t === 'error') {
      if (msg.code === 'rejected') { this.rejected = msg.reason || 'rejected'; this.onUpdate(); }
      else if (msg.code === 'full' || msg.code === 'started') this.end(msg.code);
      else if (msg.code === 'not-joined') this.lost();
    } else if (msg.t === 'bye') {
      this.end(msg.reason === 'replaced' || msg.reason === 'removed' ? msg.reason : 'closed');
    }
  }
  act(action) {
    if (this.status !== 'online' || !this.transport) return { ok: false, error: 'offline' };
    this.rejected = null;
    this.transport.send('host', { t: 'act', action });
    return { ok: true, pending: true };
  }
  end(code) {
    this.stopTimers();
    this.status = 'ended'; this.error = code;
    if (this.transport) { this.transport.close(); this.transport = null; }
    // The seat is gone for good in these cases, so forget it.
    if (code === 'closed' || code === 'started' || code === 'full' || code === 'no-room' || code === 'replaced' || code === 'removed') this.saveSession(null);
    this.onUpdate();
  }
  leave() {
    if (this.transport && this.status === 'online') this.transport.send('host', { t: 'leave' });
    this.saveSession(null);
    const t = this.transport; this.transport = null;
    this.closed = true; this.stopTimers();
    setTimeout(() => { if (t) t.close(); }, 150);
  }
  // Stop without leaving the seat (page is going away / tests).
  halt() { this.closed = true; this.stopTimers(); if (this.transport) this.transport.close(); this.transport = null; }
  stopTimers() { clearInterval(this.pingTimer); clearTimeout(this.retryTimer); clearTimeout(this.helloTimer); }
}
