// Main thread: WebGL rendering + audio + A/V clock + UI. All network/demux/ABR/QoE work is in worker.js (Rust/WASM).
import { VideoPipeline, WebGLRenderer, startWorker, MODULE_WORKERS } from './webgl-renderer.js';
import { AudioPlayer } from './audio-player.js';
import { ScreenWake } from './wake-lock.js';

const $ = (id) => document.getElementById(id);
let TIME_ORIGIN = performance.timeOrigin || Date.now() - performance.now(); // no timeOrigin before Safari 15
// performance.now() stops while the device sleeps (iOS, macOS) but the wall clock does not: once they part by > 1 s,
// re-anchor on the wall clock, or a page back from the background shows a negative latency of minus the sleep time.
const nowAbs = () => { const t = TIME_ORIGIN + performance.now(), w = Date.now(); if (w - t > 1000) { TIME_ORIGIN += w - t; return w; } return t; };
// Jitter buffer kept behind the newest received frame is DYNAMIC (stability first):
//   join at 220ms; stall / underrun / ABR downgrade -> +120ms up to MAX (500ms);
//   8s+ without trouble -> step down every 1.5s to an ADAPTIVE FLOOR = fragment duration + measured arrival
//   jitter (p95 - min, from the worker) + decode p95 + safety margin, clamped to FLOOR_MIN..FLOOR_MAX.
const MIN_TARGET_MS = 220, MAX_TARGET_MS = 500;
const FLOOR_MIN_MS = 120, FLOOR_MAX_MS = 400, FLOOR_SAFETY_MS = 40;
const MAX_LATENCY_MS = 950;      // hard seek to the live edge only above this (burst after a major stall / reconnect)
const RELIVE_LATENCY_MS = 2000, RELIVE_AFTER_MS = 2000, RELIVE_COOLDOWN_MS = 8000; // see the latency guard in frame()
const JOIN_WINDOW_MS = 2000;     // right after joining, the cached-GOP burst is skipped straight to the live edge
// gentle playback speed, proportional to the (smoothed) buffer error and quantized to 0.01 (audio is time-stretched
// smoothly in the worklet, no clicks): catch up 1.02..1.07 above target+50ms, rebuild 0.98..0.94 below target-90ms
const CATCHUP_MAX = 0.07, REBUILD_MAX = 0.06, CATCHUP_START_MS = 50, REBUILD_START_MS = 90, RATE_STOP_MS = 10, BUF_EMA_MS = 300;
const catchupRate = (e) => 1 + Math.min(CATCHUP_MAX, Math.max(0.02, Math.round((e / 2000) * 100) / 100));
const rebuildRate = (e) => 1 - Math.min(REBUILD_MAX, Math.max(0.02, Math.round((-e / 1500) * 100) / 100));
const TIER_NAMES = ['低清 360p', '标清 540p', '高清 720p', '超清 1080p'];
const TOP_TIER = TIER_NAMES.length - 1;
const WASM_START_MAX_TIER = 2; // CPU decode: start capped at 720p, the headroom check below may lift it
const t0 = nowAbs();
const qs0 = new URLSearchParams(location.search);
let decoderMode = qs0.get('decoder') === 'wasm' ? 'wasm' : 'auto';   // 'auto' = WebCodecs first, per-track WASM fallback
const RELIVE_ON = qs0.get('relive') !== '0'; // ?relive=0: old behaviour, for comparison tests
const DEC_LABEL = { webcodecs: 'WebCodecs', wasm: 'WASM 软解', none: '-' };
const sessionId = (self.crypto && crypto.randomUUID) ? crypto.randomUUID() : 's-' + Math.random().toString(36).slice(2) + Date.now().toString(36);

const ui = {
  canvas: $('video'), unmute: $('unmute'), status: $('status'), overlay: $('qoe'), quality: $('quality'),
  net: $('net'), decoder: $('decoder'), qoeToggle: $('qoeToggle'), log: $('log'), badge: $('tierBadge'), err: $('error'),
};
const st = {
  rendered: 0, dropped: 0, driftMs: NaN, stalled: false, firstFrameAt: null, lastRenderAt: 0, catchups: 0,
  clockMode: 'none', tier: null, res: '', ws: 'connecting', server: {}, qoe: null, lastServerTs: 0, lastFragEnd: 0, latencyMs: NaN,
  hasAudio: false, targetMs: MIN_TARGET_MS, skipped: 0, joinSkipMs: 0,
  floorMs: MIN_TARGET_MS, jitterMs: NaN, fragMs: NaN, bufEma: null, bufEmaAt: 0,
  highLatSince: 0, lastReliveAt: -1e9, relives: 0, clockOffsetMs: 0, rttMs: NaN, clockSynced: false, ingestLagMs: null, channel: null, channelTitle: '',
};

function logLine(msg, cls) {
  const d = document.createElement('div');
  d.textContent = new Date().toLocaleTimeString() + '  ' + msg;
  if (cls) d.className = cls;
  ui.log.prepend(d);
  while (ui.log.childNodes.length > 40) ui.log.removeChild(ui.log.lastChild);
}
function showError(msg) { ui.err.textContent = msg; ui.err.hidden = false; }

// ------------------------------------------------------------------ clock
const audio = new AudioPlayer({
  mode: decoderMode,
  onError: (m) => reportError('audio', m),
  getClock: () => (clock.started ? clock.now() : null),
  onBackend: (b, why) => { logLine('音频解码器 -> ' + DEC_LABEL[b] + ' (' + why + ')', b === 'wasm' ? 'warn' : 'ok'); sendDecoders(); },
});
// Media position = pts0 + (wall - w0) * rate. rate != 1 only during gentle catch-up / buffer rebuild.
const clock = {
  started: false, pts0: 0, w0: 0, rate: 1, frozen: null,
  rebase(pts) { this.pts0 = pts; this.w0 = performance.now(); },
  start(pts) { this.rebase(pts); this.rate = 1; this.started = true; this.frozen = null; audio.setSpeed(1); audio.seek(pts); },
  mono() { return this.frozen !== null ? this.frozen : this.pts0 + (performance.now() - this.w0) * this.rate; },
  now() {
    if (audio.isMaster()) { const a = audio.currentPts(); this.rebase(a); this.frozen = null; st.clockMode = 'audio'; return a; }
    st.clockMode = this.frozen !== null ? 'mono(frozen)' : 'mono';
    return this.mono();
  },
  frozenAt: 0,
  freeze() { if (this.frozen === null) this.frozen = this.frozenAt = this.mono(); },
  unfreeze() { if (this.frozen !== null) { this.frozenAt = this.frozen; this.rebase(this.frozen); this.frozen = null; } },
  seek(pts) { this.rebase(pts); if (this.frozen !== null) this.frozen = pts; audio.seek(pts); },
  setRate(r) {
    if (r === this.rate) return;
    if (this.frozen === null) this.rebase(this.mono());
    this.rate = r; audio.setSpeed(r);
  },
  reset() { this.started = false; this.frozen = null; this.rate = 1; audio.setSpeed(1); },
};

let joinAt = -1e9;
// ------------------------------------------------------------------ pipeline
let renderer;
try {
  renderer = new WebGLRenderer(ui.canvas, {
    onContextLost: () => { reportError('webgl', 'context lost'); logLine('WebGL context lost', 'warn'); },
    onContextRestored: () => logLine('WebGL context restored'),
  });
} catch (e) { showError('WebGL 不可用: ' + e.message); throw e; }

const video = new VideoPipeline({
  onError: (m) => reportError('video', m),
  getClock: () => (clock.started ? clock.now() : null),
  onConfig: (v) => { st.res = v.width + 'x' + v.height; },
  onBackend: (b, why) => { logLine('视频解码器 -> ' + DEC_LABEL[b] + ' (' + why + ')', b === 'wasm' ? 'warn' : 'ok'); setMaxTier(b === 'wasm' ? Math.min(st.maxTier, WASM_START_MAX_TIER) : TOP_TIER, b === 'wasm' ? 'WASM 软解起始上限' : 'hardware decode'); sendDecoders(); },
  mode: decoderMode,
  isQuiet: () => performance.now() - joinAt < JOIN_WINDOW_MS + 1500 || clock.rate > 1, // stale-GOP / catch-up skips are not "drops"
});
if (!VideoPipeline.supported()) showError('此浏览器既不支持 WebCodecs 也不支持 WebAssembly，无法播放。');
else if (!VideoPipeline.webcodecsSupported()) logLine('WebCodecs 不可用（非安全上下文或旧浏览器）→ 使用 WASM 软解 (rust_h264)', 'warn');

const worker = startWorker('worker', import.meta.url);
if (!MODULE_WORKERS) logLine('浏览器不支持 module Worker（Safari < 15）→ 使用 classic Worker', 'warn');
worker.onerror = (e) => showError('Worker 加载失败: ' + (e.message || e));

let pendingInitAudio = null;
worker.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'fatal': {
      reportError('worker', 'WASM core crashed: ' + m.msg);
      let last = 0; try { last = Number(sessionStorage.getItem('ls-fatal-reload') || 0); } catch {}
      if (Date.now() - last > 60000) { try { sessionStorage.setItem('ls-fatal-reload', String(Date.now())); } catch {} setTimeout(() => location.reload(), 1500); }
      else showError('播放器出错，请刷新页面。');
      break;
    }
    case 'ready': logLine('Rust WASM core v' + m.version + ' ready; renderer=' + renderer.describe()); break;
    case 'status':
      st.ws = m.ws; if (m.host) st.wsHost = m.host; // the host the video actually comes from (direct or Cloudflare)
      logLine('WebSocket ' + m.ws + (m.host ? ' ' + m.host : '') + (m.connectMs ? ' (' + m.connectMs.toFixed(0) + 'ms)' : ''), m.ws === 'open' ? '' : 'warn');
      break;
    case 'init':
      st.tier = m.tier;
      ui.badge.textContent = TIER_NAMES[m.tier];
      if (m.video) video.pushConfig(m.video);
      st.hasAudio = !!m.audio;
      audio.configure(m.audio || null);
      logLine('init ' + TIER_NAMES[m.tier] + (m.video ? ' ' + m.video.codec + ' ' + m.video.width + 'x' + m.video.height : '') + (m.audio ? ' + ' + m.audio.codec : ''));
      break;
    case 'samples': {
      let end = 0;
      for (const s of m.samples) {
        if (s.track === 'video') { video.pushSample(s); end = Math.max(end, s.pts + s.duration); }
        else audio.decode(s);
      }
      if (end) { st.lastServerTs = m.serverTs; st.lastFragEnd = end; }
      video.pump(); // start decoding now, not at the next rAF (saves up to one frame interval, more when rAF is throttled)
      break;
    }
    case 'clocksync': st.clockOffsetMs = m.offsetMs; st.rttMs = m.rttMs; st.clockSynced = true; break;
    case 'net': updateFloor(m); break;
    case 'reset':
      logLine('reset: ' + m.reason, 'warn');
      video.reset(); audio.flush(); clock.reset(); st.bufEma = null;
      st.latencyMs = NaN; st.highLatSince = 0; // no stale value while reconnecting / paused (it would also re-trigger relive)
      break;
    case 'control': onControl(m.msg); break;
    case 'abr': logLine('ABR -> ' + TIER_NAMES[m.to] + '  ' + m.reason, 'abr'); if (st.tier !== null && m.to < st.tier) bumpTarget('ABR 降档'); break;
    case 'qoe': st.qoe = JSON.parse(m.snap); break;
    case 'log': logLine(m.msg, m.level); break;
    default: break;
  }
};

function onControl(c) {
  switch (c.type) {
    case 'hello': st.channel = c.channel || null; st.channelTitle = c.title || ''; logLine('gateway hello: client #' + c.clientId + (c.channel ? ', channel ' + c.channel + ' (' + c.title + ')' : '') + ', tiers ' + c.tiers.map((t) => t.label + (t.width ? '' : '(offline)')).join(' / ')); break;
    case 'stats': st.server = c; st.ingestLagMs = c.ingestLagMs ?? null; break;
    case 'switching': logLine('切换中 ' + TIER_NAMES[c.from] + ' -> ' + TIER_NAMES[c.to] + ' (等待下一个 IDR)'); break;
    case 'switched': logLine('已在关键帧切换到 ' + TIER_NAMES[c.to] + (c.waitedMs ? ' (等待 ' + c.waitedMs + 'ms)' : ''), 'ok'); break;
    case 'switch_failed': logLine('切换失败: 目标档位无关键帧', 'warn'); break;
    case 'dropped': logLine('网关丢弃积压 ' + c.fragments + ' 个分片 (' + c.reason + ')', 'warn'); break;
    case 'throttle': logLine(c.kbps ? '弱网模拟: 限速 ' + c.kbps + ' kbps' : '弱网模拟: 关闭', c.kbps ? 'warn' : 'ok'); break;
    default: break;
  }
}

function reportError(where, message) {
  logLine(where + ': ' + message, 'err');
  worker.postMessage({ type: 'error', where, message: String(message) });
}

// ------------------------------------------------------------------ render loop (PTS scheduled)
let pendingDraw = null;
/** Dynamic jitter buffer: grow after trouble, shrink slowly after sustained health. */
let lastBadAt = performance.now(), lastStepAt = 0, prevStalled = false, prevUnderruns = 0;
function bumpTarget(why) {
  lastBadAt = performance.now();
  const n = Math.min(MAX_TARGET_MS, st.targetMs + 120);
  if (n !== st.targetMs) { st.targetMs = n; logLine('目标缓冲 ↑ ' + n + 'ms (' + why + ')', 'warn'); }
}
function relaxTarget() {
  const now = performance.now();
  if (st.targetMs > st.floorMs && now - lastBadAt > 8000 && now - lastStepAt > 1500 && !st.stalled && (st.bufferMs || 0) >= st.targetMs - 60) {
    lastStepAt = now; st.targetMs = Math.max(st.floorMs, st.targetMs - Math.max(20, Math.round((st.targetMs - st.floorMs) / 3)));
    logLine('目标缓冲 ↓ ' + st.targetMs + 'ms (网络稳定, 下限 ' + st.floorMs + 'ms)');
  }
}
/** Adaptive floor of the target buffer from measured network jitter (worker) + decode latency. */
function updateFloor(n) {
  st.jitterMs = n.jitterMs; st.fragMs = n.fragMs;
  const dec = Math.min(60, (st.qoe && st.qoe.decodeP95Ms) || 0);
  const f = Math.round(Math.min(FLOOR_MAX_MS, Math.max(FLOOR_MIN_MS, n.fragMs + n.jitterMs + dec + FLOOR_SAFETY_MS)));
  st.floorMs = f;
  if (st.targetMs < f) { st.targetMs = f; logLine('目标缓冲 ↑ ' + f + 'ms (网络抖动 ' + n.jitterMs.toFixed(0) + 'ms)', 'warn'); }
}
/** Keeps buffer (newest received pts - playback position) near the target: join skip, gentle speed-up/slow-down, hard seek only for big bursts. */
function controlLatency(t, last) {
  if (clock.frozen !== null) { clock.setRate(1); st.bufEma = null; return t; }
  const buf = last - t, T = st.targetMs, joining = performance.now() - joinAt < JOIN_WINDOW_MS;
  if (buf > (joining ? T + 120 : MAX_LATENCY_MS)) { // stale cached GOP at join, or a burst after a major stall / reconnect
    const to = last - T;
    if (joining) st.joinSkipMs += buf - T; else { st.catchups++; logLine('追帧: 跳到直播点 (buffer ' + buf.toFixed(0) + 'ms > ' + MAX_LATENCY_MS + 'ms)'); }
    clock.setRate(1); clock.seek(to); st.bufEma = null;
    return to;
  }
  // the raw buffer is a saw-tooth (one fragment arrives, then drains): steer on a ~300ms EMA of it
  const now = performance.now();
  st.bufEma = st.bufEma === null ? buf : st.bufEma + (buf - st.bufEma) * (1 - Math.exp(-Math.min(100, now - st.bufEmaAt) / BUF_EMA_MS));
  st.bufEmaAt = now;
  const e = st.bufEma - T;
  let r = clock.rate;
  if (r > 1) r = e > RATE_STOP_MS ? catchupRate(e) : 1;
  else if (r < 1) r = e < -RATE_STOP_MS ? rebuildRate(e) : 1;
  else if (e > CATCHUP_START_MS) r = catchupRate(e);
  else if (e < -REBUILD_START_MS && buf > 0 && video.shown) r = rebuildRate(e);
  clock.setRate(r);
  return t;
}

function frame() {
  requestAnimationFrame(frame);
  renderer.resizeCanvas();
  video.pump();
  const ready = video.ready;
  if (!clock.started) {
    if (!ready.length) return;
    // join: start right at the live edge (newest received pts - target), not at the oldest frame of the cached GOP
    const newest = video.bufferedPts();
    clock.start(Math.max(ready[0].pts, newest !== null ? newest - st.targetMs : 0));
    joinAt = performance.now();
  }
  let t = clock.now();
  const last = video.bufferedPts();
  if (last !== null) {
    if (clock.frozen !== null && last > clock.frozen + st.targetMs * 0.75) { // data is back: rebuild the cushion then resume
      clock.unfreeze();
      // a gap in the data (gateway dropped a backlog / downgrade flush): nothing to show in between -> resume at the live edge
      if (last - clock.frozenAt > st.targetMs + 300) { clock.seek(last - st.targetMs); logLine('数据缺口 ' + (last - clock.frozenAt).toFixed(0) + 'ms → 从直播点恢复', 'warn'); }
      t = clock.now();
    }
    t = controlLatency(t, last);
  }
  // pick the newest frame that is due; older due frames are dropped (30fps rAF in low-power mode, late decode...)
  let pick = null;
  const quiet = performance.now() - joinAt < JOIN_WINDOW_MS || clock.rate > 1; // skipping stale / catch-up frames is intentional, not a "drop"
  while (ready.length && ready[0].pts <= t + 4) { if (pick) { pick.frame.close(); if (quiet) st.skipped++; else st.dropped++; } pick = ready.shift(); }
  if (pick && !pendingDraw) {
    const p = renderer.draw(pick.frame);
    const f = pick.frame;
    if (p) { pendingDraw = p.catch((e) => reportError('webgl', e.message)).finally(() => { f.close(); pendingDraw = null; }); } else f.close();
    st.rendered++; st.driftMs = pick.pts - t; st.lastRenderAt = performance.now();
    video.shown = true;
    if (!st.firstFrameAt) {
      st.firstFrameAt = nowAbs();
      logLine('首帧 TTFF ' + (st.firstFrameAt - t0).toFixed(0) + 'ms', 'ok');
      worker.postMessage({ type: 'event', event: 'first_frame', detail: { ttffMs: st.firstFrameAt - t0 } });
    }
  } else if (pick) { pick.frame.close(); st.dropped++; }
  else if (!ready.length && !video.encoded.length && last !== null && t > last + 60 && clock.frozen === null && !audio.isMaster()) {
    clock.freeze(); bumpTarget('缓冲耗尽'); // starvation: stop the clock so playback resumes in sync instead of skipping
  }
  if (audio.active && !audio.isMaster() && clock.started && performance.now() - (audio._lastSync || 0) > 500) {
    audio._lastSync = performance.now(); audio.seek(clock.mono()); // audio fell behind (no data/underrun): realign
  }
  st.stalled = !!st.firstFrameAt && performance.now() - st.lastRenderAt > 300;
  // gateway receive -> on screen, in the gateway's clock (offset from the WS ping/pong clock sync)
  if (st.lastServerTs && clock.started) st.latencyMs = (nowAbs() + st.clockOffsetMs - st.lastServerTs) + (st.lastFragEnd - t);
  // Media held up in network queues (Cloudflare edge, carrier buffers) is invisible to the gateway's backlog check
  // (the proxy accepts data at once) and to the local-buffer check (it has not arrived yet). Act on the real
  // gateway->screen latency: if it stays high, reconnect, which throws the queued data away and rejoins at the live edge.
  if (RELIVE_ON && st.clockSynced && st.latencyMs > RELIVE_LATENCY_MS && !document.hidden) {
    const n = performance.now();
    if (!st.highLatSince) st.highLatSince = n;
    else if (n - st.highLatSince > RELIVE_AFTER_MS && n - st.lastReliveAt > RELIVE_COOLDOWN_MS) {
      st.lastReliveAt = n; st.highLatSince = 0; st.relives++;
      logLine('延迟 ' + Math.round(st.latencyMs) + 'ms 持续过高 (网络排队): 重连到直播点', 'warn');
      worker.postMessage({ type: 'relive', latencyMs: Math.round(st.latencyMs) });
    }
  } else st.highLatSince = 0;
}
requestAnimationFrame(frame);

// periodic report to the worker (QoE engine in Rust)
let lastRendered = 0, lastDropped = 0;
setInterval(() => {
  const t = clock.started ? clock.now() : null;
  const last = video.bufferedPts();
  const bufferMs = t !== null && last !== null ? Math.max(0, last - t) : 0;
  const dropped = st.dropped + video.droppedLate;
  worker.postMessage({
    type: 'render', rendered: st.rendered - lastRendered, dropped: dropped - lastDropped, driftMs: audio.isMaster() ? st.driftMs : NaN,
    bufferMs, stalled: st.stalled, latencyMs: st.latencyMs, clockMode: st.clockMode, decodeLat: video.decodeLat.splice(0), firstFrameAt: st.firstFrameAt,
    vdec: video.describe(), adec: audio.describe(), targetMs: st.targetMs,
  });
  decodeLimit();
  if (st.stalled && !prevStalled) bumpTarget('卡顿');
  prevStalled = st.stalled;
  if (audio.clock.underruns > prevUnderruns) bumpTarget('音频欠载');
  prevUnderruns = audio.clock.underruns;
  relaxTarget();
  lastRendered = st.rendered; lastDropped = dropped;
  st.bufferMs = bufferMs;
  updateOverlay();
}, 500);

// ------------------------------------------------------------------ decoders telemetry + software-decode capacity limit
function sendDecoders() { worker.postMessage({ type: 'decoders', video: video.describe(), audio: audio.describe() }); }
st.maxTier = TOP_TIER;
let overload = 0, headroomSince = 0;
function setMaxTier(t, why) {
  if (t === st.maxTier) return;
  st.maxTier = t;
  worker.postMessage({ type: 'maxTier', tier: t, reason: why });
  logLine('解码能力上限 -> ' + TIER_NAMES[t] + ' (' + why + ')', t < TOP_TIER ? 'warn' : 'ok');
}
/** WASM decoding runs on the CPU: if one frame takes longer than ~85% of the 33ms frame budget, cap the ABR tier. */
function decodeLimit() {
  const ms = video.softAvgMs();
  if (Number.isNaN(ms) || st.tier === null) { overload = 0; headroomSince = 0; return; }
  if (ms > 28) {
    headroomSince = 0;
    if (++overload >= 4 && st.tier > 0 && st.maxTier >= st.tier) { overload = 0; setMaxTier(st.tier - 1, 'WASM 解码 ' + ms.toFixed(1) + 'ms/帧 > 28ms'); }
  } else {
    overload = 0;
    // the next tier has ~1.8-2.3x the pixels: only lift the cap when there is clear headroom for 30s
    if (st.maxTier < TOP_TIER && st.tier >= st.maxTier && ms * 2.3 < 26) {
      if (!headroomSince) headroomSince = performance.now();
      else if (performance.now() - headroomSince > 30000) { headroomSince = 0; setMaxTier(st.maxTier + 1, 'WASM 解码 ' + ms.toFixed(1) + 'ms/帧，有余量'); }
    } else headroomSince = 0;
  }
}

// ------------------------------------------------------------------ UI
function fmt(v, d = 0, unit = '') { return v === null || v === undefined || Number.isNaN(v) ? '-' : Number(v).toFixed(d) + unit; }
function updateOverlay() {
  ui.status.textContent = (st.ws === 'open' ? '● 直播中' : '○ ' + st.ws) + '  ' + (st.tier !== null ? TIER_NAMES[st.tier] : '') + '  ' + st.res + (audio.muted ? '  🔇' : '  🔊');
  if (ui.overlay.hidden) return;
  const q = st.qoe || {};
  const rows = [
    ['档位', (st.tier !== null ? TIER_NAMES[st.tier] : '-') + (q.pendingTier !== null && q.pendingTier !== undefined ? ' → ' + TIER_NAMES[q.pendingTier] : '') + (q.auto ? ' (Auto)' : ' (手动)')],
    ['分辨率 / 渲染', st.res + ' / ' + renderer.describe()],
    ['FPS / 渲染 / 丢帧', fmt(q.fps, 1) + ' / ' + (q.rendered ?? '-') + ' / ' + (q.dropped ?? '-')],
    ['TTFF / 建连 / 首包', fmt(q.ttffMs, 0, 'ms') + ' / ' + fmt(q.connectMs, 0, 'ms') + ' / ' + fmt(q.ttfbMs, 0, 'ms')],
    ['缓冲 / 目标缓冲 / 下限', fmt(st.bufferMs, 0, 'ms') + ' / ' + st.targetMs + 'ms / ' + st.floorMs + 'ms' + (clock.rate !== 1 ? '  ⏩x' + clock.rate.toFixed(2) : '')],
    ['延迟 网关→屏 / 封装→屏', fmt(st.latencyMs, 0, 'ms') + ' / ' + (st.ingestLagMs === null ? '-' : fmt(st.latencyMs + st.ingestLagMs, 0, 'ms')) + (st.clockSynced ? '' : ' (时钟未同步)')],
    ['RTT / 网络排队 / 抖动 / 分片', fmt(st.rttMs, 0, 'ms') + ' / ' + fmt(st.server.rttInflationMs, 0, 'ms') + ' / ' + fmt(st.jitterMs, 0, 'ms') + ' / ' + fmt(st.fragMs, 0, 'ms')],
    ['吞吐 / 到达率', fmt(q.throughputKbps, 0, 'kbps') + ' / ' + fmt(q.arrivalRatio, 2)],
    ['网关积压 (队列+socket)', fmt(st.server.queueMs, 0, 'ms') + ' (socket ' + fmt(st.server.socketMs, 0, 'ms') + ')' + (st.server.throttleKbps ? ' (限速 ' + st.server.throttleKbps + 'kbps)' : '')],
    ['卡顿 次数/时长/占比', (q.stalls ?? '-') + ' / ' + fmt(q.stallMs, 0, 'ms') + ' / ' + fmt((q.stallRatio || 0) * 100, 2, '%')],
    ['解码器 视频/音频', DEC_LABEL[video.describe()] + ' / ' + DEC_LABEL[audio.describe()] + '  [' + (decoderMode === 'wasm' ? '强制软解' : 'Auto') + ']'],
    ['解码 P95 / 软解均值', fmt(q.decodeP95Ms, 1, 'ms') + ' / ' + fmt(video.softAvgMs(), 1, 'ms') + (st.maxTier < TOP_TIER ? '  上限 ' + TIER_NAMES[st.maxTier] : '')],
    ['音画偏移(当前/平均)', fmt(q.avDriftMs, 0, 'ms') + ' / ' + fmt(q.avDriftAvgAbsMs, 0, 'ms') + '  时钟:' + st.clockMode],
    ['切换 ↑/↓', (q.switchesUp ?? 0) + ' / ' + (q.switchesDown ?? 0) + '  升档等待 ' + fmt((q.upgradeWaitMs || 0) / 1000, 0, 's')],
    ['ABR', q.abrReason || '-'],
    ['错误 / 重连 / 追帧', (q.errors ?? 0) + ' / ' + (q.reconnects ?? 0) + ' / ' + st.catchups + (st.relives ? ' (延迟重连 ' + st.relives + ')' : '')],
  ];
  ui.overlay.innerHTML = rows.map((r) => '<div><span>' + r[0] + '</span><b>' + String(r[1]).replace(/</g, '&lt;') + '</b></div>').join('');
}

async function doUnmute(ev) {
  if (ev) ev.stopPropagation();
  if (!audio.supported) { logLine('此浏览器不支持 Web Audio，仅播放画面', 'warn'); ui.unmute.hidden = true; return; }
  if (!audio.muted) { audio.mute(); ui.unmute.hidden = false; logLine('已静音'); worker.postMessage({ type: 'event', event: 'mute', detail: null }); return; }
  ui.unmute.hidden = true;
  try {
    await audio.unmute();
    logLine('声音已开启 (AudioContext ' + audio.ctx.state + ', 输出延迟 ' + (((audio.ctx.outputLatency || 0) + (audio.ctx.baseLatency || 0)) * 1000).toFixed(0) + 'ms)', 'ok');
    worker.postMessage({ type: 'event', event: 'unmute', detail: null });
  } catch (e) { ui.unmute.hidden = false; reportError('audio', 'resume failed: ' + e.message); }
}
ui.unmute.addEventListener('click', doUnmute);
$('muteBtn').addEventListener('click', doUnmute);
$('stage').addEventListener('click', () => { if (audio.muted && !ui.unmute.hidden) doUnmute(); });

ui.quality.addEventListener('change', () => {
  const v = ui.quality.value;
  worker.postMessage({ type: 'quality', value: v === 'auto' ? 'auto' : Number(v) });
  logLine('画质: ' + (v === 'auto' ? '自动 (ABR)' : TIER_NAMES[Number(v)]));
});
ui.decoder.value = decoderMode;
ui.decoder.addEventListener('change', () => {
  decoderMode = ui.decoder.value === 'wasm' ? 'wasm' : 'auto';
  const u = new URL(location.href);
  if (decoderMode === 'wasm') u.searchParams.set('decoder', 'wasm'); else u.searchParams.delete('decoder');
  history.replaceState(null, '', u);
  logLine('解码模式: ' + (decoderMode === 'wasm' ? 'WASM 软解 (强制)' : 'Auto (WebCodecs优先)') + '，从下一个关键帧开始生效');
  video.setMode(decoderMode); audio.setMode(decoderMode);
  sendDecoders();
});
ui.net.addEventListener('change', () => worker.postMessage({ type: 'throttle', kbps: Number(ui.net.value) }));
// network-queue simulator (debug page only; also ?netq=<kbps> on either page)
const netqSel = $('netq'), netq0 = Number(qs0.get('netq')) || 0;
const setNetq = (k) => { worker.postMessage({ type: 'netq', kbps: k }); logLine(k ? '网络排队模拟: ' + k + ' kbps (网关看不到积压)' : '网络排队模拟: 关闭', k ? 'warn' : 'ok'); };
if (netqSel) netqSel.addEventListener('change', () => setNetq(Number(netqSel.value)));
if (netq0) { if (netqSel) netqSel.value = String(netq0); setNetq(netq0); }
ui.qoeToggle.addEventListener('click', () => { ui.overlay.hidden = !ui.overlay.hidden; updateOverlay(); });
$('fsBtn').addEventListener('click', () => { const s = $('stage'); (document.fullscreenElement ? document.exitFullscreen() : (s.requestFullscreen ? s.requestFullscreen() : Promise.resolve())).catch(() => {}); });
// Background: stop the stream entirely (no data, no audio). Foreground: reconnect at the live edge with a fresh
// AudioContext and show the sound button, because iOS blocks audio until the next user tap.
let bgPaused = false;
function enterBackground() {
  if (bgPaused) return;
  bgPaused = true;
  worker.postMessage({ type: 'pause' });
  audio.suspend();
  logLine('页面进入后台: 已停止直播流', 'warn');
}
function leaveBackground() {
  if (!bgPaused) return;
  bgPaused = false;
  worker.postMessage({ type: 'resume' });
  if (audio.supported) ui.unmute.hidden = false; // sound needs a new tap after the system interrupted it
  audio.rebuild().then((ok) => logLine('回到前台: 重新连接' + (ok ? ', 点击开启声音' : ''), 'ok'))
    .catch((e) => logLine('audio rebuild failed: ' + e.message, 'warn'));
}
document.addEventListener('visibilitychange', () => {
  worker.postMessage({ type: 'event', event: 'visibility', detail: { hidden: document.hidden } });
  if (document.hidden) enterBackground(); else leaveBackground();
});
window.addEventListener('pagehide', enterBackground);
// keep the screen on while the video is really playing (live, visible, a frame drawn in the last 5 s)
const wake = new ScreenWake({ isPlaying: () => !bgPaused && st.ws === 'open' && st.firstFrameAt !== null && performance.now() - st.lastRenderAt < 5000, log: logLine });
window.addEventListener('pageshow', () => { if (!document.hidden) leaveBackground(); });
if (document.hidden) enterBackground(); // opened in a background tab: no visibilitychange until it is shown

// ------------------------------------------------------------------ start
(() => {
  // never block video on audio: the worker starts immediately, audio is set up in parallel
  audio.setup().then((ok) => logLine(ok ? '音频输出 ' + audio.output + ' ready, 解码 ' + DEC_LABEL[audio.backend] + ' (AudioContext ' + audio.ctx.state + ', 静音中)' : '此浏览器不支持 Web Audio，仅画面', ok ? '' : 'warn'))
    .catch((e) => logLine('audio setup failed: ' + e.message, 'warn'));
  const qs = new URLSearchParams(location.search);
  const tier = qs.has('tier') ? Number(qs.get('tier')) : 0; // new viewers start at 360p (smallest GOP burst), ABR upgrades
  const ch = qs.get('ch'); // channel (one per published session); none = the gateway's default channel
  // ?ws=<url> forces a WebSocket URL; ?ws=cf forces the page's own host (through Cloudflare), skipping the direct host
  const wsParam = qs.get('ws'), chQ = ch ? '?ch=' + encodeURIComponent(ch) : '';
  const wsUrl = (wsParam && wsParam !== 'cf' ? wsParam : (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws') + chQ;
  // /ws access token (nginx), sent as a WebSocket subprotocol: iOS 16 Safari sends no cookies on the handshake.
  // Not served (local dev) -> no token, the cookie or no auth applies. The same response's X-WS-Direct header names a
  // media host that bypasses Cloudflare (its edge queues the stream unseen): the worker tries it first, then wsUrl.
  const tok = Promise.race([fetch(location.origin + '/api/wstoken', { cache: 'no-store', credentials: 'same-origin' }) // origin: a page opened as https://user:pass@host/ makes a relative URL carry the credentials, which fetch() rejects
    .then((r) => (r.ok ? r.text().then((t) => ({ t, direct: r.headers.get('X-WS-Direct') || '' })) : { t: '' })), new Promise((r) => setTimeout(() => r({ t: '' }), 2000))]).catch(() => ({ t: '' }));
  tok.then(({ t, direct }) => {
    const token = /^[0-9a-f]{8,128}$/.test(t.trim()) ? t.trim() : '';
    const urls = token && !wsParam && /^wss:\/\/[\w.-]+(:\d+)?\/ws$/.test(direct || '') ? [direct + chQ, wsUrl] : [wsUrl];
    if (urls.length > 1) logLine('直连 ' + urls[0] + ' (不经 Cloudflare)，失败时改用 ' + wsUrl);
    worker.postMessage({ type: 'start', url: urls[0], urls, tier, t0, sessionId, token });
    // the start cap for CPU decoding: onBackend only runs on a later switch, not for the backend picked at startup
    if (video.backend === 'wasm') setMaxTier(Math.min(st.maxTier, WASM_START_MAX_TIER), 'WASM 软解起始上限');
  });
  logLine('session ' + sessionId.slice(0, 8) + ' -> ' + wsUrl + '  (静音自动播放，点击画面开启声音)');
})();

// debug handle for automated tests / devtools
window.__live = { st, video, audio, clock, renderer, wake, get decoderMode() { return decoderMode; } };
