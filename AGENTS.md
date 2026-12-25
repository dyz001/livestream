# AGENTS.md — live-stream 项目接手指南（给 AI Agent / 开发者）

> 本文件是仓库入口：先读这里，再按需读 [OPERATIONS.md](OPERATIONS.md)（完整操作/排障；与 LAG_FIXES.md 一样只在本地，不入库：GitHub 仓库是公开的，任何 IP、域名、云项目、服务器路径、测试记录都不要提交）、[COCOS.md](COCOS.md)（Cocos 3.8.8 单 WebGL 上下文接入详解）、[README.md](README.md)（方案原理、协议、调优数据）。
> 项目根目录（Windows）：`D:\path\to\live-stream`。命令默认在 PowerShell、项目根目录执行。

## 1. 项目定位与核心架构

低延迟网页直播全链路：**OBS 推流 → 多档转码 → WebSocket 网关 → Rust WASM 播放器 → WebGL / Cocos 渲染**。重点解决：iOS 省电模式下 `<video>` 不出画面、弱网丝滑切档、播放过程可监控。

```
OBS ──SRT(8890/udp) 或 RTMP(1935)──▶ MediaMTX ──RTSP(8554, 容器内)──▶ Transcoder(FFmpeg)
                                                                      │ 4 档 GOP 对齐 fMP4：360p / 540p / 720p / 1080p
                                                                      │ （30fps, GOP=2s, 无 B 帧, H.264 Main + AAC-LC, 33ms/片）
                                                                      ▼  3 × HTTP chunked POST → /ingest/{low,mid,high}
                              Node.js Gateway（零依赖）  HTTP 8088(容器内 8080) / HTTPS 8443
                                ├─ fMP4 解析、每档 init + 最新 GOP 缓存（新观众秒开）
                                ├─ /ws 二进制协议、关键帧对齐切档、弱网模拟、背压丢弃到 IDR
                                └─ /api/metrics、/api/telemetry、/monitor.html、/ca.crt、/healthz
                                                  │ WebSocket
                                                  ▼
        浏览器 Worker：Rust WASM（协议 / fMP4 解封装 / ABR / QoE）
              ├─ 网页播放器 /      ：WebCodecs 硬解 | WASM 软解(rust_h264 + symphonia AAC) → WebGL <canvas> + AudioWorklet
              └─ Cocos 3.8.8 /cocos/：同一套解码管线，但画面写进 Cocos 自己的 Texture2D（整页只有 1 个 WebGL 上下文）
```

- 无 OBS 推流时 Transcoder 自动用内置测试源（testsrc2 + 每秒 beep）；OBS 推流后 ≤5s 自动切到直播源，停止后自动回退（`TRANSCODER_MODE=auto`）。
- 播放端延迟约 0.2s（33ms 分片 + 自适应抖动缓冲：入场 220ms，健康网络回落到约 120ms，弱网最多 500ms），音频是主时钟。

## 2. 目录地图

| 路径 | 职责 |
|---|---|
| `docker-compose.yml` / `.env` | 三个服务：mediamtx、gateway、transcoder；端口变量 `WEB_PORT=8088` `HTTPS_PORT=8443` `RTMP_PORT=1935` `SRT_PORT=8890` `RTSP_PORT=8554` `TRANSCODER_MODE=auto\|test\|live` |
| `mediamtx`（无本地目录） | 直接使用镜像 `bluenviron/mediamtx:latest`，无自定义配置文件，全部由 docker-compose.yml 里的环境变量（`MTX_HLS=no`、`MTX_WEBRTC=no`）和端口映射决定；路径固定 `live/stream` |
| `transcoder/` | `Dockerfile`（alpine 3.23 + ffmpeg 8 + x264；ffmpeg 6 单线程串行编码 4 档会跟不上实时）、`entrypoint.sh`（测试源/直播源自动切换、4 档 GOP 对齐编码、推给网关；可选环境变量 `X264_PRESET`、`PROBE_INTERVAL=5`、`FFMPEG_LOGLEVEL`） |
| `gateway/` | `server.js`（HTTP/HTTPS/WS/指标/CA 下载）、`fmp4.js`（box 解析、IDR 识别）、`protocol.js`（24 字节头协议）、`ws.js`（自带 WebSocket 实现）、`tools/ws-test.mjs`（容器内 WS 测试客户端）。环境变量：`PORT` `HTTPS_PORT` `WEB_ROOT` `CERT_DIR` `MAX_QUEUE_MS=1500` `DEFAULT_TIER=0` `SOCKET_BUFFER_MS=150` `DOWNGRADE_FLUSH_MS=500`（compose 还设置了 sysctl `net.ipv4.tcp_notsent_lowat=16384`） |
| `wasm-player/` | Rust crate（`protocol.rs` `mp4.rs` `abr.rs` `qoe.rs` `softdec.rs` `lib.rs`）+ `tests/`（fixture.mp4 与 FFmpeg 参考 YUV 帧，用于逐像素比对软解）。编译产物进 `web/pkg/`。`target/` 体积巨大（约 530 MB），不要打包 |
| `web/` | 网页播放器：`index.html` `player.js` `worker.js`（Rust WASM 宿主）`soft-decoder-worker.js` `webgl-renderer.js`（含 VideoPipeline，被 Cocos 复用）`audio-player.js` `audio-worklet.js` `monitor.html` `style.css`；`pkg/` = wasm-pack 输出；`cocos/` 目录由 compose 把 `cocos-demo/build/web-mobile` 只读挂载进来（/cocos/） |
| `cocos-demo/` | Cocos Creator 3.8.8 工程。`assets/scripts/LiveStreamBridge.ts`、`LiveStreamView.ts`、`LiveStreamDemo.ts`，`assets/effects/live-stream-yuv.effect`，`assets/scenes/Main.scene`；`extensions/funplay-cocos-mcp`（编辑器 MCP 扩展）；`.cursor/mcp.json`（MCP 地址）；`build/web-mobile/`（构建产物） |
| `scripts/` | `build-wasm.ps1`、`build-cocos.ps1`、`verify.ps1`、`gen-certs.sh` |
| `tools/` | 无头 Chrome(CDP) 零依赖脚本：`browser-test.mjs`、`cocos-test.mjs`、`latency-probe.mjs`、`record-demo.mjs`（需要 Node 22+） |
| `certs/` | `cert.pem`（服务端证书+CA 链，SAN=localhost,127.0.0.1,<LAN-IP>，397 天）、`key.pem`、`ca.pem`（给手机安装的本地 CA 公钥）、`README.txt` |
| `certs-ca/` | CA 私钥 `ca.key` 等。**绝不外传、不入库、不打包**；容器里不挂载 |
| `test-output/` | 测试截图/录屏/帧（工具运行时自动创建；可再生成，体积大，不入库、不打包，交付 zip 里没有） |

## 3. 常用命令速查（PowerShell，项目根目录）

| 目的 | 命令 |
|---|---|
| 启动 / 重建全部 | `docker compose up -d --build` |
| 状态 | `docker compose ps` |
| 日志 | `docker compose logs -f gateway transcoder` |
| 只重建网关 / 转码器 | `docker compose up -d --build gateway` ；`docker compose up -d --build transcoder` |
| 停止 | `docker compose down` |
| 重编 Rust WASM（含 cargo test；macOS 用 `sh scripts/build-wasm.sh`；必须用脚本：WASM 以 MVP 目标重编 std，否则 Safari 15 崩溃，见 LAG_FIXES #7；脚本另编一份纯 MVP 的 `web/pkg-legacy/` 并生成 classic Worker，给没有 module Worker 的 Safari ≤ 14 用，`?worker=classic` 可在 Chrome 里强制走这条路径，见 LAG_FIXES #9） | `$env:RUSTUP_USE_CURL="1"; $env:CARGO_HTTP_CHECK_REVOKE="false"; scripts\build-wasm.ps1` （脚本内已设 CARGO_HTTP_CHECK_REVOKE 并把 `%USERPROFILE%\.cargo\bin` 加进 PATH；RUSTUP_USE_CURL=1 用于 rustup 下载组件/target 时规避 Windows 证书吊销检查失败） |
| 重编 Cocos 3.8.8（web-mobile） | `scripts\build-cocos.ps1`；macOS：`sh scripts/build-cocos.sh`（编辑器 `/Applications/Cocos/Creator/3.8.8/`，约 30s）（**CLI 退出码 36 = 构建成功**；输出 `cocos-demo\build\web-mobile`，经只读卷映射到 `/cocos/`，刷新浏览器即可，无需重启容器；编辑器路径可用 `$env:COCOS_CREATOR` 覆盖，默认 `C:\ProgramData\cocos\editors\Creator\3.8.8\CocosCreator.exe`） |
| 端到端验证 | `scripts\verify.ps1` |
| Cocos 单上下文验证（WebCodecs 路径） | `node tools/cocos-test.mjs http://localhost:8088 test auto` |
| Cocos 单上下文验证（WASM 软解路径） | `node tools/cocos-test.mjs http://localhost:8088 test wasm` |
| 网页播放器浏览器测试 | `node tools/browser-test.mjs http://localhost:8088`（`DECODER=wasm` 或第 4 个参数 `wasm` 测软解） |
| 延迟探针 | `node tools/latency-probe.mjs [base] [auto\|wasm] [joins=4] [seconds=9]` |
| 录屏（网页播放器） | `node tools/record-demo.mjs [base] [out.mp4]`（默认 `test-output/live-stream-demo.mp4`） |
| 录屏（Cocos 演示） | `node tools/cocos-test.mjs http://localhost:8088 record auto test-output\cocos-live-stream-demo.mp4` |
| 网关 WS 切档测试 | `docker compose exec -T gateway node tools/ws-test.mjs ws://localhost:8080/ws 1 2` |
| 指标 | `curl http://localhost:8088/api/metrics` |
| 重签局域网 HTTPS 证书 | `sh scripts/gen-certs.sh <LAN-IPv4>`；Windows 无 openssl 时：`docker run --rm -v "${PWD}:/w" -w /w alpine:3.21 sh -c "apk add -q openssl && sh scripts/gen-certs.sh <新IP>"`，然后 `docker compose restart gateway` |

## 4. 硬规则与避坑（改动前必读）

1. **端口 8080 被宿主机上另一个容器（version_monitor_web）占用，切勿占用或修改它**。本服务用 **8088（HTTP）/ 8443（HTTPS）**；要改端口只改 `.env`。
2. **Cocos 必须保持单 WebGL 上下文**（测试断言 `webglContextCount === 1`）：不要新建 canvas、不要再调用 `getContext('webgl'|'webgl2')`、不要实例化 `WebGLRenderer`（只取 `VideoPipeline`）。
3. **Cocos 3.8 WebGL2 的纹理用 `texStorage2D` 分配（不可变存储）**：上传 `VideoFrame` 必须用 `texSubImage2D`，不能 `texImage2D`；上传前后必须保存并恢复 `ACTIVE_TEXTURE`、`TEXTURE_BINDING_2D`、`UNPACK_FLIP_Y/PREMULTIPLY_ALPHA/COLORSPACE_CONVERSION`、`PIXEL_UNPACK_BUFFER`，否则会破坏 Cocos 后续绘制。切档换纹理要在同一帧传完再替换，旧纹理延迟 3 帧销毁。I420 平面 WebGL2 用 `R8`（不能用 L8）。
4. **Windows 锁屏时桌面录屏会黑屏**：录屏/截图一律用无头 Chrome + CDP `Page.startScreencast` + Docker FFmpeg（`tools/record-demo.mjs`、`tools/cocos-test.mjs`），不要用 OBS/桌面录制代替。
5. **Cocos MCP（`funplay-cocos-mcp`）端口在编辑器重启后可能变化**：到 `cocos-demo/temp/logs/project.log` 查新地址，同步更新 `cocos-demo/.cursor/mcp.json`（当前示例 `http://127.0.0.1:20439/mcp/project/<projectId>/`）。该扩展需要 3.8.8 编辑器处于打开状态才有 MCP 服务。
6. **不要提交或打包再生成物**：`wasm-player/target/`、`cocos-demo/library/`、`cocos-demo/temp/`、`cocos-demo/local/`、`node_modules/`、`test-output/`、`certs-ca/`。（交付 zip 里特意保留了 `web/pkg/` 与 `cocos-demo/build/web-mobile/` 让项目开箱即用。）
7. **FFmpeg 各档必须保持 GOP 对齐**（同帧率、`-g 60`、`-sc_threshold 0`、强制 2s 关键帧、无 B 帧、音频参数一致），否则关键帧对齐切档会黑屏/花屏。
8. 写文件时注意转义：用 Node/PowerShell 生成 Windows 路径文本时，反斜杠被吞会得到 `D:pathtolive-stream` 这类乱码，写完要回读校验。
9. 前端 `web/` 与 `certs/` 是 bind-mount：改静态文件只需刷新浏览器；改 `gateway/*.js`、`transcoder/` 必须 `--build` 重建对应服务。
10. 目前只在「无头 Chrome + 内置测试源」下验证；iOS 真机省电模式和真实 OBS 推流进 Cocos 场景尚未实测。
11. **播放端时钟/缓冲逻辑有两份**：`web/player.js` 与 `cocos-demo/assets/scripts/LiveStreamBridge.ts`，改一处必须同步改另一处；改完 Bridge 要重新构建 Cocos（`scripts\build-cocos.ps1`），否则 `/cocos/` 仍跑旧代码。
12. 网关的 `/ws` 每个观众都在 `onFragment` 里同步处理：`Client` 里抛出的异常会被捕获并断开该观众，不要去掉这层 try/catch（曾因递归爆栈把整档 ingest 打断）。
13. macOS Docker Desktop 上第一次 `up` 时，嵌套只读挂载 `/app/web/cocos` 偶尔是空的（`/cocos/` 404）：`docker compose up -d --force-recreate gateway` 即可。

## 5. 把直播流接入其他 Cocos 3.8.x 游戏

核心 3 个文件（连同 .meta）：

1. `cocos-demo/assets/scripts/LiveStreamBridge.ts` — 与引擎无关的播放核心（Worker/解码/音频/时钟/低延迟）
2. `cocos-demo/assets/scripts/LiveStreamView.ts` — Cocos 组件，把 VideoFrame / I420 上传到 Cocos Texture2D
3. `cocos-demo/assets/effects/live-stream-yuv.effect` — RGBA / I420 两用 Sprite effect

挂载步骤（细节与 GL 状态规则见 [COCOS.md](COCOS.md) 第 2、3 节）：

1. 拷贝上述 3 个文件到目标工程对应目录。
2. 在场景里新建节点：`UITransform`（设成视频区域大小）+ `Sprite`（SIMPLE/CUSTOM）+ `LiveStreamView`，把 `effect` 属性指向 `live-stream-yuv.effect`；Sprite 的 SpriteFrame 保持 `packable = false`。
3. 页面必须能访问网关的 `worker.js`、`webgl-renderer.js`、`audio-player.js`、`audio-worklet.js`、`soft-decoder-worker.js`、`pkg/`、`pkg-legacy/`：推荐同源部署（把游戏的 web 构建挂到网关 `/xxx/`，像 `/cocos/` 一样）；否则在 `LiveStreamView.baseUrl` / `wsUrl` 填网关地址（跨域需给网关加 CORS，module Worker 需同源或代理）。
4. 游戏 UI 直接放在视频节点之上/之下即可（视频就是普通 Sprite，可缩放、旋转、Mask、被遮挡）。
5. 控制接口：`view.bridge.toggleMute()`（必须在用户点击里调用）、`setDecoder('auto'|'wasm')`、`setThrottle(kbps)`、`setQuality('auto'|0|1|2)`；状态在 `view.bridge.st` / `st.qoe`。
6. 用 `tools/cocos-test.mjs` 的上下文计数钩子验证接入后依旧 `webglContextCount === 1`。
7. 仅适配 Cocos WebGL / WebGL2 后端；WebGPU 后端和原生平台（JSB）需另做上传路径。

## 6. 扩展方向

- **切换真实 OBS 推流**：OBS 推到 `srt://<IP>:8890?streamid=publish:live/stream&latency=120000` 或 `rtmp://<IP>:1935/live`（流密钥 `stream`）；转码器 `auto` 模式会自动切换。强制只用某个源：`.env` 里 `TRANSCODER_MODE=live|test` 后 `docker compose up -d`。详见 OPERATIONS.md。
- **调码率 / GOP / 缓冲**：码率阶梯、`-g`、`-frag_duration 33000`、`-bufsize`、x264 preset（`X264_PRESET`，默认 veryfast；gcloud 4 vCPU 用 superfast）在 `transcoder/entrypoint.sh` 与 compose 环境变量里；网关积压阈值 `MAX_QUEUE_MS`、socket 缓冲 `SOCKET_BUFFER_MS`、降档清队列 `DOWNGRADE_FLUSH_MS`、默认档 `DEFAULT_TIER`；播放端抖动缓冲（入场 220ms、自适应下限 120–400ms、最多 500ms）、按比例追帧 1.02–1.07x/0.98–0.94x、>950ms 硬跳在 `web/player.js` / `LiveStreamBridge.ts`。改 GOP 必须三档同步改。
- **接入 CDN 的混合加速（设计方向，尚未实现）**：媒体分发改为 HTTP CMAF 短分片（LL-CMAF / chunked transfer，保持 33ms 片、2s GOP 对齐，使切档仍落在 IDR 边界），走 CDN 缓存抗大量并发；WebSocket 只保留信令与控制面（ABR 决策、QoE 上报、切档指令、弱网/回源兜底）。网关现有的 init + GOP 缓存可直接作为源站分片生成器。
- 更多维度见 README.md「已知限制」。
14. **档位数量是全链路常量**（目前 4 档，最高 1080p）：增删档需同步 `transcoder/entrypoint.sh`（split/tier_out）、`gateway/server.js` `TIERS`、`wasm-player/src/abr.rs` `TIER_KBPS`（并重编 WASM）、`web/player.js` / `LiveStreamBridge.ts` `TIER_NAMES`、`web/index.html` 与 `web/live.html` 画质选项、`web/monitor.html`。
15. 页面：`/`（`web/index.html`）是只显示状态/清晰度/本机时钟/延迟的简洁页，`/live.html` 是带调试信息的播放器（保留，调试用；`tools/*` 测试都打开它），两者共用 `player.js`（简洁页把 player.js 需要的调试控件隐藏放着，改 player.js 的 DOM id 要同步改两页）。页面切到后台（`visibilitychange` hidden / `pagehide`）会断开 WS、停掉音频；回到前台重连到直播边缘、重建 AudioContext 并显示「点击开启声音」按钮（iOS 后台会中断音频，必须重新点击）。简洁页另有：①**屏幕常亮**（`web/wake-lock.js`，`player.js` 与 Cocos 的 `LiveStreamBridge.ts` 共用，所以 `/`、`/live.html`、`/cocos/` 都有：只在真正播放时（直播中、页面可见、5 秒内有画面）持有 Wake Lock，否则释放；被拒绝时每次点击画面都会重试。没有该 API 的浏览器（iOS < 16.4）改为播放静音 1 像素视频 `web/keepawake.mp4`，不用 `loop`（WebKit 不会为循环播放的视频保持亮屏），网关必须对它返回 `video/mp4` 和 206 分段响应，否则 Safari 不播放。状态在 `__live.wake.state`，测试用 `tools/wake-test.mjs`；点击重试只挂在会产生用户激活的事件上（pointerup/touchend/click/keydown）：iOS 26 对 pointerdown/touchstart 里的请求返回 NotAllowedError）；②**全屏**（`fullBtn`；不用 Fullscreen API，所有设备都是让舞台铺满页面、竖持时旋转 90°，左上角 ✕ 退出，3s 后淡出、点画面再出现；双击画面也可切换；高度用 `--app-h`（=innerHeight，Safari < 15.4 没有 dvh），✕ 同时监听 pointerup（iOS 14 不派发 click），✕ / 声音按钮 / 错误提示带 `translateZ(0)`，否则 iOS Safari 在旋转舞台里把 WebGL canvas 画在它们上面）。简洁页的 `fsBtn` 是给 player.js 用的隐藏占位。
16. gcloud 站点有访问密码（nginx basic auth + `/ws` 用登录后下发的 cookie 校验；iOS 16 Safari 的 WebSocket 握手不带 cookie，所以页面还会从 `/api/wstoken`（同样要登录）取同一个令牌，作为 WebSocket 子协议 `lsauth.<令牌>` 发送，nginx 两者任一通过即可，网关 `ws.js` 必须回显该子协议，否则浏览器断开；视频 WebSocket 默认直连不经 Cloudflare 的 `wss://ws.example.com/ws`（`deploy/nginx/ws.example.com.conf`，只认令牌子协议；地址来自 `/api/wstoken` 的响应头 `X-WS-Direct`），连续 2 次连不上回退到 `stream.example.com/ws`，`?ws=cf` 强制走 Cloudflare）：测试工具用 `LIVE_AUTH=user:password node tools/...`；密码只在服务器上（`<server htpasswd file>`），不要写进仓库。
17. **多频道**：每个推流会话 = 一个频道。推流端 `tools/push-sessions.mjs` 为 media 里前 N 个视频各起一个 ffmpeg（先 `POST /api/channels/register` 由网关分配名字 ch01…，持久化在 gateway-data 卷），推到 `live/<频道名>`；转码器 `channels.sh` 轮询 mediamtx API，每个在线路径起一个 `entrypoint.sh`（MODE=once）推到 `/ingest/<频道>/<档位>`；播放器用 `?ch=<频道名>`，不带则用默认频道（第一个在线的）。**按需转码**：网关轮询 mediamtx 知道哪些频道在推流，`GET /api/transcode` 返回此刻要转码的频道（有观众的，加上观众离开后 30s 内的，受 `MAX_TRANSCODES` 限制）；`channels.sh` 照此启停转码器。容量：每频道 4 档约 2.5 个 vCPU（superfast），4 vCPU 只够 1 个频道；Mac 硬件编码器总共约 270 fps 1080p，所以前 6 个会话用 videotoolbox、其余用 libx264（`PUSH_HW_SESSIONS`）。
18. **服务器本地文件播放（gcloud 现用）**：`deploy/gcloud.env` 设 `FILE_CHANNEL=stream`，转码器（`entrypoint.sh` MODE=files）直接读服务器 `~/live-stream/media-server/*.mp4`，按文件名循环播放为频道 stream，不经过推流和 mediamtx，Mac 不用再推流。文件必须同一格式（concat 解封装）：在 Mac 上用 `sh tools/prepare-server-media.sh media-server <文件>...` 转成 1920×1080 30fps H.264（无 B 帧）+AAC 48k 立体声（Mac 硬件编码，片源 ≥720p 用 4Mbps、标清 2Mbps，约 1.8GB/小时；服务器磁盘 99GB；多个文件可 `xargs -P 3` 并行，3 路即占满硬件编码器），再 `gcloud compute scp` 到服务器 `live-stream/media-server/`。画面右上角烧录服务器时钟（HH:MM:SS.mmm，`TZ` 默认 Asia/Shanghai = UTC+8，`CLOCK_OVERLAY=0` 关闭），本机时间减去画面时间 = 观众延迟。每轮播完重新读目录（新文件下一轮加入，轮间约 2s 断点）。`media-server/` 不入库、部署包排除。
