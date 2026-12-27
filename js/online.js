// Online play glue: picks the transport, wraps the host room and the guest
// client in the app's "session" shape, and draws the online screens (lobby,
// room panel, connection messages). Not part of the single-player build.
import { HostRoom } from './net/host.js';
import { GuestClient } from './net/guest.js';
import { makePeerTransport } from './net/peer.js';
import { hasBridge, makeBridgeTransport, cleanRoomCode } from './net/transport.js';
import { esc, segHTML, themeSegHTML, RULES_HTML } from './ui.js';

const LEVEL_NAMES = { easy: 'Easy', normal: 'Normal', sharp: 'Sharp', expert: 'Expert' };

export function createOnline({ storage }) {
  // ?transport=loopback is only honoured when a test runner has injected its bridge; players always get PeerJS.
  let wantLoopback = false;
  try { wantLoopback = new URL(location.href).searchParams.get('transport') === 'loopback'; } catch (e) { /* no url */ }
  const useLoopback = () => wantLoopback && hasBridge();
  const makeTransport = () => (useLoopback() ? makeBridgeTransport() : makePeerTransport());
  // tests may shorten the heartbeat: window.__sweepTiming = {pingMs, deadMs, ...}
  const timing = () => (typeof window !== 'undefined' && window.__sweepTiming) || undefined;

  function shareLink(code) {
    const u = new URL(location.href);
    u.search = ''; u.hash = '';
    u.searchParams.set('room', code);
    if (useLoopback()) u.searchParams.set('transport', 'loopback');
    return u.toString();
  }

  function host({ name, n, level, speed, saved, onUpdate, botDelayMs }) {
    const room = new HostRoom({
      makeTransport, name: (name || '').trim() || 'Host', n, level, speed, saved, botDelayMs, timing: timing(),
      botBudgetMs: botDelayMs === null || botDelayMs === undefined ? undefined : 0,
      save: snap => storage.saveHostRoom(snap), onUpdate,
    });
    room.open();
    return {
      kind: 'host', room, canDeal: true,
      view: () => room.view(), act: a => room.act(a), nextRound: () => room.nextRound(),
      again: () => room.again(), start: () => room.start(), setAuto: (i, on) => room.setAuto(i, on), kick: i => room.kick(i),
      info: () => ({ code: room.code, isHost: true, mySeat: 0, room: room.roomInfo(), status: room.net, error: room.error, ready: !!room.everOpen || room.resumed, tries: 0 }),
      pause() {}, resume() {}, stop: () => room.halt(), leave: () => room.close(),
    };
  }
  function join({ code, name, token, onUpdate }) {
    const client = new GuestClient({ makeTransport, code, name, token, timing: timing(), saveSession: s => storage.saveGuestSession(s), onUpdate });
    client.start();
    return {
      kind: 'guest', client, canDeal: false,
      view: () => client.view(), act: a => client.act(a), nextRound() {},
      info: () => ({ code: client.code, isHost: false, mySeat: client.seat, room: client.room, status: client.status, error: client.error, tries: client.tries, ready: true }),
      rejected: () => client.rejected, wake: () => client.wake(),
      pause() {}, resume() {}, stop: () => client.halt(), leave: () => client.leave(),
    };
  }

  // Which screen the connection state calls for (null = none: show the table).
  function screenKey(info) {
    if (info.status === 'ended') return 'ended:' + info.error;
    if (!info.isHost && info.status === 'reconnecting') return 'reconnecting:' + (info.tries >= 4 ? 'long' : 'short');
    if (info.isHost && !info.ready) return 'creating';
    if (!info.room) return 'joining';
    if (!info.room.started) return 'lobby';
    return null;
  }

  // controls: 'game' = bot hand-over buttons, 'lobby' = Remove buttons (host only), false = none
  function seatRows(info, controls) {
    return `<table class="seats">${info.room.seats.map((s, i) => {
      const you = i === info.mySeat ? ' (you)' : '';
      let dot = 'on', st = 'Online', btn = '';
      if (s.kind === 'host') st = 'Host';
      else if (s.kind === 'bot') { dot = 'bot'; st = 'Bot'; }
      else if (s.kind === 'open') { dot = 'open'; st = 'Open seat'; }
      else {
        if (!s.connected) { dot = ''; st = 'Away'; }
        if (s.auto) { dot = 'bot'; st = s.connected ? 'Bot is playing' : 'Away, bot is playing'; }
        if (s.left) { dot = 'bot'; st = 'Left, bot is playing'; }
        if (controls === 'lobby') btn = `<button data-kick="${i}" aria-label="Remove ${esc(s.name)}">Remove</button>`;
        else if (controls && !s.left) btn = s.auto ? `<button data-auto="0" data-seat="${i}">Give seat back</button>` : `<button data-auto="1" data-seat="${i}">Let a bot play</button>`;
      }
      const name = s.kind === 'open' ? '<span style="color:var(--dim)">Nobody yet</span>' : esc(s.name) + you;
      return `<tr class="${i === info.mySeat ? 'me' : ''}"><td><span class="dot ${dot}"></span>${name}</td><td class="st">${st}</td>${controls ? `<td class="n">${btn}</td>` : ''}</tr>`;
    }).join('')}</table>`;
  }
  const shareRow = info => `<div class="share"><input class="txt" id="sharelink" readonly value="${esc(shareLink(info.code))}" aria-label="Link to this game"><button id="copylink">Copy link</button>${typeof navigator !== 'undefined' && navigator.share ? '<button id="sharebtn">Share</button>' : ''}</div>`;
  const offline = info => (info.isHost && info.status !== 'online' ? `<p class="warn">${info.error === 'code-taken' ? 'This game code is still busy from before. Trying again…' : 'Can\'t reach the online game service. Check your internet connection. Trying again…'}</p>` : '');

  // The part of the lobby and of the Menu that changes while it is open (who is here, round, connection).
  // Only this part is redrawn on updates, so buttons, the armed "tap again" and open sections stay put.
  function liveHTML(where, info, view) {
    if (where === 'lobby') {
      const open = info.room.seats.filter(s => s.kind === 'open').length;
      const bots = open ? `${open} open seat${open === 1 ? '' : 's'}: anyone not here at the start is a ${LEVEL_NAMES[info.room.level] || ''} bot.` : 'Every seat is taken.';
      return `${offline(info)}${seatRows(info, info.isHost ? 'lobby' : false)}<p>${bots}</p>`;
    }
    return `<p>${view ? `Round ${view.round} of ${view.rounds}. ` : ''}${info.isHost ? 'You are the host: the game runs on this device, so keep it open.' : 'Online game.'}</p>${offline(info)}${seatRows(info, info.isHost ? 'game' : false)}`;
  }

  function screenHTML(key, info) {
    const [kind, why] = key.split(':');
    const code = `<span class="code">${esc(info.code)}</span>`;
    if (kind === 'creating') return `<h2>Creating game…</h2><p>Getting a game code.</p>${offline(info)}<button class="ghost" id="leave">Cancel</button>`;
    if (kind === 'joining') return `<h2>Joining ${code}…</h2><p>Connecting to the host.</p><button class="ghost" id="leave">Cancel</button>`;
    if (kind === 'reconnecting') {
      return `<h2>Reconnecting…</h2><p>${why === 'long'
        ? 'Still can\'t reach the host. They may have closed the game or lost their connection. This keeps trying, and your seat is saved.'
        : 'Lost the connection to the host. Getting back in; your seat is saved.'}</p><button class="ghost" id="leave">Leave game</button>`;
    }
    if (kind === 'ended') {
      const M = {
        'no-room': ['No game found', `There is no game with the code ${code} right now. Check the code with the host, and make sure they still have the game open.`, true],
        full: ['That game is full', 'All the seats are taken. Ask the host to make a game with more seats.', false],
        started: ['Game already started', 'That game is already being played, so new players can\'t join it.', false],
        closed: ['Game closed', 'The host closed the game.', false],
        removed: ['Removed from the game', 'The host took you out of this game before it started. You can join again with the code.', false],
        replaced: ['Opened somewhere else', 'Your seat in this game was opened in another tab or on another device.', false],
        network: ['Can\'t connect', 'Could not reach the online game service or the host. Check your internet connection and try again.', true],
      };
      const [title, text, again] = M[why] || M.network;
      return `<h2>${title}</h2><p>${text}</p>${again ? '<button class="big" id="retryjoin">Try again</button>' : ''}<button class="${again ? 'ghost' : 'big'}" id="endok">OK</button>`;
    }
    // lobby
    return `<h2>Online game</h2><p>${info.isHost ? 'Tell the others this code, or send them the link.' : 'You\'re in! Waiting for the host to start the game.'}</p>
    <div class="bigcode" id="roomcode">${esc(info.code)}</div>${info.isHost ? shareRow(info) : ''}<div id="live">${liveHTML('lobby', info)}</div>
    ${info.isHost ? '<button class="big" id="startgame">Start game</button><button class="ghost" id="leave">Close game</button>' : '<button class="ghost" id="leave">Leave game</button>'}`;
  }

  // The Menu screen during an online game.
  function roomHTML(info, view, opts) {
    return `<h2>Game <span class="code">${esc(info.code)}</span></h2><div id="live">${liveHTML('room', info, view)}</div>
    ${info.isHost ? shareRow(info) : ''}
    <button class="big" id="resume">Back to game</button>
    ${themeSegHTML(opts.theme)}<label>Number size</label>${segHTML('big', [['false', 'Normal'], ['true', 'Large']], opts.big)}
    <label>Card animations</label>${segHTML('anim', [['true', 'On'], ['false', 'Off']], opts.anim)}
    <button class="ghost" id="hist">Past matches</button>
    <button class="ghost" id="leave">${info.isHost ? 'Close game for everyone' : 'Leave game'}</button>${RULES_HTML}`;
  }

  async function share(native, code, button) {
    const url = shareLink(code);
    const done = text => { const old = button.textContent; button.textContent = text; setTimeout(() => { button.textContent = old; }, 1500); };
    if (native && navigator.share) { try { await navigator.share({ title: 'Sweep', text: `Join my Sweep game: code ${code}`, url }); } catch (e) { /* cancelled */ } return; }
    try { await navigator.clipboard.writeText(url); done('Copied!'); }
    catch (e) {
      const i = document.getElementById('sharelink');
      if (i) { i.focus(); i.select(); try { document.execCommand('copy'); done('Copied!'); } catch (e2) { done('Select and copy'); } }
    }
  }

  return { host, join, screenKey, screenHTML, roomHTML, liveHTML, share, shareLink, cleanCode: cleanRoomCode };
}
