# live-stream: OBS → fMP4 → WebSocket → Rust WASM → WebGL + AudioWorklet

A low-latency web live-streaming pipeline, from the encoder to the screen. A player joins in about 0.5 s and plays about 0.2–0.3 s behind the gateway. The pipeline switches quality smoothly on weak networks and can be monitored end to end.

> ## 📚 Documentation
>
> | Document | Audience | Contents |
> |---|---|---|
> | [AGENTS.md](AGENTS.md) | AI agents / developers taking over | Architecture at a glance, directory map, command cheat sheet, hard rules and pitfalls, Cocos integration checklist |
> | [OPERATIONS.md](OPERATIONS.md) | Operations / integration | Prerequisites, start-up and health checks, OBS / ffmpeg publishing, HTTPS for phones, rebuilding, weak-network and latency testing, troubleshooting |
> | [COCOS.md](COCOS.md) | Cocos developers | Embedding the stream in Cocos Creator 3.8.8 with a **single WebGL context** |
> | [LAG_FIXES.md](LAG_FIXES.md) | Operations | Log of lag events found by the lag monitor, with their causes and fixes |
>
> These documents are written in Chinese.
>
> Deployment material (`docker-compose.yml`, Dockerfiles, `.env`, `deploy/`, `certs/`, `tools/`, `cocos-demo/`) is kept out of this repository. The code here is the media pipeline itself.

## Problems it solves

1. **No picture in iOS Low Power Mode.**
   - The player does not use `<video>`. Frames are decoded with WebCodecs, or with WASM when WebCodecs is unavailable, and drawn on a **WebGL `<canvas>`**.
   - Playback starts **muted** without a user gesture. Sound starts only when the user taps (`AudioContext.resume()`).
   - Rendering is scheduled by PTS with frame dropping. When Low Power Mode caps `requestAnimationFrame` at 30 fps, playback neither slows down nor builds up latency.
2. **Smooth quality switching on weak networks.**
   - There are 4 **GOP-aligned** fMP4 tiers. All tiers share the frame rate, the 2 s GOP, the exact keyframe times and the audio parameters.
   - The gateway switches tiers at the **next IDR boundary**, sending the new tier's init segment immediately followed by its keyframe.
   - On a resolution change, WebGL keeps showing the last frame, so the screen never goes black. The audio decoder and queue are not reset, so sound is uninterrupted.
   - The Rust ABR downgrades quickly. Upgrades wait 9 s for stability and back off exponentially after a failed attempt.
3. **Observable playback.**
   - A Rust QoE engine tracks time to first frame, FPS, decode P95, stalls (count, duration, ratio), A/V drift, dropped frames, switch history, throughput, arrival rate and latency. It reports over the WebSocket every 5 s.
   - The gateway tracks ingest, per-tier bitrate and fragment rate, the GOP cache, and each viewer's send queue and TCP backpressure.
   - `/monitor.html` is a live dashboard; `/api/metrics` returns the same data as JSON.

## Architecture

```
 OBS / ffmpeg ──SRT/RTMP──▶ mediamtx ──RTSP──▶ transcoder (FFmpeg 8, 4 GOP-aligned tiers, x264 + AAC)
 (or the built-in test source: testsrc2 + a beep every second)   │ 4 × HTTP chunked POST (fMP4 byte stream)
                                                                  ▼
                     gateway (Node.js, zero dependencies)
                       · fMP4 box parsing: ftyp+moov = init, moof+mdat = fragment (IDR detection)
                       · per-tier init + latest-GOP ring cache (instant start for new viewers)
                       · /ws binary protocol, keyframe-aligned switching, weak-network simulation
                       · /api/telemetry, /api/metrics, /monitor.html, static files
                                                                  │ binary WebSocket
                                                                  ▼
 Browser Web Worker: Rust WASM (protocol, fMP4 demux, ABR, QoE)
        │ encoded samples (Transferable)
        ▼
 Main thread: WebCodecs VideoDecoder | WASM H.264 ─▶ WebGL (zero-copy VideoFrame texture / YUV shader)
              WebCodecs AudioDecoder | WASM AAC   ─▶ AudioWorklet PCM queue (audio is the master clock)
```

### WebSocket binary protocol (24-byte big-endian header)

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | `msg_type`: 0 = init, 1 = media (moof+mdat), 2 = control (JSON) |
| 1 | u8 | `tier_id`: 0 = low 360p, 1 = mid 540p, 2 = high 720p, 3 = ultra 1080p |
| 2 | u8 | `flags`: bit 0 = keyframe |
| 3 | u8 | `version` = 1 |
| 4 | u32 | `seq` (increments per tier; a gap means the server dropped a backlog) |
| 8 | f64 | `pts_ms` (PTS of the fragment's first frame) |
| 16 | f64 | `server_ts_ms` (when the gateway received the fragment) |
| 24 | … | payload |

Client → gateway (text JSON): `{"type":"switch","tier":0..3}`, `{"type":"throttle","kbps":800}`, `{"type":"qoe",...}`, `{"type":"event",...}`.

### Bitrate ladder

Settings shared by every tier:
- 30 fps; GOP of 60 frames (2 s), with `-sc_threshold 0` and a forced keyframe every 2 s.
- No B-frames; H.264 Main, yuv420p.
- Audio: AAC-LC, 48 kHz, stereo, 128 kbps.
- One fMP4 fragment every 33 ms (one frame per fragment). The VBV buffer is half a second of bitrate.

| Tier | Resolution | Video bitrate (max) |
|---|---|---|
| ultra | 1920×1080 | 4500k (5200k) |
| high | 1280×720 | 2500k (2900k) |
| mid | 960×540 | 1200k (1400k) |
| low | 640×360 | 600k (700k) |

FFmpeg 8 encodes the 4 tiers in parallel. FFmpeg 6 encodes them one after another and cannot keep up in real time. The x264 preset is set with `X264_PRESET`: the default is `veryfast`, and a 4-vCPU server should use `superfast`.

## Building

Prerequisites: Rust stable, the `wasm32-unknown-unknown` target, and `wasm-pack`.

```sh
cd wasm-player
cargo test                                                   # includes real AAC / H.264 decode tests against FFmpeg reference frames
wasm-pack build --target web --release --out-dir ../web/pkg  # the player core, loaded by web/worker.js
```

The services:
- `transcoder/entrypoint.sh` is the FFmpeg tier encoder. It switches automatically between the test source and the live source.
- `gateway/server.js` is the gateway. Run it with `node gateway/server.js` and set `WEB_ROOT` to point at `web/`.
- [mediamtx](https://github.com/bluenviron/mediamtx) receives the published stream on path `live/stream`.

See [OPERATIONS.md](OPERATIONS.md) for environment variables and ports.

| Path | Description |
|---|---|
| `/` | Clean player: status, quality, local clock, latency |
| `/live.html` | Debug player: QoE overlay, event log, decoder / weak-network controls |
| `/monitor.html` | Live dashboard |
| `/api/metrics` | Server and client QoE metrics as JSON |

When nothing is being published, the transcoder falls back to a built-in test pattern with a beep every second, which is handy for checking A/V sync. It switches to the live source within 5 s of publishing starting, and back to the test pattern when publishing stops.

## Publishing (OBS or ffmpeg)

**SRT (recommended; more resilient on weak networks):**
- Server: `srt://<host>:8890?streamid=publish:live/stream&latency=120000`
- `latency` is in **microseconds**. Use about 3–4× the RTT:
  - LAN: 60–80 ms (`latency=60000`–`80000`).
  - Public internet: 120–200 ms (`latency=120000`–`200000`).
  - Setting it too low leaves no time for retransmission, which shows up as corruption or dropped frames.

**RTMP (compatibility):** server `rtmp://<host>:1935/live`, stream key `stream`.

**Encoder settings:**
- Video: CBR at 4000–6000 kbps, keyframe interval 2 s, no B-frames.
- x264: preset veryfast, tune zerolatency.
- Output: 1280×720 or 1920×1080 at 30 fps.
- Audio: AAC, 48 kHz, stereo.

The server re-encodes everything, so the publisher's keyframe interval does not affect tier alignment. Setting it to 2 s only shortens ingest latency and time to first frame.

**Playing files from the server's disk (no publisher):** set `FILE_CHANNEL=<channel>` for the transcoder. It then plays every `./media-server/*.mp4` in name order, in a loop, as that channel, reading the files directly (no ffmpeg push, no mediamtx). The files are joined with the concat demuxer, so they must share one format: make them with `tools/prepare-server-media.sh` (1920×1080, 30 fps, H.264 without B-frames + AAC 48 kHz stereo; 4 Mbps for HD sources, 2 Mbps for SD, about 1.8 GB per hour). The folder is re-read at the end of each pass, so new files join then.

## Decoders: WebCodecs first, pure-Rust WASM as fallback

Choose the decoder in the debug page's selector or with `?decoder=wasm`.

| Mode | Behaviour |
|---|---|
| **Auto** (default) | Video and audio each choose **independently**. WebCodecs (usually hardware) is used when it exists and `isConfigSupported` passes. Otherwise the track falls back to WASM: when WebCodecs is missing (older browsers, plain-HTTP LAN pages), the config is unsupported, or it fails twice within 10 s. |
| **WASM (forced)** | Both video and audio use the pure-Rust WASM decoders. |

- **Video:** `rust_h264` (pure Rust; Baseline, Main and High; CAVLC and CABAC; pixel-identical to FFmpeg in the tests).
  - It runs in its own Worker and outputs I420.
  - WebGL draws it with three single-channel textures and a BT.709 YUV→RGB shader.
- **Audio:** `symphonia-codec-aac` (pure-Rust AAC-LC) → Float32 PCM → the same AudioWorklet.
  - Without AudioWorklet (insecure context), the same PCM core runs in a ScriptProcessorNode.
- **No black frames on a switch:** the soft decoder emits the old tier's frames first. It then rebuilds from the new tier's avcC at the new tier's IDR. The last frame stays on screen until the new tier's first frame is drawn.
- **Soft-decode protection:** if decoding falls behind, the player jumps to the newest due keyframe.
  - If decoding averages more than 28 ms per frame for 2 s, the ABR caps the tier (`decode-limit`).
  - With enough headroom, the cap is lifted one tier after 30 s.
  - WASM decoding starts capped at 720p.
- Measured, single-threaded WASM on desktop Chrome: 720p about 7.5 ms/frame, 540p about 4 ms/frame.

## Low-latency tuning (without giving up stability)

| Area | Change | Effect |
|---|---|---|
| fMP4 fragments | `-frag_duration 33000`: one frame per fragment, about 30 fragments/s | Each fragment waits about 33 ms less, and the jitter-buffer floor drops with it. The GOP stays at 2 s. |
| VBV | `-bufsize` is half a second of bitrate | Smaller IDR bursts every 2 s, so less periodic queueing near the bandwidth limit |
| Mux timestamps | `-write_prft wallclock` writes a `prft` box before every `moof`. The gateway uses it to measure mux→gateway time (`ingestLagMs`, about 0.3 ms). | Every stage of the pipeline is measurable |
| Live input | `-fflags +nobuffer+genpts -flags low_delay`, small probe sizes | No input-side buffering |
| TCP_NODELAY | Set on every viewer and ingest socket; each WS header and payload is written once with `cork`/`uncork` | Small fragments leave immediately and are not delayed by Nagle / delayed ACK |
| Visible, droppable backlog | The socket holds only about 150 ms (`SOCKET_BUFFER_MS`); the rest waits in an application queue. Beyond `MAX_QUEUE_MS=1500`, the gateway drops to the latest IDR. `tcp_notsent_lowat=16384`. | A large socket buffer used to hide seconds of backlog that could not be dropped. Now a severe overload briefly freezes the picture instead of letting latency grow to seconds. |
| Flush on downgrade | With more than `DOWNGRADE_FLUSH_MS=500` of backlog, a downgrade drops the old tier's queue and waits for the target tier's IDR | A downgrade no longer has to send the stale backlog first |
| New viewers start at 360p | Default tier 0; ABR upgrades step by step | Smallest cached-GOP burst on join (about 180 KB at 360p vs about 600 KB at 720p) |
| Decode without waiting for rAF | `video.pump()` runs as soon as samples arrive | Saves up to one frame interval |
| Clock sync | NTP-style offset estimate over WS ping/pong, using the minimum-RTT sample. Latency is measured on the gateway clock, from gateway receive to on-screen. | Latency numbers are trustworthy on devices whose clock differs from the gateway's |
| Smart join | After receiving the cached GOP, the play clock jumps to `latest frame − target buffer`. Stale frames are decoded quickly and skipped. | Joining mid-GOP no longer leaves the viewer up to 1.6 s behind for good |
| Adaptive jitter buffer | Joins at 220 ms. Stalls, audio underruns and ABR downgrades add 120 ms, up to 500 ms. After 8 s of stability it decays towards an adaptive floor: fragment duration + measured arrival jitter + decode P95 + 40 ms, kept within 120–400 ms. | About 120 ms on a healthy network, rising automatically when the network gets worse |
| Gentle catch-up | Uses a smoothed buffer level. Above target + 50 ms, plays at 1.02–1.07×; below target − 90 ms, at 0.98–0.94×. Audio changes speed smoothly inside the AudioWorklet. Hard jumps happen only above 950 ms. | Latency converges to the target instead of parking just under a threshold |
| ABR thresholds | Follow the target buffer | ABR still upgrades, and does not falsely downgrade, when the target drops to 120 ms |

Measured with headless Chrome (`tools/latency-probe.mjs`):
- Steady-state player latency is about 0.2–0.25 s.
- Time to first frame is about 0.5 s, with 0 stalls.
- End to end, read from a clock burned into the published video: about 0.3–0.8 s, from the publisher's encoder to the screen.

On a gateway-throttled 1 Mbps link:
- The player drops to 360p within 5–7 s.
- Latency peaks at about 2 s, then settles at about 0.6 s.
- After the throttle is lifted, it returns to about 0.25 s within 12–15 s.

## Mobile, HTTPS and backgrounding

- **HTTPS is required.** WebCodecs and AudioWorklet only exist in secure contexts (HTTPS or localhost), so serve the player over HTTPS for phones.
  - On a LAN this can use a local CA, signed with `scripts/gen-certs.sh <LAN-IP>`. Phones must trust that CA; see OPERATIONS.md.
  - Over plain HTTP the player still works, but uses WASM decoding and ScriptProcessor audio, at a higher CPU cost.
- **Background handling:**
  - When the page goes to the background (`visibilitychange` hidden or `pagehide`), the player closes the WebSocket and stops audio.
  - When it returns, it reconnects at the live edge and builds a fresh AudioContext. It then shows the **tap for sound** button, because iOS interrupts audio in the background and needs a new tap.

## Testing the three problems

- **Low Power Mode:** turn on Low Power Mode on the phone and open the player.
  - Video plays muted right away; tap to turn on sound.
  - The QoE overlay on `/live.html` shows about 30 FPS. Dropped frames may climb, but buffer and latency stay stable and A/V drift stays near 0.
- **Weak network:** on `/live.html`, keep quality on Auto and set the weak-network simulation to 1 Mbps.
  - The gateway queue grows, and the ABR downgrades within about 2–3 s (reason shown in the log: `throughput-deficit`, `server-backlog` or `low-buffer`).
  - The switch lands on a keyframe: no black frame and no audio gap.
  - Turn the simulation off, and the ABR upgrades one tier at a time after 9 s of stability.
- **Monitoring:** open `/monitor.html` or `curl <host>/api/metrics`.

## Cocos Creator 3.8.8 (single WebGL context)

The same decode pipeline can draw into a Cocos `Texture2D` inside a game:
- It reuses Cocos's WebGL context, with no extra canvas or context.
- WebCodecs `VideoFrame`s are uploaded with `texSubImage2D`.
- WASM I420 output uses three textures and a YUV effect.

See [COCOS.md](COCOS.md). The Cocos demo project is not part of this repository.

## Repository layout

```
live-stream/
├─ README.md  AGENTS.md  OPERATIONS.md  COCOS.md  CODE_INDEX.md  LAG_FIXES.md
├─ transcoder/   entrypoint.sh — FFmpeg: 4 GOP-aligned fMP4 tiers → gateway; automatic test / live source
├─ gateway/      server.js (HTTP / WS / metrics), fmp4.js, protocol.js, ws.js (zero-dependency WebSocket), tools/ws-test.mjs
├─ wasm-player/  Rust crate: protocol.rs, mp4.rs, abr.rs, qoe.rs, softdec.rs (rust_h264 + symphonia AAC), lib.rs (wasm-bindgen); tests/ with FFmpeg reference frames
├─ web/          index.html (clean page), live.html (debug page), player.js, worker.js, soft-decoder-worker.js,
│                webgl-renderer.js, audio-player.js, audio-worklet.js, monitor.html, style.css; pkg/ = wasm-pack output (not committed)
└─ scripts/      build-wasm.ps1, build-cocos.ps1, verify.ps1, gen-certs.sh
```

## Known limitations

- **WASM decoding is single-threaded CPU decoding.**
  - On desktop, 720p30 takes about 7.5 ms per frame.
  - On low-end phones, 720p may exceed 28 ms per frame. The `decode-limit` then caps the tier at 540p or 360p, and power use is clearly higher than with hardware decoding. That is why Auto prefers WebCodecs.
- **Soft decoding adds a CPU→GPU texture upload** per frame (about 1.4 MB per frame at 720p).
- **iOS** needs a trusted certificate for reliable HTTPS. Before iOS 16.4 there is no WebCodecs, so it uses WASM decoding.
- **Player-side latency is about 0.2 s**, on top of the publisher, SRT and x264 encoding delay. The GOP stays at 2 s, because 1 s would cost encoding efficiency.
- **The gateway cannot see queueing inside the network** (router bufferbloat). With `tc netem` at 1 Mbit, latency peaked at 2–4 s while the gateway backlog was 0, and only an ABR downgrade drains it.
  - BBR (`net.ipv4.tcp_congestion_control=bbr`) is recommended on Linux production hosts.
  - The overlay's "network queueing" (RTT − minimum RTT) shows this delay, but it is not fed into the ABR.
- **Under severe backlog** (for example 720p on 1 Mbps), the gateway drops to the latest keyframe. The picture freezes briefly once, rather than latency growing to seconds.
