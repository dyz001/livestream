//! Live-stream ABR controller.
//!
//! On a live stream the receive rate can never exceed the stream's own bitrate, so "measured throughput >
//! next tier" never fires. Instead we use the *arrival ratio* = media milliseconds received per wall-clock
//! millisecond over a rolling window: ~1.0 when the network keeps up, < 1.0 when it cannot. Combined with
//! the client buffer level and the gateway's per-client send-queue backlog this gives:
//!   * fast downgrade: buffer below floor, arrival ratio deficit, or server backlog -> jump to the highest tier
//!     that fits estimated capacity (ratio * current nominal bitrate)
//!   * debounced upgrade: healthy for upgrade_wait_ms (default 9 s) -> step up ONE tier; if that upgrade is
//!     followed by a downgrade within 15 s, the wait doubles (back-off up to 60 s) to avoid oscillation.

use std::collections::VecDeque;

/// Nominal video + audio kbps per tier (360p, 540p, 720p, 1080p); must match the transcoder ladder.
pub const TIER_KBPS: [f64; 4] = [728.0, 1328.0, 2628.0, 4628.0];
pub const TIER_NAMES: [&str; 4] = ["low", "mid", "high", "ultra"];
pub const TOP_TIER: u8 = (TIER_KBPS.len() - 1) as u8;

#[derive(Debug, Clone)]
pub struct AbrConfig {
    pub window_ms: f64,
    pub min_window_ms: f64,
    pub low_buffer_ms: f64,
    pub healthy_buffer_ms: f64,
    pub deficit_ratio: f64,
    pub healthy_ratio: f64,
    pub queue_high_ms: f64,
    pub queue_low_ms: f64,
    pub upgrade_stable_ms: f64,
    pub upgrade_backoff_max_ms: f64,
    /// With healthy throughput a low buffer is jitter (a late fragment), not a slow link: it must last this long.
    pub low_buffer_hold_ms: f64,
    pub failed_upgrade_window_ms: f64,
    pub min_switch_interval_ms: f64,
    pub pending_timeout_ms: f64,
    pub capacity_safety: f64,
}

impl Default for AbrConfig {
    fn default() -> Self {
        AbrConfig {
            window_ms: 3000.0,
            min_window_ms: 1500.0,
            low_buffer_ms: 90.0,   // jitter buffer targets 220..500ms: only a buffer well below the 220ms floor counts as "low"
            healthy_buffer_ms: 170.0, // reachable with the 220ms healthy target (buffer = target +- one fragment)
            deficit_ratio: 0.85,
            healthy_ratio: 0.93,
            queue_high_ms: 1000.0,
            queue_low_ms: 300.0,
            upgrade_stable_ms: 9000.0,
            upgrade_backoff_max_ms: 60000.0,
            low_buffer_hold_ms: 1500.0,
            failed_upgrade_window_ms: 15000.0,
            min_switch_interval_ms: 2500.0,
            pending_timeout_ms: 6000.0,
            capacity_safety: 0.85,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub to: u8,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct Abr {
    pub cfg: AbrConfig,
    pub auto: bool,
    pub current: u8,
    pub pending: Option<u8>,
    hist: VecDeque<(f64, f64, f64)>, // (t, bytes, media_ms)
    first_sample_ms: Option<f64>,
    pub buffer_ms: f64,
    pub server_queue_ms: f64,
    stable_since: Option<f64>,
    low_since: Option<f64>,
    last_switch_ms: f64,
    last_upgrade_ms: Option<f64>,
    pub upgrade_wait_ms: f64,
    pub last_reason: String,
    /// Highest tier the client can decode in real time (lowered when software decoding is overloaded).
    pub max_tier: u8,
}

impl Abr {
    pub fn new(initial: u8, cfg: AbrConfig) -> Abr {
        let wait = cfg.upgrade_stable_ms;
        Abr {
            cfg,
            auto: true,
            current: initial.min(TOP_TIER),
            pending: None,
            hist: VecDeque::new(),
            first_sample_ms: None,
            buffer_ms: 0.0,
            server_queue_ms: 0.0,
            stable_since: None,
            low_since: None,
            last_switch_ms: f64::NEG_INFINITY,
            last_upgrade_ms: None,
            upgrade_wait_ms: wait,
            last_reason: String::new(),
            max_tier: TOP_TIER,
        }
    }

    pub fn on_media(&mut self, now: f64, bytes: usize, media_ms: f64) {
        if self.first_sample_ms.is_none() {
            self.first_sample_ms = Some(now);
        }
        self.hist.push_back((now, bytes as f64, media_ms));
        self.prune(now);
    }

    fn prune(&mut self, now: f64) {
        let ws = now - self.cfg.window_ms;
        while let Some(&(t, _, _)) = self.hist.front() {
            if t < ws {
                self.hist.pop_front();
            } else {
                break;
            }
        }
    }

    fn elapsed(&self, now: f64) -> f64 {
        match self.first_sample_ms {
            Some(f) => (now - f).min(self.cfg.window_ms),
            None => 0.0,
        }
    }

    pub fn throughput_kbps(&self, now: f64) -> f64 {
        let el = self.elapsed(now);
        if el <= 0.0 {
            return 0.0;
        }
        let ws = now - self.cfg.window_ms;
        let bytes: f64 = self.hist.iter().filter(|h| h.0 >= ws).map(|h| h.1).sum();
        bytes * 8.0 / el
    }

    pub fn arrival_ratio(&self, now: f64) -> Option<f64> {
        let el = self.elapsed(now);
        if el < self.cfg.min_window_ms {
            return None;
        }
        let ws = now - self.cfg.window_ms;
        let media: f64 = self.hist.iter().filter(|h| h.0 >= ws).map(|h| h.2).sum();
        Some(media / el)
    }

    /// Arrival ratio over just the last second: reacts faster, used to size the downgrade.
    pub fn recent_ratio(&self, now: f64) -> Option<f64> {
        let el = self.elapsed(now).min(1000.0);
        if el < 500.0 {
            return None;
        }
        let media: f64 = self.hist.iter().filter(|h| h.0 > now - 1000.0).map(|h| h.2).sum();
        Some(media / el)
    }

    pub fn set_buffer(&mut self, ms: f64) {
        self.buffer_ms = ms;
    }

    pub fn set_server_queue(&mut self, ms: f64) {
        self.server_queue_ms = ms;
    }

    /// The player's jitter-buffer target is adaptive (it can go well below 220 ms on a clean network), so the
    /// buffer thresholds follow it instead of being absolute: at 220 ms this gives the defaults (90 / 170 ms).
    pub fn set_target_buffer(&mut self, target_ms: f64) {
        if !(target_ms.is_finite() && target_ms > 0.0) {
            return;
        }
        let low = (target_ms * 90.0 / 220.0).max(30.0);
        self.cfg.low_buffer_ms = low;
        self.cfg.healthy_buffer_ms = (target_ms - 50.0).max(low + 20.0);
    }

    /// Record that a switch was requested (by ABR or manually).
    pub fn commit(&mut self, to: u8, now: f64, reason: &str) {
        if to > self.current {
            self.last_upgrade_ms = Some(now);
        }
        self.pending = Some(to);
        self.last_switch_ms = now;
        self.stable_since = None;
        self.last_reason = reason.to_string();
    }

    /// Tier to (re)connect at. A switch the gateway has not delivered yet is honoured: on a slow link the new tier's
    /// data waits behind the old tier's in network queues, so `current` still names the tier that was too heavy.
    /// After a latency reconnect (`relive`: media piled up in the network) auto mode also steps one tier down unless a
    /// downgrade is already pending, and backs upgrades off like after a failed upgrade.
    pub fn rejoin_tier(&mut self, now: f64, relive: bool) -> u8 {
        if !self.auto {
            return self.pending.unwrap_or(self.current);
        }
        let mut t = self.pending.map_or(self.current, |p| p.min(self.current));
        if relive {
            if t == self.current {
                t = t.saturating_sub(1);
            }
            self.upgrade_wait_ms = (self.upgrade_wait_ms * 2.0).min(self.cfg.upgrade_backoff_max_ms);
        }
        t = t.min(self.max_tier);
        if t == self.current && self.pending.map_or(false, |p| p > self.current) {
            self.pending = None; // an upgrade the old connection never delivered: we rejoin at `current`, do not wait for it
        }
        if t != self.current {
            self.commit(t, now, if relive { "down: rejoin after network backlog" } else { "rejoin at pending tier" });
        }
        t
    }

    /// The gateway delivered the new tier's init segment: switch is complete.
    pub fn on_tier_active(&mut self, tier: u8, now: f64) {
        if tier != self.current {
            self.last_switch_ms = now;
        }
        self.current = tier;
        if self.pending == Some(tier) {
            self.pending = None;
        }
        self.hist.clear();
        self.first_sample_ms = None;
        self.stable_since = None;
    }

    pub fn decide(&mut self, now: f64) -> Option<Decision> {
        self.prune(now);
        // how long the buffer has been low (tracked on every call, also while a switch is pending)
        if self.arrival_ratio(now).is_some() && self.buffer_ms < self.cfg.low_buffer_ms {
            self.low_since.get_or_insert(now);
        } else {
            self.low_since = None;
        }
        if self.pending.is_some() {
            if now - self.last_switch_ms < self.cfg.pending_timeout_ms {
                return None;
            }
            self.pending = None; // gateway never confirmed; allow a new decision
        }
        if !self.auto || now - self.last_switch_ms < self.cfg.min_switch_interval_ms {
            return None;
        }
        let ratio = self.arrival_ratio(now);
        let cur = self.current as usize;

        // ---- decoder capacity limit (e.g. WASM software decode too slow for 720p) ----
        if self.current > self.max_tier {
            let to = self.max_tier;
            let reason = format!("down: decode-limit (max tier {})", TIER_NAMES[to as usize]);
            self.commit(to, now, &reason);
            return Some(Decision { to, reason });
        }

        // ---- fast downgrade ----
        if cur > 0 {
            // a low buffer while data still arrives at full rate is network jitter (BrowserStack / mobile links: one
            // late fragment dips it to ~40 ms at ratio 0.97): a lower tier would not help, the larger jitter buffer does.
            // Downgrade at once only when throughput is short too, otherwise only if the buffer stays low.
            let throughput_ok = ratio.map_or(false, |r| r >= self.cfg.healthy_ratio)
                && self.recent_ratio(now).map_or(true, |r| r >= self.cfg.healthy_ratio);
            let low_buf = self.low_since.map_or(false, |s| !throughput_ok || now - s >= self.cfg.low_buffer_hold_ms);
            let deficit = ratio.map_or(false, |r| r < self.cfg.deficit_ratio);
            let backlog = self.server_queue_ms > self.cfg.queue_high_ms;
            if low_buf || deficit || backlog {
                let r = ratio.unwrap_or(1.0).min(self.recent_ratio(now).unwrap_or(1.0)).min(1.0);
                let capacity = r * TIER_KBPS[cur];
                let mut target = cur - 1;
                while target > 0 && TIER_KBPS[target] > capacity * self.cfg.capacity_safety {
                    target -= 1;
                }
                if let Some(up) = self.last_upgrade_ms {
                    if now - up < self.cfg.failed_upgrade_window_ms {
                        self.upgrade_wait_ms = (self.upgrade_wait_ms * 2.0).min(self.cfg.upgrade_backoff_max_ms);
                        self.last_upgrade_ms = None; // one failed upgrade doubles the wait once, not once per step down
                    }
                }
                let reason = format!(
                    "down: {}{}{}ratio={:.2} buf={:.0}ms queue={:.0}ms cap~{:.0}kbps",
                    if low_buf { "low-buffer " } else { "" },
                    if deficit { "throughput-deficit " } else { "" },
                    if backlog { "server-backlog " } else { "" },
                    ratio.unwrap_or(f64::NAN),
                    self.buffer_ms,
                    self.server_queue_ms,
                    capacity
                );
                let to = target as u8;
                self.commit(to, now, &reason);
                return Some(Decision { to, reason });
            }
        }

        // ---- debounced upgrade ----
        let healthy = ratio.map_or(false, |r| r >= self.cfg.healthy_ratio)
            && self.buffer_ms >= self.cfg.healthy_buffer_ms
            && self.server_queue_ms < self.cfg.queue_low_ms;
        if healthy {
            let since = *self.stable_since.get_or_insert(now);
            if cur < (self.max_tier.min(TOP_TIER) as usize) && now - since >= self.upgrade_wait_ms {
                let to = (cur + 1) as u8;
                let reason = format!("up: stable {:.1}s ratio={:.2} buf={:.0}ms", (now - since) / 1000.0, ratio.unwrap_or(0.0), self.buffer_ms);
                self.commit(to, now, &reason);
                return Some(Decision { to, reason });
            }
            // a long healthy period after the last upgrade resets the back-off
            if let Some(up) = self.last_upgrade_ms {
                if now - up > 4.0 * self.cfg.failed_upgrade_window_ms {
                    self.upgrade_wait_ms = self.cfg.upgrade_stable_ms;
                }
            }
        } else {
            self.stable_since = None;
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feed secs seconds of 100 ms chunks where the network delivers the given ratio of real time.
    fn feed(abr: &mut Abr, start: f64, secs: f64, ratio: f64, buffer: f64, out: &mut Vec<(f64, Decision)>) -> f64 {
        let mut t = start;
        let end = start + secs * 1000.0;
        let mut next_decide = t;
        while t < end {
            t += 100.0;
            abr.on_media(t, (TIER_KBPS[abr.current as usize] * 100.0 / 8.0 * ratio) as usize, 100.0 * ratio);
            abr.set_buffer(buffer);
            if t >= next_decide {
                if let Some(d) = abr.decide(t) {
                    // simulate gateway completing the switch 300 ms later
                    out.push((t, d.clone()));
                    t += 300.0;
                    abr.on_tier_active(d.to, t);
                }
                next_decide = t + 500.0;
            }
        }
        t
    }

    #[test]
    fn stays_put_when_healthy_at_top() {
        let mut abr = Abr::new(TOP_TIER, AbrConfig::default());
        let mut out = vec![];
        feed(&mut abr, 0.0, 30.0, 1.0, 500.0, &mut out);
        assert!(out.is_empty(), "{:?}", out);
    }

    #[test]
    fn fast_downgrade_on_throughput_deficit() {
        let mut abr = Abr::new(2, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 5.0, 1.0, 500.0, &mut out);
        assert!(out.is_empty());
        // network drops to 40% of high tier (~1050 kbps): should go straight to low within ~2.5 s
        feed(&mut abr, t, 3.0, 0.4, 300.0, &mut out);
        assert_eq!(out.len(), 1, "{:?}", out);
        assert!(out[0].0 - t <= 2500.0, "downgrade took {} ms", out[0].0 - t);
        assert_eq!(out[0].1.to, 0, "capacity ~1051 kbps * 0.85 < mid 1328 -> low");
        assert!(out[0].1.reason.contains("throughput-deficit"));
    }

    #[test]
    fn downgrade_on_server_backlog_and_low_buffer() {
        let mut abr = Abr::new(1, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 3.0, 1.0, 500.0, &mut out);
        abr.set_server_queue(2000.0);
        let d = abr.decide(t + 10.0).unwrap();
        assert_eq!(d.to, 0);
        assert!(d.reason.contains("server-backlog"));

        let mut abr = Abr::new(2, AbrConfig::default());
        let t = feed(&mut abr, 0.0, 3.0, 1.0, 500.0, &mut out);
        abr.set_buffer(20.0);
        assert!(abr.decide(t + 10.0).is_none(), "full throughput: a low buffer must last before it downgrades");
        let d = abr.decide(t + 10.0 + 1600.0).unwrap();
        assert!(d.to < 2 && d.reason.contains("low-buffer"));
    }

    #[test]
    fn rejoin_honours_pending_downgrade_and_relive_steps_down() {
        let mut abr = Abr::new(2, AbrConfig::default());
        abr.commit(0, 1000.0, "down"); // decided 360p, still receiving 720p
        assert_eq!(abr.rejoin_tier(2000.0, false), 0);
        let mut abr = Abr::new(2, AbrConfig::default());
        let w = abr.upgrade_wait_ms;
        assert_eq!(abr.rejoin_tier(2000.0, true), 1, "latency reconnect steps one tier down");
        assert_eq!(abr.upgrade_wait_ms, w * 2.0, "and backs upgrades off");
        let mut abr = Abr::new(0, AbrConfig::default());
        assert_eq!(abr.rejoin_tier(2000.0, true), 0, "never below the lowest tier");
        let mut abr = Abr::new(1, AbrConfig::default());
        abr.auto = false;
        abr.commit(3, 1000.0, "manual");
        assert_eq!(abr.rejoin_tier(2000.0, true), 3, "manual choice is kept");
    }

    #[test]
    fn debounced_upgrade_one_step_at_a_time() {
        let mut abr = Abr::new(0, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 7.0, 1.0, 500.0, &mut out);
        assert!(out.is_empty(), "no upgrade before the 9 s stability window: {:?}", out);
        feed(&mut abr, t, 30.0, 1.0, 500.0, &mut out);
        let tiers: Vec<u8> = out.iter().map(|o| o.1.to).collect();
        assert_eq!(tiers[..2], [1, 2]);
        assert!(out[0].0 >= 9000.0);
        assert!(out[1].0 - out[0].0 >= 9000.0, "second step also debounced");
    }

    #[test]
    fn failed_upgrade_backs_off() {
        let mut abr = Abr::new(0, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 12.0, 1.0, 500.0, &mut out);
        assert_eq!(out.last().unwrap().1.to, 1);
        // mid tier immediately starves -> downgrade within the failed-upgrade window -> wait doubles
        feed(&mut abr, t, 4.0, 0.5, 100.0, &mut out);
        assert_eq!(out.last().unwrap().1.to, 0);
        assert_eq!(abr.upgrade_wait_ms, 18000.0);
    }

    #[test]
    fn failed_upgrade_doubles_wait_once() {
        let mut abr = Abr::new(1, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 12.0, 1.0, 500.0, &mut out);
        assert_eq!(out.last().unwrap().1.to, 2);
        // the new tier starves: two steps down inside the failed-upgrade window must double the wait only once
        let t = feed(&mut abr, t, 3.5, 0.8, 60.0, &mut out);
        feed(&mut abr, t, 3.5, 0.8, 60.0, &mut out);
        assert!(out.iter().filter(|d| d.1.reason.starts_with("down")).count() >= 2, "two downgrades: {:?}", out);
        assert_eq!(abr.upgrade_wait_ms, 18000.0);
    }

    #[test]
    fn jitter_dip_at_full_throughput_does_not_downgrade_but_a_lasting_one_does() {
        let mut abr = Abr::new(2, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 4.0, 1.0, 200.0, &mut out);
        let t = feed(&mut abr, t, 1.0, 1.0, 40.0, &mut out); // one late fragment
        assert!(out.is_empty(), "short dip at full rate: {:?}", out);
        let t = feed(&mut abr, t, 1.0, 1.0, 200.0, &mut out);
        feed(&mut abr, t, 2.5, 1.0, 40.0, &mut out); // the buffer stays empty
        assert_eq!(out.len(), 1, "{:?}", out);
        assert!(out[0].1.reason.contains("low-buffer"));
    }

    #[test]
    fn low_buffer_with_short_throughput_downgrades_at_once() {
        let mut abr = Abr::new(2, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 4.0, 1.0, 200.0, &mut out);
        feed(&mut abr, t, 0.6, 0.6, 40.0, &mut out);
        assert_eq!(out.len(), 1, "{:?}", out);
    }

    #[test]
    fn manual_mode_never_switches() {
        let mut abr = Abr::new(2, AbrConfig::default());
        abr.auto = false;
        let mut out = vec![];
        feed(&mut abr, 0.0, 10.0, 0.3, 0.0, &mut out);
        assert!(out.is_empty());
    }

    #[test]
    fn healthy_220ms_target_buffer_never_downgrades_and_still_upgrades() {
        // dynamic jitter buffer floor is 220ms (+-66ms fragment jitter): must not look "low", must still allow upgrades
        let mut abr = Abr::new(0, AbrConfig::default());
        let mut out = vec![];
        let mut t = 0.0;
        for step in 0..60 {
            // buffer wobbles between 160 and 280 ms on a healthy link
            let buf = 160.0 + ((step * 37) % 121) as f64;
            t = feed(&mut abr, t, 1.0, 1.0, buf, &mut out);
        }
        assert!(out.iter().all(|o| !o.1.reason.starts_with("down")), "false downgrade: {:?}", out);
        assert!(out.iter().any(|o| o.1.reason.starts_with("up")), "never upgraded with a 220ms buffer: {:?}", out);
    }

    #[test]
    fn adaptive_120ms_target_buffer_never_downgrades_and_still_upgrades() {
        // clean network: adaptive target 120 ms, buffer wobbles 85..155 ms (one 33 ms fragment + jitter)
        let mut abr = Abr::new(0, AbrConfig::default());
        abr.set_target_buffer(120.0);
        let mut out = vec![];
        let mut t = 0.0;
        for step in 0..60 {
            let buf = 85.0 + ((step * 37) % 71) as f64;
            t = feed(&mut abr, t, 1.0, 1.0, buf, &mut out);
        }
        assert!(out.iter().all(|o| !o.1.reason.starts_with("down")), "false downgrade: {:?}", out);
        assert!(out.iter().any(|o| o.1.reason.starts_with("up")), "never upgraded with a 120ms buffer: {:?}", out);
        // but a buffer far below the target still counts as low
        abr.set_buffer(20.0);
        let d = abr.decide(t + 3000.0).unwrap();
        assert!(d.reason.contains("low-buffer"), "{:?}", d);
    }

    #[test]
    fn target_220_matches_defaults() {
        let mut abr = Abr::new(0, AbrConfig::default());
        abr.set_target_buffer(220.0);
        assert!((abr.cfg.low_buffer_ms - 90.0).abs() < 1e-9);
        assert!((abr.cfg.healthy_buffer_ms - 170.0).abs() < 1e-9);
    }

    #[test]
    fn decode_limit_caps_tier() {
        let mut abr = Abr::new(2, AbrConfig::default());
        let mut out = vec![];
        let t = feed(&mut abr, 0.0, 3.0, 1.0, 500.0, &mut out);
        abr.max_tier = 1;
        let d = abr.decide(t + 10.0).unwrap();
        assert_eq!(d.to, 1);
        assert!(d.reason.contains("decode-limit"));
        abr.on_tier_active(1, t + 300.0);
        // healthy network for a long time: must never upgrade past the cap
        feed(&mut abr, t + 300.0, 40.0, 1.0, 500.0, &mut out);
        assert!(out.iter().all(|o| o.1.to <= 1), "{:?}", out);
    }

    #[test]
    fn throughput_estimate() {
        let mut abr = Abr::new(1, AbrConfig::default());
        for i in 1..=30 {
            abr.on_media(i as f64 * 100.0, 12_500, 100.0); // 12.5 KB / 100 ms = 1000 kbps
        }
        assert!((abr.throughput_kbps(3000.0) - 1000.0).abs() < 40.0);
        assert!((abr.arrival_ratio(3000.0).unwrap() - 1.0).abs() < 0.05);
    }
}
