# Sweep as an app

The website is already built like an app: plain ES modules, no build step, a
PWA shell, and every device-specific thing (storage, network) behind a small
interface. This page says how to turn it into an App Store / Play Store app
with Capacitor, and how to swap the online transport.

## How the code is laid out

| File | What it is | Depends on |
| --- | --- | --- |
| `js/engine.js` | The rules. Pure: no DOM, no timers, no network. The whole game is one JSON object (the seeded RNG state included). A deal can also be driven by a list of numbers passed in (`entropy`): the online host passes `crypto.getRandomValues` numbers for every deal, so the deck cannot be worked out from a seed. Actions are data: `{type:'play',rank,count}`, `{type:'flip',index}`, `{type:'add',count}`, `{type:'pickup',rank}`. `viewFor(state, seat)` is the only thing a player may see. | nothing |
| `js/bots.js` | Easy / Normal / Sharp / Expert. Takes a player **view**, returns an action. | engine |
| `js/table.js` | Runs one game: applies actions, lets bots play their seats on a timer. | engine, bots |
| `js/storage.js` | Everything kept on the device (options, saved game, past matches, online room, seat ticket). `createStorage(backend)` takes any object with `getItem/setItem/removeItem`. | engine |
| `js/ui.js` | Draws the table from a view. | engine |
| `js/app.js` | Screens, taps, start-up. Online play is passed in, not imported. | engine, bots, table, ui |
| `js/net/transport.js` | The transport interface, room codes, and the in-memory loopback transport. | nothing |
| `js/net/peer.js` | The PeerJS transport (the only file that knows PeerJS). | transport |
| `js/net/host.js`, `js/net/guest.js` | The room: host checks every action with the engine and sends each guest only its own view; guests reconnect with a seat token. | engine, table, bots, transport |
| `js/online.js` | Picks the transport and draws the lobby / room screens. | net, ui |
| `js/main.js` | Website entry: app + online + service worker. | |
| `js/main-single.js` | Entry for the one-file single-player build. | |
| `sw.js`, `manifest.webmanifest`, `icons/` | The PWA: installable, single-player works offline. | |

Tests: `npm test` (rules, hidden-information property test, bots, rooms,
storage, build) and `npm run e2e` (real browsers). `npm run build` writes
`dist/sweep-single.html`.

House rules for `js/` (the single-file builder depends on them): only
`import { a, b } from './file.js'`, only `export` in front of a declaration,
and no two modules with the same top-level name.

## Capacitor: the concrete path

Capacitor wraps a folder of web files in a native iOS / Android shell. This
repo *is* that folder.

1. One time, on a Mac with Xcode (and Android Studio for Android):

   ```sh
   npm init -y                       # only if package.json should hold the deps
   npm i @capacitor/core @capacitor/ios @capacitor/android
   npm i -D @capacitor/cli
   npx cap init Sweep com.example.sweep --web-dir www
   ```

2. Copy the web files into `www/` (a 5-line script: `index.html`, `css/`,
   `js/`, `icons/`, `manifest.webmanifest`; leave out `sw.js`, `tests/`,
   `e2e/`, `tools/`, `docs/`, `dist/`). Then:

   ```sh
   npx cap add ios && npx cap add android
   npx cap sync
   npx cap open ios        # build and run from Xcode
   ```

3. Ship through Xcode / Play Console as usual (needs the paid Apple and
   Google developer accounts: that is the first point where money or an
   account is involved, nothing before it).

### What stays exactly as it is

- `engine.js`, `bots.js`, `table.js`, `ui.js`, `app.js`, `net/host.js`,
  `net/guest.js`, `net/transport.js`, the CSS, the tests.
- The layouts: they already handle iPhone and iPad, upright and sideways, and
  the notch (`env(safe-area-inset-*)`, `viewport-fit=cover`).

### What changes

| Thing | On the website | In the app | Where |
| --- | --- | --- | --- |
| Service worker | registered in `js/main.js` | not needed (files are inside the app). iOS serves the app from `capacitor://localhost`, Android from `https://localhost`, so a protocol check alone would still register it on Android; `main.js` therefore also checks `window.Capacitor.isNativePlatform()` and skips registration in any native shell. Leave `sw.js` out of `www/` if you like. | `js/main.js` |
| Fonts | Rubik from Google Fonts | bundle the font files and a local `@font-face` so the first run works offline | `index.html`, `css/` |
| PeerJS library | loaded from unpkg on first online use | copy `peerjs.min.js` into `www/js/vendor/` and point `PEERJS_URL` at it (store review dislikes remote code) | `js/net/peer.js` |
| Share link | `https://<site>/?room=ABCD` | keep the https link and add it as a Universal Link / App Link so it opens the app; in the app call `@capacitor/share` instead of `navigator.share` | `js/online.js` (`shareLink`, `share`) |
| Opening a link | `?room=` read from `location` at start-up | also listen to `App.addListener('appUrlOpen')` and call the same join path | `js/app.js` (`boot`) |

### What to swap (optional, each is one small adapter)

- **Storage.** `localStorage` works inside Capacitor, but iOS may clear it
  when the phone is very full. For safety pass another backend:

  ```js
  // Capacitor Preferences is async; keep a synchronous cache in front of it.
  import { Preferences } from '@capacitor/preferences';
  const cache = new Map();
  for (const k of (await Preferences.keys()).keys) cache.set(k, (await Preferences.get({ key: k })).value);
  const backend = {
    getItem: k => (cache.has(k) ? cache.get(k) : null),
    setItem: (k, v) => { cache.set(k, v); Preferences.set({ key: k, value: v }); },
    removeItem: k => { cache.delete(k); Preferences.remove({ key: k }); },
  };
  startApp({ storage: createStorage(backend), online });
  ```

- **Keep the screen on** while hosting: `@capacitor-community/keep-awake` in
  the host session (the host device runs the game, so it should not sleep).
- **Haptics / sounds**: call them from `ui.js` `runFx` and `toast`.

## Swapping the online transport

The game only uses this interface (`js/net/transport.js`):

```js
const t = makeTransport();
await t.connect({ role: 'host' | 'guest', code });  // rejects with err.code: 'no-room' | 'code-taken' | 'network' | 'timeout'
t.send(peerId, msg);            // plain JSON; a guest's only peer is 'host'
t.onMessage((peerId, msg) => {});
t.onPeerJoin(peerId => {});
t.onPeerLeave(peerId => {});
t.onDown(() => {});             // optional: the whole link died
t.onStatus(status => {});       // optional, host: 'offline' | 'online' (see below)
t.close();
```

`onStatus` is for a wire where finding the room and talking to the people in
it are two separate things, as with PeerJS (broker + direct links). The
transport reports `'offline'` when the host can no longer be FOUND (new
players and rejoiners cannot get in) although the guests who are in are
still connected, and `'online'` when it is back. The room (`HostRoom`) then
drops nobody; it only sets `roomInfo().net`, which shows the host "No
connection: others can't rejoin. Retrying…" at the table and a warning in
the lobby. The transport does the retrying itself and must pause between
tries: `peer.js` waits 1, 2, 4, 8, then 15 seconds (`BROKER_BACKOFF_MS`),
keeps at most one try pending, tries at once when the device says it is back
online, and stops in `close()`. `onDown` stays for "everything is gone, make
me a new transport"; `HostRoom` also spaces those tries out (2, 4, 8, 16 s).
A transport with one server connection for everything (the WebSocket example
below) does not need `onStatus`: when the socket dies, emit `down`.
`tests/peer.test.mjs` runs `peer.js` against a fake PeerJS whose broker can
be cut; `LoopbackHub.setFrontDoor(code, up)` does the same for loopback tests.

One transport object is one connection attempt; to reconnect the room code
makes a new one. Heartbeats, seat tokens, reconnects and validation live
above the transport (in `host.js` / `guest.js`), so a new transport gets them
for free. To use another wire, write one file with that shape and return it
from `makeTransport` in `js/online.js`. Nothing else changes, and
`tests/room.test.mjs` shows how to run the whole room logic against it.

**WebSocket relay** (a tiny server you run; most reliable on bad networks):

```js
export function makeWsTransport(url) {
  const em = makeEmitter(); let ws;
  return {
    connect: ({ role, code }) => new Promise((resolve, reject) => {
      ws = new WebSocket(`${url}?role=${role}&room=${code}`);
      ws.onopen = () => {};                       // wait for the server's verdict
      ws.onmessage = e => {
        const m = JSON.parse(e.data);
        if (m.sys === 'ok') resolve();
        else if (m.sys === 'error') reject(transportError(m.code));   // 'no-room' | 'code-taken'
        else if (m.sys === 'join') em.emit('join', m.peer);
        else if (m.sys === 'leave') em.emit('leave', m.peer);
        else em.emit('message', m.from, m.msg);
      };
      ws.onerror = () => reject(transportError('network'));
      ws.onclose = () => em.emit(role === 'host' ? 'down' : 'leave', 'host');
    }),
    send: (to, msg) => ws.send(JSON.stringify({ to, msg })),
    onMessage: f => em.on('message', f), onPeerJoin: f => em.on('join', f),
    onPeerLeave: f => em.on('leave', f), onDown: f => em.on('down', f),
    close: () => ws && ws.close(),
  };
}
```

The server only forwards `{to, msg}` between the host socket and the guest
sockets of one room. It never needs to understand the game, and because the
host sends each guest only that guest's view, the relay never carries anyone
else's cards to a guest either.

**Firebase Realtime Database** (no server of your own; needs a Firebase
project, so an account): `rooms/<code>/host` holds a presence flag
(`onDisconnect().remove()`; missing = `'no-room'`, already there =
`'code-taken'`); each guest pushes messages to `rooms/<code>/toHost/<guestId>`
and listens on `rooms/<code>/toGuest/<guestId>`; the host listens with
`onChildAdded` on `toHost` (first message from a new id = `onPeerJoin`) and a
guest's `onDisconnect` marker = `onPeerLeave`. Database rules should let a
client read only its own `toGuest/<guestId>` branch.

## Things to know before going bigger

- **The host is the server.** If the host closes the app the game pauses;
  when they come back the room returns with the same code (it is saved on
  their device) and guests rejoin by themselves. A dedicated server would
  remove that dependency: run `HostRoom` in Node (it has no DOM in it) with
  all seats as guests, behind the WebSocket transport above.
- **Trust.** Guests cannot see hidden cards or make illegal moves (the host
  checks everything). The host device does hold the full state; a host who
  opens devtools could look. Fine for family games; a public ranked game
  needs the dedicated server.
- **Heartbeat.** Guests ping the host; the host drops a seat that has been
  silent for `deadMs`. A ping from a connection the host no longer counts as
  seated is answered with `not-joined` (never `pong`), which makes that guest
  reconnect with its seat token; and a host that was itself asleep skips one
  check so it does not drop everybody on waking. Both are covered in
  `tests/room.test.mjs`; keep them when writing a new transport or server.
- **Leaving for good.** A guest who taps Leave during a match gives up the
  seat ticket; the seat is marked `left`, saved with the room, and stays
  with a bot (the host gets no "Give seat back" button for it).
- **Room codes** are 4 letters (about 280,000 codes). Anyone who guesses a
  code during the lobby can take an open seat; after the start nobody new
  gets in. Use longer codes (`CODE_LENGTH`) if the game is ever public.
- **The free PeerJS broker** has no uptime promise and WebRTC can fail on
  strict networks (some mobile carriers and offices). The public broker also
  hands out PeerJS's free TURN relay. For a store app, plan on the WebSocket
  transport or your own PeerServer + TURN.
