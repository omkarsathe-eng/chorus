// The sync engine.
//
// Three clocks are involved:
//   server time   the room's master clock (see clock.js for the offset)
//   local time    this device's performance.now()
//   context time  the Web Audio clock that actually drives the speaker
//
// getOutputTimestamp() tells us which context time is coming out of the
// speaker at which local time, so the speaker's own latency is included. That
// gives
//     local = context * 1000 + D
// and with the server offset we can convert any server time to the exact
// context time at which to start a sound.
//
// After starting, we keep comparing where the song is with where it should be.
// Small errors are fixed by changing the speed by at most 0.25%, which you
// can't hear. Large errors (after a hiccup) are fixed by a quick re-start.

import { localTime } from './clock.js';

export const TEST_TRACK = '__test__';

const FADE = 0.012;              // s, fade length when a sound starts, stops or jumps
const DEADBAND = 0.0003;         // s, errors smaller than this are left alone
const CORRECTION_TIME = 2.0;     // s, aim to remove an error over about this long
const MAX_RATE_CHANGE = 0.0025;  // ±0.25% speed, about 4 cents of pitch
const HARD_RESYNC = 0.04;        // s, re-start if we are ever this far off
const TICK_MS = 200;

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The audio clock and the system clock tick at slightly different speeds, so
// D slowly changes. Fit a line through recent readings (ignoring outliers) and
// return its value at the newest reading.
function fitLatest(samples) {
  const med = median(samples.map((s) => s.d));
  const good = samples.filter((s) => Math.abs(s.d - med) < 2);
  if (good.length < 6) return med;
  const n = good.length;
  const mt = good.reduce((a, s) => a + s.t, 0) / n;
  const md = good.reduce((a, s) => a + s.d, 0) / n;
  let num = 0;
  let den = 0;
  for (const s of good) {
    num += (s.t - mt) * (s.d - md);
    den += (s.t - mt) ** 2;
  }
  const slope = den > 0 ? clamp(num / den, -1e-3, 1e-3) : 0;
  return md + slope * (good[n - 1].t - mt);
}
const mod = (a, n) => ((a % n) + n) % n;

export class SyncPlayer {
  constructor(clock) {
    this.clock = clock;
    this.ctx = null;
    this.master = null;
    this.analyser = null;
    this.dSamples = [];
    this.D = null;                 // local ms - context ms (see top)
    this.outputLatency = null;     // s, measured
    this.clockSource = null;
    this.buffers = new Map();      // trackId -> AudioBuffer
    this.decoding = new Map();     // trackId -> Promise<AudioBuffer>
    this.current = null;           // what is scheduled on the speaker right now
    this.state = null;             // room playback state from the server
    this.nudgeMs = 0;              // user's extra latency compensation (+ = play earlier)
    this.errorMs = null;           // latest measured sync error
    this.lastResync = 0;
    this.onEnded = null;
    this.timer = null;
  }

  get running() {
    return !!this.ctx && this.ctx.state === 'running';
  }

  get synced() {
    return this.running && this.D !== null && this.clock.ready;
  }

  /** Must be called from a tap/click: browsers only allow sound after one. */
  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      try {
        this.ctx = new AC({ latencyHint: 'interactive' });
      } catch {
        this.ctx = new AC();
      }
      this.master = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.75;
      this.master.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
      this.ctx.onstatechange = () => this.onContextState();
      this.buffers.set(TEST_TRACK, this.makeTestBuffer());
      this.timer = setInterval(() => this.tick(), TICK_MS);
    }
    // iOS: use the media channel so the ring/silent switch doesn't mute us.
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch { /* not supported */ }
    // Play one silent sample: older iOS only unlocks audio once something plays.
    const b = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    s.connect(this.ctx.destination);
    s.start(0);
    return this.ctx.resume();
  }

  onContextState() {
    // A phone call, the screen locking etc. can suspend audio. The audio clock
    // mapping is no longer valid, so measure it again and start over.
    this.dSamples = [];
    this.D = null;
    if (this.current) {
      try { this.current.src.stop(); } catch { /* already stopped */ }
      this.current = null;
    }
    if (this.running) this.tick();
  }

  setVolume(v) {
    if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  setNudge(ms) {
    this.nudgeMs = ms;
    // The drift correction will glide to the new target; jump if it's large.
  }

  setState(state) {
    this.state = state;
    this.reconcile();
  }

  /* ---------------------------------------------------------- loading */

  has(trackId) {
    return this.buffers.has(trackId);
  }

  /** Decode bytes for a track (needs unlock() first). */
  decode(trackId, bytesPromise) {
    if (this.buffers.has(trackId)) return Promise.resolve(this.buffers.get(trackId));
    if (this.decoding.has(trackId)) return this.decoding.get(trackId);
    const p = (async () => {
      const bytes = await bytesPromise;
      const buf = await new Promise((resolve, reject) => {
        // Copy: decodeAudioData takes ownership of the bytes.
        const r = this.ctx.decodeAudioData(bytes.slice(0), resolve, reject);
        if (r && r.then) r.then(resolve, reject);
      });
      this.buffers.set(trackId, buf);
      return buf;
    })();
    this.decoding.set(trackId, p);
    p.catch(() => {}).finally(() => this.decoding.delete(trackId));
    p.then(() => this.reconcile(), () => {});
    return p;
  }

  /** Free decoded songs we no longer need (they take a lot of memory). */
  keepOnly(ids) {
    for (const id of [...this.buffers.keys()]) {
      if (id !== TEST_TRACK && !ids.includes(id) && this.current?.trackId !== id) this.buffers.delete(id);
    }
  }

  makeTestBuffer() {
    // 4 s loop: a high beep on the first beat, lower beeps on the others.
    // Sharp attacks make any offset between phones easy to hear.
    const sr = this.ctx.sampleRate;
    const buf = this.ctx.createBuffer(1, sr * 4, sr);
    const d = buf.getChannelData(0);
    for (let beat = 0; beat < 4; beat++) {
      const f = beat === 0 ? 1760 : 880;
      const start = beat * sr;
      for (let i = 0; i < sr * 0.09; i++) {
        const t = i / sr;
        d[start + i] = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 35) * 0.9;
      }
    }
    return buf;
  }

  /* ------------------------------------------------------- clock maths */

  sampleAudioClock() {
    const ctx = this.ctx;
    const perfNow = performance.now();
    let ctxT = null;
    let perfT = null;
    const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
      ctxT = ts.contextTime;
      perfT = ts.performanceTime;
      // Sanity check: what we hear must lie a little behind what is being computed.
      const lat = ctx.currentTime - (ctxT + (perfNow - perfT) / 1000);
      if (lat < -0.005 || lat > 1) ctxT = null;
      else this.clockSource = 'measured';
    }
    if (ctxT === null) {
      // Fallback: estimate from the latencies the browser reports.
      ctxT = ctx.currentTime - (ctx.baseLatency || 0) - (ctx.outputLatency || 0);
      perfT = perfNow;
      this.clockSource = 'estimated';
    }
    if (ctx.currentTime <= 0) return;
    const t = localTime(perfT);
    this.dSamples.push({ t, d: t - ctxT * 1000 });
    if (this.dSamples.length > 30) this.dSamples.shift();
    this.D = fitLatest(this.dSamples);
    this.outputLatency = ctx.currentTime - (localTime(perfNow) - this.D) / 1000;
  }

  /** Server time whose audio should be coming out of the speaker at context time c. */
  serverAtCtx(c) {
    return c * 1000 + this.D + this.clock.offset + this.nudgeMs;
  }

  ctxAtServer(s) {
    return (s - this.clock.offset - this.D - this.nudgeMs) / 1000;
  }

  /** Where the song should be at context time c. */
  expectedPos(c) {
    const st = this.state;
    return st.anchorPos + (this.serverAtCtx(c) - st.anchorServer) / 1000;
  }

  /** Song position you should be hearing right now (for the UI). */
  audiblePosition() {
    const st = this.state;
    if (!st) return 0;
    if (!st.playing || st.pending) return st.anchorPos;
    const serverNow = this.clock.serverNow() + this.nudgeMs;
    return st.anchorPos + Math.max(0, serverNow - st.anchorServer) / 1000;
  }

  /* ---------------------------------------------------------- playback */

  reconcile() {
    const st = this.state;
    if (!this.synced || !st) return;
    const ctx = this.ctx;
    const buf = st.trackId && this.buffers.get(st.trackId);
    const shouldPlay = st.playing && !st.pending && buf;

    if (!shouldPlay) {
      // Stop together with everyone else, at the server's cut time.
      if (this.current) this.stopCurrent(Math.max(ctx.currentTime + 0.02, this.ctxAtServer(st.cutAt)));
      return;
    }
    const cur = this.current;
    if (cur && cur.seq === st.seq && cur.trackId === st.trackId) return; // already scheduled
    this.schedule(buf);
  }

  schedule(buf) {
    const ctx = this.ctx;
    const st = this.state;
    const loop = st.trackId === TEST_TRACK;
    const earliest = ctx.currentTime + 0.05;
    let when = this.ctxAtServer(st.anchorServer);
    let pos = st.anchorPos;
    if (when < earliest) {
      // We are late (joined mid-song, slow decode...): jump in where everyone is.
      when = earliest;
      pos = this.expectedPos(when);
    }
    if (loop) pos = mod(pos, buf.duration);

    const old = this.current;
    if (!loop && pos >= buf.duration - 0.05) {
      if (old) this.stopCurrent(Math.max(earliest, this.ctxAtServer(st.cutAt)));
      this.current = { trackId: st.trackId, seq: st.seq, ended: true };
      return;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = loop;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(1, when + FADE);
    src.connect(gain);
    gain.connect(this.master);
    src.start(when, pos);

    const entry = {
      trackId: st.trackId, seq: st.seq, src, gain, loop,
      duration: buf.duration, segCtx: when, segPos: pos, rate: 1, ended: false,
    };
    src.onended = () => {
      entry.ended = true;
      if (this.current === entry && this.onEnded) this.onEnded();
    };
    this.current = entry;

    if (old && old.src) {
      // Same track, new position (seek): switch exactly when the new one starts.
      // Different track: stop at the server's cut time.
      const cut = old.trackId === st.trackId ? when : Math.max(ctx.currentTime + 0.02, this.ctxAtServer(st.cutAt));
      this.fadeOut(old, Math.min(cut, when));
    }
  }

  fadeOut(entry, at) {
    if (!entry.src) return;
    const g = entry.gain.gain;
    g.cancelScheduledValues(at);
    g.setValueAtTime(1, at);
    g.linearRampToValueAtTime(0, at + FADE);
    try { entry.src.stop(at + FADE + 0.01); } catch { /* already stopped */ }
  }

  stopCurrent(at) {
    if (this.current) this.fadeOut(this.current, at);
    this.current = null;
  }

  /** Where the scheduled sound actually is at context time c. */
  actualPos(cur, c) {
    const p = cur.segPos + (c - cur.segCtx) * cur.rate;
    return cur.loop ? mod(p, cur.duration) : p;
  }

  tick() {
    if (!this.running) return;
    this.sampleAudioClock();
    if (!this.synced) return;

    const cur = this.current;
    const st = this.state;
    if (!cur || !cur.src || cur.ended || !st || cur.seq !== st.seq) {
      this.errorMs = null;
      this.reconcile();
      return;
    }

    const c = this.ctx.currentTime;
    if (c < cur.segCtx + 0.05) return; // not started yet
    const actual = this.actualPos(cur, c);
    if (!cur.loop && actual >= cur.duration) return;

    let err = actual - this.expectedPos(c); // seconds, + means we are ahead
    if (cur.loop) err = mod(err + cur.duration / 2, cur.duration) - cur.duration / 2;
    this.errorMs = err * 1000;

    if (Math.abs(err) > HARD_RESYNC && performance.now() - this.lastResync > 2000) {
      this.lastResync = performance.now();
      this.resync();
      return;
    }

    const rate = Math.abs(err) < DEADBAND ? 1 : 1 - clamp(err / CORRECTION_TIME, -MAX_RATE_CHANGE, MAX_RATE_CHANGE);
    if (Math.abs(rate - cur.rate) > 1e-5) {
      cur.segPos = cur.segPos + (c - cur.segCtx) * cur.rate;
      cur.segCtx = c;
      cur.rate = rate;
      cur.src.playbackRate.setValueAtTime(rate, c);
    }
  }

  resync() {
    const buf = this.buffers.get(this.state.trackId);
    if (!buf || !this.current) return;
    this.current.seq = -1; // force schedule() to treat it as stale
    this.current.trackId = this.state.trackId;
    this.schedule(buf);
  }

  /** Internal numbers, for debugging. */
  debugSnapshot() {
    const cur = this.current;
    if (!cur || !cur.src || !this.synced) return null;
    return {
      segCtx: cur.segCtx, segPos: cur.segPos, rate: cur.rate, D: this.D,
      offset: this.clock.offset, rtt: this.clock.rtt, errorMs: this.errorMs,
      outputLatency: this.outputLatency, clockSource: this.clockSource,
    };
  }
}
