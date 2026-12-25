// Real online transport: WebRTC data channels through PeerJS, using the free
// public PeerJS broker (no account, no key, no cost). The broker only helps
// the devices find each other; game messages then travel device to device.
// Same interface as every other transport (see transport.js).
import { makeEmitter, transportError } from './transport.js';

export const PEERJS_URL = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
export const PEERJS_SRI = 'sha384-nlUQ8ZqCbvStErob+biJNzSgltf6urV3VGqhfIfzhmg9RXmpeRm76ELw0pYnKlTR';
// Room ABCD is the broker id "sweep-cards-room-ABCD": a prefix keeps our codes away from other PeerJS apps.
export const PEER_PREFIX = 'sweep-cards-room-';

let peerLib = null;
export function loadPeerJs() {
  if (typeof window !== 'undefined' && window.Peer) return Promise.resolve(window.Peer);
  if (!peerLib) {
    peerLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = PEERJS_URL; s.integrity = PEERJS_SRI; s.crossOrigin = 'anonymous'; s.async = true;
      s.onload = () => (window.Peer ? resolve(window.Peer) : reject(transportError('network', 'PeerJS did not load')));
      s.onerror = () => { peerLib = null; s.remove(); reject(transportError('network', 'Could not load PeerJS')); };
      document.head.appendChild(s);
    });
  }
  return peerLib;
}

const errorCode = type => (type === 'peer-unavailable' ? 'no-room' : type === 'unavailable-id' ? 'code-taken' : 'network');

export function makePeerTransport({ timeoutMs = 20000, peerOptions = {} } = {}) {
  const em = makeEmitter();
  const conns = new Map(); // peerId -> DataConnection
  let peer = null, role = null, closed = false, ready = false;

  function wire(conn, id) {
    conn.on('data', data => { if (!closed) em.emit('message', id, data); });
    const gone = () => {
      if (conns.get(id) !== conn) return;
      conns.delete(id);
      if (!closed) em.emit('leave', id);
    };
    conn.on('close', gone);
    conn.on('error', gone);
  }

  return {
    async connect(o) {
      role = o.role;
      const Peer = await loadPeerJs();
      if (closed) throw transportError('network', 'closed');
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = err => { if (settled) return; settled = true; clearTimeout(timer); if (err) reject(err); else { ready = true; resolve(); } };
        const timer = setTimeout(() => done(transportError('timeout', 'Timed out')), timeoutMs);
        peer = role === 'host' ? new Peer(PEER_PREFIX + o.code, { debug: 0, ...peerOptions }) : new Peer({ debug: 0, ...peerOptions });
        peer.on('error', err => {
          if (!settled) return done(transportError(errorCode(err && err.type), String((err && err.message) || err)));
          // after we are up: losing the broker is survivable (direct links stay); anything fatal ends the transport
          if (err && (err.type === 'network' || err.type === 'peer-unavailable' || err.type === 'disconnected')) return;
          if (!closed) em.emit('down');
        });
        peer.on('disconnected', () => { if (!closed && ready && peer && !peer.destroyed) { try { peer.reconnect(); } catch (e) { em.emit('down'); } } });
        peer.on('close', () => { if (!closed && ready) em.emit('down'); });
        if (role === 'host') {
          peer.on('open', () => done());
          peer.on('connection', conn => {
            const id = conn.peer + '/' + (conn.connectionId || Math.random().toString(36).slice(2));
            conn.on('open', () => { conns.set(id, conn); wire(conn, id); if (!closed) em.emit('join', id); });
          });
        } else {
          peer.on('open', () => {
            const conn = peer.connect(PEER_PREFIX + o.code, { reliable: true, serialization: 'json' });
            conn.on('open', () => { conns.set('host', conn); wire(conn, 'host'); done(); if (!closed) em.emit('join', 'host'); });
            conn.on('error', err => done(transportError('network', String((err && err.message) || err))));
          });
        }
      }).catch(err => { this.close(); throw err; });
    },
    send(to, msg) {
      const conn = conns.get(to);
      if (conn && conn.open) { try { conn.send(msg); } catch (e) { /* the heartbeat notices dead links */ } }
    },
    onMessage(fn) { em.on('message', fn); },
    onPeerJoin(fn) { em.on('join', fn); },
    onPeerLeave(fn) { em.on('leave', fn); },
    onDown(fn) { em.on('down', fn); },
    close() {
      if (closed) return;
      closed = true;
      for (const c of conns.values()) { try { c.close(); } catch (e) { /* already gone */ } }
      conns.clear();
      if (peer) { try { peer.destroy(); } catch (e) { /* already gone */ } }
    },
  };
}
