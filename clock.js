// Clock synchronisation with the server.
//
// The phone sends its local time t0. The server replies with the time s on
// its own clock. The reply arrives at local time t2. The server must have
// read its clock somewhere between t0 and t2, so
//
//     s - t2  <=  offset  <=  s - t0          (offset = serverTime - localTime)
//
// Every ping gives such a window. Network delays only ever make windows
// wider, never wrong, so intersecting the windows of many pings narrows the
// offset down far more than any single ping can. Clocks also run at slightly
// different speeds (tens of parts per million), so we first measure that
// drift and correct the older windows for it.

const params = new URLSearchParams(location.search);
// Automated tests use these to give each simulated phone a different, drifting
// clock. They are 0 for real use.
const TEST_SKEW_MS = Number(params.get('__skew')) || 0;
const TEST_DRIFT = (Number(params.get('__drift')) || 0) * 1e-6; // parts per million

/** This device's clock in ms. Pass a performance.now()-style value to convert it. */
export function localTime(perf = performance.now()) {
  return perf * (1 + TEST_DRIFT) + TEST_SKEW_MS;
}

const WINDOW_MS = 45000;     // how much history to use
const BURST = 20;            // quick pings right after connecting
const BURST_GAP_MS = 50;
const STEADY_GAP_MS = 250;
const BUCKET_MS = 1000;      // drift is fitted through the best ping of each bucket
const MAX_DRIFT = 1e-3;      // 1000 ppm: anything more is a measurement problem
const TYPICAL_DRIFT = 100e-6; // assumed until measured: phone clocks are within ~±50 ppm
const DRIFT_BUDGET_MS = 0.5; // only use pings old enough to add this much drift error
const MIN_USE_MS = 2500;
const SLACK_MS = 1;          // tolerance for coarse browser timers

export class ServerClock {
  constructor(send) {
    this.send = send;
    this.samples = [];
    this.tRef = 0;          // local time the estimate refers to
    this.offsetRef = 0;     // serverTime - localTime at tRef, ms
    this.drift = 0;         // change in offset per local ms
    this.rtt = Infinity;    // best round trip in the window, ms
    this.uncertainty = Infinity; // half-width of the remaining window, ms
    this.timer = null;
  }

  get ready() {
    return this.samples.length >= 5;
  }

  /** serverTime - localTime right now, ms. */
  get offset() {
    return this.offsetRef + this.drift * (localTime() - this.tRef);
  }

  serverNow() {
    const t = localTime();
    return t + this.offsetRef + this.drift * (t - this.tRef);
  }

  start() {
    this.stop();
    this.samples = [];
    this.rtt = Infinity;
    this.uncertainty = Infinity;
    this.drift = 0;
    let sent = 0;
    const loop = () => {
      this.send({ t: 'ping', c: localTime() });
      sent++;
      this.timer = setTimeout(loop, sent < BURST ? BURST_GAP_MS : STEADY_GAP_MS);
    };
    loop();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  onPong(msg) {
    const t2 = localTime();
    const t0 = msg.c;
    const rtt = t2 - t0;
    if (!(rtt >= 0 && rtt < 10000)) return;
    const S = this.samples;
    S.push({ t: (t0 + t2) / 2, offset: msg.s - (t0 + t2) / 2, rtt });
    while (S.length > 600 || (S.length > 1 && t2 - S[0].t > WINDOW_MS)) S.shift();
    this.estimate(t2);
  }

  estimate(tRef) {
    const S = this.samples;

    // 1. Drift: least-squares line through the best ping of each time bucket.
    //    Until it is measured well, assume a typical drift and use less history.
    let drift = 0;
    let driftErr = TYPICAL_DRIFT;
    const best = new Map();
    for (const s of S) {
      const k = Math.floor(s.t / BUCKET_MS);
      if (!best.has(k) || s.rtt < best.get(k).rtt) best.set(k, s);
    }
    const pts = [...best.values()];
    if (pts.length >= 6) {
      const n = pts.length;
      const mt = pts.reduce((a, p) => a + p.t, 0) / n;
      const mo = pts.reduce((a, p) => a + p.offset, 0) / n;
      let num = 0;
      let den = 0;
      for (const p of pts) {
        num += (p.t - mt) * (p.offset - mo);
        den += (p.t - mt) ** 2;
      }
      const slope = num / den;
      let sse = 0;
      for (const p of pts) sse += (p.offset - mo - slope * (p.t - mt)) ** 2;
      const stdErr = Math.sqrt(sse / (n - 2) / den);
      if (stdErr < TYPICAL_DRIFT && Math.abs(slope) < MAX_DRIFT) {
        drift = slope;
        driftErr = Math.max(stdErr, 1e-6);
      }
    }
    const useMs = Math.min(WINDOW_MS, Math.max(MIN_USE_MS, DRIFT_BUDGET_MS / driftErr));

    // 2. Intersect the windows of recent pings, each moved forward to tRef.
    let lo = -Infinity;
    let hi = Infinity;
    let bestRtt = Infinity;
    const recent = S.filter((s) => tRef - s.t <= useMs);
    for (const s of recent) {
      const o = s.offset + drift * (tRef - s.t);
      lo = Math.max(lo, o - s.rtt / 2);
      hi = Math.min(hi, o + s.rtt / 2);
      bestRtt = Math.min(bestRtt, s.rtt);
    }

    let offset;
    if (lo <= hi + SLACK_MS) {
      offset = (lo + hi) / 2;
      this.uncertainty = Math.max(0, (hi - lo) / 2);
    } else {
      // The windows disagree (the drift changed, or timers are very coarse):
      // fall back to averaging the few pings with the shortest round trip.
      const top = [...recent].sort((a, b) => a.rtt - b.rtt).slice(0, 3);
      offset = top.reduce((a, s) => a + s.offset + drift * (tRef - s.t), 0) / top.length;
      this.uncertainty = top[top.length - 1].rtt / 2;
    }

    this.tRef = tRef;
    this.offsetRef = offset;
    this.drift = drift;
    this.rtt = bestRtt;
  }
}

/** The host phone's clock: it *is* the room clock, so the offset is zero. */
export class LocalClock {
  constructor() {
    this.offset = 0;
    this.rtt = 0;
    this.uncertainty = 0;
    this.ready = true;
  }
  start() {}
  stop() {}
  onPong() {}
  serverNow() {
    return localTime();
  }
}
