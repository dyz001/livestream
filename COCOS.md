# Cocos Creator 3.8.8 接入直播流（单 WebGL 上下文）

`cocos-demo/` 是一个 **Cocos Creator 3.8.8** 工程，演示把本方案的直播流（OBS → fMP4 → WebSocket → Rust/WASM → WebCodecs | WASM 软解）直接画进 Cocos 场景树。
**全程只用 Cocos 自己创建的那一个 WebGL 上下文**：不新建 canvas，也不再调用 `getContext('webgl'|'webgl2')`。

- 访问：`http://localhost:8088/cocos/`（局域网 HTTPS：`https://<LAN-IP>:8443/cocos/`）
- 强制 WASM 软解：`/cocos/?decoder=wasm`；起始档位：`?tier=0|1|2`
- 与 `/ws`、`/pkg/`、`/worker.js`、`/soft-decoder-worker.js`、`/audio-worklet.js`、`/api/metrics` 同源，无跨域；原来的 `/` 播放器和 `/monitor.html` 未改动。

## 1. 架构

```
 网关（同源）                         Cocos Creator 3.8.8 页面（唯一的 WebGL2 上下文 = Cocos #GameCanvas）
 /ws  <──── WebSocket ────>  worker.js（Rust WASM：协议 / fMP4 解封装 / ABR / QoE）
 /worker.js /pkg/*.wasm            │ samples
 /webgl-renderer.js（只用 VideoPipeline） LiveStreamBridge.ts（不碰 GL）
 /audio-player.js /audio-worklet.js   ├─ VideoPipeline：WebCodecs VideoDecoder | soft-decoder-worker.js（rust_h264）
 /soft-decoder-worker.js              ├─ AudioPlayer：AudioDecoder | WASM AAC → AudioWorklet（音频 = 主时钟）
                                      │ 每帧 update() 返回“此刻该显示的帧”
                                    LiveStreamView.ts（Cocos 组件，挂在 Sprite 上）
                                      ├─ VideoFrame → texSubImage2D 进 Cocos Texture2D 背后的 WebGLTexture
                                      └─ I420 → 3 张 Cocos Texture2D（R8 / L8）.uploadData → live-stream-yuv.effect
                                    Sprite 走 Cocos 正常 2D 渲染管线（与 Label/Button 同一 draw 循环，可遮挡、可缩放）
```

`LiveStreamBridge` 通过原生 `import()`（绕过 Cocos 的 SystemJS）复用网关上现成的 ES 模块，只取 `webgl-renderer.js` 里的 `VideoPipeline` 解码管线，**从不实例化 `WebGLRenderer`**，所以不会产生第二个上下文。
低延迟逻辑与网页播放器一致（两份代码需同步修改）：自适应抖动缓冲（入场 220ms，按实测抖动回落到 120–400ms 的下限，弱网最多 500ms）、进房直达直播点、按比例 1.02–1.07x / 0.98–0.94x 温和追帧/回填、>950ms 才硬跳、卡顿后的数据缺口直接从直播点恢复、样本到达立即解码、ping/pong 时钟同步、音频作主时钟。

## 2. 两条上传路径（都在 Cocos 的 GL 上下文里）

### 2.1 WebCodecs VideoFrame → RGBA Texture2D（GPU 侧上传）

```ts
const gl = (director.root!.device as any).gl;                     // Cocos 自己的 WebGL2RenderingContext
const tex = new Texture2D();
tex.reset({ width: w, height: h, format: Texture2D.PixelFormat.RGBA8888, mipmapLevel: 1 }); // 存储由 Cocos 分配
const glTex = (tex.getGFXTexture() as any).gpuTexture.glTexture;  // 3.8.8：WebGL2Texture.gpuTexture.glTexture
// 保存 → 上传 → 恢复
const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE);
const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
const prevFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
const prevPremul = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);
const prevCs = gl.getParameter(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL);
const prevPbo = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);   // WebGL2
gl.bindTexture(gl.TEXTURE_2D, glTex);
gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, videoFrame);
gl.activeTexture(prevActive); gl.bindTexture(gl.TEXTURE_2D, prevTex); // …再恢复 UNPACK_* 和 PIXEL_UNPACK_BUFFER
videoFrame.close();
```

- **必须用 texSubImage2D，不能用 texImage2D**：Cocos 3.8 在 WebGL2 下用 `texStorage2D` 分配不可变存储，再 texImage2D 会 INVALID_OPERATION。
- 分辨率变化（ABR 切档）时先让 Cocos 新建对应尺寸的 Texture2D，同一帧内上传完再换给 Sprite，旧纹理延迟 3 帧销毁 → **切档零黑屏**。
- `SpriteFrame.packable = false`：否则动态合图会把视频纹理拷进图集。

### 2.2 WASM 软解 I420 → 3 张 Texture2D + YUV effect

- Y 平面 w×h，U/V 平面 ⌈w/2⌉×⌈h/2⌉；格式 WebGL2 用 `gfx.Format.R8`，WebGL1 用 `Texture2D.PixelFormat.I8`（LUMINANCE）。WebGL2 下不能用 L8（texStorage2D 不接受非 sized 的 LUMINANCE）。
- 上传走 Cocos 自己的 `Texture2D.uploadData()`（内部经 Cocos 状态缓存绑定，缓存与真实 GL 状态一致），只临时把 `UNPACK_ALIGNMENT` 设为 1（兼容奇数宽度色度平面），上传后恢复。
- `assets/effects/live-stream-yuv.effect`：基于 builtin-sprite 扩展。`cc_spriteTexture` = Y（或 RGBA），`texU` / `texV` = 色度；`yuvParams.x` 0=RGBA / 1=I420，`yuvParams.y` 1=BT.709 / 0=BT.601（limited range），`yuvParams.z` 交换 R/B。

### 2.3 与 Cocos 共用上下文的 GL 状态规则

1. 只在组件 `update()` 里上传（Cocos 渲染之前），不在其它回调里动 GL。
2. 碰过的状态全部保存并恢复：`ACTIVE_TEXTURE`、`TEXTURE_BINDING_2D`、`UNPACK_FLIP_Y_WEBGL`、`UNPACK_PREMULTIPLY_ALPHA_WEBGL`、`UNPACK_COLORSPACE_CONVERSION_WEBGL`、`UNPACK_ALIGNMENT`、`PIXEL_UNPACK_BUFFER_BINDING`。Cocos 在 `WebGL2StateCache.glTexUnits` 里缓存每个纹理单元的绑定，恢复成原值即可让缓存继续有效。
3. 不切换 program / framebuffer / viewport / blend，不自己创建任何 GL 对象 —— 纹理都由 Cocos Texture2D 创建和销毁。
4. 绘制完全交给 Cocos：Sprite + 自定义材质。

## 3. 放进现有的 Cocos 3.8.x 游戏

1. 拷贝 `cocos-demo/assets/scripts/LiveStreamBridge.ts`、`LiveStreamView.ts` 和 `cocos-demo/assets/effects/live-stream-yuv.effect`（连同 .meta）。
2. 新建节点：`UITransform`（= 视频区域大小）+ `Sprite`（CUSTOM / SIMPLE）+ `LiveStreamView`，把 `effect` 属性指向 live-stream-yuv.effect。
3. 页面要能访问网关的 `worker.js`、`webgl-renderer.js`、`audio-player.js`、`audio-worklet.js`、`soft-decoder-worker.js`、`pkg/`：推荐同源部署（像 demo 一样把构建产物挂到网关 `/cocos/`）；否则在 `LiveStreamView.baseUrl` / `wsUrl` 填网关地址（跨域需网关开 CORS，module Worker 需同源或代理）。
4. 控制接口：`view.bridge.toggleMute()`（必须在用户点击里调用）、`setDecoder('auto'|'wasm')`、`setThrottle(kbps)`、`setQuality('auto'|0|1|2)`；状态在 `view.bridge.st` / `st.qoe`。
5. 视频就是普通 Sprite：可缩放、旋转、被 UI 遮挡、放进 Mask；省电模式下也是 Cocos 的 canvas 在画，不依赖 `<video>`。

## 4. cocos-demo 工程

| 文件 | 说明 |
|---|---|
| `assets/scenes/Main.scene` | Canvas + Camera + LiveVideo（Sprite + LiveStreamView）；由 cursor-agent 通过 Funplay Cocos MCP 在 3.8.8 编辑器里搭建 |
| `assets/scripts/LiveStreamBridge.ts` | 与引擎无关的播放核心（Worker / 解码 / 音频 / 时钟 / 低延迟控制） |
| `assets/scripts/LiveStreamView.ts` | Cocos 组件：VideoFrame / I420 上传到 Cocos Texture2D |
| `assets/scripts/LiveStreamDemo.ts` | 演示 HUD：标题、QoE（含 WebGL Contexts 计数）、开声 / 解码模式 / 弱网按钮，全是 Cocos UI |
| `assets/effects/live-stream-yuv.effect` | RGBA / I420 两用 Sprite effect |
| `extensions/funplay-cocos-mcp` | Cocos MCP 扩展（编辑器打开时自动启动，地址见 `temp/logs/project.log`，写在 `.cursor/mcp.json`；端口变了要同步更新） |

构建（命令行即可，不用打开编辑器窗口）：

```powershell
scripts\build-cocos.ps1
# 等价于：CocosCreator.exe --project D:\path\to\live-stream\cocos-demo --build "platform=web-mobile;debug=false;md5Cache=false"
# 退出码 36 = 构建成功；产物 cocos-demo\build\web-mobile，docker-compose 已把它只读挂到网关 /app/web/cocos
```

验证与录屏（无头 Chrome，锁屏也能跑）：

```powershell
node tools\cocos-test.mjs http://localhost:8088 test auto     # WebCodecs → RGBA Texture2D
node tools\cocos-test.mjs http://localhost:8088 test wasm     # WASM 软解 → I420 + YUV effect
node tools\cocos-test.mjs http://localhost:8088 record auto test-output\cocos-live-stream-demo.mp4
```

测试用 `Page.addScriptToEvaluateOnNewDocument` 在 Cocos 启动前包住 `HTMLCanvasElement` / `OffscreenCanvas.prototype.getContext`，统计页面创建的每个 WebGL/WebGL2 上下文并断言 **webglContextCount === 1**（唯一的一个是 Cocos `_tryInitializeDeviceSync` 在 `#GameCanvas` 上创建的 webgl2）；同时检查画面非黑且在动、HUD 刷新、1 Mbps 弱网降档与恢复、控制台 0 错误。

## 5. 已知限制

- iOS 真机省电模式、真实 OBS 推流下的 Cocos 场景还没测（目前是内置测试源 + 无头 Chrome）。
- 局域网非 HTTPS 页面没有 WebCodecs，会自动走 WASM 软解（I420 路径）。
- 只适配 Cocos 的 WebGL / WebGL2 后端；WebGPU 后端或原生平台（JSB）需要另做上传路径。
