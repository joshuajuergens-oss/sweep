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
   appear in the lobby on every screen.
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
- Nobody can see anyone else's hand or any face-down card: each device is
  only ever sent what that player is allowed to see, and the host checks
  every move.
- Messages: "No game found" (wrong code, or the host closed the game), "That
  game is full", "Game already started", "Reconnecting…" (the host is away).
- Online play needs the internet and uses PeerJS with its free public
  broker: no account and no cost, but some strict networks block it.

## For developers

```sh
npm test          # rules, hidden-information property test, bots, online rooms, storage, build  (node --test)
npm run e2e       # real browsers: iPhone 15, iPad Pro 11 upright + sideways (WebKit), Chromium; needs Playwright
npm run build     # dist/sweep-single.html: one self-contained single-player file
npm run serve     # python3 -m http.server
```

`npm run e2e` looks for Playwright in `PLAYWRIGHT_DIR` (a `node_modules`
folder). `SWEEP_PORT` picks the port for the test server. The real-PeerJS
test needs the internet and skips itself, saying so, if the broker cannot be
reached.

The code is plain ES modules in `js/`: a pure rules engine, bots that only
see a player's view, a swappable network transport, and a PWA shell. See
[docs/APP.md](docs/APP.md) for the layout and how to wrap it as an App Store /
Play Store app with Capacitor.
