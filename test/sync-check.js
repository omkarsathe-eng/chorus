#!/usr/bin/env node
/*
 * End-to-end sync check for phone-hosted parties.
 *
 * Runs a local PeerJS server and a static file server, then opens a host and
 * several guest "phones" in headless Chromium. They connect to each other
 * over real WebRTC. Every guest's clock is deliberately wrong (off by minutes
 * and drifting), and the host answers clock pings with random delays. The test
 * plays songs and measures, in real time, when each phone's speaker plays the
 * same moment of the song.
 *
 * Setup:  npm install && npx playwright install chromium
 * Run:    npm test
 */
const { chromium } = require('playwright');
const { PeerServer } = require('peer');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WEB_PORT = 8090;
const PEER_PORT = 9000;
const BASE = `http://127.0.0.1:${WEB_PORT}/`;
const JITTER_MS = Number(process.env.JITTER ?? 20);
const LIMIT_MS = Number(process.env.LIMIT ?? 5);
const TEST_PARAMS = `__peer=127.0.0.1:${PEER_PORT}&__ice=none`;

const HOST = { name: 'Host', skew: 0, drift: 0 };
const GUESTS = [
  { name: 'Phone B', skew: 123456.7, drift: 80 },
  { name: 'Phone C', skew: -98765.4, drift: -60 },
  { name: 'Phone D', skew: 3e6, drift: 250 },
];
const LATE = { name: 'Late joiner', skew: -40000, drift: -150 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function staticServer() {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webmanifest': 'application/manifest+json' };
  return http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, BASE).pathname);
    const file = path.normalize(path.join(ROOT, p.endsWith('/') ? p + 'index.html' : p));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  }).listen(WEB_PORT, '127.0.0.1');
}

function makeWav(file, seconds, freq) {
  const sr = 22050;
  const n = Math.floor(sr * seconds);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const v = Math.sin(2 * Math.PI * freq * t) * (0.3 + 0.2 * Math.sin(2 * Math.PI * 2 * t));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
}

async function waitFor(page, fn, arg, what, timeout = 20000) {
  try {
    await page.waitForFunction(fn, arg, { timeout, polling: 50 });
  } catch {
    throw new Error(`Timed out waiting for ${what}`);
  }
}

// Real (wall-clock) time at which this phone's speaker plays song position P,
// from a fresh reading of the audio hardware clock.
function speakerTimeFor(page, P) {
  return page.evaluate(async (P) => {
    const p = window.__chorus.player;
    const cur = p.current;
    if (!cur || !cur.src || cur.ended) return null;
    const ctx = p.ctx;
    const Ds = [];
    for (let i = 0; i < 9; i++) {
      const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) Ds.push(ts.performanceTime - ts.contextTime * 1000);
      else Ds.push(performance.now() - (ctx.currentTime - (ctx.baseLatency || 0) - (ctx.outputLatency || 0)) * 1000);
      await new Promise((r) => setTimeout(r, 8));
    }
    Ds.sort((a, b) => a - b);
    const D = Ds[Ds.length >> 1];
    let target = P;
    if (cur.loop) target = ((P % cur.duration) + cur.duration) % cur.duration;
    const c = cur.segCtx + (target - cur.segPos) / cur.rate;
    return { at: performance.timeOrigin + c * 1000 + D };
  }, P);
}

async function measure(label, pages, names) {
  const P = await pages[0].evaluate(() => window.__chorus.player.audiblePosition() + 1);
  const results = [];
  for (const page of pages) results.push(await speakerTimeFor(page, P));
  if (results.some((r) => !r)) {
    console.log(`  ${label}: not every phone is playing`, results.map((r) => !!r));
    return Infinity;
  }
  const offsets = results.map((r) => r.at - results[0].at);
  const spread = Math.max(...offsets) - Math.min(...offsets);
  const cells = offsets.map((o, i) => `${names[i]} ${o >= 0 ? '+' : ''}${o.toFixed(2)}`).join('  ');
  console.log(`  ${label.padEnd(28)} spread ${spread.toFixed(2).padStart(5)} ms   [${cells}]`);
  return spread;
}

async function openPhone(browser, phone, query) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript((n) => localStorage.setItem('chorus.name', n), phone.name);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`  [${phone.name}] page error:`, e.message));
  await page.goto(`${BASE}?${query}&${TEST_PARAMS}&__skew=${phone.skew}&__drift=${phone.drift}`);
  return page;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-test-'));
  const songs = [['Song One.wav', 30, 440], ['Song Two.wav', 12, 660], ['Guest Song.wav', 10, 550]]
    .map(([name, s, f]) => { const p = path.join(tmp, name); makeWav(p, s, f); return p; });

  const web = staticServer();
  const peerServer = PeerServer({ port: PEER_PORT, path: '/', host: '127.0.0.1' });
  const browser = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const spreads = [];
  const checks = [];
  const check = (what, ok) => { checks.push(ok); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); };
  try {
    console.log(`\nHost answers clock pings with up to ${JITTER_MS} ms random delay each way. Pass limit: ${LIMIT_MS} ms.\n`);
    for (const p of [HOST, ...GUESTS, LATE]) console.log(`  ${p.name.padEnd(12)} clock off by ${(p.skew / 1000).toFixed(1)} s, drifting ${p.drift} ppm`);
    console.log('');

    // The host starts a party
    const host = await openPhone(browser, HOST, `__jitter=${JITTER_MS}`);
    await host.click('#createBtn');
    await waitFor(host, () => window.__chorus.code && window.__chorus.connState === 'connected', null, 'party to start');
    const code = await host.evaluate(() => window.__chorus.code);
    await host.click('#closeInvite').catch(() => {});
    check(`host started party ${code}`, true);

    // Guests join with the link
    const pages = [host];
    for (const g of GUESTS) {
      const page = await openPhone(browser, g, `r=${code}`);
      await page.click('#unlockBtn');
      pages.push(page);
    }
    const names = [HOST, ...GUESTS].map((p) => p.name);
    for (const page of pages) await waitFor(page, () => window.__chorus.player.synced, null, 'clock sync');
    check('every guest connected over WebRTC and synced its clock', true);

    // Host adds two songs, a guest adds one
    await host.setInputFiles('#fileInput', songs.slice(0, 2));
    await pages[1].setInputFiles('#fileInput', songs[2]);
    for (const page of pages) await waitFor(page, () => window.__chorus.tracks.length === 3, null, 'all songs in the queue');
    check('host and guest uploads reached every phone', true);

    // Play
    await host.click('#playBtn');
    for (const page of pages) await waitFor(page, () => window.__chorus.player.current?.src, null, 'playback start');
    await sleep(1500);
    spreads.push(await measure('Start of song', pages, names));
    await sleep(6000);
    spreads.push(await measure('After 8 s', pages, names));
    await sleep(6000);
    spreads.push(await measure('After 14 s', pages, names));

    // A guest seeks
    const prog = await pages[2].$('#progress');
    const box = await prog.boundingBox();
    await pages[2].mouse.click(box.x + box.width * 0.7, box.y + box.height / 2);
    await sleep(2500);
    spreads.push(await measure('After a guest seeks', pages, names));

    // Late joiner
    const late = await openPhone(browser, LATE, `r=${code}`);
    await late.click('#unlockBtn');
    await waitFor(late, () => window.__chorus.player.current?.src, null, 'late joiner playback', 30000);
    pages.push(late);
    names.push(LATE.name);
    await sleep(2500);
    spreads.push(await measure('Late joiner', pages, names));

    // Auto-advance to the next song
    await waitFor(host, () => window.__chorus.state?.trackId === window.__chorus.tracks[1].id && !window.__chorus.state.pending, null, 'auto-advance', 30000);
    for (const page of pages) await waitFor(page, () => window.__chorus.player.current?.trackId === window.__chorus.tracks[1].id && window.__chorus.player.current?.src, null, 'song 2 on every phone');
    await sleep(2000);
    spreads.push(await measure('Next song (auto-advance)', pages, names));

    // Sync test beeps, started by a guest
    await pages[3].click('.tab[data-tab="devices"]');
    await pages[3].click('#testBtn');
    for (const page of pages) await waitFor(page, () => window.__chorus.player.current?.trackId === '__test__' && window.__chorus.player.current?.src, null, 'test beeps');
    await sleep(2000);
    spreads.push(await measure('Sync test beeps', pages, names));

    // Pause stops everyone
    await host.click('#playBtn');
    await sleep(800);
    const stopped = await Promise.all(pages.map((p) => p.evaluate(() => !window.__chorus.player.current)));
    check('pause stopped every phone', stopped.every(Boolean));

    // Host ends the party
    await host.click('#leaveBtn');
    await host.click('#endConfirm');
    await sleep(1500);
    const sentHome = await Promise.all(pages.slice(1).map((p) => p.evaluate(() => !document.getElementById('home').hidden && document.getElementById('homeError').textContent)));
    check('ending the party sends every guest home', sentHome.every((t) => t && t.includes('ended')));

    // Joining a party that doesn't exist explains why
    const stray = await openPhone(browser, { name: 'Stray', skew: 0, drift: 0 }, 'r=ZZZZ');
    await waitFor(stray, () => !document.getElementById('home').hidden, null, 'missing party error', 30000);
    const msg = await stray.textContent('#homeError');
    check(`missing party shows: "${msg}"`, msg.includes('No party called ZZZZ'));

    const worst = Math.max(...spreads);
    const ok = worst <= LIMIT_MS && checks.every(Boolean);
    console.log(`\nWorst spread between phones: ${worst.toFixed(2)} ms  ->  ${ok ? 'PASS' : 'FAIL'}\n`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    await browser.close();
    web.close();
    peerServer.close?.();
    setTimeout(() => process.exit(), 200);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
