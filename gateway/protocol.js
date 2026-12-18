'use strict';
// Binary WS framing, must match wasm-player/src/protocol.rs
// | u8 msg_type | u8 tier | u8 flags | u8 version=1 | u32 seq | f64 pts_ms | f64 server_ts_ms | payload
const HEADER_LEN = 24;
const MSG = { INIT: 0, MEDIA: 1, CONTROL: 2 };
const FLAG_KEY = 1;

function encodePacket(type, tier, flags, seq, ptsMs, payload) {
  const h = Buffer.alloc(HEADER_LEN);
  h[0] = type; h[1] = tier; h[2] = flags; h[3] = 1;
  h.writeUInt32BE(seq >>> 0, 4);
  h.writeDoubleBE(ptsMs || 0, 8);
  h.writeDoubleBE(Date.now(), 16);
  return Buffer.concat([h, payload]);
}

function decodeHeader(buf) {
  return { type: buf[0], tier: buf[1], flags: buf[2], version: buf[3], seq: buf.readUInt32BE(4), ptsMs: buf.readDoubleBE(8), serverTs: buf.readDoubleBE(16), payload: buf.subarray(HEADER_LEN) };
}

module.exports = { HEADER_LEN, MSG, FLAG_KEY, encodePacket, decodeHeader };
