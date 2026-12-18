//! Compact binary WebSocket framing shared with the gateway.
//!
//! Header (24 bytes, big-endian):
//! | 0 u8 msg_type | 1 u8 tier_id | 2 u8 flags | 3 u8 version |
//! | 4..8 u32 seq | 8..16 f64 pts_ms | 16..24 f64 server_ts_ms | payload ...

pub const HEADER_LEN: usize = 24;
pub const VERSION: u8 = 1;
pub const FLAG_KEYFRAME: u8 = 0x01;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MsgType {
    Init = 0,
    Media = 1,
    Control = 2,
}

impl MsgType {
    pub fn from_u8(v: u8) -> Option<MsgType> {
        match v {
            0 => Some(MsgType::Init),
            1 => Some(MsgType::Media),
            2 => Some(MsgType::Control),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Packet<'a> {
    pub msg_type: MsgType,
    pub tier: u8,
    pub flags: u8,
    pub version: u8,
    pub seq: u32,
    pub pts_ms: f64,
    pub server_ts_ms: f64,
    pub payload: &'a [u8],
}

impl<'a> Packet<'a> {
    pub fn is_keyframe(&self) -> bool {
        self.flags & FLAG_KEYFRAME != 0
    }
}

pub fn parse_packet(buf: &[u8]) -> Result<Packet<'_>, String> {
    if buf.len() < HEADER_LEN {
        return Err(format!("packet too short: {} bytes", buf.len()));
    }
    let msg_type = MsgType::from_u8(buf[0]).ok_or_else(|| format!("unknown msg_type {}", buf[0]))?;
    let tier = buf[1];
    if tier > crate::abr::TOP_TIER {
        return Err(format!("invalid tier {}", tier));
    }
    let version = buf[3];
    if version != VERSION {
        return Err(format!("unsupported protocol version {}", version));
    }
    let seq = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    let mut f = [0u8; 8];
    f.copy_from_slice(&buf[8..16]);
    let pts_ms = f64::from_be_bytes(f);
    f.copy_from_slice(&buf[16..24]);
    let server_ts_ms = f64::from_be_bytes(f);
    Ok(Packet { msg_type, tier, flags: buf[2], version, seq, pts_ms, server_ts_ms, payload: &buf[HEADER_LEN..] })
}

pub fn encode_packet(msg_type: MsgType, tier: u8, flags: u8, seq: u32, pts_ms: f64, server_ts_ms: f64, payload: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(HEADER_LEN + payload.len());
    v.push(msg_type as u8);
    v.push(tier);
    v.push(flags);
    v.push(VERSION);
    v.extend_from_slice(&seq.to_be_bytes());
    v.extend_from_slice(&pts_ms.to_be_bytes());
    v.extend_from_slice(&server_ts_ms.to_be_bytes());
    v.extend_from_slice(payload);
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let p = encode_packet(MsgType::Media, 2, FLAG_KEYFRAME, 42, 2000.5, 1.7e12, b"hello");
        assert_eq!(p.len(), HEADER_LEN + 5);
        let d = parse_packet(&p).unwrap();
        assert_eq!(d.msg_type, MsgType::Media);
        assert_eq!(d.tier, 2);
        assert!(d.is_keyframe());
        assert_eq!(d.seq, 42);
        assert_eq!(d.pts_ms, 2000.5);
        assert_eq!(d.server_ts_ms, 1.7e12);
        assert_eq!(d.payload, b"hello");
    }

    #[test]
    fn known_bytes_layout() {
        // Must match gateway/protocol.js exactly.
        let p = encode_packet(MsgType::Init, 1, 0, 0x01020304, 0.0, 0.0, &[]);
        assert_eq!(&p[0..8], &[0, 1, 0, 1, 1, 2, 3, 4]);
    }

    #[test]
    fn rejects_bad_packets() {
        assert!(parse_packet(&[0u8; 10]).is_err());
        let mut p = encode_packet(MsgType::Control, 0, 0, 1, 0.0, 0.0, b"{}");
        p[0] = 9;
        assert!(parse_packet(&p).is_err());
        let mut p = encode_packet(MsgType::Control, 0, 0, 1, 0.0, 0.0, b"{}");
        p[1] = 7;
        assert!(parse_packet(&p).is_err());
        let mut p = encode_packet(MsgType::Control, 0, 0, 1, 0.0, 0.0, b"{}");
        p[3] = 2;
        assert!(parse_packet(&p).is_err());
    }
}
