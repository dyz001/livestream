'use strict';
// Streaming fMP4 box splitter + minimal init/moof inspection for the gateway.

class Fmp4Splitter {
  constructor(maxBox = 32 * 1024 * 1024) { this.buf = Buffer.alloc(0); this.maxBox = maxBox; }
  /** Feed bytes, get back complete top-level boxes: [{type, data}] */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    let off = 0;
    while (this.buf.length - off >= 8) {
      let size = this.buf.readUInt32BE(off);
      const type = this.buf.toString('latin1', off + 4, off + 8);
      let hdr = 8;
      if (size === 1) {
        if (this.buf.length - off < 16) break;
        size = Number(this.buf.readBigUInt64BE(off + 8));
        hdr = 16;
      } else if (size === 0) {
        throw new Error('size-0 (to EOF) box not supported in live stream: ' + type);
      }
      if (size < hdr || size > this.maxBox) throw new Error('bad box size ' + size + ' for ' + JSON.stringify(type));
      if (this.buf.length - off < size) break;
      out.push({ type, data: Buffer.from(this.buf.subarray(off, off + size)) });
      off += size;
    }
    this.buf = off ? this.buf.subarray(off) : this.buf;
    if (off && this.buf.length === 0) this.buf = Buffer.alloc(0);
    return out;
  }
}

function children(b, start, end) {
  const list = [];
  let p = start;
  while (p + 8 <= end) {
    let size = b.readUInt32BE(p);
    const type = b.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) { size = Number(b.readBigUInt64BE(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) throw new Error('box ' + type + ' overruns parent');
    list.push({ type, start: p, body: p + hdr, end: p + size });
    p += size;
  }
  return list;
}
const find = (l, t) => l.find((x) => x.type === t);
function need(l, t, ctx) { const x = find(l, t); if (!x) throw new Error('missing ' + t + ' in ' + ctx); return x; }

/** Parse ftyp+moov: track ids, kinds, timescales, codec strings, dimensions, trex defaults. */
function parseInit(b) {
  const moov = need(children(b, 0, b.length), 'moov', 'init');
  const info = { tracks: {}, video: null, audio: null };
  for (const bx of children(b, moov.body, moov.end)) {
    if (bx.type === 'trak') {
      const tc = children(b, bx.body, bx.end);
      const tkhd = need(tc, 'tkhd', 'trak');
      const tv = b[tkhd.body];
      const id = b.readUInt32BE(tkhd.body + 4 + (tv === 1 ? 16 : 8));
      const mdia = need(tc, 'mdia', 'trak');
      const mc = children(b, mdia.body, mdia.end);
      const mdhd = need(mc, 'mdhd', 'mdia');
      const mv = b[mdhd.body];
      const timescale = b.readUInt32BE(mdhd.body + 4 + (mv === 1 ? 16 : 8));
      const hdlr = need(mc, 'hdlr', 'mdia');
      const handler = b.toString('latin1', hdlr.body + 8, hdlr.body + 12);
      const minf = need(mc, 'minf', 'mdia');
      const stbl = need(children(b, minf.body, minf.end), 'stbl', 'minf');
      const stsd = need(children(b, stbl.body, stbl.end), 'stsd', 'stbl');
      const entry = children(b, stsd.body + 8, stsd.end)[0];
      const t = { id, timescale, kind: handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : handler, codec: entry ? entry.type : '?', defaults: {} };
      if (t.kind === 'video' && entry) {
        t.width = b.readUInt16BE(entry.body + 24);
        t.height = b.readUInt16BE(entry.body + 26);
        const avcC = find(children(b, entry.body + 78, entry.end), 'avcC');
        if (avcC) t.codec = 'avc1.' + [1, 2, 3].map((i) => b[avcC.body + i].toString(16).padStart(2, '0')).join('');
        info.video = t;
      } else if (t.kind === 'audio' && entry) {
        t.channels = b.readUInt16BE(entry.body + 16);
        t.sampleRate = b.readUInt32BE(entry.body + 24) >>> 16;
        t.codec = 'mp4a.40.2';
        info.audio = t;
      }
      info.tracks[id] = t;
    } else if (bx.type === 'mvex') {
      for (const tx of children(b, bx.body, bx.end)) {
        if (tx.type !== 'trex') continue;
        const id = b.readUInt32BE(tx.body + 4);
        info.tracks[id] = info.tracks[id] || { id, defaults: {} };
        info.tracks[id].defaults = { duration: b.readUInt32BE(tx.body + 12), size: b.readUInt32BE(tx.body + 16), flags: b.readUInt32BE(tx.body + 20) };
      }
    }
  }
  return info;
}

/** Inspect a moof: keyframe flag, video pts (ms) and media duration (ms). */
function parseMoof(b, info) {
  const res = { key: false, ptsMs: 0, durMs: 0, audioDurMs: 0, videoSamples: 0, hasVideo: false };
  const moof = need(children(b, 0, b.length), 'moof', 'fragment');
  for (const traf of children(b, moof.body, moof.end)) {
    if (traf.type !== 'traf') continue;
    const tc = children(b, traf.body, traf.end);
    const tfhd = need(tc, 'tfhd', 'traf');
    const fl = b.readUInt32BE(tfhd.body) & 0xffffff;
    const id = b.readUInt32BE(tfhd.body + 4);
    const track = info.tracks[id];
    if (!track || !track.timescale) continue;
    let p = tfhd.body + 8;
    if (fl & 0x1) p += 8;
    if (fl & 0x2) p += 4;
    let defDur = track.defaults.duration || 0, defFlags = track.defaults.flags || 0;
    if (fl & 0x8) { defDur = b.readUInt32BE(p); p += 4; }
    if (fl & 0x10) p += 4;
    if (fl & 0x20) { defFlags = b.readUInt32BE(p); p += 4; }
    let dts = 0;
    const tfdt = find(tc, 'tfdt');
    if (tfdt) dts = b[tfdt.body] === 1 ? Number(b.readBigUInt64BE(tfdt.body + 4)) : b.readUInt32BE(tfdt.body + 4);
    let total = 0, firstFlags = null, count = 0;
    for (const trun of tc.filter((x) => x.type === 'trun')) {
      const tf = b.readUInt32BE(trun.body) & 0xffffff;
      const n = b.readUInt32BE(trun.body + 4);
      let q = trun.body + 8;
      if (tf & 0x1) q += 4;
      let ff = null;
      if (tf & 0x4) { ff = b.readUInt32BE(q); q += 4; }
      for (let i = 0; i < n; i++) {
        let dur = defDur, flags = (i === 0 && ff !== null) ? ff : defFlags;
        if (tf & 0x100) { dur = b.readUInt32BE(q); q += 4; }
        if (tf & 0x200) q += 4;
        if (tf & 0x400) { flags = b.readUInt32BE(q); q += 4; }
        if (tf & 0x800) q += 4;
        if (firstFlags === null) firstFlags = flags;
        total += dur;
        count++;
      }
    }
    const ms = (v) => (v * 1000) / track.timescale;
    if (track.kind === 'video') {
      res.hasVideo = true;
      res.ptsMs = ms(dts);
      res.durMs = ms(total);
      res.videoSamples = count;
      res.key = count > 0 && ((firstFlags || 0) & 0x10000) === 0;
    } else if (track.kind === 'audio') {
      res.audioDurMs = ms(total);
      if (!res.hasVideo) res.ptsMs = ms(dts);
    }
  }
  if (!res.hasVideo) { res.key = true; res.durMs = res.audioDurMs; }
  return res;
}

/** prft (ProducerReferenceTimeBox, a whole top-level box): NTP wallclock -> Unix ms, 0 if unparseable. */
function parsePrft(b) {
  if (b.length < 24) return 0;
  const sec = b.readUInt32BE(16), frac = b.readUInt32BE(20); // header(8) + version/flags(4) + reference_track_ID(4)
  return sec ? (sec - 2208988800) * 1000 + (frac / 4294967296) * 1000 : 0;
}

module.exports = { Fmp4Splitter, parseInit, parseMoof, parsePrft, children };
