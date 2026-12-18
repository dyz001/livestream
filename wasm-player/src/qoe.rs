//! QoE metrics engine: TTFF, FPS, decode latency P95, stalls, A/V drift, drops, tier switches.

use std::collections::VecDeque;

#[derive(Debug, Clone)]
pub struct SwitchRecord {
    pub t_ms: f64,
    pub from: u8,
    pub to: u8,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct Qoe {
    pub start_ms: f64,
    pub ws_open_ms: Option<f64>,
    pub first_packet_ms: Option<f64>,
    pub first_frame_ms: Option<f64>,
    render_hist: VecDeque<(f64, u32)>,
    pub rendered: u64,
    pub dropped: u64,
    decode_lat: VecDeque<f64>,
    pub stalls: u32,
    stall_start: Option<f64>,
    stall_total_ms: f64,
    pub drift_ms: f64,
    drift_abs_sum: f64,
    drift_n: u64,
    pub switches: VecDeque<SwitchRecord>,
    pub switches_up: u32,
    pub switches_down: u32,
    pub bytes: u64,
    pub packets: u64,
    pub seq_gaps: u32,
    pub errors: u32,
    pub last_error: String,
    pub buffer_ms: f64,
    pub reconnects: u32,
    pub clock_mode: String,
    pub latency_ms: f64,
    pub width: u32,
    pub height: u32,
    pub video_decoder: String,
    pub audio_decoder: String,
}

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}

fn num(v: f64) -> String {
    if v.is_finite() {
        format!("{:.2}", v)
    } else {
        "null".into()
    }
}

fn opt(v: Option<f64>) -> String {
    v.map(num).unwrap_or_else(|| "null".into())
}

impl Qoe {
    pub fn new(start_ms: f64) -> Qoe {
        Qoe {
            start_ms,
            ws_open_ms: None,
            first_packet_ms: None,
            first_frame_ms: None,
            render_hist: VecDeque::new(),
            rendered: 0,
            dropped: 0,
            decode_lat: VecDeque::new(),
            stalls: 0,
            stall_start: None,
            stall_total_ms: 0.0,
            drift_ms: 0.0,
            drift_abs_sum: 0.0,
            drift_n: 0,
            switches: VecDeque::new(),
            switches_up: 0,
            switches_down: 0,
            bytes: 0,
            packets: 0,
            seq_gaps: 0,
            errors: 0,
            last_error: String::new(),
            buffer_ms: 0.0,
            reconnects: 0,
            clock_mode: "none".into(),
            latency_ms: f64::NAN,
            width: 0,
            height: 0,
            video_decoder: "none".into(),
            audio_decoder: "none".into(),
        }
    }

    pub fn on_ws_open(&mut self, now: f64) {
        if self.ws_open_ms.is_none() {
            self.ws_open_ms = Some(now);
        }
    }

    pub fn on_packet(&mut self, now: f64, bytes: usize) {
        if self.first_packet_ms.is_none() {
            self.first_packet_ms = Some(now);
        }
        self.bytes += bytes as u64;
        self.packets += 1;
    }

    pub fn on_render_report(&mut self, now: f64, rendered: u32, dropped: u32, drift_ms: f64, buffer_ms: f64) {
        if rendered > 0 && self.first_frame_ms.is_none() {
            self.first_frame_ms = Some(now);
        }
        self.rendered += rendered as u64;
        self.dropped += dropped as u64;
        self.render_hist.push_back((now, rendered));
        while let Some(&(t, _)) = self.render_hist.front() {
            if now - t > 2000.0 {
                self.render_hist.pop_front();
            } else {
                break;
            }
        }
        if drift_ms.is_finite() && rendered > 0 {
            self.drift_ms = drift_ms;
            self.drift_abs_sum += drift_ms.abs();
            self.drift_n += 1;
        }
        self.buffer_ms = buffer_ms;
    }

    /// TTFF measured precisely on the main thread (first frame painted).
    pub fn set_first_frame(&mut self, at_ms: f64) {
        if self.first_frame_ms.is_none() {
            self.first_frame_ms = Some(at_ms);
        }
    }

    pub fn on_decode_latency(&mut self, ms: f64) {
        if !ms.is_finite() || ms < 0.0 {
            return;
        }
        self.decode_lat.push_back(ms);
        while self.decode_lat.len() > 300 {
            self.decode_lat.pop_front();
        }
    }

    pub fn set_stalled(&mut self, stalled: bool, now: f64) {
        match (stalled, self.stall_start) {
            (true, None) => {
                if self.first_frame_ms.is_some() {
                    self.stall_start = Some(now);
                    self.stalls += 1;
                }
            }
            (false, Some(s)) => {
                self.stall_total_ms += now - s;
                self.stall_start = None;
            }
            _ => {}
        }
    }

    pub fn on_switch(&mut self, now: f64, from: u8, to: u8, reason: &str) {
        if from == to {
            return;
        }
        if to > from {
            self.switches_up += 1;
        } else {
            self.switches_down += 1;
        }
        self.switches.push_back(SwitchRecord { t_ms: now - self.start_ms, from, to, reason: reason.to_string() });
        while self.switches.len() > 20 {
            self.switches.pop_front();
        }
    }

    pub fn on_error(&mut self, msg: &str) {
        self.errors += 1;
        self.last_error = msg.chars().take(300).collect();
    }

    pub fn fps(&self, now: f64) -> f64 {
        // render reports arrive every ~500 ms; average the last 2 s window
        let span = match self.render_hist.front() {
            Some(&(t, _)) => (now - t).max(500.0).min(2000.0),
            None => return 0.0,
        };
        let frames: u32 = self.render_hist.iter().skip(1).map(|h| h.1).sum();
        if self.render_hist.len() < 2 {
            return 0.0;
        }
        frames as f64 * 1000.0 / span
    }

    pub fn decode_p95(&self) -> Option<f64> {
        if self.decode_lat.is_empty() {
            return None;
        }
        let mut v: Vec<f64> = self.decode_lat.iter().copied().collect();
        v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let idx = ((v.len() as f64 * 0.95).ceil() as usize).saturating_sub(1).min(v.len() - 1);
        Some(v[idx])
    }

    pub fn ttff_ms(&self) -> Option<f64> {
        self.first_frame_ms.map(|f| f - self.start_ms)
    }

    pub fn stall_total(&self, now: f64) -> f64 {
        self.stall_total_ms + self.stall_start.map_or(0.0, |s| now - s)
    }

    pub fn stall_ratio(&self, now: f64) -> f64 {
        match self.first_frame_ms {
            Some(f) if now > f => self.stall_total(now) / (now - f),
            _ => 0.0,
        }
    }

    pub fn avg_abs_drift(&self) -> f64 {
        if self.drift_n == 0 {
            0.0
        } else {
            self.drift_abs_sum / self.drift_n as f64
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn snapshot_json(&self, now: f64, tier: u8, pending: Option<u8>, auto: bool, throughput_kbps: f64, arrival_ratio: Option<f64>, server_queue_ms: f64, upgrade_wait_ms: f64, abr_reason: &str) -> String {
        let sw: Vec<String> = self
            .switches
            .iter()
            .map(|s| format!("{{\"t\":{},\"from\":{},\"to\":{},\"reason\":\"{}\"}}", num(s.t_ms), s.from, s.to, esc(&s.reason)))
            .collect();
        format!(
            concat!(
                "{{\"uptimeMs\":{},\"connectMs\":{},\"ttfbMs\":{},\"ttffMs\":{},",
                "\"tier\":{},\"pendingTier\":{},\"auto\":{},\"width\":{},\"height\":{},",
                "\"fps\":{},\"rendered\":{},\"dropped\":{},\"decodeP95Ms\":{},",
                "\"stalls\":{},\"stallMs\":{},\"stallRatio\":{},\"stalled\":{},",
                "\"avDriftMs\":{},\"avDriftAvgAbsMs\":{},\"bufferMs\":{},\"latencyMs\":{},\"clockMode\":\"{}\",",
                "\"throughputKbps\":{},\"arrivalRatio\":{},\"serverQueueMs\":{},\"upgradeWaitMs\":{},\"abrReason\":\"{}\",",
                "\"bytes\":{},\"packets\":{},\"seqGaps\":{},\"reconnects\":{},\"errors\":{},\"lastError\":\"{}\",",
                "\"videoDecoder\":\"{}\",\"audioDecoder\":\"{}\",",
                "\"switchesUp\":{},\"switchesDown\":{},\"switches\":[{}]}}"
            ),
            num(now - self.start_ms),
            opt(self.ws_open_ms.map(|v| v - self.start_ms)),
            opt(self.first_packet_ms.map(|v| v - self.start_ms)),
            opt(self.ttff_ms()),
            tier,
            pending.map(|p| p.to_string()).unwrap_or_else(|| "null".into()),
            auto,
            self.width,
            self.height,
            num(self.fps(now)),
            self.rendered,
            self.dropped,
            opt(self.decode_p95()),
            self.stalls,
            num(self.stall_total(now)),
            format!("{:.4}", self.stall_ratio(now)),
            self.stall_start.is_some(),
            num(self.drift_ms),
            num(self.avg_abs_drift()),
            num(self.buffer_ms),
            num(self.latency_ms),
            esc(&self.clock_mode),
            num(throughput_kbps),
            opt(arrival_ratio),
            num(server_queue_ms),
            num(upgrade_wait_ms),
            esc(abr_reason),
            self.bytes,
            self.packets,
            self.seq_gaps,
            self.reconnects,
            self.errors,
            esc(&self.last_error),
            esc(&self.video_decoder),
            esc(&self.audio_decoder),
            self.switches_up,
            self.switches_down,
            sw.join(",")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ttff_fps_stalls() {
        let mut q = Qoe::new(1000.0);
        q.on_ws_open(1050.0);
        q.on_packet(1100.0, 500);
        q.on_render_report(1300.0, 1, 0, 5.0, 400.0);
        assert_eq!(q.ttff_ms(), Some(300.0));
        for i in 1..=10 {
            q.on_render_report(1300.0 + i as f64 * 500.0, 15, 0, 5.0, 400.0);
        }
        assert!((q.fps(6300.0) - 30.0).abs() < 0.5, "fps {}", q.fps(6300.0));
        q.set_stalled(true, 7000.0);
        q.set_stalled(true, 7100.0); // still the same stall
        q.set_stalled(false, 7500.0);
        assert_eq!(q.stalls, 1);
        assert!((q.stall_total(8000.0) - 500.0).abs() < 1e-6);
        assert!((q.stall_ratio(11300.0) - 500.0 / 10000.0).abs() < 1e-6);
    }

    #[test]
    fn decode_p95() {
        let mut q = Qoe::new(0.0);
        for i in 1..=100 {
            q.on_decode_latency(i as f64);
        }
        assert_eq!(q.decode_p95(), Some(95.0));
    }

    #[test]
    fn snapshot_is_wellformed_json_ish() {
        let mut q = Qoe::new(0.0);
        q.on_switch(10.0, 2, 0, "down: \"quoted\"");
        q.on_error("bad\nthing");
        let s = q.snapshot_json(100.0, 0, Some(1), true, 800.0, Some(0.9), 12.0, 9000.0, "x");
        assert!(s.starts_with('{') && s.ends_with('}'));
        assert!(s.contains("\"switchesDown\":1"));
        assert!(s.contains("\\\"quoted\\\""));
        assert!(s.contains("bad\\nthing"));
        assert!(s.contains("\"ttffMs\":null"));
        assert_eq!(s.matches('{').count(), s.matches('}').count());
    }
}
