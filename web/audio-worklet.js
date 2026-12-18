// PCM player core: Float32 PCM queue indexed by presentation timestamp.
// Its clock (pts of the next output sample) is the A/V MASTER CLOCK:
//  * advances only while real audio is produced (or while waiting for a chunk whose pts is in the future)
//  * freezes on starvation (underrun) so video freezes with it -> no drift after a stall
//  * 'seek' realigns it (latency catch-up), chunks older than the clock are dropped
// Runs inside an AudioWorklet (secure contexts) or, as a fallback, on the main thread behind a ScriptProcessorNode.
export class PcmCore {
  constructor(rate) {
    this.rate = rate; this.q = []; this.active = false; this.clock = 0; this.playing = false; this.underruns = 0; this.n = 0;
    this.speed = 1; this.targetSpeed = 1; // gentle catch-up / rebuild: playback speed 0.9..1.1, slewed so it never clicks
    this.post = () => {};
  }
  chunkEnd(c) { return c.pts + (c.l.length * 1000) / c.rate; }
  onmsg(m) {
    switch (m.type) {
      case 'start': this.active = true; this.q = []; this.clock = m.pts; this.report(true); break;
      case 'stop': this.active = false; this.q = []; this.playing = false; this.report(true); break;
      case 'pcm': if (this.active) this.q.push(m); break;
      case 'seek': this.clock = m.pts; while (this.q.length && this.chunkEnd(this.q[0]) <= this.clock) this.q.shift(); this.report(true); break;
      case 'flush': this.q = []; break;
      case 'speed': this.targetSpeed = Math.min(1.1, Math.max(0.9, m.speed)); break;
      default: break;
    }
  }
  queuedMs() { return this.q.length ? this.chunkEnd(this.q[this.q.length - 1]) - this.clock : 0; }
  report(force) {
    if (force || (++this.n & 7) === 0) this.post({ type: 'clock', pts: this.clock, speed: this.speed, playing: this.playing, underruns: this.underruns, queuedMs: this.queuedMs(), active: this.active });
  }
  process(L, R) {
    const n = L.length;
    if (!this.active) { L.fill(0); if (R !== L) R.fill(0); return; }
    // slew the speed (max 0.004 per 128 samples): continuous read position + linear interpolation => no clicks
    const maxD = (0.004 * n) / 128;
    this.speed += Math.max(-maxD, Math.min(maxD, this.targetSpeed - this.speed));
    const sp = Math.abs(this.speed - 1) < 1e-4 ? 1 : this.speed;
    const step = (1000 / this.rate) * sp;
    let starved = false;
    for (let i = 0; i < n; i++) {
      let c = this.q[0];
      while (c && this.clock >= this.chunkEnd(c)) { this.q.shift(); c = this.q[0]; }
      if (!c) { L[i] = 0; R[i] = 0; starved = true; continue; }
      if (this.clock < c.pts) { L[i] = 0; R[i] = 0; this.clock += step; continue; }
      const pos = ((this.clock - c.pts) * c.rate) / 1000;
      const idx = Math.floor(pos);
      if (sp === 1) { L[i] = c.l[idx] || 0; R[i] = c.r[idx] || 0; }
      else {
        const f = pos - idx, a = c.l[idx] || 0, b = c.l[idx + 1], a2 = c.r[idx] || 0, b2 = c.r[idx + 1];
        L[i] = b === undefined ? a : a + (b - a) * f; R[i] = b2 === undefined ? a2 : a2 + (b2 - a2) * f;
      }
      this.clock += step;
    }
    const was = this.playing;
    this.playing = !starved;
    if (was && starved) this.underruns++;
    this.report(was !== this.playing);
  }
}

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class PcmPlayer extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new PcmCore(sampleRate);
      this.core.post = (m) => this.port.postMessage(m);
      this.port.onmessage = (e) => this.core.onmsg(e.data);
    }
    process(inputs, outputs) {
      const out = outputs[0];
      this.core.process(out[0], out[1] || out[0]);
      return true;
    }
  }
  registerProcessor('pcm-player', PcmPlayer);
}
