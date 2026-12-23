//! Rust/WASM live player core. Runs inside a Web Worker:
//! WS packet parsing -> fMP4 demux -> samples for WebCodecs; ABR decisions; QoE aggregation.

pub mod abr;
pub mod mp4;
pub mod protocol;
pub mod qoe;
pub mod softdec;

use js_sys::{Array, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;

fn set(o: &Object, k: &str, v: JsValue) {
    let _ = Reflect::set(o, &JsValue::from_str(k), &v);
}

fn bytes(b: &[u8]) -> JsValue {
    Uint8Array::from(b).into()
}

#[wasm_bindgen]
pub struct Player {
    init: Option<mp4::InitSegment>,
    init_tier: Option<u8>,
    abr: abr::Abr,
    qoe: qoe::Qoe,
    last_seq: Option<(u8, u32)>,
    last_video_dts: Option<f64>,
    last_server_ts: f64,
    last_pts: f64,
}

#[wasm_bindgen]
impl Player {
    #[wasm_bindgen(constructor)]
    pub fn new(now_ms: f64, initial_tier: u8) -> Player {
        Player {
            init: None,
            init_tier: None,
            abr: abr::Abr::new(initial_tier, abr::AbrConfig::default()),
            qoe: qoe::Qoe::new(now_ms),
            last_seq: None,
            last_video_dts: None,
            last_server_ts: 0.0,
            last_pts: 0.0,
        }
    }

    /// Parses one binary WS message. Returns an array of events:
    /// {kind:"init", tier, video:{codec,width,height,timescale,description}, audio:{...}}
    /// {kind:"sample", track:"video"|"audio", tier, pts, dts, duration, key, data}
    /// {kind:"control", json}
    /// {kind:"discontinuity", from, to}
    pub fn push_packet(&mut self, data: &[u8], now_ms: f64) -> Result<Array, JsValue> {
        let out = Array::new();
        let pkt = protocol::parse_packet(data).map_err(|e| JsValue::from_str(&e))?;
        self.qoe.on_packet(now_ms, data.len());
        match pkt.msg_type {
            protocol::MsgType::Control => {
                let o = Object::new();
                set(&o, "kind", "control".into());
                set(&o, "json", String::from_utf8_lossy(pkt.payload).into_owned().into());
                out.push(&o);
            }
            protocol::MsgType::Init => {
                let init = mp4::parse_init(pkt.payload).map_err(|e| JsValue::from_str(&format!("init: {}", e)))?;
                let o = Object::new();
                set(&o, "kind", "init".into());
                set(&o, "tier", (pkt.tier as u32).into());
                if let Some(v) = &init.video {
                    let vo = Object::new();
                    set(&vo, "codec", v.codec.clone().into());
                    set(&vo, "width", (v.width as u32).into());
                    set(&vo, "height", (v.height as u32).into());
                    set(&vo, "timescale", v.timescale.into());
                    set(&vo, "description", bytes(&v.description));
                    set(&o, "video", vo.into());
                    self.qoe.width = v.width as u32;
                    self.qoe.height = v.height as u32;
                }
                if let Some(a) = &init.audio {
                    let ao = Object::new();
                    set(&ao, "codec", a.codec.clone().into());
                    set(&ao, "sampleRate", a.sample_rate.into());
                    set(&ao, "channels", (a.channels as u32).into());
                    set(&ao, "timescale", a.timescale.into());
                    set(&ao, "description", bytes(&a.description));
                    set(&o, "audio", ao.into());
                }
                let prev = self.abr.current;
                if self.init_tier.is_some() && prev != pkt.tier {
                    let reason = self.abr.last_reason.clone();
                    self.qoe.on_switch(now_ms, prev, pkt.tier, &reason);
                }
                self.abr.on_tier_active(pkt.tier, now_ms);
                self.init = Some(init);
                self.init_tier = Some(pkt.tier);
                out.push(&o);
            }
            protocol::MsgType::Media => {
                // seq is per tier on the gateway; a gap within one tier means server-side drops (backpressure)
                if let Some((t, s)) = self.last_seq {
                    if t == pkt.tier && pkt.seq != s.wrapping_add(1) {
                        self.qoe.seq_gaps += 1;
                    }
                }
                self.last_seq = Some((pkt.tier, pkt.seq));
                self.last_server_ts = pkt.server_ts_ms;
                let init = match (&self.init, self.init_tier) {
                    (Some(i), Some(t)) if t == pkt.tier => i,
                    _ => return Ok(out), // media without matching init: ignore until init arrives
                };
                let frag = mp4::parse_fragment(pkt.payload, init).map_err(|e| JsValue::from_str(&format!("fragment: {}", e)))?;
                let media_ms = {
                    let v = frag.video_duration_ms();
                    if v > 0.0 {
                        v
                    } else {
                        frag.audio_duration_ms()
                    }
                };
                self.abr.on_media(now_ms, data.len(), media_ms);
                if let Some(first) = frag.samples.iter().find(|s| s.kind == mp4::TrackKind::Video) {
                    if let Some(last) = self.last_video_dts {
                        if first.dts_ms < last - 1000.0 || first.dts_ms > last + 5000.0 {
                            let o = Object::new();
                            set(&o, "kind", "discontinuity".into());
                            set(&o, "from", last.into());
                            set(&o, "to", first.dts_ms.into());
                            out.push(&o);
                        }
                    }
                }
                for s in &frag.samples {
                    let o = Object::new();
                    set(&o, "kind", "sample".into());
                    set(&o, "track", if s.kind == mp4::TrackKind::Video { "video" } else { "audio" }.into());
                    set(&o, "tier", (pkt.tier as u32).into());
                    set(&o, "pts", s.pts_ms.into());
                    set(&o, "dts", s.dts_ms.into());
                    set(&o, "duration", s.duration_ms.into());
                    set(&o, "key", s.is_keyframe.into());
                    set(&o, "data", bytes(&pkt.payload[s.offset..s.offset + s.size]));
                    out.push(&o);
                    if s.kind == mp4::TrackKind::Video {
                        self.last_video_dts = Some(s.dts_ms);
                        self.last_pts = s.pts_ms;
                    }
                }
            }
        }
        Ok(out)
    }

    pub fn last_video_pts(&self) -> f64 {
        self.last_pts
    }

    pub fn last_server_ts(&self) -> f64 {
        self.last_server_ts
    }

    // ---------------- ABR ----------------
    pub fn set_auto(&mut self, on: bool) {
        self.abr.auto = on;
    }
    pub fn is_auto(&self) -> bool {
        self.abr.auto
    }
    pub fn set_buffer(&mut self, buffer_ms: f64) {
        self.abr.set_buffer(buffer_ms);
    }
    pub fn set_server_queue(&mut self, queue_ms: f64) {
        self.abr.set_server_queue(queue_ms);
    }
    /// Current jitter-buffer target of the player: ABR buffer thresholds scale with it.
    pub fn set_target_buffer(&mut self, target_ms: f64) {
        self.abr.set_target_buffer(target_ms);
    }
    /// Returns target tier (0..2) when a switch should be requested now, otherwise -1.
    pub fn abr_decide(&mut self, now_ms: f64) -> i32 {
        match self.abr.decide(now_ms) {
            Some(d) => d.to as i32,
            None => -1,
        }
    }
    pub fn abr_reason(&self) -> String {
        self.abr.last_reason.clone()
    }
    pub fn request_manual(&mut self, tier: u8, now_ms: f64) {
        self.abr.commit(tier.min(abr::TOP_TIER), now_ms, "manual");
    }
    /// Tier to connect / reconnect at (see `Abr::rejoin_tier`); `relive` = reconnect because media piled up in the network.
    pub fn rejoin_tier(&mut self, now_ms: f64, relive: bool) -> u8 {
        self.abr.rejoin_tier(now_ms, relive)
    }
    pub fn current_tier(&self) -> u8 {
        self.abr.current
    }
    pub fn throughput_kbps(&self, now_ms: f64) -> f64 {
        self.abr.throughput_kbps(now_ms)
    }

    // ---------------- QoE ----------------
    pub fn qoe_ws_open(&mut self, now_ms: f64) {
        self.qoe.on_ws_open(now_ms);
    }
    pub fn qoe_reconnect(&mut self) {
        self.qoe.reconnects += 1;
        self.init = None;
        self.init_tier = None;
        self.last_seq = None;
        self.last_video_dts = None;
    }
    pub fn qoe_first_frame(&mut self, at_ms: f64) {
        self.qoe.set_first_frame(at_ms);
    }
    #[allow(clippy::too_many_arguments)]
    pub fn qoe_render_report(&mut self, now_ms: f64, rendered: u32, dropped: u32, drift_ms: f64, buffer_ms: f64, stalled: bool, latency_ms: f64, clock_mode: &str) {
        self.qoe.on_render_report(now_ms, rendered, dropped, drift_ms, buffer_ms);
        self.qoe.set_stalled(stalled, now_ms);
        self.qoe.latency_ms = latency_ms;
        self.qoe.clock_mode = clock_mode.to_string();
        self.abr.set_buffer(buffer_ms);
    }
    pub fn qoe_decode_latencies(&mut self, values: &[f64]) {
        for v in values {
            self.qoe.on_decode_latency(*v);
        }
    }
    pub fn set_max_tier(&mut self, tier: u8) {
        self.abr.max_tier = tier.min(abr::TOP_TIER);
    }
    pub fn max_tier(&self) -> u8 {
        self.abr.max_tier
    }
    pub fn qoe_set_decoders(&mut self, video: &str, audio: &str) {
        self.qoe.video_decoder = video.to_string();
        self.qoe.audio_decoder = audio.to_string();
    }
    pub fn qoe_error(&mut self, msg: &str) {
        self.qoe.on_error(msg);
    }
    pub fn qoe_snapshot(&self, now_ms: f64) -> String {
        self.qoe.snapshot_json(
            now_ms,
            self.abr.current,
            self.abr.pending,
            self.abr.auto,
            self.abr.throughput_kbps(now_ms),
            self.abr.arrival_ratio(now_ms),
            self.abr.server_queue_ms,
            self.abr.upgrade_wait_ms,
            &self.abr.last_reason,
        )
    }
}

#[wasm_bindgen]
pub fn core_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Pure-Rust H.264 software decoder (rust_h264) exposed to JS: AVCC sample -> I420 bytes.
#[wasm_bindgen]
pub struct SoftVideoDecoder {
    inner: softdec::SoftH264,
    w: u32,
    h: u32,
}

#[wasm_bindgen]
impl SoftVideoDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(avcc: &[u8]) -> Result<SoftVideoDecoder, JsValue> {
        Ok(SoftVideoDecoder { inner: softdec::SoftH264::new(avcc).map_err(|e| JsValue::from_str(&e))?, w: 0, h: 0 })
    }
    /// Returns the decoded picture as tightly packed I420 (empty when no picture was produced).
    pub fn decode(&mut self, sample: &[u8]) -> Result<Vec<u8>, JsValue> {
        match self.inner.decode(sample).map_err(|e| JsValue::from_str(&e))? {
            Some(p) => {
                self.w = p.width;
                self.h = p.height;
                Ok(p.data)
            }
            None => Ok(Vec::new()),
        }
    }
    pub fn width(&self) -> u32 {
        self.w
    }
    pub fn height(&self) -> u32 {
        self.h
    }
    pub fn frames(&self) -> f64 {
        self.inner.frames as f64
    }
}

/// Pure-Rust AAC-LC software decoder (symphonia) exposed to JS: AAC AU -> planar f32 [ch0.., ch1..].
#[wasm_bindgen]
pub struct SoftAudioDecoder {
    inner: softdec::SoftAac,
}

#[wasm_bindgen]
impl SoftAudioDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(asc: &[u8]) -> Result<SoftAudioDecoder, JsValue> {
        Ok(SoftAudioDecoder { inner: softdec::SoftAac::new(asc).map_err(|e| JsValue::from_str(&e))? })
    }
    pub fn sample_rate(&self) -> u32 {
        self.inner.sample_rate
    }
    pub fn channels(&self) -> u32 {
        self.inner.channels as u32
    }
    pub fn decode(&mut self, data: &[u8]) -> Result<Vec<f32>, JsValue> {
        let planes = self.inner.decode(data).map_err(|e| JsValue::from_str(&e))?;
        let n: usize = planes.iter().map(|p| p.len()).sum();
        let mut out = Vec::with_capacity(n);
        for p in planes {
            out.extend_from_slice(p);
        }
        Ok(out)
    }
}
