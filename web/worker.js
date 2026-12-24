// Web Worker: owns the WebSocket, runs the Rust/WASM core (packet parsing, fMP4 demux, ABR, QoE).
import init, { Player, core_version } from './pkg/wasm_player.js';

let TIME_ORIGIN = performance.timeOrigin || Date.now() - performance.now(); // no timeOrigin before Safari 15
// performance.now() stops while the device sleeps (iOS, macOS) but the wall clock does not: once they part by > 1 s,
// re-anchor on the wall clock, or a page back from the background shows a negative latency of minus the sleep time.
const nowAbs = () => { const t = TIME_ORIGIN + performance.now(), w = Date.now(); if (w - t > 1000) { TIME_ORIGIN += w - t; return w; } return t; };
let lastDecoders = '';
let player = null, ws = null, cfg = null, urlIdx = 0, failedOpens = 0, sessionId = '', reconnectDelay = 500, throttleKbps = 0, lastQoeSent = 0;
const post = (m, transfer) => self.postMessage(m, transfer || []);
// uncaught errors (timers, socket callbacks) also go to the gateway log, which is the only place to see them on a phone
self.addEventListener('error', (e) => { try { event('error', { where: 'uncaught', msg: String(e.message || e).slice(0, 300), at: (e.filename || '').split('/').pop() + ':' + e.lineno }); } catch {} });

// ---- clock sync (NTP style, over the WS ping/pong the gateway already answers): server clock = client clock + offset.
// Needed for a correct gateway->screen latency on devices whose wall clock is not the gateway's.
// The pong is queued behind the media on the same TCP connection, so rtt - min rtt ~ the time media currently waits
// in network queues (bufferbloat) that the gateway cannot see. Exposed as a metric (stats.rttInflationMs) only: in
// A/B runs under tc shaping it did not make the ABR react faster, and RTT spikes (Wi-Fi power save, busy worker)
// would risk false downgrades.
const syncSamples = [];          // {rtt, offset}, newest last
let paused = false; // page in the background: no stream at all (iOS would freeze us anyway)
let pingTimer = 0, pingCount = 0, minRtt = Infinity, rttInflation = 0;
function sendPing() { send({ type: 'ping', t: nowAbs() }); pingCount++; }
function onPong(j) {
  const now = nowAbs(), rtt = now - j.t;
  if (!(rtt >= 0 && rtt < 10000)) return;
  syncSamples.push({ rtt, offset: j.serverTs - (j.t + rtt / 2) });
  if (syncSamples.length > 16) syncSamples.shift();
  minRtt = Math.min(minRtt, rtt);
  rttInflation = rtt - minRtt;
  const best = syncSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a)); // least queued sample = most accurate offset
  post({ type: 'clocksync', offsetMs: best.offset, rttMs: rtt, minRttMs: best.rtt });
}
function startPings() {
  clearInterval(pingTimer); pingCount = 0; minRtt = Infinity; rttInflation = 0;
  syncSamples.length = 0; // a new connection: samples from before (another route, a clock that slept) are stale
  sendPing();
  pingTimer = setInterval(() => { if (pingCount < 6 || pingCount % 2 === 0) sendPing(); else pingCount++; }, 500); // 6 quick, then every 1 s
}

// ---- network jitter: per media packet, transit = arrival - pts. Its spread (p95 - min) over a window is how much
// arrival time varies, i.e. what the jitter buffer must absorb; the pts step is the fragment duration.
const JITTER_WINDOW_MS = 10000, JITTER_SETTLE_MS = 2500;
let arrivals = [], prevPts = null, jitterFrom = 0;
function resetJitter(settle) { arrivals = []; prevPts = null; jitterFrom = nowAbs() + (settle ? JITTER_SETTLE_MS : 0); }
function onMediaArrival(u8, now) {
  if (u8.length < 24 || u8[0] !== 1) return;
  const pts = new DataView(u8.buffer, u8.byteOffset, 24).getFloat64(8, false);
  const step = prevPts === null ? null : pts - prevPts;
  prevPts = pts;
  if (now < jitterFrom) return; // the cached-GOP burst after (re)connect is not network jitter
  if (step !== null && (step <= 0 || step > 1000)) { arrivals = []; return; } // discontinuity / tier jump
  arrivals.push({ t: now, transit: now - pts, step });
}
function jitterStats(now) {
  while (arrivals.length && now - arrivals[0].t > JITTER_WINDOW_MS) arrivals.shift();
  if (arrivals.length < 30) return null;
  const tr = arrivals.map((a) => a.transit).sort((a, b) => a - b);
  const steps = arrivals.map((a) => a.step).filter((x) => x !== null).sort((a, b) => a - b);
  return { jitterMs: tr[Math.floor(tr.length * 0.95)] - tr[0], fragMs: steps.length ? steps[steps.length >> 1] : 33, samples: tr.length };
}

function send(obj) {
  if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
  return false;
}
function event(name, detail) {
  const msg = { type: 'event', sessionId, event: name, detail: detail === undefined ? null : detail };
  if (!send(msg)) fetch('api/telemetry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg) }).catch(() => {});
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'start':
        cfg = m; sessionId = m.sessionId;
        await init();
        player = new Player(m.t0, m.tier);
        post({ type: 'ready', version: core_version() });
        connect();
        setInterval(tick, 500);
        break;
      case 'quality':
        if (!player) return;
        if (m.value === 'auto') { player.set_auto(true); event('quality', { mode: 'auto' }); }
        else {
          const t = Number(m.value);
          player.set_auto(false);
          player.request_manual(t, nowAbs());
          send({ type: 'switch', tier: t, reason: 'manual' });
          event('quality', { mode: 'manual', tier: t });
        }
        break;
      case 'throttle':
        throttleKbps = Number(m.kbps) || 0;
        send({ type: 'throttle', kbps: throttleKbps });
        event('throttle', { kbps: throttleKbps });
        break;
      case 'render':
        if (!player) return;
        player.qoe_render_report(nowAbs(), m.rendered, m.dropped, m.driftMs, m.bufferMs, m.stalled, m.latencyMs, m.clockMode);
        if (m.targetMs) player.set_target_buffer(m.targetMs);
        if (m.decodeLat && m.decodeLat.length) player.qoe_decode_latencies(new Float64Array(m.decodeLat));
        if (m.firstFrameAt) player.qoe_first_frame(m.firstFrameAt);
        if (m.vdec) player.qoe_set_decoders(m.vdec, m.adec || 'none');
        break;
      case 'decoders': {
        if (!player) return;
        player.qoe_set_decoders(m.video, m.audio);
        const key = m.video + '/' + m.audio;
        if (key !== lastDecoders) { lastDecoders = key; event('decoders', { video: m.video, audio: m.audio }); }
        break;
      }
      case 'maxTier':
        if (!player) return;
        player.set_max_tier(m.tier);
        event('decode_limit', { maxTier: m.tier, reason: m.reason });
        break;
      case 'error':
        if (player) player.qoe_error(m.where + ': ' + m.message);
        event('error', { where: m.where, message: m.message });
        break;
      case 'event':
        event(m.event, m.detail);
        break;
      case 'netq':
        setNetq(m.kbps);
        break;
      case 'relive': { // media is stuck in network queues we cannot drain: drop this connection, rejoin at the live edge
        if (paused || !ws) break;
        event('relive', { latencyMs: m.latencyMs });
        const old = ws, closed = old.onclose;
        old.onmessage = null; old.onclose = null; // the close handshake may wait behind the stuck data: do not wait for it
        try { old.close(); } catch (e) { /* ignore */ }
        reconnectDelay = 200; reliveNext = true;
        closed();
        break;
      }
      case 'pause':
        paused = true;
        if (ws) ws.close(); // onclose sees `paused`: no reconnect
        break;
      case 'resume':
        if (!paused) break;
        paused = false;
        if (player && !ws) { reconnectDelay = 500; connect(); }
        break;
      default: break;
    }
  } catch (err) {
    post({ type: 'log', level: 'error', msg: 'worker: ' + (err && err.message ? err.message : err) });
  }
};

// ---- test aid: network-queue simulator (debug page). Received data is handed to the player at `netqKbps` through an
// unbounded queue, like a CDN edge in front of a slow phone: nothing is dropped and the gateway sees no backlog.
// The queue belongs to the connection, so a reconnect throws it away exactly like the real network would.
let reliveNext = false;
let netqKbps = 0, netq = [], netqSock = null, netqBudget = 0, netqTimer = 0;
function deliver(sock, pkt) {
  if (!netqKbps && !netq.length) { onPacket(pkt); return; }
  if (sock !== netqSock) { netq = []; netqSock = sock; }
  netq.push(pkt);
}
function drainNetq() {
  if (netqSock !== ws) { netq = []; netqSock = ws; }
  if (!netqKbps) { while (netq.length) onPacket(netq.shift()); netqBudget = 0; return; }
  netqBudget = Math.min(netqBudget + netqKbps * 1000 / 8 / 50, 256 * 1024);
  while (netq.length && netq[0].length <= netqBudget) { const p = netq.shift(); netqBudget -= p.length; onPacket(p); }
}
function setNetq(kbps) {
  netqKbps = Math.max(0, Number(kbps) || 0);
  if (netqKbps && !netqTimer) netqTimer = setInterval(drainNetq, 20);
  event('netq', { kbps: netqKbps });
}

function connect() {
  if (paused || ws) return;
  // join at the tier ABR wants, not the one still arriving (a pending downgrade waits behind queued data);
  // after a latency reconnect also one tier lower
  const tier = player.rejoin_tier(nowAbs(), reliveNext); reliveNext = false;
  // cfg.urls: [direct host (no Cloudflare), the page's own host]; 2 failed opens in a row on one -> the next, for good
  const base = (cfg.urls && cfg.urls[urlIdx]) || cfg.url;
  const url = base + (base.indexOf('?') >= 0 ? '&' : '?') + 'tier=' + tier;
  const t0 = nowAbs();
  let opened = false;
  ws = cfg.token ? new WebSocket(url, ['lsauth.' + cfg.token]) : new WebSocket(url); // token: see gateway/ws.js acceptUpgrade
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    opened = true; failedOpens = 0;
    reconnectDelay = 500;
    player.qoe_ws_open(nowAbs());
    post({ type: 'status', ws: 'open', connectMs: nowAbs() - t0, host: base.replace(/^wss?:\/\/([^/?]+).*/, '$1') });
    if (throttleKbps) send({ type: 'throttle', kbps: throttleKbps });
    resetJitter(true);
    startPings();
    if (!player.is_auto()) send({ type: 'switch', tier: player.current_tier(), reason: 'manual-reconnect' });
  };
  const sock = ws;
  ws.onmessage = (ev) => { if (typeof ev.data !== 'string') deliver(sock, new Uint8Array(ev.data)); };
  ws.onclose = () => {
    ws = null;
    clearInterval(pingTimer);
    if (paused) {
      post({ type: 'status', ws: 'paused' });
      post({ type: 'reset', reason: 'paused (background)' });
      return;
    }
    if (!opened && cfg.urls && urlIdx < cfg.urls.length - 1 && ++failedOpens >= 2) {
      urlIdx++; failedOpens = 0; reconnectDelay = 200;
      event('ws-fallback', { from: base, to: cfg.urls[urlIdx] });
      post({ type: 'log', level: 'warn', msg: '无法连接 ' + base + '，改用 ' + cfg.urls[urlIdx] });
    }
    post({ type: 'status', ws: 'closed' });
    post({ type: 'reset', reason: 'reconnect' });
    player.qoe_reconnect();
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 5000);
  };
  ws.onerror = () => {};
}

function onPacket(u8) {
  let evs;
  const now = nowAbs();
  onMediaArrival(u8, now);
  try { evs = player.push_packet(u8, now); }
  catch (err) {
    // report the original error first: if the Rust code trapped (a panic / out of memory), the Player stays borrowed
    // and every later call throws "recursive use of an object", which would hide this one
    const msg = String(err) + (err && err.stack ? ' @ ' + String(err.stack).split('\n').slice(0, 3).join(' | ') : '');
    post({ type: 'log', level: 'warn', msg: 'packet: ' + msg });
    event('error', { where: 'push_packet', msg: msg.slice(0, 400), len: u8.length, type: u8[0] });
    try { player.qoe_error(String(err)); } catch {}
    return;
  }
  const samples = [], transfer = [];
  for (const ev of evs) {
    if (ev.kind === 'sample') { samples.push(ev); transfer.push(ev.data.buffer); }
    else if (ev.kind === 'init') post({ type: 'init', tier: ev.tier, video: ev.video, audio: ev.audio });
    else if (ev.kind === 'discontinuity') { resetJitter(true); post({ type: 'reset', reason: 'discontinuity ' + ev.from.toFixed(0) + ' -> ' + ev.to.toFixed(0) }); event('discontinuity', { from: ev.from, to: ev.to }); }
    else if (ev.kind === 'control') onControl(JSON.parse(ev.json));
  }
  if (samples.length) post({ type: 'samples', samples, serverTs: player.last_server_ts() }, transfer);
}

function onControl(j) {
  if (j.type === 'stats') { player.set_server_queue(j.queueMs || 0); j.rttInflationMs = Math.round(rttInflation); }
  if (j.type === 'pong') return onPong(j);
  post({ type: 'control', msg: j });
}

function tick() {
  if (!player) return;
  const now = nowAbs();
  if (player.is_auto() && ws && ws.readyState === 1) {
    const to = player.abr_decide(now);
    if (to >= 0) {
      const reason = player.abr_reason();
      send({ type: 'switch', tier: to, reason });
      post({ type: 'abr', to, reason });
    }
  }
  const snap = player.qoe_snapshot(now);
  post({ type: 'qoe', snap });
  const net = jitterStats(now);
  if (net) post({ type: 'net', ...net });
  if (now - lastQoeSent >= 5000) {
    lastQoeSent = now;
    const msg = { type: 'qoe', sessionId, data: JSON.parse(snap) };
    if (!send(msg)) fetch('api/telemetry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg) }).catch(() => {});
  }
}
