// Audio: decoder (WebCodecs AudioDecoder, or the pure-Rust WASM AAC-LC decoder) -> PCM player.
// Output: AudioWorklet when available (secure context), else ScriptProcessorNode running the same PcmCore.
// Starts muted (no user gesture needed for video); unmute() must be called from a user gesture.
import { createSoftWorker } from './webgl-renderer.js';
import { PcmCore } from './audio-worklet.js';

export class AudioPlayer {
  constructor({ onError, getClock, onBackend, mode = 'auto' }) {
    this.onError = onError; this.getClock = getClock; this.onBackend = onBackend;
    this.ctx = null; this.node = null; this.decoder = null; this.config = null; this.output = 'none'; this.extraLatencyMs = 0;
    this.muted = true; this.hasTrack = false; this.started = false;
    this.clock = { pts: null, at: 0, playing: false, underruns: 0, queuedMs: 0, speed: 1 };
    this.speed = 1;
    this.underrunSince = null; this.cache = [];
    this.mode = mode; this.soft = null; this.softGen = 0; this.softReady = false; this.failures = []; this.softDecodeMs = [];
    const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    this.supported = !!AC; // decoding is always possible (WebCodecs or WASM)
    this.backend = this.pickBackend();
  }
  static webcodecsSupported() { return typeof AudioDecoder !== 'undefined' && typeof EncodedAudioChunk !== 'undefined'; }
  pickBackend() { return this.mode === 'wasm' || !AudioPlayer.webcodecsSupported() ? 'wasm' : 'webcodecs'; }
  describe() { return this.hasTrack ? this.backend : 'none'; }

  async setup() {
    if (!this.supported) return false;
    const AC = window.AudioContext || window.webkitAudioContext;
    try { this.ctx = new AC({ sampleRate: 48000, latencyHint: 'interactive' }); } catch (e) { this.ctx = new AC(); }
    if (this.ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        await this.ctx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
        this.node = new AudioWorkletNode(this.ctx, 'pcm-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        this.output = 'worklet';
      } catch (e) { this.node = null; }
    }
    if (!this.node) this.node = this.scriptNode();
    this.node.connect(this.ctx.destination);
    this.node.port.onmessage = (e) => this.onWorklet(e.data);
    return true;
  }

  /** Fallback output for insecure contexts (plain-HTTP LAN) where AudioWorklet is unavailable. */
  scriptNode() {
    const size = 2048;
    const sp = this.ctx.createScriptProcessor(size, 0, 2);
    const core = new PcmCore(this.ctx.sampleRate);
    const port = { onmessage: null, postMessage: (m) => core.onmsg(m) };
    core.post = (m) => { if (port.onmessage) port.onmessage({ data: m }); };
    sp.onaudioprocess = (e) => {
      const b = e.outputBuffer;
      core.process(b.getChannelData(0), b.numberOfChannels > 1 ? b.getChannelData(1) : b.getChannelData(0));
    };
    this.output = 'scriptprocessor';
    this.extraLatencyMs = (size * 1000) / this.ctx.sampleRate;
    return { port, connect: (d) => sp.connect(d) };
  }

  onWorklet(m) {
    if (m.type !== 'clock') return;
    this.clock = { pts: m.pts, at: performance.now(), playing: m.playing, underruns: m.underruns, queuedMs: m.queuedMs, speed: m.speed || 1 };
    if (m.playing) this.underrunSince = null; else if (this.underrunSince === null) this.underrunSince = performance.now();
  }

  get active() { return !this.muted && !!this.ctx && this.ctx.state === 'running' && this.started; }

  /** Audio is the master clock while it is actually playing (short underruns keep it master => video waits). */
  isMaster() {
    if (!this.active || this.clock.pts === null || performance.now() - this.clock.at > 300) return false;
    return this.clock.playing || (this.underrunSince !== null && performance.now() - this.underrunSince < 800);
  }

  currentPts() {
    const lat = ((this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0)) * 1000 + this.extraLatencyMs;
    const ext = this.clock.playing ? (performance.now() - this.clock.at) * (this.clock.speed || 1) : 0;
    return this.clock.pts + ext - lat;
  }

  setMode(mode) { this.mode = mode; this.switchBackend(this.pickBackend(), 'mode ' + mode); }

  switchBackend(b, why) {
    if (b === this.backend) return;
    if (this.decoder) { try { if (this.decoder.state !== 'closed') this.decoder.close(); } catch (e) { /* ignore */ } this.decoder = null; }
    this.resetSoft();
    this.backend = b; this.failures = [];
    if (this.onBackend) this.onBackend(b, why);
    if (this.config) { const c = this.config; this.config = null; this.configure(c); }
  }

  resetSoft() {
    this.softGen++; this.softReady = false; this.softDecodeMs = [];
    if (this.soft) this.soft.postMessage({ type: 'reset', gen: this.softGen });
  }

  configure(a) {
    this.hasTrack = !!a;
    if (!a) return;
    const same = this.config && this.config.codec === a.codec && this.config.sampleRate === a.sampleRate && this.config.channels === a.channels;
    this.config = a;
    if (this.backend === 'wasm') { if (!(same && this.softReady)) this.configureSoft(a); return; }
    if (same && this.decoder && this.decoder.state === 'configured') return; // tiers share identical audio: keep going, no gap
    try {
      if (!this.decoder || this.decoder.state === 'closed') {
        this.decoder = new AudioDecoder({ output: (d) => this.onData(d), error: (e) => this.fail('audio decoder: ' + e.message) });
      }
      this.decoder.configure({ codec: a.codec, sampleRate: a.sampleRate, numberOfChannels: a.channels, description: a.description });
      if (AudioDecoder.isConfigSupported) {
        AudioDecoder.isConfigSupported({ codec: a.codec, sampleRate: a.sampleRate, numberOfChannels: a.channels, description: a.description })
          .then((r) => { if (!r.supported && this.mode === 'auto' && this.backend === 'webcodecs') this.switchBackend('wasm', 'WebCodecs: ' + a.codec + ' unsupported'); })
          .catch(() => {});
      }
    } catch (e) { this.fail('audio configure: ' + e.message); }
  }

  configureSoft(a) {
    if (!this.soft) this.soft = createSoftWorker((m) => this.onSoft(m));
    this.soft.postMessage({ type: 'configure', kind: 'audio', gen: this.softGen, description: a.description });
    this.softReady = true;
  }

  onSoft(m) {
    if (m.gen !== this.softGen && m.gen !== -1) return; // -1: the worker itself failed to load (createSoftWorker onerror)
    if (m.type === 'pcm') {
      this.softDecodeMs.push(m.decodeMs); if (this.softDecodeMs.length > 100) this.softDecodeMs.shift();
      this.onPcm(m.pts, m.l, m.r, m.rate);
    } else if (m.type === 'error') {
      this.onError('wasm audio decoder: ' + m.message);
      this.softReady = false;
      if (m.fatal && this.soft) { this.soft.terminate(); this.soft = null; this.softRetryAt = performance.now() + 5000; }
    }
  }

  fail(msg) {
    this.onError(msg);
    this.decoder = null;
    const now = performance.now();
    this.failures = this.failures.filter((t) => now - t < 10000).concat(now);
    if (this.mode === 'auto' && this.backend === 'webcodecs' && this.failures.length >= 2) this.switchBackend('wasm', 'WebCodecs error: ' + msg);
  }

  decode(s) {
    if (!this.config) return;
    if (this.backend === 'wasm') {
      if (!this.softReady) {
        if (performance.now() < (this.softRetryAt || 0)) return; // the worker failed to load: retry every 5 s, not per sample
        this.configureSoft(this.config);
      }
      this.soft.postMessage({ type: 'sample', gen: this.softGen, pts: s.pts, data: s.data });
      return;
    }
    if (!this.decoder || this.decoder.state !== 'configured') { this.configure(this.config); if (!this.decoder || this.decoder.state !== 'configured') return; }
    try { this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.pts * 1000), duration: Math.round(s.duration * 1000), data: s.data })); }
    catch (e) { this.fail('audio decode: ' + e.message); }
  }

  onData(ad) {
    try {
      const pts = ad.timestamp / 1000, n = ad.numberOfFrames, nc = ad.numberOfChannels, rate = ad.sampleRate;
      const l = new Float32Array(n);
      let r;
      try {
        ad.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
        if (nc > 1) { r = new Float32Array(n); ad.copyTo(r, { planeIndex: 1, format: 'f32-planar' }); } else r = l.slice();
      } catch (e) {
        // fallback: interleaved f32
        const inter = new Float32Array(n * nc);
        ad.copyTo(inter, { planeIndex: 0, format: 'f32' });
        r = new Float32Array(n);
        for (let i = 0; i < n; i++) { l[i] = inter[i * nc]; r[i] = inter[i * nc + (nc > 1 ? 1 : 0)]; }
      }
      this.onPcm(pts, l, r, rate);
    } finally { ad.close(); }
  }

  onPcm(pts, l, r, rate) {
    if (!l.length) return;
    const chunk = { pts, l, r, rate, end: pts + (l.length * 1000) / rate };
    if (this.active) this.post(chunk);
    else { this.cache.push(chunk); while (this.cache.length && this.cache[0].pts < pts - 3000) this.cache.shift(); }
  }

  post(c) { this.node.port.postMessage({ type: 'pcm', pts: c.pts, l: c.l, r: c.r, rate: c.rate }, [c.l.buffer, c.r.buffer]); }

  /** Must be called synchronously inside a user-gesture handler. */
  unmute() {
    if (!this.supported || !this.ctx || !this.node) return Promise.reject(new Error('audio not ready'));
    this.muted = false;
    const p = this.ctx.resume();
    return p.then(() => {
      const pts = this.getClock();
      this.started = true;
      this.node.port.postMessage({ type: 'start', pts: pts === null ? 0 : pts });
      for (const c of this.cache) if (pts === null || c.end > pts) this.post(c);
      this.cache = [];
      return true;
    });
  }

  mute() {
    this.muted = true; this.started = false;
    if (this.node) this.node.port.postMessage({ type: 'stop' });
  }

  /** Page went to the background: stop output and release the audio session. */
  suspend() {
    this.mute(); this.cache = [];
    if (this.ctx && this.ctx.state === 'running') this.ctx.suspend().catch(() => {});
  }

  /**
   * Back from the background: iOS leaves the old AudioContext 'interrupted' (or silently dead), so build a fresh one,
   * exactly like the first page load. It starts suspended; unmute() from a user gesture starts it.
   */
  async rebuild() {
    const old = this.ctx;
    this.mute();
    this.ctx = null; this.node = null; this.output = 'none'; this.extraLatencyMs = 0;
    if (old) old.close().catch(() => {});
    const ok = await this.setup();
    if (ok && this.speed !== 1) this.node.port.postMessage({ type: 'speed', speed: this.speed });
    return ok;
  }

  /** Playback speed for gentle latency catch-up / buffer rebuild (the worklet slews it smoothly). */
  setSpeed(r) { this.speed = r; if (this.node) this.node.port.postMessage({ type: 'speed', speed: r }); }

  seek(pts) { if (this.active) this.node.port.postMessage({ type: 'seek', pts }); }

  flush() {
    this.cache = [];
    if (this.node) this.node.port.postMessage({ type: 'flush' });
    if (this.decoder && this.decoder.state === 'configured') { try { this.decoder.reset(); } catch (e) { /* ignore */ } }
    if (this.backend === 'wasm') this.resetSoft();
  }
}
