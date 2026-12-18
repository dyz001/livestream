// Dedicated Web Worker running the pure-Rust software decoders compiled to WASM:
//   video: rust_h264 (H.264 Baseline/Main/High, CAVLC+CABAC) -> tightly packed I420 (YUV420P)
//   audio: symphonia-codec-aac (AAC-LC) -> planar Float32 PCM
// One instance per track. Messages in:  {type:'configure', kind, gen, description} | {type:'sample', gen, pts, data} | {type:'reset', gen}
// Messages out: {type:'frame', gen, pts, width, height, data, decodeMs} | {type:'none'} | {type:'pcm', gen, pts, l, r, rate} | {type:'error', gen, message, fatal}
import init, { SoftVideoDecoder, SoftAudioDecoder } from './pkg/wasm_player.js';

const ready = init();
let dec = null, kind = null, gen = 0, channels = 2, rate = 48000;
const post = (m, t) => self.postMessage(m, t || []);
const msg = (e) => (e && e.message ? e.message : String(e));

self.onmessage = async (e) => {
  const m = e.data;
  try { await ready; } catch (err) { post({ type: 'error', gen: m.gen, fatal: true, message: 'wasm init: ' + msg(err) }); return; }
  if (m.type === 'reset') { gen = m.gen; if (dec) { dec.free(); dec = null; } return; }
  if (m.type === 'configure') {
    gen = m.gen; kind = m.kind;
    if (dec) { dec.free(); dec = null; }
    try {
      dec = kind === 'video' ? new SoftVideoDecoder(m.description) : new SoftAudioDecoder(m.description);
      if (kind === 'audio') { channels = dec.channels(); rate = dec.sample_rate(); }
      post({ type: 'configured', gen, kind, channels, rate });
    } catch (err) { dec = null; post({ type: 'error', gen, fatal: false, message: 'configure: ' + msg(err) }); }
    return;
  }
  if (m.type !== 'sample' || m.gen !== gen) return;
  if (!dec) { post({ type: 'error', gen, fatal: false, message: 'decoder not configured' }); return; }
  const t0 = performance.now();
  try {
    const out = dec.decode(m.data);
    const decodeMs = performance.now() - t0;
    if (kind === 'video') {
      if (out.length) post({ type: 'frame', gen, pts: m.pts, width: dec.width(), height: dec.height(), data: out, decodeMs }, [out.buffer]);
      else post({ type: 'none', gen, pts: m.pts, decodeMs });
    } else {
      const n = (out.length / channels) | 0;
      const l = out.slice(0, n), r = channels > 1 ? out.slice(n, 2 * n) : l.slice();
      post({ type: 'pcm', gen, pts: m.pts, l, r, rate, decodeMs }, [l.buffer, r.buffer]);
    }
  } catch (err) {
    // a Rust panic surfaces as WebAssembly.RuntimeError: the instance may be poisoned -> ask for a fresh worker
    post({ type: 'error', gen, fatal: err instanceof WebAssembly.RuntimeError, message: msg(err) });
  }
};
