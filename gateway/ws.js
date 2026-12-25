'use strict';
// Dependency-free RFC 6455 server side (enough for our binary/text protocol).
const crypto = require('crypto');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return false;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  // The page may offer the /ws access token as a subprotocol ("lsauth.<hex>", checked by nginx) because some Safari
  // versions (iOS 16) send no cookies on the WebSocket handshake. Browsers fail the connection unless the server
  // selects one of the offered subprotocols, so echo it.
  const proto = String(req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim()).find((s) => /^lsauth\.[0-9a-f]{1,128}$/.test(s));
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + (proto ? '\r\nSec-WebSocket-Protocol: ' + proto : '') + '\r\n\r\n');
  socket.setNoDelay(true);
  return true;
}

function frameHeader(opcode, len) {
  let h;
  if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
  else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  h[0] = 0x80 | opcode;
  return h;
}

function sendFrame(socket, opcode, payload) {
  if (socket.destroyed || !socket.writable) return false;
  // one writev: with TCP_NODELAY the 2-10 byte header would otherwise go out as its own segment
  socket.cork();
  socket.write(frameHeader(opcode, payload.length));
  const ok = socket.write(payload);
  socket.uncork();
  return ok;
}

/** Incremental parser for client->server (masked) frames. onMessage(opcode, payload) */
function createParser(onMessage, maxLen = 1 << 20) {
  let buf = Buffer.alloc(0);
  let fragments = null, fragOp = 0, fragLen = 0;
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > maxLen) throw new Error('client frame too large');
      const maskOff = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= buf[maskOff + (i & 3)];
      buf = buf.subarray(off + len);
      if (op === 0) { // continuation
        if (!fragments) continue;
        fragments.push(payload); fragLen += payload.length;
        if (fragLen > maxLen) throw new Error('client message too large');
        if (fin) { const all = Buffer.concat(fragments); fragments = null; onMessage(fragOp, all); }
      } else if (!fin && op < 8) { fragments = [payload]; fragOp = op; fragLen = payload.length; }
      else onMessage(op, payload);
    }
  };
}

module.exports = { acceptUpgrade, sendFrame, createParser };
