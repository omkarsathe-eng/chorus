import { ServerClock, LocalClock } from './clock.js';
import { SyncPlayer, TEST_TRACK } from './player.js';
import { hostParty, GuestLink } from './net.js';

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------- settings */

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem('chorus.' + key); return v === null ? fallback : v; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('chorus.' + key, String(value)); } catch { /* private mode */ }
  },
};
// Which room this tab is hosting, so a reload brings the same room back.
const hosting = {
  get() { try { return sessionStorage.getItem('chorus.hosting'); } catch { return null; } },
  set(code) { try { sessionStorage.setItem('chorus.hosting', code); } catch { /* ignore */ } },
  clear() { try { sessionStorage.removeItem('chorus.hosting'); } catch { /* ignore */ } },
};

function defaultName() {
  const ua = navigator.userAgent;
  const base = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Macintosh/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'PC' : 'Phone';
  return `${base} ${10 + Math.floor(Math.random() * 90)}`;
}

let myName = store.get('name', '') || defaultName();
store.set('name', myName);

/* ---------------------------------------------------------------- state */

let roomCode = null;
let link = null;          // HostLink or GuestLink
let isHost = false;
let connState = 'idle';   // connecting | connected | reconnecting | host-missing | signal-lost
let session = 0;          // bumps on every enter/leave, to ignore stale callbacks
let myId = null;
let roomState = null;
let tracks = [];
let peers = [];
let readySentSeq = -1;
const bytes = new Map();      // trackId -> Promise<ArrayBuffer> (the compressed file)
const progress = new Map();   // trackId -> download fraction

const serverClock = new ServerClock((msg) => send(msg));
const localClock = new LocalClock();
let clock = serverClock;
const player = new SyncPlayer(clock);
player.setNudge(Number(store.get('nudge', 0)) || 0);

window.__chorus = {
  player,
  get clock() { return clock; },
  get state() { return roomState; },
  get tracks() { return tracks; },
  get code() { return roomCode; },
  get connState() { return connState; },
};

/* -------------------------------------------------------------- routing */

const basePath = location.pathname;
const codeFromUrl = () => {
  const c = new URLSearchParams(location.search).get('r');
  return c && /^[A-Za-z0-9]{4,8}$/.test(c) ? c.toUpperCase() : null;
};
const roomUrl = (code) => `${basePath}?r=${code}`;

function route() {
  const code = codeFromUrl();
  if (!code) showHome();
  else if (hosting.get() === code) startHosting(code);
  else joinRoom(code);
}

window.addEventListener('popstate', route);

function showHome(error = '') {
  leaveRoom();
  $('room').hidden = true;
  $('unlock').hidden = true;
  $('invite').hidden = true;
  $('endSheet').hidden = true;
  $('home').hidden = false;
  $('homeError').textContent = error;
  document.title = 'Chorus';
}

function goHome(error = '') {
  if (location.search) history.pushState(null, '', basePath);
  showHome(error);
}

function showRoomScreen(code) {
  $('home').hidden = true;
  $('room').hidden = false;
  $('roomCode').textContent = code || '····';
  $('unlockCode').textContent = code || '';
  document.title = code ? `Chorus · ${code}` : 'Chorus';
}

function setStatus(s) {
  connState = s;
  if (!isHost) {
    if (s === 'connected') {
      serverClock.start();
      sendStatus();
    } else {
      serverClock.stop();
    }
  }
  render();
}

async function startHosting(preferred) {
  leaveRoom();
  const my = ++session;
  isHost = true;
  clock = localClock;
  player.clock = clock;
  showRoomScreen(preferred);
  connState = 'connecting';
  render();
  try {
    const l = await hostParty({
      code: preferred,
      name: myName,
      onMessage: (m) => my === session && onMessage(m),
      onStatus: (s) => my === session && setStatus(s),
    });
    if (my !== session) return l.close();
    link = l;
    roomCode = l.code;
    hosting.set(l.code);
    history.replaceState(null, '', roomUrl(l.code));
    showRoomScreen(l.code);
    setStatus('connected');
    sendStatus();
    prepareTracks();
    return l;
  } catch (e) {
    if (my !== session) return null;
    hosting.clear();
    goHome(explain(e));
    return null;
  }
}

async function joinRoom(code) {
  leaveRoom();
  const my = ++session;
  isHost = false;
  clock = serverClock;
  player.clock = clock;
  roomCode = code;
  showRoomScreen(code);
  const l = new GuestLink(code, {
    name: myName,
    onMessage: (m) => my === session && onMessage(m),
    onStatus: (s) => my === session && setStatus(s),
  });
  link = l;
  try {
    await l.start();
  } catch (e) {
    if (my !== session) return;
    l.close();
    link = null;
    goHome(explain(e, code));
  }
}

function leaveRoom() {
  session++;
  if (link) link.close();
  link = null;
  serverClock.stop();
  roomCode = null;
  connState = 'idle';
  roomState = null;
  tracks = [];
  peers = [];
  myId = null;
  readySentSeq = -1;
  bytes.clear();
  progress.clear();
  player.setState({ trackId: null, playing: false, pending: false, anchorPos: 0, anchorServer: 0, cutAt: 0, seq: -1 });
}

function explain(e, code) {
  switch (e?.type) {
    case 'peer-unavailable':
      return `No party called ${code} right now. Check the code, and make sure the host's phone has Chorus open with the screen on.`;
    case 'browser-incompatible':
      return 'This browser can\'t connect to other phones. Try Chrome or Safari.';
    case 'timeout':
      return code
        ? `Couldn't connect to party ${code}. Check that both phones are online and try again.`
        : 'Couldn\'t reach the connection service. Check your internet and try again.';
    case 'network': case 'server-error': case 'socket-error': case 'socket-closed':
      return 'Couldn\'t reach the connection service. Check your internet and try again.';
    default:
      return 'Something went wrong while connecting. Try again.';
  }
}

/* ------------------------------------------------------------- messages */

function send(msg) {
  if (link) link.send(msg);
}

function cmd(action, extra = {}) {
  send({ t: 'cmd', action, ...extra });
}

function onMessage(msg) {
  switch (msg.t) {
    case 'pong':
      clock.onPong(msg);
      break;
    case 'welcome':
      myId = msg.id;
      sendStatus();
      break;
    case 'state':
      roomState = msg.state;
      tracks = msg.tracks;
      for (const id of [...bytes.keys()]) if (!tracks.some((t) => t.id === id)) bytes.delete(id);
      player.setState(roomState);
      prepareTracks();
      render();
      break;
    case 'peers':
      peers = msg.peers;
      renderDevices();
      renderBanner();
      break;
    case 'ended':
      if (!isHost) goHome('The host ended the party.');
      break;
    default:
  }
}

function sendStatus() {
  const st = roomState;
  send({
    t: 'status',
    name: myName,
    audio: player.running,
    rtt: Number.isFinite(clock.rtt) ? Math.round(clock.rtt * 10) / 10 : null,
    unc: Number.isFinite(clock.uncertainty) ? Math.round(clock.uncertainty * 100) / 100 : null,
    err: player.errorMs !== null && st?.playing ? Math.round(player.errorMs * 10) / 10 : null,
    nudge: player.nudgeMs,
    loaded: st?.trackId && player.has(st.trackId) ? st.trackId : null,
  });
}
setInterval(sendStatus, 2000);

/* ---------------------------------------------------- download + decode */

function fetchBytes(id) {
  if (!bytes.has(id)) {
    const p = link.fetchTrack(id, (f) => {
      progress.set(id, f);
      renderBanner();
    });
    p.catch(() => bytes.delete(id)).finally(() => progress.delete(id));
    bytes.set(id, p);
  }
  return bytes.get(id);
}

// Download the current and the next song, and decode them once sound is on.
function prepareTracks() {
  const st = roomState;
  if (!st || !link) return;
  const idx = tracks.findIndex((t) => t.id === st.trackId);
  const ids = [];
  if (idx >= 0) ids.push(tracks[idx].id);
  const next = tracks[idx + 1];
  if (next) ids.push(next.id);
  for (const id of ids) fetchBytes(id);
  if (!player.ctx) return;
  player.keepOnly(ids);
  for (const id of ids) {
    if (player.has(id)) continue;
    player.decode(id, fetchBytes(id)).then((buf) => {
      const t = tracks.find((x) => x.id === id);
      if (t && !t.exact) send({ t: 'duration', trackId: id, duration: buf.duration, exact: true });
      maybeReady();
      sendStatus();
      render();
    }, () => {
      if (!bytes.has(id)) return; // download interrupted; we'll try again
      const t = tracks.find((x) => x.id === id);
      if (t) toast(`This phone can't play “${t.name}”. Try an MP3 or M4A file.`);
    });
  }
  maybeReady();
}

function maybeReady() {
  const st = roomState;
  if (st && st.pending && player.running && player.has(st.trackId) && readySentSeq !== st.seq) {
    readySentSeq = st.seq;
    send({ t: 'ready', seq: st.seq });
  }
}

/* ---------------------------------------------------- unlocking sound */

let silentAudio = null;
let wakeLock = null;
let awakeVideo = null;

function unlockAudio() {
  const p = player.unlock();
  player.setVolume(Number(store.get('volume', 1)));
  // Older iPhones: a playing <audio> element moves Web Audio to the media
  // channel, so the silent switch no longer mutes it.
  if (!navigator.audioSession && /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document) {
    if (!silentAudio) {
      silentAudio = new Audio(silentWavUrl());
      silentAudio.loop = true;
      silentAudio.setAttribute('playsinline', '');
    }
    silentAudio.play().catch(() => {});
  }
  keepAwake();
  return Promise.resolve(p).then(() => {
    prepareTracks();
    sendStatus();
    maybeReady();
    render();
  });
}

function silentWavUrl() {
  const sr = 8000;
  const n = sr / 2;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

async function keepAwake() {
  if ('wakeLock' in navigator) {
    try {
      if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock.request('screen');
      return;
    } catch { /* fall through */ }
  }
  // No Wake Lock: a tiny muted looping video keeps most phones from dimming.
  if (!awakeVideo) {
    awakeVideo = document.createElement('video');
    awakeVideo.src = 'keep-awake.mp4';
    awakeVideo.muted = true;
    awakeVideo.loop = true;
    awakeVideo.playsInline = true;
    awakeVideo.setAttribute('muted', '');
    awakeVideo.setAttribute('playsinline', '');
    awakeVideo.className = 'keep-awake';
    document.body.appendChild(awakeVideo);
  }
  awakeVideo.play().catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !link) return;
  keepAwake();
  if (player.ctx && !player.running) player.ctx.resume().catch(() => {});
});

/* ------------------------------------------------------------- uploads */

let uploadChain = Promise.resolve();

function uploadFiles(files) {
  for (const file of files) uploadChain = uploadChain.then(() => uploadOne(file));
}

async function uploadOne(file) {
  const row = document.createElement('div');
  row.className = 'upload';
  row.innerHTML = '<div class="upload-name"></div><div class="upload-bar"><div></div></div>';
  row.querySelector('.upload-name').textContent = isHost ? `Adding ${file.name}` : `Sending ${file.name} to the host`;
  const bar = row.querySelector('.upload-bar div');
  $('uploads').appendChild(row);
  try {
    if (!link) throw new Error('not connected');
    const track = await link.uploadTrack(file, myName, (f) => { bar.style.width = `${f * 100}%`; });
    bytes.set(track.id, file.arrayBuffer()); // no need to download our own file
    readDuration(file).then((d) => d && send({ t: 'duration', trackId: track.id, duration: d, exact: false }));
    row.remove();
    prepareTracks();
  } catch (e) {
    row.classList.add('failed');
    row.querySelector('.upload-name').textContent = `${file.name}: ${e.message || 'could not add it'}`;
    setTimeout(() => row.remove(), 6000);
  }
}

function readDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    const done = (d) => { URL.revokeObjectURL(url); resolve(Number.isFinite(d) && d > 0 ? d : null); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(null);
    setTimeout(() => done(null), 10000);
    a.src = url;
  });
}

/* ---------------------------------------------------------- rendering */

const fmt = (s) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
const signed = (ms) => {
  const v = Math.abs(ms) < 0.05 ? 0 : ms;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} ms`;
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function currentTrack() {
  if (!roomState?.trackId) return null;
  if (roomState.trackId === TEST_TRACK) return { id: TEST_TRACK, name: 'Sync test', duration: null };
  return tracks.find((t) => t.id === roomState.trackId) || null;
}

function trackDuration(t) {
  return t?.duration || player.buffers.get(t?.id)?.duration || 0;
}

function render() {
  if ($('room').hidden) return;
  renderNowPlaying();
  renderQueue();
  renderDevices();
  renderBanner();
  $('hostNote').hidden = !isHost || !roomCode;
}

function renderNowPlaying() {
  const st = roomState;
  const t = currentTrack();
  const playing = !!st?.playing;
  $('playIcon').toggleAttribute('hidden', playing);
  $('pauseIcon').toggleAttribute('hidden', !playing);
  $('playBtn').setAttribute('aria-label', playing ? 'Pause' : 'Play');

  if (!t) {
    $('trackTitle').textContent = tracks.length ? 'Ready when you are' : 'Nothing playing';
    $('trackSub').textContent = tracks.length ? 'Press play to start the queue' : 'Add a song to get started';
  } else if (t.id === TEST_TRACK) {
    $('trackTitle').textContent = 'Sync test';
    $('trackSub').textContent = 'Every phone should beep as one';
  } else {
    const idx = tracks.indexOf(t);
    $('trackTitle').textContent = t.name;
    $('trackSub').textContent = `Song ${idx + 1} of ${tracks.length}${t.addedBy ? ` · added by ${t.addedBy}` : ''}`;
  }
  $('queueCount').textContent = tracks.length ? tracks.length : '';
}

function renderBanner() {
  const b = $('banner');
  const st = roomState;
  let text = '';
  let cls = '';
  if (connState === 'connecting') text = isHost ? 'Starting the party…' : 'Connecting to the host’s phone…';
  else if (connState === 'reconnecting') { text = 'Lost the host’s phone. Reconnecting…'; cls = 'warn'; }
  else if (connState === 'host-missing') { text = 'The host’s phone isn’t answering. Is Chorus still open on it with the screen on?'; cls = 'warn'; }
  else if (connState === 'signal-lost') { text = 'Offline. Phones already here keep playing, but new ones can’t join until you’re back online.'; cls = 'warn'; }
  else if (st?.pending) {
    const listening = peers.filter((p) => p.audio);
    const ready = listening.filter((p) => p.ready).length;
    text = `Getting every phone ready… ${ready}/${listening.length || 1}`;
  } else if (st?.playing && st.trackId && st.trackId !== TEST_TRACK && !player.has(st.trackId) && player.running) {
    const f = progress.get(st.trackId);
    text = `Downloading the song${f ? ` (${Math.round(f * 100)}%)` : ''}… this phone joins in when it’s ready`;
  }
  b.textContent = text;
  b.className = `banner ${cls}`;
  b.hidden = !text;
}

function renderQueue() {
  const ul = $('queue');
  if (!tracks.length) {
    ul.innerHTML = '<li class="empty">No songs yet. Anyone in the party can add some.</li>';
    return;
  }
  ul.innerHTML = tracks.map((t, i) => {
    const cur = roomState?.trackId === t.id;
    const info = [t.duration ? fmt(t.duration) : null, `${(t.size / 1048576).toFixed(1)} MB`, t.addedBy].filter(Boolean).join(' · ');
    return `<li class="track${cur ? ' current' : ''}" data-id="${esc(t.id)}">
      <span class="track-num">${cur && roomState.playing ? '♪' : i + 1}</span>
      <button class="track-main" data-act="select"><div class="track-name">${esc(t.name)}</div><div class="track-info">${esc(info)}</div></button>
      <span class="track-actions">
        ${i > 0 ? '<button class="icon-btn" data-act="up" aria-label="Move up"><svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg></button>' : ''}
        <button class="icon-btn" data-act="remove" aria-label="Remove"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </span>
    </li>`;
  }).join('');
}

function renderDevices() {
  const ul = $('devices');
  $('deviceCount').textContent = peers.length || '';
  if (!roomCode) {
    ul.innerHTML = '';
    return;
  }
  const list = [...peers].sort((a, b) => (b.id === myId) - (a.id === myId) || (b.host - a.host));
  const playing = roomState?.playing && !roomState.pending;
  ul.innerHTML = list.map((p) => {
    const state = !p.audio ? 'Hasn’t tapped “Join” yet' : p.ready ? 'Ready' : roomState?.trackId ? 'Loading song…' : 'Ready';
    const bits = [state];
    if (!p.host && Number.isFinite(p.unc)) bits.push(`clock ±${p.unc.toFixed(1)} ms`);
    if (p.nudge) bits.push(`${p.nudge > 0 ? '+' : ''}${p.nudge} ms comp.`);
    const dot = !p.audio ? '' : p.ready || !roomState?.trackId ? 'ok' : 'warn';
    const err = playing && Number.isFinite(p.err) ? signed(p.err) : '';
    return `<li class="device">
      <span class="device-dot ${dot}"></span>
      <div class="device-main">
        <div class="device-name">${esc(p.name)} ${p.host ? '<span class="host-badge">Host</span>' : ''}${p.id === myId ? '<span class="you">(this phone)</span>' : ''}</div>
        <div class="device-info">${esc(bits.join(' · '))}</div>
      </div>
      <span class="device-err" title="Drift from the party clock">${err}</span>
    </li>`;
  }).join('');
}

function renderSync() {
  const pill = $('syncPill');
  let cls = 'bad';
  let text = 'Offline';
  if (connState === 'connecting') { cls = 'warn'; text = 'Connecting'; }
  else if (connState === 'reconnecting' || connState === 'host-missing') { cls = 'bad'; text = 'Host lost'; }
  else if (connState === 'connected' || connState === 'signal-lost') {
    if (!clock.ready) { cls = 'warn'; text = 'Syncing…'; }
    else if (!player.running) { cls = 'warn'; text = 'Sound off'; }
    else if (isHost) {
      const err = roomState?.playing && player.errorMs !== null ? Math.abs(player.errorMs) : 0;
      cls = 'ok';
      text = err > 1 ? `Hosting ±${err.toFixed(1)} ms` : 'Hosting';
    } else {
      const err = roomState?.playing && player.errorMs !== null ? Math.abs(player.errorMs) : 0;
      const unc = Math.max(clock.uncertainty, err);
      cls = unc < 10 ? 'ok' : 'warn';
      text = `Synced ±${unc < 10 ? unc.toFixed(1) : Math.round(unc)} ms`;
    }
  }
  pill.className = `sync-pill ${cls}`;
  $('syncText').textContent = text;

  const stats = [
    ['Role', isHost ? 'Host (the party clock)' : 'Guest'],
    ['Clock accuracy', isHost ? 'exact' : Number.isFinite(clock.uncertainty) ? `±${clock.uncertainty.toFixed(1)} ms` : '…'],
    ['Round trip to host', isHost ? '–' : Number.isFinite(clock.rtt) ? `${clock.rtt.toFixed(1)} ms` : '…'],
    ['Speaker latency', player.outputLatency !== null ? `${(player.outputLatency * 1000).toFixed(1)} ms (${player.clockSource})` : '…'],
    ['Live drift', player.errorMs !== null && roomState?.playing ? signed(player.errorMs) : '–'],
    ['Speed correction', player.current?.rate ? `${((player.current.rate - 1) * 100).toFixed(2)}%` : '–'],
    ['Sample rate', player.ctx ? `${player.ctx.sampleRate} Hz` : '–'],
  ];
  $('stats').innerHTML = stats.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

/* ------------------------------------------------ animation + visuals */

let seeking = null;
let notRunningSince = 0;
const freq = new Uint8Array(256);
const viz = $('viz');
const vctx = viz.getContext('2d');
let lastSyncRender = 0;

function frame(ts) {
  requestAnimationFrame(frame);
  if ($('room').hidden) return;

  // Tap-to-join overlay, after a short grace period so it doesn't flash.
  if (player.running) notRunningSince = 0;
  else if (!notRunningSince) notRunningSince = ts;
  const showUnlock = !player.running && (!player.ctx || ts - notRunningSince > 700);
  $('unlock').hidden = !showUnlock;
  $('unlockBtn').textContent = player.ctx ? 'Tap to resume sound' : 'Tap to join';

  const t = currentTrack();
  const dur = trackDuration(t);
  let pos = player.audiblePosition();
  if (t?.id === TEST_TRACK) pos %= 4;
  if (seeking !== null) pos = seeking;
  const shown = dur ? Math.min(pos, dur) : pos;
  const pct = dur ? (shown / dur) * 100 : 0;
  $('progressFill').style.width = `${pct}%`;
  $('progressKnob').style.left = `${pct}%`;
  $('timeNow').textContent = fmt(shown);
  $('timeTotal').textContent = t?.id === TEST_TRACK ? '∞' : fmt(dur);

  const playing = roomState?.playing && !roomState.pending && player.current?.src && !player.current.ended;
  let level = 0;
  if (player.analyser && playing) {
    player.analyser.getByteFrequencyData(freq);
    for (let i = 0; i < 12; i++) level += freq[i];
    level /= 12 * 255;
  }
  let scale = 0.8 + level * 0.5;
  if (t?.id === TEST_TRACK && roomState?.playing && !roomState.pending) {
    scale = 0.8 + 0.9 * Math.exp(-(player.audiblePosition() % 1) * 9);
  }
  $('beat').style.setProperty('--s', scale.toFixed(3));
  drawViz(playing);

  if (ts - lastSyncRender > 500) {
    lastSyncRender = ts;
    renderSync();
  }
}

function drawViz(active) {
  const W = viz.width;
  const c = W / 2;
  vctx.clearRect(0, 0, W, W);
  const bars = 64;
  const half = bars / 2;
  const inner = W * 0.30;
  const grad = vctx.createLinearGradient(0, 0, W, W);
  grad.addColorStop(0, '#8b5cf6');
  grad.addColorStop(1, '#22d3ee');
  vctx.strokeStyle = grad;
  vctx.lineCap = 'round';
  vctx.lineWidth = 5;
  const now = performance.now() / 1000;
  for (let i = 0; i < bars; i++) {
    const k = i < half ? i : bars - 1 - i; // mirror left/right
    let v;
    if (active) v = (freq[Math.round(2 * Math.pow(80, k / (half - 1)))] / 255) ** 1.4;
    else v = 0.06 + 0.03 * Math.sin(now * 1.5 + i * 0.4);
    const len = 6 + v * W * 0.16;
    const a = (i / bars) * Math.PI * 2 + Math.PI / 2; // bass at the bottom
    vctx.globalAlpha = active ? 0.35 + v * 0.65 : 0.35;
    vctx.beginPath();
    vctx.moveTo(c + Math.cos(a) * inner, c + Math.sin(a) * inner);
    vctx.lineTo(c + Math.cos(a) * (inner + len), c + Math.sin(a) * (inner + len));
    vctx.stroke();
  }
  vctx.globalAlpha = 1;
}

requestAnimationFrame(frame);

/* ---------------------------------------------------------------- toast */

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

/* --------------------------------------------------------------- invite */

function inviteUrl() {
  return `${location.origin}${basePath}?r=${roomCode}`;
}

function openInvite() {
  if (!roomCode) return;
  const url = inviteUrl();
  try {
    const q = window.qrcode(0, 'M');
    q.addData(url);
    q.make();
    $('qr').innerHTML = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
  } catch {
    $('qr').textContent = '';
  }
  $('inviteCode').textContent = roomCode;
  $('inviteUrl').textContent = url;
  $('shareBtn').hidden = !navigator.share;
  $('invite').hidden = false;
}

$('copyBtn').addEventListener('click', async () => {
  const url = inviteUrl();
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = url;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast('Link copied');
});
$('shareBtn').addEventListener('click', () => {
  navigator.share({ title: 'Join my Chorus party', text: `Room ${roomCode}`, url: inviteUrl() }).catch(() => {});
});

/* --------------------------------------------------------------- events */

$('createBtn').addEventListener('click', async () => {
  unlockAudio(); // inside the tap, so sound is allowed
  $('createBtn').disabled = true;
  history.pushState(null, '', basePath);
  const l = await startHosting(null);
  $('createBtn').disabled = false;
  if (l) setTimeout(openInvite, 300);
});

$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('codeInput').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 4 || code.length > 8) {
    $('homeError').textContent = 'Room codes are 4 to 8 letters or numbers.';
    return;
  }
  $('homeError').textContent = '';
  unlockAudio();
  history.pushState(null, '', roomUrl(code));
  joinRoom(code);
});

$('unlockBtn').addEventListener('click', () => {
  unlockAudio().catch(() => toast('Sound is still blocked. Try tapping again.'));
});

$('leaveBtn').addEventListener('click', () => {
  if (isHost && link) $('endSheet').hidden = false;
  else goHome();
});
$('endCancel').addEventListener('click', () => { $('endSheet').hidden = true; });
$('endConfirm').addEventListener('click', () => {
  hosting.clear();
  goHome();
});
$('endSheet').addEventListener('click', (e) => { if (e.target === $('endSheet')) $('endSheet').hidden = true; });

$('inviteBtn').addEventListener('click', openInvite);
$('closeInvite').addEventListener('click', () => { $('invite').hidden = true; });
$('invite').addEventListener('click', (e) => { if (e.target === $('invite')) $('invite').hidden = true; });

$('playBtn').addEventListener('click', () => {
  if (!player.running) unlockAudio();
  if (roomState?.playing) cmd('pause');
  else if (!tracks.length && roomState?.trackId !== TEST_TRACK) $('fileInput').click();
  else cmd('play');
});
$('prevBtn').addEventListener('click', () => cmd('prev'));
$('nextBtn').addEventListener('click', () => cmd('next'));
$('testBtn').addEventListener('click', () => {
  if (!player.running) unlockAudio();
  if (roomState?.trackId === TEST_TRACK && roomState.playing) cmd('pause');
  else cmd('test');
});

$('fileInput').addEventListener('change', (e) => {
  uploadFiles([...e.target.files]);
  e.target.value = '';
});

$('queue').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  const li = e.target.closest('[data-id]');
  if (!btn || !li) return;
  const id = li.dataset.id;
  if (btn.dataset.act === 'select') cmd('select', { trackId: id });
  if (btn.dataset.act === 'remove') cmd('remove', { trackId: id });
  if (btn.dataset.act === 'up') cmd('move', { trackId: id, by: -1 });
});

// Seeking: drag along the progress bar.
const prog = $('progress');
function posFromEvent(e) {
  const r = prog.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  return f * trackDuration(currentTrack());
}
prog.addEventListener('pointerdown', (e) => {
  const t = currentTrack();
  if (!t || t.id === TEST_TRACK || !trackDuration(t)) return;
  prog.setPointerCapture(e.pointerId);
  seeking = posFromEvent(e);
});
prog.addEventListener('pointermove', (e) => { if (seeking !== null) seeking = posFromEvent(e); });
prog.addEventListener('pointerup', (e) => {
  if (seeking === null) return;
  cmd('seek', { position: posFromEvent(e) });
  seeking = null;
});
prog.addEventListener('pointercancel', () => { seeking = null; });

document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
  for (const name of ['queue', 'devices', 'me']) $(`tab-${name}`).hidden = tab.dataset.tab !== name;
}));

// This phone
$('nameInput').value = myName;
$('nameInput').addEventListener('change', () => {
  myName = $('nameInput').value.trim().slice(0, 32) || defaultName();
  $('nameInput').value = myName;
  store.set('name', myName);
  sendStatus();
});

const volume = Number(store.get('volume', 1));
$('volumeInput').value = volume;
$('volumeOut').textContent = `${Math.round(volume * 100)}%`;
$('volumeInput').addEventListener('input', () => {
  const v = Number($('volumeInput').value);
  store.set('volume', v);
  $('volumeOut').textContent = `${Math.round(v * 100)}%`;
  player.setVolume(v);
});

function setNudge(ms) {
  ms = Math.max(-200, Math.min(500, Math.round(ms)));
  store.set('nudge', ms);
  player.setNudge(ms);
  $('nudgeInput').value = ms;
  $('nudgeOut').textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
  sendStatus();
}
setNudge(player.nudgeMs);
$('nudgeInput').addEventListener('input', () => setNudge(Number($('nudgeInput').value)));
document.querySelectorAll('[data-nudge]').forEach((b) => b.addEventListener('click', () => {
  const d = Number(b.dataset.nudge);
  setNudge(d === 0 ? 0 : player.nudgeMs + d);
}));

route();
