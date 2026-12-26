// A small stand-in for the PeerJS library and its broker, for tests in node.
// It copies the parts of PeerJS 1.5 that js/net/peer.js relies on:
//   new Peer(id?) -> 'open' | 'error'; 'disconnected' when the broker link is lost (the data
//   connections stay up); peer.reconnect(); peer.connect(id) -> DataConnection; 'connection';
//   peer.destroy() -> 'close'. Like the real thing, 'disconnected' is emitted synchronously.
// net.cut() / net.restore() take the broker away and bring it back.
class Emitter {
  constructor() { this.subs = {}; }
  on(type, fn) { (this.subs[type] = this.subs[type] || []).push(fn); return this; }
  emit(type, ...args) { for (const fn of (this.subs[type] || []).slice()) fn(...args); }
}
export function makeFakePeerNet() {
  const net = { up: true, peers: new Map(), dials: 0, reconnects: 0, seq: 0, all: [] };
  class Conn extends Emitter {
    constructor(peerId, id) { super(); this.peer = peerId; this.connectionId = id; this.open = false; this.other = null; }
    send(data) {
      if (!this.open) return;
      const copy = JSON.parse(JSON.stringify(data)), o = this.other;
      setTimeout(() => { if (o && o.open) o.emit('data', copy); }, 0);
    }
    close() {
      if (!this.open) return;
      this.open = false; this.emit('close');
      const o = this.other; if (o && o.open) { o.open = false; setTimeout(() => o.emit('close'), 0); }
    }
  }
  class Peer extends Emitter {
    constructor(id) {
      super();
      this.id = typeof id === 'string' ? id : 'anon-' + (++net.seq);
      this.open = false; this.disconnected = false; this.destroyed = false; this.lastId = null; this.conns = [];
      net.all.push(this);
      setTimeout(() => this.dial(), 0);
    }
    fail(type, message) {
      this.emit('error', Object.assign(new Error(message), { type }));
      if (this.destroyed) return;
      if (this.lastId) this.drop(); else this.destroy();
    }
    dial() {
      if (this.destroyed || this.disconnected) return;
      net.dials++;
      if (!net.up) return this.fail('network', 'Lost connection to server.');
      const there = net.peers.get(this.id);
      if (there && there !== this) return this.fail('unavailable-id', `ID "${this.id}" is taken`);
      net.peers.set(this.id, this); this.open = true; this.lastId = this.id;
      this.emit('open', this.id);
    }
    drop() { // PeerJS: disconnect()
      if (this.disconnected || this.destroyed) return;
      this.disconnected = true; this.open = false;
      if (net.peers.get(this.id) === this) net.peers.delete(this.id);
      this.emit('disconnected', this.id);
    }
    reconnect() {
      if (this.destroyed) throw new Error('destroyed');
      if (!this.disconnected) throw new Error('not disconnected');
      net.reconnects++;
      this.disconnected = false;
      setTimeout(() => this.dial(), 0);
    }
    connect(id) {
      const mine = new Conn(id, 'c' + (++net.seq));
      this.conns.push(mine);
      setTimeout(() => {
        if (this.destroyed) return;
        const target = net.up && this.open ? net.peers.get(id) : null;
        if (!target) return this.emit('error', Object.assign(new Error('Could not connect to peer ' + id), { type: net.up ? 'peer-unavailable' : 'network' }));
        const theirs = new Conn(this.id, mine.connectionId);
        mine.other = theirs; theirs.other = mine; target.conns.push(theirs);
        target.emit('connection', theirs);
        setTimeout(() => { mine.open = theirs.open = true; theirs.emit('open'); mine.emit('open'); }, 0);
      }, 0);
      return mine;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true; this.open = false; this.disconnected = true;
      if (net.peers.get(this.id) === this) net.peers.delete(this.id);
      for (const c of this.conns) c.close();
      this.emit('close');
    }
  }
  net.Peer = Peer;
  // The broker (or the device's internet towards it) goes away: every registered peer loses its socket.
  net.cut = () => { net.up = false; for (const p of net.all) if (p.open) p.fail('network', 'Lost connection to server.'); };
  net.restore = () => { net.up = true; };
  return net;
}
