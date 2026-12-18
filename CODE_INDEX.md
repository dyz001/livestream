# CODE_INDEX.md — 代码索引（符号 / 数据流 / 延迟相关参数）

> 配合 [AGENTS.md](AGENTS.md) 使用：AGENTS 讲"怎么做"，本文件讲"代码在哪"。行号基于 2026-12 低延迟改造之后的版本，改动后以 grep 为准。

## 1. 一帧数据的完整路径（按时间顺序）

| # | 阶段 | 代码位置 | 关键点 |
|---|---|---|---|
| 1 | OBS → MediaMTX（SRT/RTMP） | `docker-compose.yml` mediamtx | SRT `latency` 参数由 OBS 推流 URL 决定 |
| 2 | MediaMTX → FFmpeg（RTSP/TCP） | `transcoder/entrypoint.sh` `start_ff()` | 直播输入 `-fflags +nobuffer -flags low_delay` |
| 3 | 解码 → `fps=30` → split×4 → scale/pad | `entrypoint.sh` `FC=` / `sc()` | 四档（360/540/720/1080p）共享一个滤镜图 |
| 4 | x264 ×3 + AAC → fMP4（33ms/片，1 帧） | `entrypoint.sh` `tier_out()` | `-g 60 -bf 0 -tune zerolatency -bufsize 0.5s -frag_duration 33000 -write_prft wallclock -flush_packets 1` |
| 5 | HTTP chunked POST → 网关 | `gateway/server.js:53` `handleIngest` | box 切分 `gateway/fmp4.js:4` `Fmp4Splitter`；`prft` → `fmp4.js:155` `parsePrft`（`server.js:67`） |
| 6 | 解析 moof、打包 24B 头、进 GOP 缓存、扇出 | `server.js:105` `onFragment` → `protocol.js:8` `encodePacket` | `server_ts` = 网关收到分片的时间；`ingestLagMs` = 网关收到 − prft；每个观众调用包在 try/catch 里（`server.js:124`） |
| 7 | 每观众队列 / 背压 / 切档 | `server.js:134` `Client`（`onTierPacket:166` `enqueue:198` `backlogMs:218` `flushForDowngrade:221` `trimQueue:233` `flush:258`） | 积压 = 应用队列 + socket（折算毫秒）；`MAX_QUEUE_MS`、`SOCKET_BUFFER_MS`、`DOWNGRADE_FLUSH_MS` |
| 8 | WS 帧写出 | `gateway/ws.js:27` `sendFrame` | `cork/uncork` 一次写出帧头 + 负载 |
| 9 | Worker 收包 → 抖动统计 → Rust 解析 | `web/worker.js:154` `onPacket` → `:39` `onMediaArrival` → `wasm-player/src/lib.rs:54` `push_packet` | fMP4 解封装 `mp4.rs:360` `parse_fragment` |
| 10 | 样本转主线程 | `worker.js:171` `post({type:'samples'})` → `player.js:119` | 视频 `pushSample` 后**立即** `video.pump()`（`player.js:126`），音频 `audio.decode` |
| 11 | 视频解码 | `web/webgl-renderer.js:143` `pump`（WebCodecs） / `:166` `pumpSoft`（WASM） | 样本到达时与每次 rAF（`player.js:212`）都会调用 |
| 12 | 音频解码 → PCM → AudioWorklet | `web/audio-player.js:139` `decode` → `:170` `onPcm` → `web/audio-worklet.js:7` `PcmCore` | 音频时钟是主时钟 |
| 13 | 时钟 / 抖动缓冲 / 追帧 | `player.js:56` `clock`、`:165` `bumpTarget`、`:170` `relaxTarget`、`:178` `updateFloor`、`:186` `controlLatency` | 入场 220ms → 自适应下限 120–400ms，EMA + 按比例变速 |
| 14 | 选帧 + 上屏 | `player.js:209` `frame()` → `webgl-renderer.js:291` `draw` / `:315` `drawSoft` / `:380` `present` | 选"已到期的最新帧"；数据缺口直接从直播点恢复 |
| 15 | 时钟同步 | `worker.js:17` `sendPing` / `:18` `onPong` / `:28` `startPings` → `player.js:129` | 取最小 RTT 样本的偏移；延迟公式 `player.js:256` |
| 16 | ABR 决策（每 500ms） | `worker.js:180` `tick` → `wasm-player/src/abr.rs:203` `decide` | 到达率 + 缓冲（阈值随目标缓冲 `abr.rs:169`）+ 网关积压 |
| 17 | QoE / 网络统计上报 | `worker.js:180` `tick`（`qoe` 每 500ms，`net` 抖动 `:194`，WS 上报每 5s） → `server.js:342` `recordQoe` | `/api/metrics`、`/monitor.html` |

Cocos 版第 10–15 步在 `cocos-demo/assets/scripts/LiveStreamBridge.ts`（`onWorker:152` `updateFloor:205` `controlLatency:213` `update:240` `report:283`），上传纹理在 `LiveStreamView.ts`（`update:109` `presentVideoFrame:164`）。**`player.js` 与 `LiveStreamBridge.ts` 的时钟/缓冲逻辑是两份，需同步修改。**

## 2. 文件 → 符号索引

### gateway/
- `server.js`：常量 `MAX_QUEUE_MS:16` `SOCKET_BUFFER_MS:20` `DOWNGRADE_FLUSH_MS:24` `DEFAULT_TIER:25` `TIERS:31` `MAX_GOP_FRAGMENTS:51`；`rollingRate:43` `handleIngest:53` `setInit:91` `onFragment:105`；`class Client:134`（`startFromGop:158` 新观众秒开、`onTierPacket:166` 关键帧对齐切档、`enqueue:198` `notify:207` 队列内控制消息、`socketHighWater:213` `socketMs:216` `backlogMs:218` `flushForDowngrade:221` `trimQueue:233` `writeItem:249` `flush:258` `tick:264` 限速、`control:277` `onFrame:281` 客户端 JSON 指令 switch/throttle/qoe/event/ping、`stats:320` `close:329`）；`recordQoe:342` `recordEvent:348` `publicTier:355` `metrics:359`；定时器 `:380`（1s 统计 + 每观众 `stats`）`:391`（20ms 限速 tick）；`handler:421` HTTP 路由；`onUpgrade:455`。
- `fmp4.js`：`Fmp4Splitter:4` `children:33` `parseInit:51` `parseMoof:98`（IDR 判定、pts/时长）`parsePrft:155`。
- `protocol.js`：`encodePacket:8` `decodeHeader:17`（与 `wasm-player/src/protocol.rs` 必须一致）。
- `ws.js`：`acceptUpgrade:6` `frameHeader:18` `sendFrame:27` `createParser:38`。
- `tools/ws-test.mjs`：容器内 WS 切档测试。

### web/
- `player.js`：调参常量 `:11-19`（`MIN/MAX_TARGET_MS`、`FLOOR_*`、`CATCHUP_*`/`REBUILD_*`、`catchupRate`/`rebuildRate`）；`st:31`；`clock:56`；`worker.onmessage:103`；`onControl:143`；`bumpTarget:165` `relaxTarget:170` `updateFloor:178` `controlLatency:186` `frame:209`（rAF 主循环）；500ms 上报 `:262`；`decodeLimit:294`；`updateOverlay:312`。
- `worker.js`：时钟同步 `syncSamples:15` `sendPing:17` `onPong:18` `startPings:28`；抖动 `JITTER_*:36` `resetJitter:38` `onMediaArrival:39` `jitterStats:48`；`onmessage:65` `connect:127`（重连退避 500ms→5s）`onPacket:154` `onControl:174` `tick:180`。
- `webgl-renderer.js`：`createSoftWorker:19`；`class VideoPipeline:26`（`pushSample:64` `cutTo:71` `trimEncoded:80` `skipToDueKey:88` `configureNow:108` `applyConfig:131` `pump:143` `pumpSoft:166` `onSoft:189` `onFrame:208` `fail:217`）；`class WebGLRenderer:237`（`init:246` `draw:291` `drawSoft:315` `drawPlanes` `present:380`）。
- `audio-player.js`：`class AudioPlayer:7`（`setup:24` `scriptNode:42` `isMaster:66` `currentPts:71` `configure:93` `decode:139` `onData:151` `onPcm:170` `unmute:180` `setSpeed:200` `seek:202` `flush:204`）。
- `audio-worklet.js`：`class PcmCore:7`（`onmsg:14` `process:29` 变速线性插值，速度限制 0.9–1.1）、`PcmPlayer` 注册。
- `soft-decoder-worker.js`：WASM 软解 Worker（video I420 / audio PCM）。
- `monitor.html`：实时看板（轮询 `/api/metrics`）。

### wasm-player/src/
- `lib.rs`：`Player`（`push_packet:54` `set_target_buffer:177` `abr_decide:181` `set_max_tier:227` `qoe_*` `qoe_snapshot:240`）、`core_version:256`、`SoftVideoDecoder:262` `SoftAudioDecoder:298`。
- `protocol.rs`：`parse_packet:47` `encode_packet:69`。
- `mp4.rs`：`read_box:88` `children:115` `parse_init:201` `parse_trak:229` `parse_esds:327` `parse_fragment:360` `parse_traf:385` `split_stream:489`。
- `abr.rs`：`TIER_KBPS:15` `AbrConfig::default:37`（阈值）`on_media:103` `arrival_ratio:139` `recent_ratio:150` `set_target_buffer:169` `commit:179` `on_tier_active:190` `decide:203`。
- `qoe.rs`：`Qoe`（`on_packet:117` `on_render_report:125` `set_stalled:164` `on_switch:180` `snapshot_json:247`）。
- `softdec.rs`：`SoftH264:29`（rust_h264）`SoftAac:75`（symphonia）。

### cocos-demo/assets/
- `scripts/LiveStreamBridge.ts`：与 `player.js` 同一套时钟/缓冲逻辑（常量 `:37-43`、`onWorker:152`、`updateFloor:205`、`controlLatency:213`、`update:240`、`report:283`）。
- `scripts/LiveStreamView.ts`：`makeTex:129` `showTexture:138` `presentVideoFrame:164`（texSubImage2D + GL 状态保存/恢复）。
- `scripts/LiveStreamDemo.ts`：演示 UI / HUD。`effects/live-stream-yuv.effect`：RGBA / I420 两用。

### tools/ 与 scripts/
- `tools/latency-probe.mjs`：多次入场的延迟/缓冲/音画偏移统计，每次入场结束时打印 target/floor/jitter/frag/rtt。
- `tools/browser-test.mjs` `cocos-test.mjs` `record-demo.mjs`：无头 Chrome 端到端测试与录屏（Chrome 路径含 Windows / Linux / macOS）。
- `scripts/build-wasm.ps1` `build-cocos.ps1` `verify.ps1` `gen-certs.sh`。

## 3. 延迟相关参数一览

| 参数 | 位置 | 当前值 |
|---|---|---|
| fMP4 分片时长 | `entrypoint.sh` `-frag_duration` | 33000µs（1 帧） |
| GOP / 关键帧 | `entrypoint.sh` `-g 60 -force_key_frames` | 2s（各档必须一致） |
| VBV | `entrypoint.sh` `-bufsize` | 0.5s 码率（300k / 600k / 1250k） |
| 封装时间戳 | `entrypoint.sh` `-write_prft` | wallclock |
| x264 preset / tune | `X264_PRESET` / `-tune` | veryfast / zerolatency |
| 网关积压上限（队列 + socket） | `MAX_QUEUE_MS` | 1500ms |
| 网关 socket 缓冲 | `SOCKET_BUFFER_MS`（≥16KB） | 150ms 当前档码率 |
| 积压时降档清队列阈值 | `DOWNGRADE_FLUSH_MS` | 500ms |
| 内核未发送数据上限 | compose `sysctls` `net.ipv4.tcp_notsent_lowat` | 16384 |
| 新观众默认档 | `DEFAULT_TIER` / URL `tier` | 0（360p） |
| 目标抖动缓冲 | `player.js` / `LiveStreamBridge.ts` `MIN/MAX_TARGET_MS`、`FLOOR_*` | 入场 220；下限 120–400（实测抖动自适应）；最多 500ms |
| 追帧 / 重建 | `CATCHUP_*` `REBUILD_*`、`controlLatency` | EMA(300ms) > 目标+50 → 1.02–1.07×；< 目标−90 → 0.98–0.94×；回到 ±10 停 |
| 硬跳阈值 | `MAX_LATENCY_MS` | 950ms；卡顿后缺口 > 目标+300ms 直接从直播点恢复 |
| ABR 阈值 | `abr.rs` `set_target_buffer` | low = max(30, 目标×90/220)，healthy = max(low+20, 目标−50)；queue 1000/300ms；升档 9s |
| WS 重连退避 | `worker.js` `reconnectDelay` | 500ms → 5s |
| 时钟同步 ping | `worker.js` `startPings` | 前 6 次每 500ms，之后每 1s |
