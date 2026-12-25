'use strict';
// Live-stream gateway: fMP4 ingest (HTTP chunked POST from FFmpeg) -> per-tier init + GOP cache ->
// WebSocket fan-out with keyframe-aligned tier switching, weak-network simulator, QoE telemetry and metrics.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { Fmp4Splitter, parseInit, parseMoof, parsePrft } = require('./fmp4');
const { MSG, FLAG_KEY, encodePacket } = require('./protocol');
const { acceptUpgrade, sendFrame, createParser } = require('./ws');

const PORT = Number(process.env.PORT || 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const WEB_ROOT = path.resolve(process.env.WEB_ROOT || path.join(__dirname, 'web'));
const CERT_DIR = process.env.CERT_DIR || path.join(__dirname, 'certs');
const MAX_QUEUE_MS = Number(process.env.MAX_QUEUE_MS || 1500);   // per-viewer backlog (app queue + socket) before dropping to next IDR
// Bytes handed to the socket can no longer be dropped (nor seen by trimQueue): keep that part small (~SOCKET_BUFFER_MS
// of the viewer's tier bitrate, at least 16 KB) and let the rest wait in the app queue, where it is counted, reported
// to the ABR and trimmed to an IDR when it grows.
const SOCKET_BUFFER_MS = Number(process.env.SOCKET_BUFFER_MS || 150);
const SOCKET_MIN_BYTES = 16 * 1024;
// A downgrade requested while this much is backlogged drops the queued old-tier media and holds the old tier,
// so the lower tier starts at its next IDR without first draining a stale backlog (brief freeze instead of latency).
const DOWNGRADE_FLUSH_MS = Number(process.env.DOWNGRADE_FLUSH_MS || 500);
const DEFAULT_TIER = Number(process.env.DEFAULT_TIER || 0);   // 360p: smallest cached-GOP burst on join
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');   // channel registry (names survive restarts)
const MAX_CHANNELS = Number(process.env.MAX_CHANNELS || 64);
// On-demand transcoding: a published channel is transcoded only while it has viewers (+ IDLE_STOP_MS after the last
// one leaves). The transcoder supervisor follows GET /api/transcode. Published = ready path live/<ch> in mediamtx.
const ON_DEMAND = process.env.ON_DEMAND !== '0';
const IDLE_STOP_MS = Number(process.env.IDLE_STOP_MS || 30000);
const MTX_API = process.env.MTX_API || 'http://mediamtx:9997';
// CPU budget: at most this many channels transcoded at once (0 = no limit). Watched channels always run; channels only
// kept warm by the idle window are dropped first, so switching channels never runs the old one next to the new one.
const MAX_TRANSCODES = Number(process.env.MAX_TRANSCODES || 0);
const startedAt = Date.now();

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- tiers / ingest
const TIERS = [
  { id: 0, name: 'low', label: '360p', nominalKbps: 728 },
  { id: 1, name: 'mid', label: '540p', nominalKbps: 1328 },
  { id: 2, name: 'high', label: '720p', nominalKbps: 2628 },
  { id: 3, name: 'ultra', label: '1080p', nominalKbps: 4628 },
];

// ---------------------------------------------------------------- channels
// One channel = one published session (one video pushed by its own ffmpeg) = its own 4 tiers, GOP cache and viewers.
// Names are assigned here (POST /api/channels/register {key, title} -> {name: "ch01"}) and persisted, so a pusher
// that restarts gets the same name back. The transcoder ingests each channel at /ingest/<channel>/<tier>.
const CH_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const channels = new Map();   // name -> { name, title, key, tiers, clients: Set, registered }
const registry = loadRegistry(); // [{ name, key, title, createdAt }]

function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'channels.json'), 'utf8')).filter((r) => r && CH_NAME.test(r.name)); }
  catch { return []; }
}
function saveRegistry() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'channels.json'), JSON.stringify(registry, null, 1)); }
  catch (e) { log('[channels] cannot save registry: ' + e.message); }
}
function makeTiers(ch) {
  return TIERS.map((t) => ({
    ...t, channel: ch, connected: false, ingestId: 0, ingestSessions: 0, ingestRemote: '', epoch: 0,
    init: null, initPacket: null, info: null, gop: [], seq: 0, prftWallMs: 0, ingestLagMs: null,
    bytesTotal: 0, fragments: 0, keyframes: 0, lastFragAt: 0, lastPtsMs: 0, rate: [], connectedAt: 0, lastError: '',
  }));
}
/** Get a channel; create it only for registered names or (create=true) a transcoder ingest. */
function getChannel(name, create) {
  let ch = channels.get(name);
  if (ch) return ch;
  const reg = registry.find((r) => r.name === name);
  if (!reg && !create) return null;
  if (!CH_NAME.test(name) || channels.size >= MAX_CHANNELS) return null;
  ch = { name, title: reg ? reg.title : name, key: reg ? reg.key : null, clients: new Set(), createdAt: Date.now(), source: false, lastViewerAt: 0 };
  ch.tiers = makeTiers(ch);
  channels.set(name, ch);
  return ch;
}
for (const r of registry) getChannel(r.name);
function register(key, title) {
  key = String(key || '').slice(0, 300); title = String(title || key).slice(0, 120);
  if (!key) throw new Error('key required');
  let r = registry.find((x) => x.key === key);
  if (!r) {
    if (channels.size >= MAX_CHANNELS) throw new Error('too many channels');
    let n = 1;
    while (registry.some((x) => x.name === 'ch' + String(n).padStart(2, '0')) || channels.has('ch' + String(n).padStart(2, '0'))) n++;
    r = { name: 'ch' + String(n).padStart(2, '0'), key, title, createdAt: Date.now() };
    registry.push(r); saveRegistry();
    log('[channels] registered ' + r.name + ' = ' + title);
  } else if (title && r.title !== title) { r.title = title; saveRegistry(); }
  const ch = getChannel(r.name);
  ch.title = r.title; ch.key = r.key;
  return r;
}
// published sources, from the mediamtx API (polled; a failure keeps the last known state)
async function pollSources() {
  try {
    const r = await fetch(MTX_API + '/v3/paths/list?itemsPerPage=1000', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const ready = new Set((await r.json()).items.filter((i) => i.ready && i.name.startsWith('live/')).map((i) => i.name.slice(5)));
    for (const name of ready) getChannel(name, true);
    for (const ch of channels.values()) ch.source = ready.has(ch.name);
  } catch (e) { /* mediamtx not reachable (e.g. gateway run alone) */ }
}
setInterval(pollSources, 2000).unref(); pollSources();
function wantedChannels(now) {
  const pub = [...channels.values()].filter((c) => c.source);
  if (!ON_DEMAND) return pub.map((c) => c.name);
  for (const c of pub) if (c.clients.size) c.lastViewerAt = now;
  const watched = pub.filter((c) => c.clients.size > 0);
  const idle = pub.filter((c) => !c.clients.size && now - c.lastViewerAt < IDLE_STOP_MS).sort((a, b) => b.lastViewerAt - a.lastViewerAt);
  const room = MAX_TRANSCODES > 0 ? Math.max(0, MAX_TRANSCODES - watched.length) : idle.length;
  return [...watched, ...idle.slice(0, room)].map((c) => c.name);
}
const isLive = (t, now) => t.connected && now - t.lastFragAt < 3000;
const channelLive = (ch, now) => ch.tiers.some((t) => isLive(t, now));
/** Default channel for viewers that did not ask for one: the first live one (registered order), else the first one. */
function defaultChannel() {
  const now = Date.now();
  const list = [...channels.values()];
  return list.find((c) => c.key && channelLive(c, now)) || list.find((c) => channelLive(c, now))
    || list.find((c) => c.key && c.source) || list.find((c) => c.source) || list[0] || getChannel('test', true);
}
function channelSummary(ch, now) {
  const live = ch.tiers.filter((t) => isLive(t, now));
  const top = live[live.length - 1];
  const v = top && top.info && top.info.video;
  return {
    name: ch.name, title: ch.title, live: live.length > 0, source: ch.source, liveTiers: live.length, viewers: ch.clients.size,
    width: v ? v.width : null, height: v ? v.height : null, ingestKbps: Math.round(ch.tiers.reduce((s, t) => s + rollingRate(t.rate, now).kbps, 0)),
    fragPerSec: top ? +rollingRate(top.rate, now).perSec.toFixed(2) : 0, registered: !!ch.key,
  };
}

function rollingRate(list, now, windowMs = 5000) {
  while (list.length && now - list[0][0] > windowMs) list.shift();
  const bytes = list.reduce((s, x) => s + x[1], 0);
  const span = Math.min(windowMs, Math.max(1000, now - (list.length ? list[0][0] : now)));
  return { kbps: (bytes * 8) / span, perSec: (list.length * 1000) / span };
}

// 2s GOP at ~30 fragments/s (33ms, one frame each) is ~60 fragments; 200 leaves room for GOPs up to ~6.6s
const MAX_GOP_FRAGMENTS = 200;

function handleIngest(req, res, tier) {
  const id = ++tier.ingestId;
  tier.ingestSessions++;
  tier.connected = true;
  tier.connectedAt = Date.now();
  tier.ingestRemote = req.socket.remoteAddress;
  req.socket.setNoDelay(true);  // small 66ms fragments / small HTTP responses must not wait for Nagle
  tier.gop = [];
  log('[ingest] ' + tier.channel.name + '/' + tier.name + ' connected from ' + tier.ingestRemote + ' (session ' + id + ')');
  const splitter = new Fmp4Splitter();
  let ftyp = null, moof = null;
  const onBox = (box) => {
    switch (box.type) {
      case 'ftyp': ftyp = box.data; break;
      case 'prft': tier.prftWallMs = parsePrft(box.data); break; // FFmpeg -write_prft wallclock: mux time of the next fragment
      case 'moov': setInit(tier, ftyp ? Buffer.concat([ftyp, box.data]) : box.data); break;
      case 'moof': moof = box.data; break;
      case 'mdat':
        if (moof && tier.info) onFragment(tier, Buffer.concat([moof, box.data]), moof);
        moof = null;
        break;
      default: break; // styp/sidx/free/mfra ignored
    }
  };
  req.on('data', (chunk) => {
    if (id !== tier.ingestId) return req.destroy();
    try { for (const box of splitter.push(chunk)) onBox(box); }
    catch (e) { tier.lastError = String(e.message || e); log('[ingest] ' + tier.name + ' parse error: ' + tier.lastError); req.destroy(); }
  });
  const done = () => {
    if (id === tier.ingestId && tier.connected) { tier.connected = false; tier.gop = []; log('[ingest] ' + tier.channel.name + '/' + tier.name + ' disconnected'); }
    if (!res.writableEnded) res.end('ok');
  };
  req.on('end', done);
  req.on('close', done);
  req.on('error', done);
}

function setInit(tier, buf) {
  try {
    tier.info = parseInit(buf);
  } catch (e) {
    tier.lastError = 'init: ' + e.message; log('[ingest] ' + tier.name + ' bad init: ' + e.message); return;
  }
  tier.init = buf;
  tier.epoch++;
  tier.gop = [];
  tier.initPacket = encodePacket(MSG.INIT, tier.id, 0, 0, 0, buf);
  const v = tier.info.video, a = tier.info.audio;
  log('[ingest] ' + tier.name + ' init epoch=' + tier.epoch + ' ' + (v ? v.codec + ' ' + v.width + 'x' + v.height : 'no-video') + ' ' + (a ? a.codec + ' ' + a.sampleRate + 'Hz/' + a.channels + 'ch' : 'no-audio'));
}

function onFragment(tier, buf, moof) {
  let m;
  try { m = parseMoof(moof, tier.info); } catch (e) { tier.lastError = 'moof: ' + e.message; return; }
  const now = Date.now();
  if (tier.prftWallMs) { // transcoder mux -> gateway (both containers share the host clock)
    const lag = now - tier.prftWallMs;
    if (lag > -1000 && lag < 10000) tier.ingestLagMs = tier.ingestLagMs === null ? lag : tier.ingestLagMs * 0.9 + lag * 0.1;
    tier.prftWallMs = 0;
  }
  tier.seq = (tier.seq + 1) >>> 0;
  const pkt = { buf: encodePacket(MSG.MEDIA, tier.id, m.key ? FLAG_KEY : 0, tier.seq, m.ptsMs, buf), key: m.key, ptsMs: m.ptsMs, durMs: m.durMs, tier: tier.id };
  if (m.key) { tier.gop = [pkt]; tier.keyframes++; }
  else if (tier.gop.length && tier.gop.length < MAX_GOP_FRAGMENTS) tier.gop.push(pkt);
  tier.fragments++;
  tier.bytesTotal += buf.length;
  tier.lastFragAt = now;
  tier.lastPtsMs = m.ptsMs;
  tier.rate.push([now, buf.length]);
  rollingRate(tier.rate, now);
  for (const c of tier.channel.clients) {
    try { c.onTierPacket(tier, pkt); } // one broken viewer must never break the ingest of a tier
    catch (e) { log('[viewer ' + c.id + '] error: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); c.close(); }
  }
}

// ---------------------------------------------------------------- viewers
const clients = new Set();
let clientSeq = 0;

class Client {
  constructor(socket, req, url) {
    this.id = ++clientSeq;
    this.socket = socket;
    socket.setNoDelay(true);   // TCP_NODELAY: flush every ~66ms fragment immediately (no 40ms Nagle/delayed-ACK batching)
    this.ip = (req.headers['x-forwarded-for'] || socket.remoteAddress || '').toString();
    this.ua = (req.headers['user-agent'] || '').slice(0, 160);
    this.channel = getChannel(String(url.searchParams.get('ch') || '')) || defaultChannel();
    this.tiers = this.channel.tiers;
    const want = Number(url.searchParams.get('tier'));
    this.tier = TIERS.some((t) => t.id === want) ? want : DEFAULT_TIER;
    this.pendingTier = null; this.pendingSince = 0; this.holdOld = false; this.waitKey = false;
    this.epoch = -1;           // init epoch delivered for current tier
    this.queue = []; this.queueBytes = 0; this.queueMs = 0;
    this.throttleKbps = 0; this.budget = 0; this.lastTick = Date.now();
    this.sentBytes = 0; this.sentRate = []; this.dropped = 0; this.switches = 0;
    this.connectedAt = Date.now(); this.sessionId = null; this.qoe = null; this.qoeAt = 0; this.closed = false;
    this.lastMsgAt = Date.now(); // any frame from the client (the player pings every 1 s); see the idle sweep
    const parse = createParser((op, payload) => { this.lastMsgAt = Date.now(); this.onFrame(op, payload); });
    socket.on('data', (chunk) => { try { parse(chunk); } catch (e) { log('[ws] client ' + this.id + ' dropped: ' + e.message); socket.destroy(); this.close(); } });
    socket.on('drain', () => this.flush());
    socket.on('close', () => this.close());
    socket.on('error', () => this.close());
    this.control({ type: 'hello', clientId: this.id, tier: this.tier, tiers: this.tiers.map(publicTier), maxQueueMs: MAX_QUEUE_MS, channel: this.channel.name, title: this.channel.title });
    this.startFromGop();
  }

  /** Fast start: init + cached GOP (from the latest keyframe) of the current tier. */
  startFromGop() {
    const t = this.tiers[this.tier];
    if (!t.initPacket || !t.gop.length || !t.gop[0].key) return;
    this.enqueue({ buf: t.initPacket, init: true, durMs: 0 });
    this.epoch = t.epoch;
    for (const p of t.gop) this.enqueue(p);
  }

  onTierPacket(tier, pkt) {
    if (this.closed) return;
    if (this.pendingTier === tier.id) {
      if (pkt.key && tier.initPacket) {
        const from = this.tier;
        this.enqueue({ buf: tier.initPacket, init: true, durMs: 0 });
        this.enqueue(pkt);
        this.tier = tier.id; this.epoch = tier.epoch; this.pendingTier = null; this.holdOld = false; this.waitKey = false;
        this.switches++;
        this.control({ type: 'switched', from, to: tier.id, ptsMs: pkt.ptsMs, waitedMs: Date.now() - this.pendingSince });
      }
      return;
    }
    if (tier.id !== this.tier) return;
    if (this.pendingTier !== null) {
      if (Date.now() - this.pendingSince > 6000) { // target tier never produced an IDR: give up
        this.control({ type: 'switch_failed', to: this.pendingTier });
        this.pendingTier = null; this.holdOld = false; this.waitKey = true;
      } else {
        if (pkt.key) this.holdOld = true; // reached IDR boundary of old tier: wait for target IDR at same pts
        if (this.holdOld) return;
      }
    }
    if (this.epoch !== tier.epoch) { // first join or ingest restarted (new init)
      if (!pkt.key || !tier.initPacket) return;
      this.enqueue({ buf: tier.initPacket, init: true, durMs: 0 });
      this.epoch = tier.epoch; this.waitKey = false;
    }
    if (this.waitKey) { if (!pkt.key) return; this.waitKey = false; }
    this.enqueue(pkt);
  }

  enqueue(item) {
    this.queue.push(item);
    this.queueBytes += item.buf.length;
    this.queueMs += item.durMs || 0;
    if (!item.ctrl && this.backlogMs() > MAX_QUEUE_MS) this.trimQueue();
    this.flush();
  }

  /** Control message queued in order with the media (never triggers trimming itself). */
  notify(obj) {
    const pkt = encodePacket(MSG.CONTROL, this.tier, 0, 0, 0, Buffer.from(JSON.stringify(obj)));
    this.queue.push({ buf: pkt, durMs: 0, ctrl: true });
    this.queueBytes += pkt.length;
  }

  socketHighWater() { return Math.max(SOCKET_MIN_BYTES, (this.tiers[this.tier].nominalKbps * SOCKET_BUFFER_MS) / 8); }

  /** Media time already written to the socket but not yet sent, estimated from the current tier's bitrate. */
  socketMs() { return (this.socket.writableLength * 8) / this.tiers[this.tier].nominalKbps; }
  /** Everything the viewer still has to receive: app queue + socket buffer. This is what the ABR sees. */
  backlogMs() { return this.queueMs + this.socketMs(); }

  /** Downgrade under backlog: drop queued media (keep init/control), stop sending the old tier, wait for the target IDR. */
  flushForDowngrade() {
    const keep = this.queue.filter((x) => x.init || x.ctrl);
    const dropped = this.queue.length - keep.length;
    this.queue = keep;
    this.queueBytes = keep.reduce((s, x) => s + x.buf.length, 0);
    this.queueMs = 0;
    this.holdOld = true;
    this.dropped += dropped;
    if (dropped) { this.notify({ type: 'dropped', fragments: dropped, reason: 'downgrade-flush' }); this.flush(); }
  }

  /** Backlog too large (weak network): drop queued media up to the newest queued IDR. */
  trimQueue() {
    let k = -1;
    for (let i = this.queue.length - 1; i > 0; i--) if (this.queue[i].key) { k = i; break; }
    if (k <= 0) return;
    const dropped = this.queue.slice(0, k).filter((x) => !x.init && !x.ctrl).length;
    if (!dropped) return; // nothing droppable before the newest IDR (the rest of the backlog is already in the socket)
    let lastInit = null;
    const ctrls = [];
    for (let i = 0; i < k; i++) { const x = this.queue[i]; if (x.ctrl) ctrls.push(x); else if (x.init) lastInit = x; }
    this.queue = ctrls.concat(lastInit ? [lastInit] : [], this.queue.slice(k));
    this.queueBytes = this.queue.reduce((s, x) => s + x.buf.length, 0);
    this.queueMs = this.queue.reduce((s, x) => s + (x.durMs || 0), 0);
    this.dropped += dropped;
    this.notify({ type: 'dropped', fragments: dropped, reason: 'backlog>' + MAX_QUEUE_MS + 'ms' });
  }

  writeItem(item) {
    this.queue.shift();
    this.queueBytes -= item.buf.length;
    this.queueMs -= item.durMs || 0;
    sendFrame(this.socket, 0x2, item.buf);
    this.sentBytes += item.buf.length;
    this.sentRate.push([Date.now(), item.buf.length]);
  }

  flush() {
    if (this.closed || this.throttleKbps > 0) return;
    const hw = this.socketHighWater();
    while (this.queue.length && this.socket.writableLength < hw) this.writeItem(this.queue[0]);
  }

  tick(now) {
    const dt = now - this.lastTick;
    this.lastTick = now;
    if (this.throttleKbps <= 0) return this.flush();
    this.budget += (this.throttleKbps * 1000 / 8) * (dt / 1000);
    const hw = this.socketHighWater();
    while (this.queue.length && this.budget >= this.queue[0].buf.length && this.socket.writableLength < hw) {
      this.budget -= this.queue[0].buf.length;
      this.writeItem(this.queue[0]);
    }
    if (!this.queue.length) this.budget = Math.min(this.budget, this.throttleKbps * 1000 / 8 * 0.1);
  }

  control(obj) {
    sendFrame(this.socket, 0x2, encodePacket(MSG.CONTROL, this.tier, 0, 0, 0, Buffer.from(JSON.stringify(obj))));
  }

  onFrame(op, payload) {
    if (op === 0x8) { try { sendFrame(this.socket, 0x8, Buffer.alloc(0)); } catch {} return this.socket.end(); }
    if (op === 0x9) return sendFrame(this.socket, 0xA, payload);
    if (op !== 0x1) return;
    let msg;
    try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'switch': {
        const to = Number(msg.tier);
        if (!TIERS.some((t) => t.id === to)) return;
        if (to === this.tier) { this.pendingTier = null; this.holdOld = false; return this.control({ type: 'switched', from: to, to, ptsMs: null, waitedMs: 0 }); }
        this.pendingTier = to; this.pendingSince = Date.now(); this.holdOld = false;
        this.control({ type: 'switching', from: this.tier, to, reason: String(msg.reason || '').slice(0, 200) });
        if (to < this.tier && this.backlogMs() > DOWNGRADE_FLUSH_MS) this.flushForDowngrade();
        break;
      }
      case 'throttle': {
        const k = Math.max(0, Math.min(100000, Number(msg.kbps) || 0));
        this.throttleKbps = k; this.budget = 0;
        log('[viewer ' + this.id + '] throttle ' + (k ? k + ' kbps' : 'off'));
        this.control({ type: 'throttle', kbps: k });
        if (!k) this.flush();
        break;
      }
      case 'qoe':
        this.sessionId = String(msg.sessionId || this.sessionId || 'ws-' + this.id).slice(0, 64);
        recordQoe(this.sessionId, msg.data, { clientId: this.id, ua: this.ua, ip: this.ip });
        this.qoe = msg.data; this.qoeAt = Date.now();
        break;
      case 'event':
        recordEvent(String(msg.sessionId || 'ws-' + this.id).slice(0, 64), msg.event, msg.detail);
        break;
      case 'ping':
        this.control({ type: 'pong', t: msg.t, serverTs: Date.now() });
        break;
      default: break;
    }
  }

  stats(now) {
    return {
      id: this.id, channel: this.channel.name, ip: this.ip, ua: this.ua, sessionId: this.sessionId, tier: this.tier, pendingTier: this.pendingTier,
      throttleKbps: this.throttleKbps, queueMs: Math.round(this.backlogMs()), appQueueMs: Math.round(this.queueMs), socketMs: Math.round(this.socketMs()), queueBytes: this.queueBytes,
      bufferedAmount: this.socket.writableLength, sentBytes: this.sentBytes, sendKbps: Math.round(rollingRate(this.sentRate, now).kbps),
      dropped: this.dropped, switches: this.switches, connectedSec: Math.round((now - this.connectedAt) / 1000),
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clients.delete(this);
    this.channel.clients.delete(this);
    this.queue = [];
    if (!this.socket.destroyed) this.socket.destroy();
    const q = this.qoe; // last QoE report, kept in the log so a viewer's complaint can be checked later
    log('[viewer ' + this.id + '] disconnected after ' + Math.round((Date.now() - this.connectedAt) / 1000) + 's' + (q ? ' tier=' + this.tier + ' stalls=' + q.stalls + ' stallMs=' + Math.round(q.stallMs || 0) +
      ' latencyMs=' + (q.latencyMs == null ? '-' : Math.round(q.latencyMs)) + ' dropped=' + this.dropped : ''));
  }
}

// ---------------------------------------------------------------- QoE store
const qoeSessions = new Map();
const events = [];
function recordQoe(sessionId, data, meta) {
  if (!data || typeof data !== 'object') return;
  const prev = qoeSessions.get(sessionId) || { sessionId, firstAt: Date.now() };
  qoeSessions.set(sessionId, { ...prev, ...meta, lastAt: Date.now(), data });
  if (qoeSessions.size > 200) qoeSessions.delete(qoeSessions.keys().next().value);
}
function recordEvent(sessionId, event, detail) {
  events.push({ t: Date.now(), sessionId, event: String(event).slice(0, 64), detail: detail === undefined ? null : JSON.parse(JSON.stringify(detail)) });
  if (events.length > 200) events.shift();
  if (event === 'relive' || event === 'error' || event === 'ws-fallback') log('[event ' + sessionId.slice(0, 8) + '] ' + event + ' ' + JSON.stringify(detail === undefined ? null : detail).slice(0, 200));
}

// ---------------------------------------------------------------- metrics
const history = [];
function publicTier(t) {
  const v = t.info && t.info.video, a = t.info && t.info.audio;
  return { id: t.id, name: t.name, label: t.label, nominalKbps: t.nominalKbps, width: v ? v.width : null, height: v ? v.height : null, videoCodec: v ? v.codec : null, audioCodec: a ? a.codec : null };
}
function metrics(chName) {
  const now = Date.now();
  const ch = (chName && channels.get(chName)) || defaultChannel();
  const ingest = ch.tiers.map((t) => {
    const r = rollingRate(t.rate, now);
    const gopMs = t.gop.reduce((s, p) => s + p.durMs, 0);
    return {
      ...publicTier(t), connected: t.connected, live: isLive(t, now), ingestSessions: t.ingestSessions, epoch: t.epoch,
      bitrateKbps: Math.round(r.kbps), fragPerSec: +r.perSec.toFixed(2), lastFragAgoMs: t.lastFragAt ? now - t.lastFragAt : null,
      fragments: t.fragments, keyframes: t.keyframes, bytesTotal: t.bytesTotal, gopFragments: t.gop.length, gopDurationMs: Math.round(gopMs),
      lastPtsMs: Math.round(t.lastPtsMs), ingestLagMs: t.ingestLagMs === null ? null : +t.ingestLagMs.toFixed(1), hasInit: !!t.init, initBytes: t.init ? t.init.length : 0, lastError: t.lastError,
      audioSampleRate: t.info && t.info.audio ? t.info.audio.sampleRate : null, audioChannels: t.info && t.info.audio ? t.info.audio.channels : null,
    };
  });
  const viewers = [...clients].map((c) => c.stats(now));
  const qoe = [...qoeSessions.values()].filter((s) => now - s.lastAt < 60000).map((s) => ({ sessionId: s.sessionId, clientId: s.clientId, ua: s.ua, ip: s.ip, ageMs: now - s.lastAt, ...s.data }));
  const chans = [...channels.values()].map((c) => channelSummary(c, now));
  return {
    now, uptimeSec: Math.round((now - startedAt) / 1000), channel: ch.name, channelTitle: ch.title, channels: chans, ingest, viewers, qoe, events: events.slice(-30),
    totals: {
      viewers: viewers.length, sendKbps: viewers.reduce((s, v) => s + v.sendKbps, 0), ingestKbps: chans.reduce((s, c) => s + c.ingestKbps, 0),
      liveTiers: ingest.filter((t) => t.live).length, qoeSessions: qoe.length, channels: chans.length, liveChannels: chans.filter((c) => c.live).length,
    },
    history,
  };
}
setInterval(() => {
  const m = metrics();
  const qs = m.qoe;
  const avg = (k) => (qs.length ? qs.reduce((s, q) => s + (Number(q[k]) || 0), 0) / qs.length : null);
  history.push({ t: m.now, tierKbps: m.ingest.map((t) => t.bitrateKbps), viewers: m.totals.viewers, sendKbps: m.totals.sendKbps, avgBufferMs: avg('bufferMs'), avgFps: avg('fps'), avgStallRatio: avg('stallRatio'), maxQueueMs: Math.max(0, ...m.viewers.map((v) => v.queueMs)) });
  if (history.length > 180) history.shift();
  for (const c of clients) {
    const lag = c.tiers[c.tier].ingestLagMs;
    c.control({ type: 'stats', queueMs: Math.round(c.backlogMs()), appQueueMs: Math.round(c.queueMs), socketMs: Math.round(c.socketMs()), queueBytes: c.queueBytes, bufferedAmount: c.socket.writableLength, throttleKbps: c.throttleKbps, dropped: c.dropped, ingestLagMs: lag === null ? null : Math.round(lag), serverTs: m.now });
  }
}, 1000).unref();
setInterval(() => { const now = Date.now(); for (const c of clients) c.tick(now); }, 20).unref();
const CLIENT_IDLE_MS = Number(process.env.CLIENT_IDLE_MS || 20000);
setInterval(() => {
  const now = Date.now();
  for (const c of clients) if (now - c.lastMsgAt > CLIENT_IDLE_MS) { log('[ws] client ' + c.id + ' silent ' + Math.round((now - c.lastMsgAt) / 1000) + 's: dropped'); c.socket.destroy(); c.close(); }
}, 5000).unref();

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.ts': 'text/plain; charset=utf-8', '.map': 'application/json', '.mp4': 'video/mp4' };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end('bad request'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(WEB_ROOT, '.' + rel);
  if (!file.startsWith(WEB_ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    // validators: with 'no-cache' alone the browser re-downloads everything on every load, and each decoder
    // worker fetched its own full copy of the 1.1 MB WASM file (+4 s first frame on iOS 15). Now a repeat is a 304.
    const etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    const cacheHeaders = { ETag: etag, 'Last-Modified': st.mtime.toUTCString(), 'Cache-Control': 'no-cache' };
    const inm = req.headers['if-none-match'];
    if (inm ? inm.split(/\s*,\s*/).some((t) => t === etag || t === '*' || t.replace(/^W\//, '') === etag.slice(2)) : (req.headers['if-modified-since'] && Date.parse(req.headers['if-modified-since']) >= Math.floor(st.mtimeMs / 1000) * 1000)) {
      res.writeHead(304, cacheHeaders); return res.end();
    }
    // byte ranges: Safari only plays a <video> whose server answers Range requests with 206
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2])), end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
      res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size, 'Accept-Ranges': 'bytes', ...cacheHeaders });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', ...cacheHeaders });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function readBody(req, limit, cb) {
  let size = 0; const parts = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { req.destroy(); return; } parts.push(c); });
  req.on('end', () => cb(Buffer.concat(parts)));
}

function handler(req, res) {
  try { route(req, res); }
  catch (e) { log('[http] ' + req.method + ' ' + String(req.url).slice(0, 120) + ': ' + e.message); if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy(); }
}
function route(req, res) {
  // the raw target must be a plain path: WHATWG URL turns '\\' into '/', which would slip '/ingest\\...' past nginx's /ingest/ block
  if (typeof req.url !== 'string' || req.url[0] !== '/' || req.url[1] === '/' || req.url.indexOf('\\') >= 0) { res.writeHead(400); return res.end('bad request'); }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST' }); return res.end(); }
  if (p.startsWith('/ingest/') && (req.method === 'POST' || req.method === 'PUT')) {
    const parts = p.slice(8).split('/');            // /ingest/<channel>/<tier>  (legacy /ingest/<tier> = channel "test")
    const [chName, tierName] = parts.length === 2 ? parts : ['test', parts[0]];
    const ch = getChannel(chName, true);
    const t = ch && ch.tiers.find((x) => x.name === tierName);
    if (!t) { res.writeHead(404); return res.end('unknown channel/tier'); }
    return handleIngest(req, res, t);
  }
  if (p === '/ca.crt' || p === '/ca.pem') { // local CA for trusting the self-signed LAN cert on phones (public cert, no key)
    return fs.readFile(path.join(CERT_DIR, 'ca.pem'), (err, buf) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('no CA certificate in ' + CERT_DIR); }
      res.writeHead(200, { 'Content-Type': p === '/ca.crt' ? 'application/x-x509-ca-cert' : 'application/x-pem-file', 'Content-Disposition': 'attachment; filename="live-stream-local-ca.' + (p === '/ca.crt' ? 'crt' : 'pem') + '"', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  }
  if (p === '/healthz') return sendJson(res, 200, { ok: true, uptimeSec: Math.round((Date.now() - startedAt) / 1000) });
  // /ws token for the page (see deploy/nginx): nginx puts it in X-LS-Token only after basic auth has passed; nginx's own
  // `return` would answer before the auth check, i.e. to anyone. Without nginx (local dev) there is no token: 404.
  if (p === '/api/wstoken') {
    const t = String(req.headers['x-ls-token'] || '');
    if (!/^[0-9a-f]{8,128}$/.test(t)) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end(t);
  }
  if (p === '/api/metrics') return sendJson(res, 200, metrics(url.searchParams.get('ch')));
  if (p === '/api/tiers') return sendJson(res, 200, (getChannel(String(url.searchParams.get('ch') || '')) || defaultChannel()).tiers.map(publicTier));
  if (p === '/api/channels' && req.method === 'GET') {
    const now = Date.now();
    return sendJson(res, 200, { default: defaultChannel().name, channels: [...channels.values()].map((c) => channelSummary(c, now)) });
  }
  if (p === '/api/transcode') { // for the transcoder supervisor: which published channels to transcode now
    const now = Date.now();
    return sendJson(res, 200, { onDemand: ON_DEMAND, idleStopMs: IDLE_STOP_MS, maxTranscodes: MAX_TRANSCODES, channels: wantedChannels(now) });
  }
  if (p === '/api/channels/register' && req.method === 'POST') {
    return readBody(req, 16 * 1024, (body) => {
      try { const m = JSON.parse(body.toString('utf8')); const r = register(m.key, m.title); sendJson(res, 200, { name: r.name, title: r.title }); }
      catch (e) { sendJson(res, 400, { error: e.message }); }
    });
  }
  if (p === '/api/telemetry' && req.method === 'POST') {
    return readBody(req, 256 * 1024, (body) => {
      try {
        const msg = JSON.parse(body.toString('utf8'));
        const sid = String(msg.sessionId || 'http').slice(0, 64);
        if (msg.data) recordQoe(sid, msg.data, { ua: (req.headers['user-agent'] || '').slice(0, 160), ip: req.socket.remoteAddress });
        if (msg.event) recordEvent(sid, msg.event, msg.detail);
        sendJson(res, 200, { ok: true });
      } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); }
    });
  }
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);
  res.writeHead(405); res.end();
}

function onUpgrade(req, socket) {
  let url;
  try { if (req.url[0] !== '/' || req.url.indexOf('\\') >= 0) throw new Error('bad path'); url = new URL(req.url, 'http://localhost'); }
  catch { socket.destroy(); return; }
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  if (!acceptUpgrade(req, socket)) return;
  const c = new Client(socket, req, url);
  clients.add(c);
  c.channel.clients.add(c);
  c.channel.lastViewerAt = Date.now();
  log('[viewer ' + c.id + '] connected ' + c.ip + ' via ' + String(req.headers.host || '-').slice(0, 64) + ' ch=' + c.channel.name + ' tier=' + c.tier);
}

const server = http.createServer(handler);
server.on('upgrade', onUpgrade);
server.requestTimeout = 0; // ingest POSTs are endless
server.headersTimeout = 60000;
server.keepAliveTimeout = 5000;
server.listen(PORT, () => log('[gateway] http://0.0.0.0:' + PORT + ' web=' + WEB_ROOT));

try {
  const key = fs.readFileSync(path.join(CERT_DIR, 'key.pem'));
  const cert = fs.readFileSync(path.join(CERT_DIR, 'cert.pem'));
  const s = https.createServer({ key, cert }, handler);
  s.on('upgrade', onUpgrade);
  s.requestTimeout = 0;
  s.listen(HTTPS_PORT, () => log('[gateway] https://0.0.0.0:' + HTTPS_PORT + ' (certs from ' + CERT_DIR + ')'));
} catch { log('[gateway] no TLS certs in ' + CERT_DIR + ' -> HTTPS disabled (WebCodecs needs a secure context when not on localhost)'); }

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
