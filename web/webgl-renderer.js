// H.264 decoding + WebGL rendering.
// * VideoPipeline: encoded sample queue -> decoder backend with bounded in-flight frames and
//   keyframe-gated reconfiguration on tier/resolution change (old frames keep flowing, no black screen).
//   Backends: 'webcodecs' (VideoDecoder, usually hardware) or 'wasm' (pure-Rust rust_h264 in a worker -> I420).
//   Mode 'auto' prefers WebCodecs and falls back to WASM per track when it is missing / unsupported / failing.
// * WebGLRenderer: zero-copy texImage2D(VideoFrame) when supported, otherwise I420/NV12/RGB plane upload
//   with YUV->RGB in the fragment shader (also used for WASM I420 frames). Canvas size never depends on
//   video size, so a resolution change never clears the canvas: the previous frame stays until the first
//   new-tier frame is drawn.

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Module workers (Safari >= 15). Older Safari ignores { type: 'module' } and the worker dies silently on `import`. */
export const MODULE_WORKERS = (() => {
  if (typeof location !== 'undefined' && /[?&]worker=classic\b/.test(location.search)) return false; // test the legacy path
  let read = false;
  try {
    const u = URL.createObjectURL(new Blob([''], { type: 'text/javascript' }));
    new Worker(u, { get type() { read = true; return 'module'; } }).terminate();
    URL.revokeObjectURL(u);
  } catch {}
  return read;
})();
/** Starts one of the player's workers (name = 'worker' | 'soft-decoder-worker') from the directory baseUrl:
 *  the ES module, or without module workers its classic copy pkg-legacy/<name>-classic.js (plain-MVP WASM, scripts/build-classic-workers.mjs). */
export function startWorker(name, baseUrl = import.meta.url) {
  return MODULE_WORKERS ? new Worker(new URL(name + '.js', baseUrl), { type: 'module' }) : new Worker(new URL('pkg-legacy/' + name + '-classic.js', baseUrl));
}
/** Spawns a pure-Rust WASM software decoder worker (soft-decoder-worker.js). */
export function createSoftWorker(onMessage) {
  const w = startWorker('soft-decoder-worker');
  w.onmessage = (e) => onMessage(e.data);
  w.onerror = (e) => { e.preventDefault(); onMessage({ type: 'error', gen: -1, fatal: true, message: 'soft decoder worker: ' + (e.message || 'failed to load') }); };
  return w;
}

export class VideoPipeline {
  constructor({ onError, getClock, onConfig, onBackend, isQuiet, mode = 'auto' }) {
    this.isQuiet = isQuiet; this.skippedLate = 0;
    this.onError = onError; this.getClock = getClock; this.onConfig = onConfig; this.onBackend = onBackend;
    this.encoded = []; this.ready = []; this.decoder = null; this.config = null;
    this.needKey = true; this.busy = false; this.submit = new Map(); this.decodeLat = [];
    this.lastReceivedPts = null; this.droppedLate = 0; this.skipped = 0; this.shown = false;
    this.mode = mode; this.failures = [];
    this.soft = null; this.softGen = 0; this.softInFlight = 0; this.softConfigured = false; this.softDecodeMs = []; this.softFrames = 0;
    this.backend = this.pickBackend();
  }
  static webcodecsSupported() { return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined'; }
  static supported() { return typeof WebAssembly !== 'undefined' || VideoPipeline.webcodecsSupported(); }
  pickBackend() { return this.mode === 'wasm' || !VideoPipeline.webcodecsSupported() ? 'wasm' : 'webcodecs'; }
  describe() { return this.backend; }
  /** Average pure decode time (ms) of the WASM decoder over the last frames, NaN for WebCodecs. */
  softAvgMs() {
    if (this.backend !== 'wasm' || this.softDecodeMs.length < 10) return NaN;
    return this.softDecodeMs.reduce((a, b) => a + b, 0) / this.softDecodeMs.length;
  }

  setMode(mode) { this.mode = mode; this.errorFallback = false; this.switchBackend(this.pickBackend(), 'mode ' + mode); }

  switchBackend(b, why) {
    if (b === this.backend) return;
    if (this.decoder) { try { if (this.decoder.state !== 'closed') this.decoder.close(); } catch (e) { /* ignore */ } this.decoder = null; }
    this.resetSoft();
    this.backend = b; this.busy = false; this.needKey = true; this.submit.clear(); this.failures = [];
    // already decoded frames stay in 'ready' and keep being shown; the new backend starts at the next keyframe
    if (this.onBackend) this.onBackend(b, why);
  }

  resetSoft() {
    this.softGen++; this.softInFlight = 0; this.softConfigured = false; this.softDecodeMs = [];
    if (this.soft) this.soft.postMessage({ type: 'reset', gen: this.softGen });
  }

  pushConfig(v) { this.encoded.push({ config: v }); }
  pushSample(s) {
    this.encoded.push(s);
    if (this.lastReceivedPts === null || s.pts > this.lastReceivedPts) this.lastReceivedPts = s.pts;
    this.trimEncoded();
  }

  /** Drop everything before encoded[k] (a keyframe), keeping the newest config entry. */
  cutTo(k) {
    let cfg = null;
    for (let i = 0; i < k; i++) if (this.encoded[i].config) cfg = this.encoded[i];
    this.skipped += k;
    this.encoded = (cfg ? [cfg] : []).concat(this.encoded.slice(k));
    this.needKey = true;
  }

  /** Page hidden / huge backlog: keep only data from the newest keyframe on. */
  trimEncoded() {
    if (this.encoded.length < 240) return;
    let k = -1;
    for (let i = this.encoded.length - 1; i > 0; i--) { const e = this.encoded[i]; if (!e.config && e.key) { k = i; break; } }
    if (k > 0) this.cutTo(k);
  }

  /** Software decode only: never spend CPU decoding frames that are already late if a due keyframe is queued. */
  skipToDueKey() {
    const clock = this.getClock();
    if (clock === null || !this.shown) return;
    for (let i = this.encoded.length - 1; i > 0; i--) {
      const e = this.encoded[i];
      if (!e.config && e.key && e.pts <= clock) { this.cutTo(i); return; }
    }
  }

  reset() {
    for (const r of this.ready) r.frame.close();
    // keep the newest not-yet-applied config: after an ingest restart the new init (new SPS/PPS) is queued just before
    // the first sample, and that sample is what triggers the discontinuity reset. Dropping it left the decoder on the
    // previous tier's SPS/PPS -> WebCodecs errors -> WASM fallback failing at every keyframe (lag-monitor 2026-12-19).
    let cfg = null;
    for (const e of this.encoded) if (e.config) cfg = e;
    this.ready = []; this.encoded = cfg ? [cfg] : []; this.needKey = true; this.lastReceivedPts = null; this.submit.clear();
    if (this.decoder && this.decoder.state !== 'closed') { try { this.decoder.reset(); } catch (e) { /* ignore */ } }
    this.resetSoft();
  }

  createDecoder() {
    this.decoder = new VideoDecoder({ output: (f) => this.onFrame(f), error: (e) => this.fail(e) });
  }

  configureNow(v) {
    try {
      if (!this.decoder || this.decoder.state === 'closed') this.createDecoder();
      const cfg = { codec: v.codec, codedWidth: v.width, codedHeight: v.height, description: v.description, optimizeForLatency: true, hardwareAcceleration: 'no-preference' };
      this.decoder.configure(cfg);
      this.needKey = true;
      if (this.onConfig) this.onConfig(v);
      if (VideoDecoder.isConfigSupported) {
        VideoDecoder.isConfigSupported(cfg)
          .then((r) => { if (!r.supported && this.mode === 'auto' && this.backend === 'webcodecs') this.switchBackend('wasm', 'WebCodecs: ' + v.codec + ' unsupported'); })
          .catch(() => {});
      }
    } catch (e) { this.fail(e); }
  }

  configureSoft(v) {
    if (!this.soft) this.soft = createSoftWorker((m) => this.onSoft(m));
    // no flush needed: the worker processes messages in order, so old-tier frames still come out first
    this.soft.postMessage({ type: 'configure', kind: 'video', gen: this.softGen, description: v.description });
    this.softConfigured = true; this.needKey = true; this.softDecodeMs = [];
    if (this.onConfig) this.onConfig(v);
  }

  applyConfig(v) {
    const same = this.config && this.config.codec === v.codec && sameBytes(this.config.description, v.description);
    this.config = v;
    // a WASM fallback caused by runtime WebCodecs errors (not "unsupported") gets WebCodecs back on the next new
    // config (tier switch / ingest restart): the errors were usually bad input, not a broken hardware decoder
    if (this.backend === 'wasm' && this.errorFallback && this.mode === 'auto' && !same) { this.errorFallback = false; this.switchBackend('webcodecs', 'retry WebCodecs (new stream config)'); }
    if (this.backend === 'wasm') { if (!(same && this.softConfigured)) this.configureSoft(v); return; }
    if (same && this.decoder && this.decoder.state === 'configured') return;
    if (this.decoder && this.decoder.state === 'configured') {
      // let every old-tier frame come out first, then reconfigure for the new resolution
      this.busy = true;
      this.decoder.flush().catch(() => {}).finally(() => { this.busy = false; if (this.backend === 'webcodecs') this.configureNow(v); });
    } else this.configureNow(v);
  }

  pump(maxInFlight = 12) {
    if (this.backend === 'wasm') { this.pumpSoft(6); return; }
    while (this.encoded.length && !this.busy) {
      const head = this.encoded[0];
      if (head.config) { this.encoded.shift(); this.applyConfig(head.config); continue; }
      if (!this.decoder || this.decoder.state !== 'configured') {
        if (!this.config) { this.encoded.shift(); continue; }
        this.configureNow(this.config);
        if (this.backend !== 'webcodecs' || !this.decoder || this.decoder.state !== 'configured') return;
      }
      if (this.ready.length + this.decoder.decodeQueueSize >= maxInFlight) return;
      this.encoded.shift();
      if (this.needKey && !head.key) { this.skipped++; continue; }
      this.needKey = false;
      const ts = Math.round(head.pts * 1000);
      this.submit.set(ts, performance.now());
      if (this.submit.size > 400) this.submit.clear();
      try {
        this.decoder.decode(new EncodedVideoChunk({ type: head.key ? 'key' : 'delta', timestamp: ts, duration: Math.round(head.duration * 1000), data: head.data }));
      } catch (e) { this.fail(e); return; }
    }
  }

  pumpSoft(maxInFlight) {
    this.skipToDueKey();
    while (this.encoded.length) {
      const head = this.encoded[0];
      if (head.config) { this.encoded.shift(); this.applyConfig(head.config); continue; }
      if (!this.softConfigured) {
        if (!this.config) { this.encoded.shift(); continue; }
        this.configureSoft(this.config);
      }
      if (this.ready.length + this.softInFlight >= maxInFlight) return;
      this.encoded.shift();
      if (this.needKey && !head.key) { this.skipped++; continue; }
      this.needKey = false;
      const ts = Math.round(head.pts * 1000);
      this.submit.set(ts, performance.now());
      if (this.submit.size > 400) this.submit.clear();
      const d = head.data;
      const data = d.byteOffset === 0 && d.byteLength === d.buffer.byteLength ? d : d.slice();
      this.softInFlight++;
      this.soft.postMessage({ type: 'sample', gen: this.softGen, pts: head.pts, data }, [data.buffer]);
    }
  }

  onSoft(m) {
    if (m.type === 'configured') return;
    if (m.gen !== this.softGen && m.gen !== -1) return; // stale output from before a reset / backend switch
    if (m.type === 'frame' || m.type === 'none' || m.type === 'error') this.softInFlight = Math.max(0, this.softInFlight - 1);
    if (m.type === 'frame') {
      this.softDecodeMs.push(m.decodeMs); if (this.softDecodeMs.length > 60) this.softDecodeMs.shift();
      this.softFrames++;
      const f = {
        soft: true, format: 'I420', data: m.data, codedWidth: m.width, codedHeight: m.height,
        displayWidth: m.width, displayHeight: m.height, timestamp: Math.round(m.pts * 1000), close() { this.data = null; },
      };
      this.onFrame(f);
    } else if (m.type === 'error') {
      this.onError('wasm video decoder: ' + m.message);
      this.needKey = true; this.softConfigured = false; // fresh decoder instance, restart at the next keyframe
      if (m.fatal && this.soft) { this.soft.terminate(); this.soft = null; this.softInFlight = 0; }
    }
  }

  onFrame(f) {
    const pts = f.timestamp / 1000;
    const t0 = this.submit.get(f.timestamp);
    if (t0 !== undefined) { this.decodeLat.push(performance.now() - t0); this.submit.delete(f.timestamp); }
    const clock = this.getClock();
    if (this.shown && clock !== null && pts < clock - 50) { f.close(); if (this.isQuiet && this.isQuiet()) this.skippedLate++; else this.droppedLate++; return; }
    this.ready.push({ frame: f, pts });
  }

  fail(e) {
    const msg = e && e.message ? e.message : String(e);
    this.onError('video decoder: ' + msg);
    try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); } catch (x) { /* ignore */ }
    this.decoder = null; this.needKey = true; this.busy = false;
    const now = performance.now();
    this.failures = this.failures.filter((t) => now - t < 10000).concat(now);
    if (this.mode === 'auto' && this.backend === 'webcodecs' && this.failures.length >= 2) { this.switchBackend('wasm', 'WebCodecs error: ' + msg); this.errorFallback = true; }
  }

  bufferedPts() { return this.lastReceivedPts; }
}

const VS = 'attribute vec2 a; varying vec2 v; void main(){ v = vec2((a.x + 1.0) * 0.5, 1.0 - (a.y + 1.0) * 0.5); gl_Position = vec4(a, 0.0, 1.0); }';
const FS_RGB = 'precision mediump float; varying vec2 v; uniform sampler2D t0; uniform float swap; void main(){ vec4 c = texture2D(t0, v); gl_FragColor = vec4(mix(c.rgb, c.bgr, swap), 1.0); }';
// BT.709 limited range -> RGB
const YUV2RGB = 'vec3 yuv2rgb(float y, float u, float w){ y = 1.1644 * (y - 0.0627); u -= 0.5; w -= 0.5; return vec3(y + 1.7927 * w, y - 0.2132 * u - 0.5329 * w, y + 2.1124 * u); }';
const FS_I420 = 'precision mediump float; varying vec2 v; uniform sampler2D t0; uniform sampler2D t1; uniform sampler2D t2; ' + YUV2RGB + ' void main(){ gl_FragColor = vec4(yuv2rgb(texture2D(t0, v).r, texture2D(t1, v).r, texture2D(t2, v).r), 1.0); }';
const FS_NV12 = 'precision mediump float; varying vec2 v; uniform sampler2D t0; uniform sampler2D t1; ' + YUV2RGB + ' void main(){ vec4 uv = texture2D(t1, v); gl_FragColor = vec4(yuv2rgb(texture2D(t0, v).r, uv.r, uv.a), 1.0); }';

export class WebGLRenderer {
  constructor(canvas, { onContextLost, onContextRestored } = {}) {
    this.canvas = canvas; this.mode = 'direct'; this.last = null; this.lost = false; this.buf = null;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; if (onContextLost) onContextLost(); });
    canvas.addEventListener('webglcontextrestored', () => { this.init(); this.lost = false; if (onContextRestored) onContextRestored(); });
    this.init();
    window.addEventListener('resize', () => this.resizeCanvas());
  }

  init() {
    const opts = { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'low-power', desynchronized: true };
    const gl = this.canvas.getContext('webgl2', opts) || this.canvas.getContext('webgl', opts);
    if (!gl) throw new Error('WebGL not available');
    this.gl = gl;
    this.api = (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) ? 'webgl2' : 'webgl';
    this.progs = { rgb: this.program(FS_RGB), i420: this.program(FS_I420), nv12: this.program(FS_NV12) };
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.tex = [0, 1, 2].map(() => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    });
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.last = null;
    this.resizeCanvas();
  }

  program(fs) {
    const gl = this.gl;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr)), h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
      if (this.last && !this.lost) this.present(); // textures survive; redraw the last frame
    }
  }

  /** Returns null when done synchronously, or a Promise (CPU plane-copy fallback). Caller closes the frame after. */
  draw(frame) {
    if (this.lost) return null;
    if (frame.soft) { this.drawSoft(frame); return null; }
    this.lastSoft = false;
    const gl = this.gl;
    if (this.mode === 'direct') {
      try {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        const err = gl.getError();
        if (err !== gl.NO_ERROR) throw new Error('GL error ' + err);
        this.last = { prog: 'rgb', w: frame.displayWidth, h: frame.displayHeight, swap: 0 };
        this.present();
        return null;
      } catch (e) {
        console.warn('[renderer] VideoFrame texImage2D unsupported -> YUV plane path', e);
        this.mode = 'planes';
      }
    }
    return this.drawPlanes(frame);
  }

  /** WASM software-decoded I420 frame: 3 LUMINANCE textures -> BT.709 YUV shader. */
  drawSoft(frame) {
    const gl = this.gl, w = frame.codedWidth, h = frame.codedHeight, cw = (w + 1) >> 1, ch = (h + 1) >> 1;
    const d = frame.data, ys = w * h, cs = cw * ch;
    if (!d || d.length < ys + 2 * cs) throw new Error('bad I420 frame ' + w + 'x' + h);
    const planes = [[w, h, d.subarray(0, ys)], [cw, ch, d.subarray(ys, ys + cs)], [cw, ch, d.subarray(ys + cs, ys + 2 * cs)]];
    planes.forEach(([tw, th, data], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[unit]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, tw, th, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, data);
    });
    this.last = { prog: 'i420', w, h, swap: 0 };
    this.lastSoft = true;
    this.softDrawn = (this.softDrawn || 0) + 1;
    if (this.softDrawn % 30 === 1) { // cheap luma statistics for diagnostics / automated tests
      let s = 0, s2 = 0, n = 0;
      for (let i = 0; i < ys; i += 97) { const v = d[i]; s += v; s2 += v * v; n++; }
      const mean = s / n;
      this.softStats = { width: w, height: h, mean, variance: s2 / n - mean * mean, frames: this.softDrawn };
    }
    this.present();
  }

  async drawPlanes(frame) {
    const gl = this.gl;
    const fmt = frame.format;
    const r = frame.visibleRect || { width: frame.codedWidth, height: frame.codedHeight };
    const w = r.width, h = r.height, cw = Math.ceil(w / 2), ch = Math.ceil(h / 2);
    const upload = (unit, fmtGl, tw, th, data) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[unit]);
      gl.texImage2D(gl.TEXTURE_2D, 0, fmtGl, tw, th, 0, fmtGl, gl.UNSIGNED_BYTE, data);
    };
    const need = (n) => { if (!this.buf || this.buf.length < n) this.buf = new Uint8Array(n); return this.buf; };
    if (fmt === 'I420' || fmt === 'I420A') {
      const ys = w * h, cs = cw * ch;
      const layout = [{ offset: 0, stride: w }, { offset: ys, stride: cw }, { offset: ys + cs, stride: cw }];
      let size = ys + 2 * cs;
      if (fmt === 'I420A') { layout.push({ offset: size, stride: w }); size += ys; }
      const b = need(size);
      await frame.copyTo(b, { layout });
      if (this.lost) return;
      upload(0, gl.LUMINANCE, w, h, b.subarray(0, ys));
      upload(1, gl.LUMINANCE, cw, ch, b.subarray(ys, ys + cs));
      upload(2, gl.LUMINANCE, cw, ch, b.subarray(ys + cs, ys + 2 * cs));
      this.last = { prog: 'i420', w, h, swap: 0 };
    } else if (fmt === 'NV12') {
      const ys = w * h;
      const b = need(ys + cw * ch * 2);
      await frame.copyTo(b, { layout: [{ offset: 0, stride: w }, { offset: ys, stride: cw * 2 }] });
      if (this.lost) return;
      upload(0, gl.LUMINANCE, w, h, b.subarray(0, ys));
      upload(1, gl.LUMINANCE_ALPHA, cw, ch, b.subarray(ys, ys + cw * ch * 2));
      this.last = { prog: 'nv12', w, h, swap: 0 };
    } else if (fmt === 'RGBA' || fmt === 'RGBX' || fmt === 'BGRA' || fmt === 'BGRX') {
      const b = need(w * h * 4);
      await frame.copyTo(b, { layout: [{ offset: 0, stride: w * 4 }] });
      if (this.lost) return;
      upload(0, gl.RGBA, w, h, b.subarray(0, w * h * 4));
      this.last = { prog: 'rgb', w, h, swap: fmt[0] === 'B' ? 1 : 0 };
    } else {
      throw new Error('unsupported VideoFrame format ' + fmt);
    }
    this.present();
  }

  present() {
    const gl = this.gl, L = this.last;
    if (!L) return;
    const cw = this.canvas.width, ch = this.canvas.height;
    const s = Math.min(cw / L.w, ch / L.h);
    const vw = Math.round(L.w * s), vh = Math.round(L.h * s);
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(Math.floor((cw - vw) / 2), Math.floor((ch - vh) / 2), vw, vh);
    const p = this.progs[L.prog];
    gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    const loc = gl.getAttribLocation(p, 'a');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const units = L.prog === 'rgb' ? 1 : L.prog === 'nv12' ? 2 : 3;
    for (let i = 0; i < units; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[i]);
      gl.uniform1i(gl.getUniformLocation(p, 't' + i), i);
    }
    if (L.prog === 'rgb') gl.uniform1f(gl.getUniformLocation(p, 'swap'), L.swap);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  describe() {
    if (this.lastSoft) return this.api + '/WASM I420 -> YUV shader';
    return this.api + '/' + (this.mode === 'direct' ? 'zero-copy VideoFrame' : 'YUV planes');
  }
}
