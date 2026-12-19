// Phone-to-phone connections over WebRTC, using PeerJS.
//
// The host phone runs the party (host.js). Each guest phone opens three
// channels to it:
//   ctl   reliable, ordered: commands, playback state, song requests
//   sync  unordered: clock pings, so they never wait behind a song download
//   file  reliable, raw bytes: songs, in both directions
// PeerJS's free public server only introduces the phones to each other.
// After that, data goes straight between the phones, or through PeerJS's
// relay when the two networks don't allow a direct path.

import { Room, cleanName, MAX_TRACK_BYTES } from './host.js';
import { localTime } from './clock.js';

const params = new URLSearchParams(location.search);
const ID_PREFIX = 'chorus-party-v1-';
const CHUNK = 16 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

// For automated tests only: a local PeerJS server, no STUN/TURN, and random
// delays on clock pings.
const TEST_PEER_SERVER = params.get('__peer');
const TEST_NO_ICE = params.get('__ice') === 'none';
const TEST_JITTER_MS = Number(params.get('__jitter')) || 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomId = () => Math.random().toString(36).slice(2, 12);
const fail = (type, message) => Object.assign(new Error(message), { type });

export function makeCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function peerOptions() {
  const o = { debug: 1 };
  if (TEST_PEER_SERVER) {
    const [host, port] = TEST_PEER_SERVER.split(':');
    Object.assign(o, { host, port: Number(port), path: '/', secure: false });
  }
  if (TEST_NO_ICE) o.config = { iceServers: [] };
  return o;
}

/** Register with the PeerJS server, as `id` or with a random id. */
function openPeer(id) {
  return new Promise((resolve, reject) => {
    if (!window.Peer) return reject(fail('browser-incompatible', 'PeerJS did not load'));
    const peer = id ? new window.Peer(id, peerOptions()) : new window.Peer(peerOptions());
    const timer = setTimeout(() => onError(fail('timeout', 'No answer from the connection server')), 15000);
    function onOpen() {
      clearTimeout(timer);
      peer.off('error', onError);
      resolve(peer);
    }
    function onError(e) {
      clearTimeout(timer);
      peer.off('open', onOpen);
      peer.off('error', onError);
      peer.destroy();
      reject(e);
    }
    peer.on('open', onOpen);
    peer.on('error', onError);
  });
}

/** Send bytes in chunks without flooding the channel's buffer. */
async function sendBytes(conn, bytes, onProgress) {
  const total = bytes.byteLength;
  let n = 0;
  for (let off = 0; off < total; off += CHUNK) {
    while (conn.open && conn.dataChannel && conn.dataChannel.bufferedAmount > 1024 * 1024) await sleep(10);
    if (!conn.open) throw fail('closed', 'Connection lost');
    conn.send(bytes.slice(off, Math.min(total, off + CHUNK)));
    if (onProgress && ++n % 16 === 0) onProgress(off / total);
  }
  onProgress?.(1);
}

/** Reads the file channel: a JSON header string, then exactly `size` bytes. */
class Receiver {
  constructor(onComplete, onProgress) {
    this.onComplete = onComplete;
    this.onProgress = onProgress;
    this.cur = null;
  }

  push(data) {
    if (typeof data === 'string') {
      let h;
      try { h = JSON.parse(data); } catch { return; }
      if (!h || !(h.size >= 0)) return;
      this.cur = { h, parts: [], got: 0, skip: h.size > MAX_TRACK_BYTES };
      if (h.size === 0) this.finish();
      return;
    }
    const cur = this.cur;
    if (!cur || !(data instanceof ArrayBuffer)) return;
    if (!cur.skip) cur.parts.push(new Uint8Array(data));
    cur.got += data.byteLength;
    this.onProgress?.(cur.h, Math.min(1, cur.got / cur.h.size));
    if (cur.got >= cur.h.size) this.finish();
  }

  finish() {
    const { h, parts, skip } = this.cur;
    this.cur = null;
    if (skip) return this.onComplete(h, null);
    const out = new Uint8Array(h.size);
    let o = 0;
    for (const p of parts) {
      out.set(p.subarray(0, Math.min(p.byteLength, h.size - o)), o);
      o += p.byteLength;
    }
    this.onComplete(h, out.buffer);
  }
}

/* ------------------------------------------------------------------ host */

/**
 * Start a party on this phone. Tries `code` first (so a host who reloads gets
 * the same room back), then fresh codes.
 */
export async function hostParty({ code, name, onMessage, onStatus }) {
  let peer = null;
  for (let attempt = 0; attempt < 8 && !peer; attempt++) {
    const tryCode = code && attempt < 4 ? code : makeCode();
    try {
      peer = await openPeer(ID_PREFIX + tryCode.toLowerCase());
      code = tryCode;
    } catch (e) {
      if (e.type !== 'unavailable-id') throw e;
      // After a reload the server can take a few seconds to free our old code.
      if (code && attempt < 3) await sleep(2500);
    }
  }
  if (!peer) throw fail('unavailable-id', 'Could not get a room code');
  return new HostLink(peer, code, { name, onMessage, onStatus });
}

class HostLink {
  constructor(peer, code, { name, onMessage, onStatus }) {
    this.isHost = true;
    this.code = code;
    this.peer = peer;
    this.onStatus = onStatus;
    this.room = new Room();
    this.me = { id: 'host', isHost: true, name: cleanName(name) || 'Host', send: (m) => queueMicrotask(() => onMessage(m)) };
    this.room.addClient(this.me);
    this.guests = new Map();

    peer.on('connection', (conn) => this.accept(conn));
    peer.on('open', () => onStatus('connected'));
    // Lost the PeerJS server: phones already here keep playing, but new ones
    // can't find us until we're back.
    peer.on('disconnected', () => {
      if (peer.destroyed) return;
      onStatus('signal-lost');
      clearTimeout(this.signalTimer);
      this.signalTimer = setTimeout(() => {
        if (peer.disconnected && !peer.destroyed) {
          try { peer.reconnect(); } catch { /* try again on the next disconnect */ }
        }
      }, 2000);
    });
    peer.on('error', () => {});
    onStatus('connected');
  }

  send(msg) {
    this.room.handle(this.me, msg);
  }

  async fetchTrack(id) {
    const bytes = this.room.trackBytes(id);
    if (!bytes) throw new Error('That song is gone');
    return bytes;
  }

  async uploadTrack(file, by, onProgress) {
    if (file.size > MAX_TRACK_BYTES) throw new Error('That file is too big (100 MB max).');
    const bytes = await file.arrayBuffer();
    onProgress?.(1);
    return this.room.addTrack({ name: file.name, mime: file.type, bytes, addedBy: by });
  }

  close() {
    clearTimeout(this.signalTimer);
    this.room.broadcast({ t: 'ended' });
    this.room.close();
    // Give the goodbye a moment to leave before tearing the connections down.
    setTimeout(() => this.peer.destroy(), 300);
  }

  accept(conn) {
    const sid = String(conn.metadata?.sid || conn.peer).slice(0, 40);
    let g = this.guests.get(sid);
    if (!g) {
      g = { sid, client: null, ctl: null, sync: null, file: null, rx: null, tx: Promise.resolve(), gone: false };
      this.guests.set(sid, g);
    }
    conn.on('open', () => {
      if (g.gone) return conn.close();
      if (conn.label === 'ctl') {
        g.ctl = conn;
        g.client = {
          id: sid.slice(-8),
          name: cleanName(conn.metadata?.name) || 'Phone',
          send: (m) => { if (conn.open) conn.send(m); },
        };
        this.room.addClient(g.client);
      } else if (conn.label === 'sync') {
        g.sync = conn;
      } else if (conn.label === 'file') {
        g.file = conn;
        g.rx = new Receiver((h, bytes) => this.onUpload(g, h, bytes));
      } else {
        conn.close();
      }
    });
    conn.on('data', (data) => {
      if (conn.label === 'sync') this.onPing(conn, data);
      else if (conn.label === 'file') g.rx?.push(data);
      else if (conn.label === 'ctl') this.onControl(g, data);
    });
    conn.on('close', () => this.drop(g));
    conn.on('error', () => {});
  }

  drop(g) {
    if (g.gone) return;
    g.gone = true;
    this.guests.delete(g.sid);
    for (const c of [g.ctl, g.sync, g.file]) c?.close();
    if (g.client) this.room.removeClient(g.client.id);
  }

  onPing(conn, msg) {
    const received = localTime(); // first thing: clock sync relies on this
    if (!msg || msg.t !== 'ping') return;
    if (!TEST_JITTER_MS) {
      conn.send({ t: 'pong', c: msg.c, s: received });
      return;
    }
    setTimeout(() => {
      const s = localTime();
      setTimeout(() => conn.open && conn.send({ t: 'pong', c: msg.c, s }), Math.random() * TEST_JITTER_MS);
    }, Math.random() * TEST_JITTER_MS);
  }

  onControl(g, msg) {
    if (!g.client || !msg || typeof msg !== 'object') return;
    if (msg.t === 'get') {
      this.sendTrack(g, String(msg.id));
      return;
    }
    this.room.handle(g.client, msg);
  }

  sendTrack(g, id) {
    g.tx = g.tx.then(async () => {
      // The guest's song channel can finish opening a moment after its control channel.
      for (let i = 0; i < 100 && !g.gone && !g.file?.open; i++) await sleep(100);
      if (g.gone) return;
      const bytes = this.room.trackBytes(id);
      if (!bytes || !g.file?.open) {
        g.client.send({ t: 'get-err', id });
        return;
      }
      g.file.send(JSON.stringify({ t: 'track', id, size: bytes.byteLength }));
      await sendBytes(g.file, bytes);
    }).catch(() => {});
  }

  onUpload(g, h, bytes) {
    if (h.t !== 'put' || !g.client) return;
    let track = null;
    let error = null;
    try {
      if (!bytes) throw new Error('That file is too big (100 MB max).');
      track = this.room.addTrack({ name: h.name, mime: h.mime, bytes, addedBy: g.client.name });
    } catch (e) {
      error = e.message;
    }
    g.client.send({ t: 'put-done', req: h.req, track, error });
  }
}

/* ----------------------------------------------------------------- guest */

export class GuestLink {
  constructor(code, { name, onMessage, onStatus }) {
    this.isHost = false;
    this.code = code;
    this.hostId = ID_PREFIX + code.toLowerCase();
    this.name = name;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.closed = false;
    this.conns = null;
    this.downloads = new Map();
    this.uploads = new Map();
    this.tx = Promise.resolve();
    this.pending = null;
  }

  /** Connect to the host. Rejects if the party can't be found. */
  async start() {
    this.onStatus('connecting');
    await this.ensurePeer();
    await this.connect();
  }

  async ensurePeer() {
    if (this.peer && !this.peer.destroyed) {
      if (this.peer.disconnected) {
        try { this.peer.reconnect(); } catch { /* fall through */ }
        await sleep(1500);
        if (this.peer.disconnected) throw fail('network', 'Still offline');
      }
      return;
    }
    const peer = await openPeer();
    if (this.closed) {
      peer.destroy();
      throw fail('closed', 'Left');
    }
    this.peer = peer;
    peer.on('error', (e) => {
      if (e.type === 'peer-unavailable') this.pending?.(e);
    });
    peer.on('disconnected', () => {
      setTimeout(() => {
        if (!this.closed && peer.disconnected && !peer.destroyed) {
          try { peer.reconnect(); } catch { /* retried by the reconnect loop */ }
        }
      }, 1500);
    });
  }

  connect() {
    return new Promise((resolve, reject) => {
      const meta = { sid: randomId(), name: this.name };
      const ctl = this.peer.connect(this.hostId, { label: 'ctl', reliable: true, serialization: 'binary', metadata: meta });
      const sync = this.peer.connect(this.hostId, { label: 'sync', reliable: false, serialization: 'json', metadata: meta });
      const file = this.peer.connect(this.hostId, { label: 'file', reliable: true, serialization: 'raw', metadata: meta });
      const conns = [ctl, sync, file];
      if (conns.some((c) => !c)) return reject(fail('network', 'Not connected to the server'));

      // Listen right away: the host sends the room state as soon as `ctl`
      // opens, possibly before the other two channels are ready.
      const early = [];
      ctl.on('data', (m) => (this.conns === conns ? this.onControl(m) : early.push(m)));
      sync.on('data', (m) => { if (this.conns === conns) this.onMessage(m); });
      const rx = new Receiver(
        (h, bytes) => { if (h.t === 'track') this.downloads.get(h.id)?.resolve(bytes); },
        (h, frac) => { if (h.t === 'track') this.downloads.get(h.id)?.onProgress?.(frac); },
      );
      file.on('data', (d) => rx.push(d));

      let opened = 0;
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pending = null;
        if (err) {
          conns.forEach((c) => c.close());
          reject(err);
        } else {
          this.attach(conns);
          early.splice(0).forEach((m) => this.onControl(m));
          resolve();
        }
      };
      const timer = setTimeout(() => finish(fail('timeout', 'The host did not answer')), 20000);
      this.pending = finish;
      for (const c of conns) {
        c.on('open', () => { if (++opened === 3) finish(); });
        c.on('close', () => {
          if (!done) finish(fail('closed', 'Connection closed'));
          else this.lost(conns);
        });
        c.on('error', () => {});
      }
    });
  }

  attach(conns) {
    const [ctl, sync, file] = conns;
    this.conns = conns;
    this.ctl = ctl;
    this.sync = sync;
    this.file = file;
    this.onStatus('connected');
  }

  onControl(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'put-done') {
      const u = this.uploads.get(m.req);
      this.uploads.delete(m.req);
      if (u) m.error ? u.reject(new Error(m.error)) : u.resolve(m.track);
      return;
    }
    if (m.t === 'get-err') {
      this.downloads.get(m.id)?.reject(new Error('That song is gone'));
      return;
    }
    this.onMessage(m);
  }

  lost(conns) {
    if (this.conns !== conns) return;
    this.conns = null;
    conns.forEach((c) => c.close());
    const err = fail('closed', 'Connection lost');
    for (const d of this.downloads.values()) d.reject(err);
    for (const u of this.uploads.values()) u.reject(err);
    this.uploads.clear();
    if (!this.closed) this.reconnectLoop();
  }

  async reconnectLoop() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.onStatus('reconnecting');
    for (let attempt = 0; !this.closed; attempt++) {
      await sleep(Math.min(5000, 1000 + attempt * 500));
      if (this.closed) break;
      try {
        await this.ensurePeer();
        await this.connect();
        break;
      } catch (e) {
        if (!this.closed) this.onStatus(e.type === 'peer-unavailable' ? 'host-missing' : 'reconnecting');
      }
    }
    this.reconnecting = false;
  }

  send(msg) {
    const conn = msg.t === 'ping' ? this.sync : this.ctl;
    if (this.conns && conn?.open) conn.send(msg);
  }

  fetchTrack(id, onProgress) {
    if (this.downloads.has(id)) return this.downloads.get(id).promise;
    if (!this.conns || !this.ctl.open) return Promise.reject(fail('closed', 'Not connected'));
    const d = { onProgress };
    d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
    this.downloads.set(id, d);
    d.promise.catch(() => {}).finally(() => this.downloads.delete(id));
    this.ctl.send({ t: 'get', id });
    return d.promise;
  }

  async uploadTrack(file, by, onProgress) {
    if (file.size > MAX_TRACK_BYTES) throw new Error('That file is too big (100 MB max).');
    const bytes = await file.arrayBuffer();
    const req = randomId();
    const done = new Promise((resolve, reject) => this.uploads.set(req, { resolve, reject }));
    this.tx = this.tx.then(async () => {
      if (!this.conns || !this.file.open) throw fail('closed', 'Not connected');
      this.file.send(JSON.stringify({ t: 'put', req, name: file.name, mime: file.type, size: bytes.byteLength }));
      await sendBytes(this.file, bytes, onProgress);
    }).catch((e) => {
      this.uploads.get(req)?.reject(e);
      this.uploads.delete(req);
    });
    return done;
  }

  close() {
    this.closed = true;
    this.pending?.(fail('closed', 'Left'));
    this.conns?.forEach((c) => c.close());
    this.conns = null;
    this.peer?.destroy();
  }
}
