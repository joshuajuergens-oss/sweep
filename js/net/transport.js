// Transport: how the host device and the guest devices exchange messages.
// The game only ever talks to this small interface, so the wire can be swapped
// (PeerJS today; Firebase, a WebSocket server or anything else later):
//
//   const t = makeTransport();
//   await t.connect({ role: 'host' | 'guest', code });   // rejects with err.code:
//        'no-room' (guest: nobody hosts that code), 'code-taken' (host), 'network', 'timeout'
//   t.send(peerId, msg)          // msg is plain JSON data. A guest's only peer is 'host'.
//   t.onMessage((peerId, msg) => ...)
//   t.onPeerJoin(peerId => ...)  // host: a guest connected.  guest: 'host' is reachable.
//   t.onPeerLeave(peerId => ...) // host: a guest dropped.    guest: the host dropped.
//   t.onDown(() => ...)          // optional: the whole transport died (host should connect again)
//   t.onStatus(status => ...)    // optional, host: 'offline' = the "front door" is shut (the service
//        that lets NEW devices find this room is unreachable) while the links to the guests who are
//        already in stay up; 'online' = it is back. The transport retries by itself, with pauses.
//   t.close()
//
// One transport object = one connection attempt. To reconnect, make a new one.
// This file also has the in-memory "loopback" transport used by the tests.

export const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // no I, L, O: easy to read aloud and type
export const CODE_LENGTH = 4;
export function makeRoomCode(rng = Math.random) {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += CODE_LETTERS[Math.floor(rng() * CODE_LETTERS.length)];
  return s;
}
// Tidy what a person typed or pasted: upper case, only code letters.
export function cleanRoomCode(text) {
  return String(text || '').toUpperCase().split('').filter(ch => CODE_LETTERS.includes(ch)).join('').slice(0, CODE_LENGTH);
}
export const isRoomCode = text => typeof text === 'string' && text.length === CODE_LENGTH && cleanRoomCode(text) === text;

export function transportError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

// Small helper so every transport handles listeners the same way.
export function makeEmitter() {
  const subs = { message: [], join: [], leave: [], down: [], status: [] };
  return {
    on: (type, fn) => { subs[type].push(fn); },
    emit: (type, ...args) => { for (const fn of subs[type].slice()) fn(...args); },
  };
}

// ---- loopback: everything in one process, no network. Messages are copied
// through JSON and delivered a moment later, like a real wire. ----
export class LoopbackHub {
  constructor({ delayMs = 0 } = {}) { this.rooms = new Map(); this.delayMs = delayMs; this.nextId = 1; }
  later(fn) { setTimeout(fn, this.delayMs); }
  // Tests: shut or reopen a room's "front door" (what losing the PeerJS broker does to a host):
  // guests already in keep their links, new connections fail, the host transport reports it.
  setFrontDoor(code, up) {
    const room = this.rooms.get(code); if (!room || !!room.doorShut === !up) return;
    room.doorShut = !up;
    this.later(() => room.host.deliver('status', up ? 'online' : 'offline'));
  }
  makeTransport() {
    const hub = this, em = makeEmitter();
    let role = null, code = null, id = null, open = false;
    const t = {
      async connect(o) {
        role = o.role; code = o.code;
        await new Promise(r => hub.later(r));
        if (role === 'host') {
          if (hub.rooms.has(code)) throw transportError('code-taken');
          hub.rooms.set(code, { host: t, guests: new Map() });
          id = 'host'; open = true;
          return;
        }
        const room = hub.rooms.get(code);
        if (!room) throw transportError('no-room');
        if (room.doorShut) throw transportError('network');
        id = 'g' + hub.nextId++; open = true;
        room.guests.set(id, t);
        hub.later(() => { if (open && hub.rooms.get(code) === room) room.host.deliver('join', id); });
        hub.later(() => { if (open) em.emit('join', 'host'); });
      },
      deliver(type, ...args) { if (open) em.emit(type, ...args); },
      send(to, msg) {
        if (!open) return;
        const room = hub.rooms.get(code); if (!room) return;
        const copy = JSON.parse(JSON.stringify(msg));
        const target = role === 'host' ? room.guests.get(to) : room.host;
        const from = role === 'host' ? 'host' : id;
        if (target) hub.later(() => target.deliver('message', from, copy));
      },
      onMessage(fn) { em.on('message', fn); },
      onPeerJoin(fn) { em.on('join', fn); },
      onPeerLeave(fn) { em.on('leave', fn); },
      onDown(fn) { em.on('down', fn); },
      onStatus(fn) { em.on('status', fn); },
      close() {
        if (!open) return;
        open = false;
        const room = hub.rooms.get(code); if (!room) return;
        if (role === 'host') {
          if (room.host !== t) return;
          hub.rooms.delete(code);
          for (const g of room.guests.values()) hub.later(() => g.deliver('leave', 'host'));
        } else if (room.guests.get(id) === t) {
          room.guests.delete(id);
          hub.later(() => room.host.deliver('leave', id));
        }
      },
    };
    return t;
  }
}

// ---- bridge: a loopback hub that lives OUTSIDE the page (in the Playwright
// test runner), so separate browser contexts can play each other with no
// network. The test injects window.__sweepBridge(call) and delivers events by
// calling window.__sweepBridgeEvent(event). Never present on the real site. ----
let bridgeSeq = 0;
const bridgeInstance = Math.random().toString(36).slice(2);
const bridgeTransports = new Map();
export const hasBridge = () => typeof window !== 'undefined' && typeof window.__sweepBridge === 'function';
export function makeBridgeTransport() {
  const em = makeEmitter(), tid = bridgeInstance + '-' + (++bridgeSeq);
  const call = (op, extra) => window.__sweepBridge({ op, tid, instance: bridgeInstance, ...extra });
  window.__sweepBridgeEvent = ev => { const t = bridgeTransports.get(ev.tid); if (t) t.emit(ev.type, ...(ev.args || [])); };
  bridgeTransports.set(tid, em);
  return {
    async connect(o) { const r = await call('connect', { role: o.role, code: o.code }); if (r && r.error) throw transportError(r.error); },
    send(to, msg) { call('send', { to, msg }); },
    onMessage(fn) { em.on('message', fn); },
    onPeerJoin(fn) { em.on('join', fn); },
    onPeerLeave(fn) { em.on('leave', fn); },
    onDown(fn) { em.on('down', fn); },
    onStatus(fn) { em.on('status', fn); },
    close() { bridgeTransports.delete(tid); call('close', {}); },
  };
}
