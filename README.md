# live-stream：OBS → fMP4 → WebSocket → Rust WASM → WebGL + AudioWorklet 全链路直播方案

> ## 📚 文档导航
>
> | 文档 | 面向 | 内容 |
> |---|---|---|
> | [AGENTS.md](AGENTS.md) | **AI Agent / 接手开发者** | 架构一图流、目录地图、常用命令速查、硬规则与避坑、Cocos 接入清单、扩展方向 |
> | [OPERATIONS.md](OPERATIONS.md) | 运维 / 联调 / Agent | 环境前置、一键启动与健康检查、OBS 推流、iOS/局域网 HTTPS 证书、二次构建、弱网/延迟/录屏、排障表 |
> | [COCOS.md](COCOS.md) | Cocos 开发者 | Cocos Creator 3.8.8 **单 WebGL 上下文**接入详解（WebCodecs → texSubImage2D、I420 → YUV effect、GL 状态规则） |
>
> 快速开始：`docker compose up -d --build` → 打开 http://localhost:8088/ （网页播放器）与 http://localhost:8088/cocos/ （Cocos 演示）。本机 8080 已被其他容器占用，所以本服务使用 **8088 / 8443**。

针对三个核心问题：

1. **省电模式下看不到画面**：不使用 `<video>`，画面由 WebCodecs 解码后用 **WebGL `<canvas>`** 绘制；默认**静音自动播放**（无需用户手势即可出画），点击“开启声音”后才 AudioContext.resume()；渲染按 **PTS 调度 + 丢帧**，省电模式 rAF 被限到 30fps 也不会慢放、延迟不会越积越大。
2. **弱网下清晰度丝滑切换**：3 档 **GOP 对齐**的 fMP4（同帧率、同 2s GOP、关键帧时间完全一致、音频参数完全一致）；网关在**下一个 IDR 边界**切档（新档 init + 新档关键帧背靠背发送）；播放器换分辨率时 **WebGL 保留上一帧不黑屏**，音频解码器/队列不重置 → **声音不断**；Rust ABR **快速降档 + 9 秒防抖升档 + 失败升档指数退避**。
3. **播放过程可监控**：Rust QoE 引擎（TTFF、FPS、解码 P95、卡顿次数/时长/占比、音画偏移、丢帧、切档历史、吞吐、到达率、延迟），每 5s 经 WS 上报；网关采集入流/各档码率/分片率/GOP 缓存、每个观众的发送队列与 TCP 背压；/monitor.html 实时看板。

## 架构

```
 OBS ──SRT/RTMP──▶ mediamtx ──RTSP──▶ transcoder (FFmpeg, 4 档 GOP 对齐 x264 + AAC)
 (或内置测试源 testsrc2 + 每秒 beep)            │  3 × HTTP chunked POST（fMP4 字节流）
                                                ▼
                     gateway (Node.js, 零依赖)
                       · fMP4 box 解析：ftyp+moov=init，moof+mdat=分片（识别 IDR）
                       · 每档 init + 最新 GOP 环形缓存（新观众秒开）
                       · /ws 二进制协议 + 关键帧对齐切档 + 弱网模拟（限速/积压丢弃到 IDR）
                       · /api/telemetry /api/metrics /monitor.html 静态资源
                                                │ WebSocket 二进制
                                                ▼
 浏览器 Web Worker：Rust WASM（协议解析、fMP4 解封装、ABR、QoE）
        │ 编码样本（Transferable）
        ▼
 主线程：WebCodecs VideoDecoder ─▶ WebGL（零拷贝 VideoFrame 纹理 / YUV 着色器兜底）
         WebCodecs AudioDecoder ─▶ AudioWorklet PCM 队列（音频时钟 = 主时钟）
```

### WebSocket 二进制协议（24 字节大端头）

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | u8 | msg_type：0=init，1=media（moof+mdat），2=control（JSON） |
| 1 | u8 | tier_id：0=low 360p，1=mid 540p，2=high 720p，3=ultra 1080p |
| 2 | u8 | flags：bit0=关键帧 |
| 3 | u8 | version = 1 |
| 4 | u32 | seq（每档递增，出现缺口=服务端因积压丢弃） |
| 8 | f64 | pts_ms（分片首帧 PTS） |
| 16 | f64 | server_ts_ms（网关收到分片的时间） |
| 24 | … | payload |

客户端 → 网关（文本 JSON）：{"type":"switch","tier":0|1|2}、{"type":"throttle","kbps":800}、{"type":"qoe",...}、{"type":"event",...}。

### 码率阶梯（所有档位：30fps、GOP=60 帧=2s、-sc_threshold 0、强制 2s 关键帧、无 B 帧、H.264 Main、yuv420p、AAC-LC 48kHz 立体声 128k、fMP4 每 33ms（1 帧）一个分片，VBV = 0.5s 码率）

| 档位 | 分辨率 | 视频码率 |
|---|---|---|
| high | 1280×720 | 2500k |
| mid | 960×540 | 1200k |
| low | 640×360 | 600k |

## 一键启动

前置：Docker Desktop 已启动；Rust stable + wasm32-unknown-unknown + wasm-pack。

```powershell
cd D:\path\to\live-stream
# 1) 编译 Rust WASM 播放器核心（输出到 web/pkg）
cd wasm-player; wasm-pack build --target web --release --out-dir ../web/pkg; cargo test; cd ..
# 2) 启动全部服务
docker compose up -d --build
docker compose ps
```

或直接运行 scripts\build-wasm.ps1 / scripts\verify.ps1。

| 地址 | 说明 |
|---|---|
| http://localhost:8088/ | 播放器（本机 8080 已被其他容器 version_monitor_web 占用，所以用 8088；在 .env 中改 WEB_PORT） |
| http://localhost:8088/monitor.html | 实时监控看板 |
| http://localhost:8088/api/metrics | 服务端 + 客户端 QoE 指标 JSON |

没有 OBS 推流时，transcoder 自动使用内置测试源（彩色测试图 + 每秒一声 beep，可用来检查音画同步）；OBS 开始推流后 ≤5 秒自动切换为直播源，OBS 停止后自动回到测试源。

## OBS 推流配置

**推荐 SRT（抗弱网）**：设置 → 推流 → 服务选“自定义”

- 服务器：srt://127.0.0.1:8890?streamid=publish:live/stream&latency=200000
- 推流码：留空

**RTMP（兼容）**：

- 服务器：rtmp://127.0.0.1:1935/live
- 推流码：stream

其他电脑推流把 127.0.0.1 换成这台电脑的局域网 IP（Windows 防火墙需放行 1935/TCP、8890/UDP）。

输出（高级模式）：

- 编码器：x264 或 NVENC H.264（硬件）；码率控制 CBR，4000–6000 Kbps；**关键帧间隔 2 s**；x264 预设 veryfast、Profile main/high、Tune zerolatency；NVENC 预设 P4/低延迟、**B 帧 0**
- 视频：输出分辨率 1280×720 或 1920×1080，FPS 30（或 60，转码端统一成 30）
- 音频：采样率 48 kHz，立体声，AAC 128–160 kbps

> 服务端会重新编码，所以 OBS 的关键帧间隔不影响切档对齐；设成 2s 只是降低接入延迟和首帧时间。

## 解码模式：WebCodecs 硬解 + 纯 Rust WASM 软解兜底

页面底栏「解码模式」下拉框（也可用 URL 参数 `?decoder=wasm`）：

| 选项 | 行为 |
|---|---|
| **Auto (WebCodecs优先)**（默认） | 视频/音频**各自独立**选择：有 WebCodecs 且 isConfigSupported 通过 → WebCodecs（通常硬解）；VideoDecoder/AudioDecoder 不存在（旧浏览器、非 HTTPS 的局域网 http 页面）、配置不支持、或 10s 内出错 2 次 → 自动切到 WASM 软解 |
| **WASM 软解 (强制)** | 视频、音频都用纯 Rust WASM 解码 |

- **视频**：`rust_h264` 0.6（纯 Rust H.264 Baseline/Main/High、CAVLC+CABAC，测试中与 FFmpeg 输出逐像素一致）编译进 wasm，运行在独立 Worker（web/soft-decoder-worker.js），输出 YUV420P(I420) → WebGL 3 张 LUMINANCE 纹理 + BT.709 YUV→RGB 着色器。FFmpeg 继续用 **Main profile**（无需改 baseline）。
- **音频**：`symphonia-codec-aac` 0.6（纯 Rust AAC-LC）→ Float32 PCM → 原 AudioWorklet（音频时钟仍是主时钟）。无 AudioWorklet（非安全上下文）时自动改用 ScriptProcessorNode 运行同一套 PcmCore。
- **切档不黑屏**：软解 Worker 按顺序处理消息，旧档帧先全部输出，再用新档 avcC 重建解码器、从新档 IDR 开始；canvas 尺寸与视频无关，上一帧一直保留到新档首帧绘制。运行中切换解码模式时保留最后一帧，从下一个关键帧（≤2s）开始用新解码器。
- **软解保护**：落后时直接跳到已到期的最新关键帧（不浪费 CPU 解码过期帧）；软解平均耗时 > 28ms/帧（30fps 帧预算的 85%）持续 2s → 通过 Rust ABR 的 `set_max_tier` 降档（原因 "decode-limit"），有足够余量 30s 后再放开一档。
- **可观测**：QoE 叠加层显示「解码器 视频/音频」与软解均值；`/api/metrics` 的 qoe 条目带 `videoDecoder` / `audioDecoder`（webcodecs | wasm），/monitor.html 有对应列；切换时上报 decoders / decode_limit 事件。
- 实测（本机 Chrome 159 无头，单线程 wasm）：720p 软解约 7.5 ms/帧，540p 约 4 ms/帧。

## 低延迟调优（不牺牲稳定性）

| 项 | 改动 | 效果 |
|---|---|---|
| fMP4 分片 | `-frag_duration 33000`（1 帧/片，约 30 片/s；之前 66ms，最早 200ms） | 每片再少等约 33ms，抖动缓冲下限也随之降低；GOP 仍是 2s（`-g 60`），每片都含视频帧（已验证无纯音频分片） |
| VBV | `-bufsize` 从 1s 码率降到 0.5s（300k/600k/1250k） | 每 2s 一次的 IDR 突发更小，接近带宽上限时周期性排队更少 |
| 封装时间戳 | `-write_prft wallclock`：每个 moof 前写 prft；网关据此算「封装→网关」耗时（`/api/metrics` 的 `ingestLagMs`，本机约 0.3ms，说明 chunked POST 没有缓冲） | 链路可观测 |
| FFmpeg 直播输入 | `-fflags +nobuffer+genpts -flags low_delay -probesize 131072 -analyzeduration 300000`（只作用于 OBS 直播源，测试源不受影响） | 去掉输入侧缓冲；128KB/300ms 探测余量保证不会漏掉音轨 |
| TCP_NODELAY | 网关对每个 WebSocket 观众 socket 和 ingest socket 调用 `setNoDelay(true)`；WS 帧头与负载用 `cork/uncork` 一次写出 | 小分片立刻发出，不被 Nagle/延迟 ACK 合并（~40ms），也不会单独发一个帧头小包 |
| 网关积压可见、可丢 | socket 只放约 150ms（`SOCKET_BUFFER_MS`，≥16KB）的数据，其余留在应用队列；积压 = 队列 + socket 折算毫秒，超过 `MAX_QUEUE_MS=1500` 丢到最新 IDR；容器 `tcp_notsent_lowat=16384` | 之前 2MB socket 缓冲在弱网下能藏几秒积压且丢不掉、ABR 也看不到；代价是严重过载时会短暂定格（不再让延迟涨到数秒） |
| 积压时降档先清队列 | 积压 > `DOWNGRADE_FLUSH_MS=500` 时收到降档请求：丢弃旧档已排队分片、停发旧档，等目标档 IDR | 降档不必先把过期积压发完；客户端遇到数据缺口直接从直播点恢复 |
| 新观众从 360p 起 | 默认档 0（`DEFAULT_TIER`、页面默认 `tier`），ABR 再逐级升档 | 入场的缓存 GOP 突发最小（360p 约 180KB，720p 约 600KB），弱网入场更快 |
| 解码不等 rAF | 收到样本立即 `video.pump()`（网页与 Cocos） | 省掉最多一个帧间隔（省电模式 33ms、游戏卡顿时更多） |
| 时钟同步 | Worker 用 WS ping/pong 做 NTP 式时钟偏移估计（取最小 RTT 样本），延迟 = 网关时钟下的「网关收到 → 上屏」 | 手机等与网关时钟不同的设备上延迟数值才可信；叠加层显示 RTT、网络排队（RTT − 最小 RTT） |
| 智能入场 | 新观众收到缓存的整个 GOP（最多 2s 旧数据）后，播放时钟直接对齐到 `最新帧 - 目标缓冲`，过期帧快速解码后跳过（不计入丢帧） | 以前在 GOP 中段加入会“永久落后”最多 ~1.6s，现在入场即 ≈300ms |
| 动态抖动缓冲 | 入场 220ms；卡顿/音频欠载/ABR 降档 +120ms（最多 500ms）；稳定 8s 后每 1.5s 按差距的 1/3（至少 20ms）回落到**自适应下限** = 分片时长 + 实测到达抖动（p95−min，10s 窗口）+ 解码 P95 + 40ms，限制在 120–400ms | 本机实测下限约 120ms；网络变差时下限自动抬高；叠加层「缓冲 / 目标缓冲 / 下限」与「抖动 / 分片」可见 |
| 温和追帧 | 对缓冲做约 300ms 的 EMA（去掉分片到达的锯齿）：EMA > 目标+50ms 开始追，速度按偏差 1.02–1.07×（0.01 量化），回到目标+10ms 停；EMA < 目标−90ms 以 0.98–0.94× 重建；音频在 AudioWorklet 内线性插值变速、斜率平滑；仅当缓冲 > 950ms 才硬跳；卡顿后数据缺口 > 目标+300ms 直接从直播点恢复 | 之前要超过目标+180ms 才追，延迟可以长期停在目标+179ms |
| ABR 阈值 | 跟随目标缓冲：low-buffer = max(30, 目标×90/220)，healthy = max(low+20, 目标−50)（目标 220ms 时即原来的 90/170ms；单元测试覆盖 120ms 与 220ms 目标） | 目标降到 120ms 后 ABR 仍能升档、不误降档；网关积压 = 队列 + socket |

实测（本机 Docker + 无头 Chrome，4 次不同 GOP 相位入场，720p 高档）：稳态延迟估计 **约 1.0–1.2s（均值，最差 1.7s）→ 约 0.33s**，入场后 1.5s 内的延迟 **均值 0.9–1.2s → 0.29–0.30s**；分片率 5.1 → 15 /s。（延迟 = 网关打时间戳到画面上屏 + 缓冲，不含 OBS/x264 编码耗时。）

第二轮（2026-12，macOS Docker Desktop + 无头 Chrome，`tools/latency-probe.mjs`，720p）：稳态延迟均值 **311ms → 约 220–245ms**（含入场后目标缓冲从 220ms 回落的过程；回落完成后目标缓冲约 120ms、稳态约 200ms），WebCodecs 与 WASM 软解两条路径都 0 卡顿 / 0 错误 / 0 音频欠载；分片率 15 → 30 /s。弱网（网关限速 1 Mbps，从 720p 起）：约 5–7s 内降到 360p，限速期间延迟峰值约 2s、稳定后约 0.6s，解除限速后约 12–15s 回到约 225ms。

**OBS 推流 SRT latency 建议**（OBS 推流地址 `srt://IP:8890?streamid=publish:live/stream&latency=微秒数`，OBS/FFmpeg 的 latency 参数单位是**微秒**，即 80ms 写 `latency=80000`；一般取 RTT 的 3–4 倍）：
- 局域网 / 专线（RTT 10–20ms）：**60–80ms**（`latency=60000`～`80000`）
- 公网（RTT 40–60ms，有丢包）：**150–200ms**（`latency=150000`～`200000`，当前默认 200000）；丢包严重再加大。过小会因来不及重传而花屏/丢帧。
- OBS 里再建议：码率控制 CBR、关键帧间隔 2s、x264 预设 veryfast 以下、不要开 B 帧。

## 手机 / 局域网访问（HTTPS）

WebCodecs 与 AudioWorklet 只在安全上下文（HTTPS 或 localhost）可用，所以手机请用：

**https://<LAN-IP>:8443/** （本机局域网 IP；强制软解：https://<LAN-IP>:8443/?decoder=wasm）

- 证书在 certs/：cert.pem（服务器证书 + CA 链，SAN = localhost, 127.0.0.1, <LAN-IP>，有效期 397 天）、key.pem、ca.pem（本地 CA 公钥证书）。CA 私钥在 certs-ca/ca.key（不挂载进容器、已 gitignore，请勿外传）。gateway 检测到证书自动开启 8443。
- **信任自签证书**（不信任也能用：浏览器点「高级 → 继续访问」即可，但每次可能提示）：
  - **iPhone/iPad**：Safari 打开 https://<LAN-IP>:8443/ca.crt（先点继续访问）→ 下载描述文件 → 设置 → 已下载描述文件 → 安装 → **设置 → 通用 → 关于本机 → 证书信任设置 → 打开 "Live Stream Local CA" 的完全信任**。
  - **Android**：下载 /ca.crt → 设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书。（Chrome 认用户 CA。）
  - **Windows**：双击 certs\ca.pem 另存为 .crt → 安装到「受信任的根证书颁发机构」。
- 手机必须能访问 <LAN-IP>（同一公司网段/内网），Windows 防火墙需放行入站 TCP 8443（必要时 8088）。电脑 IP 变化后重签：
  `docker run --rm -v "${PWD}:/w" -w /w alpine:3.21 sh -c "apk add -q openssl && sh scripts/gen-certs.sh <新IP>"` 然后 `docker compose restart gateway`（CA 不变，手机无需重新信任）。
- 退而求其次：直接用 http://<LAN-IP>:8088/ 也能播放——Auto 模式会因为没有 WebCodecs 自动走 WASM 软解 + ScriptProcessor 音频（已测试通过），只是 CPU 占用更高。

## 测试三大问题

**省电模式**：手机开启低电量模式后打开播放器 → 画面直接自动播放（静音），点击按钮出声。叠加层（📈 QoE）显示 FPS≈30、丢帧数增长但缓冲/延迟稳定、音画偏移接近 0。
手机访问见上文「手机 / 局域网访问（HTTPS）」：https://<LAN-IP>:8443/。

**弱网切换**：画质保持“自动 (ABR)”，弱网模拟选 1 Mbps → 网关发送队列上涨，Rust ABR 在 ~2–3s 内降档（日志里能看到原因：throughput-deficit / server-backlog / low-buffer），切换发生在关键帧上、画面不黑、声音不断；把弱网模拟改回“关闭”，稳定 9s 后逐级升档。监控看板能看到该观众的队列、限速、切档次数。

**监控**：打开 /monitor.html；也可 curl http://localhost:8088/api/metrics。

**自动化验证**：`scripts\build-wasm.ps1`（cargo test 含 AAC/H.264 真解码测试 + wasm-pack）→ `docker compose up -d --build` → `scripts\verify.ps1`（HTTP/HTTPS 检查、WS 切档测试、无头 Chrome 依次跑 Auto 与 WASM 强制两种模式，截图在 test-output/）。

## Cocos Creator 3.8.8 接入（单 WebGL 上下文）

游戏里要嵌直播画面时，用 cocos-demo/ 里的 LiveStreamView.ts + live-stream-yuv.effect：复用 Cocos 自己的 WebGL 上下文（不新建 canvas / context），WebCodecs VideoFrame 直接 texSubImage2D 进 Cocos Texture2D，WASM 软解的 I420 用 3 张 Cocos Texture2D + YUV effect。演示地址 http://localhost:8088/cocos/ ，完整说明见 **[COCOS.md](COCOS.md)**。

## 目录结构

```
live-stream/
├─ README.md  AGENTS.md  OPERATIONS.md  COCOS.md   文档（AGENTS=Agent 速查，OPERATIONS=操作指南，COCOS=Cocos 接入）
├─ docker-compose.yml   .env   .gitignore   .dockerignore
├─ transcoder/          Dockerfile, entrypoint.sh（FFmpeg 4 档 GOP 对齐 fMP4 → 网关，自动 测试源/直播源）
├─ gateway/             server.js（HTTP/WS/指标）, fmp4.js, protocol.js, ws.js（零依赖 WebSocket）, tools/ws-test.mjs
├─ wasm-player/         Rust crate：protocol.rs / mp4.rs / abr.rs / qoe.rs / softdec.rs（rust_h264 + symphonia AAC 软解）/ lib.rs（wasm-bindgen）, tests/fixture.mp4 + ffmpeg 参考帧
├─ web/                 index.html, player.js, worker.js, soft-decoder-worker.js, webgl-renderer.js, audio-player.js, audio-worklet.js, monitor.html, style.css, pkg/(wasm-pack 输出)
├─ cocos-demo/          Cocos Creator 3.8.8 工程（单 WebGL 上下文接入，构建产物挂到 /cocos/，见 COCOS.md）
├─ scripts/             build-wasm.ps1, verify.ps1, gen-certs.sh, build-cocos.ps1
├─ tools/               browser-test.mjs（网页播放器端到端）, cocos-test.mjs（Cocos 单上下文验证 + 录屏）, latency-probe.mjs（延迟探针）, record-demo.mjs（网页播放器录屏）；均为零依赖无头 Chrome(CDP) 脚本，需 Node 22+
├─ certs/               HTTPS 证书（cert.pem/key.pem/ca.pem）
└─ certs-ca/            本地 CA 私钥（不要外传；交付 zip 不含此目录；mediamtx 无本地目录，直接用镜像，配置在 docker-compose.yml）
```

## 已知限制

- WASM 软解是单线程 CPU 解码：桌面 720p30 约 7.5ms/帧，绰绰有余；中低端手机 720p 可能超过 28ms/帧，此时会被 decode-limit 自动限制到 540p/360p，耗电也明显高于硬解——所以默认 Auto 优先硬解。更高分辨率（1080p+）或 High 10/4:2:2 不在本方案阶梯内。
- 软解渲染多一次 CPU→GPU 纹理上传（720p 约 1.4MB/帧）。
- iOS 上必须信任 CA（或每次手动继续访问）才能稳定使用 HTTPS；iOS 16.4 以下没有 WebCodecs，会走 WASM 软解。
- 播放端延迟约 0.2 s（33ms 分片 + 自适应抖动缓冲，健康网络约 120ms，弱网自动升到最多 500ms），再加 OBS/SRT/x264 的编码链路延迟；2s GOP 保持不变（改 1s 会降低码率效率）。
- 真实网络里的排队（路由器 bufferbloat）网关看不到：用 `tc netem` 限速 1 Mbit 实测，排队在网络里时网关积压为 0、延迟峰值 2–4s，只能靠 ABR 降档把它排空。生产环境的 Linux 主机建议开启 BBR（`net.ipv4.tcp_congestion_control=bbr`，Docker Desktop 内核没有 BBR，所以 compose 里没配）。叠加层的「网络排队」(RTT − 最小 RTT) 可以观察这部分延迟；它没有接入 ABR（A/B 实测没有更快，而且 Wi‑Fi 省电等造成的 RTT 抖动可能误降档）。
- 积压严重时（例如 720p 遇到 1 Mbps）网关会丢弃积压到最新关键帧，画面会短暂定格一次，换来延迟不再上涨到数秒。
