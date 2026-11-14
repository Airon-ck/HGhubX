# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概况

HGhubX 是一个第三方视频站客户端，技术栈是 Tauri 2（Rust）加 React 19、Vite 7、Tailwind 4，支持 Windows、macOS、Linux、Android 和 iOS。仓库使用 PolyForm Noncommercial 许可证。README 的使用须知明确不做批量下载和批量抓取，不要改小或关闭封面、播放列表缓存，不要公开接口地址和直链。改动时不要违背这些约束。

## 常用命令

包管理器用 pnpm（CI 用 10）。仓库可能放在 exFAT 盘上，所以必须用 hoisted 的 node_modules，见 `pnpm-workspace.yaml` 和 `.npmrc`。

- `pnpm dev`：只启动前端 Vite，端口固定 1420
- `pnpm app:dev` / `pnpm app:build`：桌面端开发和打包，`beforeBuildCommand` 会同时生成 iOS 和 Android 图标
- `pnpm android:dev` / `pnpm android:build`
- `pnpm build`：依次跑 `tsc --noEmit`、`tsc -p tsconfig.tests.json`（会检查 `tests/` 和 `scripts/fixtures`），再跑 `vite build`。这就是前端的类型检查
- Rust 部分在 `src-tauri/` 下执行：`cargo check --all-targets`、`cargo test --lib`；跑单个测试用 `cargo test --lib <名称片段>`

### 前端测试

没有 jest 或 vitest。每个测试都是一个独立的 Node 脚本 `scripts/test-*.mjs`，脚本会用 Vite 的 `createServer` 起服务，再用 `playwright-core` 启动无头 Chromium，打开 `tests/*.html` 夹具页面。夹具页加载真实的 React 页面，Tauri IPC 是 mock 的，外部请求一律拦截。

- 跑单个测试：`pnpm test:<name>`，或者直接 `node scripts/test-xxx.mjs`（有些脚本在 package.json 里没有对应命令，比如 `test-list-pagination-audit.mjs`、`test-login-submit.mjs`）
- 首次运行需要安装浏览器：`pnpm exec playwright-core install chromium`；也可以用 `BROWSER_EXECUTABLE` 指定本机 Chrome
- `pnpm test:playback` 需要 FFmpeg 来生成 HLS 夹具，也可以用 `--media-dir` 传入现成目录。`--scenarios seek,stall,...` 只跑指定场景，完整列表看 `--help`
- 测试产物输出到 `test-results/<name>/<时间戳>/`
- CI（`.github/workflows/ci.yml`）在 `pnpm build` 之后会跑：channel-pagination、api-loading、mobile-layout、ios-ui、ios-overlays、diagnostic-copy、storage-migration、playback

## 架构

### 前后端分工

所有上游网络请求都在 Rust 侧（reqwest）完成，WebView 不直接访问上游。前端通过 `invoke` 调用 `src-tauri/src/lib.rs` 里 `generate_handler!` 注册的命令，统一封装在 `src/api.ts`，包括只读命令遇到网络失败时重试一次，写操作不重试。

- `net.rs`：上游的所有 `/api/**` 都收敛成 `POST /api/edge/request` 这一个信封入口；系统代理和证书的处理也在这里（和 WebView 的设置互不共享）
- `api.rs`：业务命令，包括登录、列表、详情、播放和互动
- `lines.rs`：线路和镜像。从发布页解析镜像列表时只把脚本当数据解析，绝不执行远端 JS
- `network_policy.rs`：严格安全模式，以及不可信目标的连接策略（FakeIP 是例外）
- `proxy.rs`：应用内的上游代理设置；`session.rs`：token 持久化；`playback_log.rs`：播放诊断日志，不能写入媒体 URL、凭据或响应体
- `downloads.rs`：下载状态单独存储，用 ffmpeg 合并分片。ffmpeg 是 `src-tauri/binaries/` 下的 macOS 二进制，通过 `tauri.conf.json` 的 resources 打包

### 本地媒体协议（改动时两边必须同步）

封面是 AES 密文，HLS 又会被 CORS 拦截，所以图片和视频都走本地协议，由 `media.rs` 负责解密、改写 m3u8 和缓存：

| 平台 | 基址 |
| --- | --- |
| Windows / Android | `http://hg.localhost` |
| macOS / iOS | `hg://localhost` |
| Linux | `http://127.0.0.1:17650`（GStreamer 拿不到自定义 scheme，所以由 `linux_http.rs` 起一个 loopback HTTP 服务） |

前端 `src/api.ts` 的 `LOCAL` 必须和 Rust 侧的 `media::LOCAL_ORIGIN` 保持一致，端口也要一致。前端用 `cover()` 和 `playlist()` 拼接这些地址。

### 前端结构

- 没有引入路由库。`src/store.tsx` 维护 `tab` 加一个页面栈 `stack` / `push` / `pop`，页面类型由 `Page` 联合类型定义，`App.tsx` 根据栈顶来渲染
- 平台判断集中在 `src/api.ts` 里：`isIos` 要排在 `isMacos` 前面判断，`isLinux` 要先排除 Android
- 播放相关代码在 `components/Feed.tsx`、`Player.tsx`、`VideoSurface.tsx`、`PlayerControls.tsx` 和 `use*Playback*.ts`，使用 hls.js；诊断逻辑在 `playbackDiagnostics.ts`，排查记录见 `docs/playback-*.md`
- 本地存储键统一用 `hghubx_*`，旧的 `hghub_*` 由 `src/storage.ts` 迁移。环境变量用 `HGHUBX_*`，同时兼容旧的 `HGHUB_*`

### 版本号

只在 `package.json` 里维护。Vite 构建时把它注入为 `__APP_VERSION__`；发布时 CI 用 `scripts/set-version.mjs` 按 tag 改写版本号。`rules/` 目录是给 Mihomo 等工具用的分流规则，新增上游域名时要同步更新。
