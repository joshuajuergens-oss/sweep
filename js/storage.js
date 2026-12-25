// Everything the game keeps on the device, in one place. Today that is
// localStorage; an app can pass another backend with the same three methods
// (getItem, setItem, removeItem), e.g. one built on Capacitor Preferences.
import { ENGINE_VERSION, hashSeed } from './engine.js';

const KEY = 'sweep-game-v1';            // old single-file key: still read once, for people mid-match
const K = {
  opts: KEY + '-opts', hist: KEY + '-hist',
  game: 'sweep-game-v2', host: 'sweep-online-host-v1', guest: 'sweep-online-guest-v1',
};
const HOST_ROOM_MAX_AGE = 24 * 3600 * 1000;

function memoryBackend() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); } };
}
function defaultBackend() {
  try { const ls = globalThis.localStorage; ls.getItem('x'); return ls; } catch (e) { return memoryBackend(); }
}

// Turn a saved game of the old one-file version into the engine's state.
export function migrateV1(old) {
  if (!old || !Array.isArray(old.players) || !old.players.length || !Array.isArray(old.players[0].hand)) return null;
  const names = old.players.map(p => p.name);
  const state = {
    v: ENGINE_VERSION, id: null, n: old.players.length, rounds: old.rounds || 10, round: old.round || 1,
    starter: old.starter || 0, turn: old.turn || 0, phase: old.phase || 'play', winner: old.winner === undefined ? null : old.winner,
    players: old.players.map(p => ({ name: p.name, bot: !!p.bot, score: p.score || 0, last: p.last === undefined ? null : p.last, hand: p.hand || [], down: p.down || [], up: p.up || [] })),
    pile: old.pile || [], gone: old.gone || new Array(14).fill(0),
    follow: old.follow ? { seat: 0, r: old.follow.r, prev: old.follow.prev, run: old.follow.run } : null,
    log: (old.log || []).map(text => ({ t: 'text', text })), last: null, seq: 1,
    history: (old.rw || []).map((w, i) => ({ winner: Math.max(0, names.indexOf(w)), pts: null, mine: (old.rp || [])[i] })),
    rng: hashSeed(Date.now()),
  };
  return { state, level: old.level || 'expert', speed: old.speed || 'normal', savedId: old.savedId || null };
}

export function createStorage(backend = defaultBackend()) {
  const read = (k, fallback) => { try { const v = backend.getItem(k); return v === null || v === undefined ? fallback : JSON.parse(v); } catch (e) { return fallback; } };
  const write = (k, v) => { try { if (v === null || v === undefined) backend.removeItem(k); else backend.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };

  // Optional cloud copy of finished matches when the page runs as a Claude artifact (does nothing on the website).
  let db = null;
  function syncHistory() {
    if (!db) return;
    for (const r of read(K.hist, []).filter(x => x.id && !x.synced)) {
      const { synced, ...rec } = r;
      db.doc('matches/' + r.id).set(rec).then(() => {
        const h = read(K.hist, []);
        for (const y of h) if (y.id === r.id) y.synced = true;
        write(K.hist, h);
      }).catch(() => {});
    }
  }
  try { globalThis.claude?.use?.('db')?.then(d => { db = d; syncHistory(); }).catch(() => {}); } catch (e) { /* not an artifact */ }

  return {
    loadOpts: () => read(K.opts, {}),
    saveOpts: opts => write(K.opts, opts),

    // single-player game: {state, level, speed, savedId}
    loadGame() {
      const g = read(K.game, null);
      if (g && g.state && Array.isArray(g.state.players)) return g;
      return migrateV1(read(KEY, null));
    },
    saveGame(game) { write(K.game, game); if (game) write(KEY, null); },

    // finished matches, newest first
    hasMatch: id => read(K.hist, []).some(r => r.id === id),
    addMatch(rec) {
      const h = read(K.hist, []);
      if (h.some(r => r.id === rec.id)) return;
      h.unshift(rec);
      write(K.hist, h.slice(0, 50));
      syncHistory();
    },
    async listMatches() {
      if (db) {
        try {
          const q = await Promise.race([db.collection('matches').orderBy('at', 'desc').limit(30).get(), new Promise((_, j) => setTimeout(() => j(0), 10000))]);
          return { rows: q.docs.map(x => x.data()), source: 'account' };
        } catch (e) { /* fall through to the device copy */ }
      }
      return { rows: read(K.hist, []), source: globalThis.claude ? 'device-fallback' : 'device' };
    },

    // online: the room this device hosts (full state: stays on the host) and the seat this device holds as a guest
    loadHostRoom() {
      const r = read(K.host, null);
      if (!r || !r.code || !Array.isArray(r.seats)) return null;
      if (Date.now() - (r.at || 0) > HOST_ROOM_MAX_AGE) { write(K.host, null); return null; }
      return r;
    },
    saveHostRoom: room => write(K.host, room),
    loadGuestSession() { const s = read(K.guest, null); return s && s.code && s.token ? s : null; },
    saveGuestSession: s => write(K.guest, s),
  };
}
