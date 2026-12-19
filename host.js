// The party's "server". It runs in the host phone's browser.
//
// It keeps the queue and one shared playback state:
//     { trackId, playing, anchorServer, anchorPos }
// meaning "song position anchorPos is heard at time anchorServer on the
// host's clock". That is all a phone needs to play in sync. Every phone
// (the host included) is a client that sends commands and receives state.

import { localTime } from './clock.js';

export const TEST_TRACK = '__test__';

const BASE_LEAD_MS = 700;        // play/seek take effect this far in the future...
const MAX_LEAD_MS = 3000;        // ...stretched for slow networks, up to this
const CUT_LEAD_MS = 200;         // pause/skip: every phone stops together, this far ahead
const READY_TIMEOUT_MS = 15000;  // new song: wait at most this long for slow phones
const MAX_TRACKS = 60;
export const MAX_TRACK_BYTES = 100 * 1024 * 1024;

const randomId = () => Math.random().toString(36).slice(2, 10);

export function cleanName(s) {
  return String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 32);
}

export class Room {
  constructor() {
    this.clients = new Map();
    this.tracks = []; // { id, name, size, mime, duration, exact, addedBy, bytes }
    this.state = {
      trackId: null,
      playing: false,
      pending: false,   // true while phones download a new song
      anchorServer: 0,  // host ms at which anchorPos is heard
      anchorPos: 0,     // song position, seconds
      cutAt: 0,         // host ms at which the previous sound stops
      seq: 0,           // bumps on every change
    };
    this.endTimer = null;
    this.readyTimer = null;
    this.peersTimer = setInterval(() => this.broadcast(this.peersMessage()), 2000);
  }

  now() {
    return localTime();
  }

  close() {
    clearInterval(this.peersTimer);
    clearTimeout(this.endTimer);
    clearTimeout(this.readyTimer);
    this.clients.clear();
  }

  /* -------------------------------------------------------------- clients */

  addClient(client) {
    client.status = {};
    client.readySeq = -1;
    this.clients.set(client.id, client);
    client.send({ t: 'welcome', id: client.id });
    client.send(this.stateMessage());
    this.broadcast(this.peersMessage());
  }

  removeClient(id) {
    if (!this.clients.delete(id)) return;
    this.broadcast(this.peersMessage());
    this.checkReady();
  }

  handle(client, msg) {
    if (!msg || typeof msg !== 'object' || !this.clients.has(client.id)) return;
    switch (msg.t) {
      case 'status':
        client.status = {
          audio: !!msg.audio,
          rtt: Number.isFinite(msg.rtt) ? msg.rtt : null,
          unc: Number.isFinite(msg.unc) ? msg.unc : null,
          err: Number.isFinite(msg.err) ? msg.err : null,
          nudge: Number.isFinite(msg.nudge) ? msg.nudge : 0,
          loaded: typeof msg.loaded === 'string' ? msg.loaded : null,
        };
        if (msg.name) client.name = cleanName(msg.name) || client.name;
        this.checkReady();
        return;
      case 'ready':
        if (msg.seq === this.state.seq) {
          client.readySeq = msg.seq;
          this.checkReady();
          this.broadcast(this.peersMessage());
        }
        return;
      case 'duration': {
        // Upload metadata gives a quick estimate; a decoded file gives the exact length.
        const track = this.tracks.find((t) => t.id === msg.trackId);
        const d = Number(msg.duration);
        const exact = msg.exact !== false;
        if (track && !track.exact && (exact || !track.duration) && d > 0 && d < 24 * 3600) {
          track.duration = d;
          track.exact = exact;
          this.scheduleEnd();
          this.broadcast(this.stateMessage());
        }
        return;
      }
      case 'cmd':
        this.command(msg);
        return;
      default:
    }
  }

  /* --------------------------------------------------------------- tracks */

  addTrack({ name, mime, bytes, addedBy }) {
    if (this.tracks.length >= MAX_TRACKS) throw new Error('The queue is full.');
    if (!bytes || !bytes.byteLength) throw new Error('Empty file.');
    if (bytes.byteLength > MAX_TRACK_BYTES) throw new Error('That file is too big.');
    const track = {
      id: randomId(),
      name: cleanName(name).replace(/\.[a-z0-9]{2,5}$/i, '') || 'Untitled',
      size: bytes.byteLength,
      mime: String(mime || '').slice(0, 100),
      duration: null,
      exact: false,
      addedBy: cleanName(addedBy) || null,
      bytes,
    };
    this.tracks.push(track);
    this.broadcast(this.stateMessage());
    return publicTrack(track);
  }

  trackBytes(id) {
    return this.tracks.find((t) => t.id === id)?.bytes || null;
  }

  /* ------------------------------------------------------------- messages */

  stateMessage() {
    return { t: 'state', state: { ...this.state }, tracks: this.tracks.map(publicTrack) };
  }

  peersMessage() {
    const s = this.state;
    return {
      t: 'peers',
      peers: [...this.clients.values()].map((c) => ({
        id: c.id,
        name: c.name,
        host: !!c.isHost,
        audio: !!c.status.audio,
        rtt: c.status.rtt ?? null,
        unc: c.status.unc ?? null,
        err: c.status.err ?? null,
        nudge: c.status.nudge ?? 0,
        ready: c.readySeq === s.seq || c.status.loaded === s.trackId,
      })),
    };
  }

  broadcast(msg) {
    for (const c of this.clients.values()) {
      try { c.send(msg); } catch { /* a closing connection */ }
    }
  }

  changed() {
    this.state.seq++;
    this.scheduleEnd();
    this.broadcast(this.stateMessage());
    this.broadcast(this.peersMessage());
  }

  /* ------------------------------------------------------------- playback */

  findTrack(id) {
    if (id === TEST_TRACK) return { id: TEST_TRACK, duration: null };
    return this.tracks.find((t) => t.id === id) || null;
  }

  positionAt(t) {
    const s = this.state;
    if (!s.playing || s.pending) return s.anchorPos;
    return s.anchorPos + Math.max(0, t - s.anchorServer) / 1000;
  }

  leadMs() {
    let worst = 0;
    for (const c of this.clients.values()) {
      if (Number.isFinite(c.status.rtt)) worst = Math.max(worst, c.status.rtt);
    }
    return Math.min(MAX_LEAD_MS, Math.max(BASE_LEAD_MS, worst * 2 + 400));
  }

  // Switch songs. Playback starts once every listening phone has the song
  // decoded (or after READY_TIMEOUT_MS), so nobody misses the beginning.
  loadTrack(trackId, pos = 0) {
    const s = this.state;
    clearTimeout(this.readyTimer);
    s.trackId = trackId;
    s.playing = true;
    s.pending = true;
    s.anchorPos = pos;
    s.anchorServer = 0;
    s.cutAt = this.now() + CUT_LEAD_MS;
    this.readyTimer = setTimeout(() => this.startPending(), READY_TIMEOUT_MS);
    this.changed();
    this.checkReady();
  }

  checkReady() {
    const s = this.state;
    if (!s.pending) return;
    const listeners = [...this.clients.values()].filter((c) => c.status.audio);
    if (listeners.length && listeners.every((c) => c.readySeq === s.seq)) this.startPending();
  }

  startPending() {
    const s = this.state;
    clearTimeout(this.readyTimer);
    if (!s.pending) return;
    s.pending = false;
    s.anchorServer = Math.max(this.now() + this.leadMs(), s.cutAt);
    this.changed();
  }

  scheduleEnd() {
    clearTimeout(this.endTimer);
    this.endTimer = null;
    const s = this.state;
    if (!s.playing || s.pending || !s.trackId || s.trackId === TEST_TRACK) return;
    const track = this.findTrack(s.trackId);
    if (!track || !track.duration) return;
    const endAt = s.anchorServer + (track.duration - s.anchorPos) * 1000;
    const seq = s.seq;
    this.endTimer = setTimeout(() => this.onTrackEnd(seq), Math.max(0, endAt - this.now()));
  }

  onTrackEnd(seq) {
    const s = this.state;
    if (s.seq !== seq) return;
    // A sleeping host phone can fire this late; check the song really ended.
    const track = this.findTrack(s.trackId);
    if (track?.duration && this.positionAt(this.now()) < track.duration - 0.5) return this.scheduleEnd();
    const idx = this.tracks.findIndex((t) => t.id === s.trackId);
    const next = this.tracks[idx + 1];
    if (next) return this.loadTrack(next.id);
    s.playing = false;
    s.anchorPos = 0;
    s.cutAt = this.now();
    this.changed();
  }

  command(msg) {
    const s = this.state;
    const t = this.now();
    const idx = this.tracks.findIndex((x) => x.id === s.trackId);
    const duration = this.findTrack(s.trackId)?.duration || Infinity;
    const clampPos = (p) => Math.min(Math.max(0, Number(p) || 0), Math.max(0, duration - 0.25));

    switch (msg.action) {
      case 'play': {
        if (s.playing) return;
        if (!s.trackId || !this.findTrack(s.trackId)) {
          if (!this.tracks.length) return;
          return this.loadTrack(this.tracks[0].id);
        }
        s.playing = true;
        s.pending = false;
        s.anchorPos = s.anchorPos >= duration - 0.3 ? 0 : s.anchorPos;
        s.anchorServer = t + this.leadMs();
        s.cutAt = t;
        return this.changed();
      }
      case 'pause': {
        if (!s.playing) return;
        clearTimeout(this.readyTimer);
        const stopAt = t + CUT_LEAD_MS;
        s.anchorPos = s.pending ? s.anchorPos : Math.min(this.positionAt(stopAt), duration);
        s.playing = false;
        s.pending = false;
        s.cutAt = stopAt;
        return this.changed();
      }
      case 'seek': {
        if (!s.trackId) return;
        const pos = clampPos(msg.position);
        if (s.playing && !s.pending) {
          s.anchorServer = t + this.leadMs();
          s.cutAt = s.anchorServer; // keep playing the old spot until the jump
        }
        s.anchorPos = pos;
        return this.changed();
      }
      case 'select':
        if (!this.findTrack(msg.trackId)) return;
        return this.loadTrack(msg.trackId);
      case 'test':
        return this.loadTrack(TEST_TRACK);
      case 'next': {
        const next = this.tracks[idx + 1];
        if (next) this.loadTrack(next.id);
        return;
      }
      case 'prev': {
        if (s.trackId && this.positionAt(t) > 3) return this.command({ action: 'seek', position: 0 });
        const prev = this.tracks[idx - 1] || this.tracks[0];
        if (prev) this.loadTrack(prev.id);
        return;
      }
      case 'remove': {
        const i = this.tracks.findIndex((x) => x.id === msg.trackId);
        if (i < 0) return;
        const [track] = this.tracks.splice(i, 1);
        if (s.trackId === track.id) {
          clearTimeout(this.readyTimer);
          s.trackId = null;
          s.playing = false;
          s.pending = false;
          s.anchorPos = 0;
          s.cutAt = t;
        }
        return this.changed();
      }
      case 'move': {
        const i = this.tracks.findIndex((x) => x.id === msg.trackId);
        const j = i + (msg.by > 0 ? 1 : -1);
        if (i < 0 || j < 0 || j >= this.tracks.length) return;
        [this.tracks[i], this.tracks[j]] = [this.tracks[j], this.tracks[i]];
        return this.changed();
      }
      default:
    }
  }
}

function publicTrack(t) {
  return { id: t.id, name: t.name, size: t.size, duration: t.duration, exact: !!t.exact, addedBy: t.addedBy };
}
