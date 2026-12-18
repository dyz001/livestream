// End-to-end WebSocket verification client (Node >= 22, no deps).
// usage: node tools/ws-test.mjs [ws://localhost:8080/ws] [startTier=1] [switchTo=2]
const url = process.argv[2] || 'ws://localhost:8080/ws';
const startTier = Number(process.argv[3] ?? 1);
const switchTo = Number(process.argv[4] ?? 2);
const NAMES = ['low', 'mid', 'high', 'ultra'];
const ws = new WebSocket(url + (url.includes('?') ? '&' : '?') + 'tier=' + startTier);
ws.binaryType = 'arraybuffer';
const t0 = Date.now();
const log = (...a) => console.log('[+' + String(Date.now() - t0).padStart(5) + 'ms]', ...a);
const st = { inits: [], media: 0, keyMedia: 0, bytes: 0, controls: [], switchSentAt: 0, afterSwitch: [], ok: {} };

function boxes(buf) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); const out = []; let p = 0;
  while (p + 8 <= buf.length) { const s = v.getUint32(p); out.push(String.fromCharCode(...buf.subarray(p + 4, p + 8))); if (s < 8) break; p += s; }
  return out;
}
function fail(msg) { console.error('FAIL: ' + msg); process.exit(1); }
setTimeout(() => fail('timeout; state=' + JSON.stringify({ ...st, afterSwitch: st.afterSwitch.slice(0, 5) })), 25000);

ws.onopen = () => log('connected ' + url);
ws.onerror = (e) => fail('ws error ' + (e.message || ''));
ws.onmessage = (ev) => {
  const b = new Uint8Array(ev.data);
  const v = new DataView(ev.data);
  const type = b[0], tier = b[1], flags = b[2], ver = b[3], seq = v.getUint32(4), pts = v.getFloat64(8), sts = v.getFloat64(16);
  const payload = b.subarray(24);
  if (ver !== 1) fail('bad version ' + ver);
  st.bytes += b.length;
  if (type === 2) {
    const j = JSON.parse(new TextDecoder().decode(payload));
    st.controls.push(j.type);
    if (j.type !== 'stats') log('control', JSON.stringify(j));
    return;
  }
  if (type === 0) {
    const bx = boxes(payload);
    if (bx[0] !== 'ftyp' || !bx.includes('moov')) fail('init boxes ' + bx);
    st.inits.push(tier);
    log('INIT  tier=' + NAMES[tier] + ' bytes=' + payload.length + ' boxes=' + bx.join('+'));
    if (st.switchSentAt) st.afterSwitch.push({ kind: 'init', tier });
    return;
  }
  if (type === 1) {
    const bx = boxes(payload);
    if (bx[0] !== 'moof' || bx[1] !== 'mdat') fail('media boxes ' + bx);
    const key = !!(flags & 1);
    st.media++; if (key) st.keyMedia++;
    if (st.media <= 3 || key) log('MEDIA tier=' + NAMES[tier] + ' seq=' + seq + ' pts=' + pts.toFixed(1) + ' key=' + key + ' bytes=' + payload.length + ' e2e(server->client)=' + (Date.now() - sts).toFixed(0) + 'ms');
    if (st.switchSentAt) st.afterSwitch.push({ kind: 'media', tier, key, pts });
    if (!st.switchSentAt && st.media >= 15 && st.keyMedia >= 1 && st.inits.length >= 1) {
      st.switchSentAt = Date.now();
      log('>>> sending switch to ' + NAMES[switchTo]);
      ws.send(JSON.stringify({ type: 'switch', tier: switchTo, reason: 'ws-test' }));
    }
    if (st.switchSentAt) {
      const i = st.afterSwitch.findIndex((x) => x.kind === 'init' && x.tier === switchTo);
      if (i >= 0 && st.afterSwitch.length > i + 1) {
        const next = st.afterSwitch[i + 1];
        if (next.kind !== 'media' || next.tier !== switchTo || !next.key) fail('after new init expected keyframe media of new tier, got ' + JSON.stringify(next));
        const oldAfter = st.afterSwitch.slice(i + 1).filter((x) => x.tier !== switchTo);
        if (oldAfter.length) fail('old tier media after switch');
        const lastOld = st.afterSwitch.slice(0, i).filter((x) => x.kind === 'media').pop();
        log('SWITCH OK -> ' + NAMES[switchTo] + ' in ' + (Date.now() - st.switchSentAt) + 'ms; new keyframe pts=' + next.pts.toFixed(1) + (lastOld ? ' (last old-tier fragment pts=' + lastOld.pts.toFixed(1) + ')' : ''));
        if (st.afterSwitch.filter((x) => x.kind === 'media' && x.tier === switchTo).length >= 3) {
          console.log('PASS ' + JSON.stringify({ initTiers: st.inits.map((t) => NAMES[t]), media: st.media, keyframes: st.keyMedia, bytes: st.bytes, controls: [...new Set(st.controls)] }));
          ws.close(); process.exit(0);
        }
      }
    }
  }
};
