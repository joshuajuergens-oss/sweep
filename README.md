# Sweep

A five-deck shedding card game for your phone or tablet. Play against bots,
or online with friends, each on their own device.

Open `index.html` through any web server, or visit the GitHub Pages site. No
build step, no accounts, no trackers. It can be added to the Home Screen
(Share, then "Add to Home Screen") and single-player then works offline.

## How to play online

1. **One person hosts.** On the start screen type your name, tap **Host
   online game**, pick how many seats (3 to 10) and how good the bots are,
   then **Create online game**.
2. **Share the code.** You get a 4-letter code (no I, L or O, so it is easy
   to read out) and a link. Tell the others the code, or send the link with
   **Copy link** / **Share**.
3. **Everyone else joins.** They open the link, or open the game, tap **Join
   with code**, type their name and the code, and tap **Join game**. They
   appear in the lobby on every screen. If the wrong person joined, or
   someone joined and then closed the game, the host taps **Remove** next to
   their name and the seat is free again.
4. **The host taps Start game.** Seats nobody took are played by bots.
5. **Play.** Same rules as against the bots. Only the host can deal the next
   round. Finished matches show up in **Past matches** on every device.

Good to know:

- The game runs on the host's device, so the host keeps the game open. If the
  host reloads or their phone locks, the game comes back with the same code
  and everyone reconnects by themselves.
- If your phone locks or you reload, you get your own seat and cards back.
- If someone drops out on their turn, everyone sees "Waiting for NAME". The
  host can tap **Let a bot play for NAME**; the seat goes back to the player
  when they return. The host can also do this from **Menu**, which shows who
  is connected.
- If a player taps **Leave game** during a match, a bot plays their seat for
  the rest of it (Menu shows "Left, bot is playing").
- If the host's device loses the internet, the host sees "No connection:
  others can't rejoin. Retrying…". The players who are already in keep
  playing; new players and anyone who dropped can get back in, with the same
  code, once the connection returns. It retries by itself, with pauses.
- Nobody can see anyone else's hand or any face-down card: each device is
  only ever sent what that player is allowed to see, and the host checks
  every move.
- Messages: "No game found" (wrong code, or the host closed the game), "That
  game is full", "Game already started", "Removed from the game" (the host
  freed your seat in the lobby), "Reconnecting…" (the host is away).
- The cards of an online game are shuffled with the device's secure random
  numbers, fresh for every deal.
- Online play needs the internet and uses PeerJS with its free public
  broker: no account and no cost, but some strict networks block it.

### Not yet tried on real phones

Online play is tested automatically in real browser engines over a test
connection, and over the real PeerJS service between two Chromium browsers.
It has **not** yet been proven between real iPhones / iPads (Safari), because
the test machine cannot open a WebRTC link from its Safari engine. Please try
this once by hand, two devices, ideally one on Wi-Fi and one on mobile data:

1. iPad hosts, iPhone joins with the link, then with the typed code.
2. Play a few turns each way; start the next round.
3. Lock the iPhone for 20 seconds on its turn: the iPad shows "Waiting for
   NAME"; unlock: the iPhone is back in its seat with the same cards.
4. On the iPad tap **Let a bot play for NAME**, then let the iPhone return.
5. Reload the iPad (the host): same code, the iPhone reconnects by itself.
6. Lock the iPad (the host) for 30 seconds, unlock: the game carries on.
7. Join from a third device with a wrong code: "No game found".

If step 1 fails on mobile data but works on Wi-Fi, the network blocks
WebRTC; see "Swapping the online transport" in docs/APP.md.

## For developers

```sh
npm test          # rules, hidden-information property test, bots, online rooms, storage, build  (node --test)
npm run e2e       # real browsers: iPhone 15, iPad Pro 11 upright + sideways, iPhone SE size (WebKit), Chromium; needs Playwright
npm run build     # dist/sweep-single.html: one self-contained single-player file
npm run serve     # python3 -m http.server
```

`npm run e2e` looks for Playwright in `PLAYWRIGHT_DIR` (a `node_modules`
folder). `SWEEP_PORT` picks the port for the test server. The real-PeerJS
tests need the internet and skip themselves, saying so, if the broker cannot
be reached. One of them closes the host's connection to the real broker in
the middle of a game and checks that the host retries only a few times, shows
the warning, the guest keeps playing, and the room is found again under the
same code afterwards. `tests/peer.test.mjs` checks the same with a stand-in
for PeerJS, with no internet needed.

The code is plain ES modules in `js/`: a pure rules engine, bots that only
see a player's view, a swappable network transport, and a PWA shell. See
[docs/APP.md](docs/APP.md) for the layout and how to wrap it as an App Store /
Play Store app with Capacitor.
