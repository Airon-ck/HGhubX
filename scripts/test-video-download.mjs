// 真实下载后端使用本地媒体、独立临时目录；界面测试使用真实组件和模拟 IPC。
import assert from "node:assert/strict";
import { createServer as httpServer } from "node:http";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, copyFile, readdir } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { dirname, resolve, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const date = new Date().toISOString().replace(/[:.]/g, "-");
const output = join(root, "test-results", "video-download", date + "-" + process.pid);
await mkdir(output, { recursive: true });
const ui = process.argv.includes("--ui");
const report = { environment: ui ? "本地浏览器与模拟 Tauri IPC" : "真实 Rust 下载和本地 HTTP 媒体", checks: [], errors: [] };
const tool = join(root, "src-tauri", "binaries", "ffmpeg-universal-apple-darwin");
const probe = process.env.FFPROBE_PATH || "ffprobe";
const fixtures = join(output, "media");
const sockets = new Set();
const requests = [];
let server, vite, browser;

async function prepare() {
  await mkdir(fixtures);
  const source = process.env.DOWNLOAD_MEDIA_DIR;
  if (source) {
    for (const name of await readdir(source)) {
      if (/^(hi)?seg\d+\.ts$|^(list|high)\.m3u8$|^hevc(?:seg\d+\.m4s|init\.mp4|\.m3u8)$/.test(name)) {
        await copyFile(join(source, name), join(fixtures, name));
      }
    }
  } else {
    for (const [size, stem, list] of [["320x180", "seg", "list"], ["640x360", "hiseg", "high"]]) {
      execFileSync(process.env.FFMPEG_PATH || "ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=" + size + ":rate=15",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
        "-t", "90", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30",
        "-c:a", "aac", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
        "-hls_segment_filename", join(fixtures, stem + "%03d.ts"), join(fixtures, list + ".m3u8"),
      ], { stdio: "pipe", timeout: 60000 });
    }
  }
  const run = args => execFileSync(tool, ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "pipe", timeout: 30000 });
  const video = join(fixtures, "video.mp4");
  run(["-i", join(fixtures, "list.m3u8"), "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", video]);
  for (const [kind, track] of [["ranged", "0"], ["v", "0:v:0"], ["a", "0:a:0"]]) {
    const path = join(fixtures, kind + ".mp4");
    run(["-i", video, "-map", track, "-c", "copy", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", path]);
    const bytes = await readFile(path);
    let offset = 0;
    while (offset + 8 <= bytes.length && bytes.toString("ascii", offset + 4, offset + 8) !== "moof") {
      const size = bytes.readUInt32BE(offset);
      assert(size >= 8);
      offset += size;
    }
    assert(offset + 8 < bytes.length);
    await writeFile(join(fixtures, kind + ".m3u8"), [
      "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:91",
      '#EXT-X-MAP:URI="' + kind + '.mp4",BYTERANGE="' + offset + '@0"',
      "#EXTINF:90,", "#EXT-X-BYTERANGE:" + (bytes.length - offset) + "@" + offset,
      kind + ".mp4", "#EXT-X-ENDLIST", "",
    ].join("\n"));
  }
  await writeFile(join(fixtures, "master.m3u8"), [
    "#EXTM3U", '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="main",DEFAULT=YES,AUTOSELECT=YES,URI="a.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180,AUDIO="audio"', "v.m3u8", "",
  ].join("\n"));
  await writeFile(join(fixtures, "qualities.m3u8"), [
    "#EXTM3U", "#EXT-X-STREAM-INF:BANDWIDTH=550000,RESOLUTION=320x180", "list.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360", "high.m3u8", "",
  ].join("\n"));

  const key = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
  await writeFile(join(fixtures, "key.bin"), key);
  for (const [n, iv] of [[0, 7], [1, 9]]) {
    execFileSync("/usr/bin/openssl", [
      "enc", "-aes-128-cbc", "-K", key.toString("hex"), "-iv", iv.toString(16).padStart(32, "0"),
      "-in", join(fixtures, "seg00" + n + ".ts"), "-out", join(fixtures, "enc" + n + ".ts"),
    ]);
  }
  await writeFile(join(fixtures, "encrypted.m3u8"), [
    "#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:7",
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"', "#EXTINF:2,", "enc0.ts",
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000009',
    "#EXTINF:2,", "enc1.ts", "#EXT-X-ENDLIST", "",
  ].join("\n"));

  server = httpServer(async (req, res) => {
    let timer;
    res.on("close", () => clearInterval(timer));
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      let name = basename(url.pathname);
      if (["/hls", "/seg"].includes(url.pathname)) name = basename(new URL(url.searchParams.get("u")).pathname);
      const route = name;
      if (["slow.mp4", "wrong-range", "no-range.mp4"].includes(route)) name = "video.mp4";
      if (name === "master.m3u8" && ui) name = "qualities.m3u8";
      const body = await readFile(join(fixtures, name));
      let start = 0, end = body.length - 1, status = 200;
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      if (match && route !== "no-range.mp4") {
        start = Number(match[1]);
        if (start >= body.length) {
          res.writeHead(416, { "Content-Range": "bytes */" + body.length }).end();
          return;
        }
        if (match[2]) end = Number(match[2]);
        status = 206;
      }
      if (route === "wrong-range") { start = 8; end = 12; status = 206; }
      const headers = {
        "Content-Type": name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : name.endsWith(".mp4") ? "video/mp4" : "application/octet-stream",
        "Content-Length": end - start + 1,
        "ETag": '"' + createHash("sha256").update(body).digest("hex") + '"',
        "Access-Control-Allow-Origin": "*",
      };
      if (status === 206) headers["Content-Range"] = "bytes " + start + "-" + end + "/" + body.length;
      requests.push({ path: url.pathname, range: req.headers.range || null, status });
      res.writeHead(status, headers);
      if (route === "slow.mp4") {
        let offset = start;
        res.flushHeaders();
        timer = setInterval(() => {
          const last = Math.min(end + 1, offset + 32768);
          res.write(body.subarray(offset, last));
          offset = last;
          if (offset > end) { clearInterval(timer); res.end(); }
        }, 100);
      } else {
        res.end(body.subarray(start, end + 1));
      }
    } catch {
      res.writeHead(404).end();
    }
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  return "http://127.0.0.1:" + server.address().port;
}

async function backend(origin) {
  const haveHevc = (await readdir(fixtures)).includes("hevc.m3u8");
  const env = {
    ...process.env,
    HGHUBX_STRICT: "0",
    HGHUBX_HEVC_FIXTURE: haveHevc ? "1" : "0",
    HGHUBX_DOWNLOAD_FIXTURE_URL: origin,
    HGHUBX_DOWNLOAD_TEST_REPORT: join(output, "backend.json"),
  };
  const log = createWriteStream(join(output, "backend.log"));
  const child = spawn("cargo", [
    "test", "--manifest-path", join(root, "src-tauri", "Cargo.toml"), "--lib", "--locked",
    "downloads::tests::fixture_download_pipeline", "--", "--ignored", "--exact", "--test-threads=1",
  ], { cwd: root, env });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  await new Promise(resolve => log.end(resolve));
  assert.equal(code, 0, "后端测试失败，见 " + join(output, "backend.log"));
  const result = JSON.parse(await readFile(env.HGHUBX_DOWNLOAD_TEST_REPORT, "utf8"));
  report.checks.push(...result.checks);
  const outputs = [["plain", 90], ["encrypted", 4], ["separate", 90], ["byterange", 90]];
  if (haveHevc) outputs.push(["hevc", 4]);
  for (const [name, duration] of outputs) {
    const file = join(output, name + ".mp4");
    const info = JSON.parse(execFileSync(probe, [
      "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:format=duration", "-of", "json", file,
    ], { encoding: "utf8" }));
    assert(info.streams.some(stream => stream.codec_type === "video"));
    assert(info.streams.some(stream => stream.codec_type === "audio"));
    if (name === "hevc") assert(info.streams.some(stream => stream.codec_name === "hevc"));
    assert(Math.abs(Number(info.format.duration) - duration) < 1, name + " duration " + info.format.duration);
  }
  execFileSync("/usr/bin/arch", [
    "-x86_64", tool, "-v", "error", "-y", "-i", join(output, "plain.mp4"), "-c", "copy", "-f", "mp4", join(output, "intel-remux.mp4"),
  ], { stdio: "pipe", timeout: 30000 });
  report.checks.push("输出音视频轨与时长校验，x86_64 FFmpeg 实际封装");
  assert(requests.some(request => request.range));
  assert(requests.some(request => request.path === "/no-range.mp4" && request.range && request.status === 200));
  await writeFile(join(output, "requests.json"), JSON.stringify(requests, null, 2));
}

function installDownloadFixture(native) {
  window.isTauri = native;
  const prefs = JSON.parse(localStorage.getItem("hghubx_app_v1") || "{}");
  localStorage.setItem("hghubx_app_v1", JSON.stringify({ ...prefs, preferHevc: false }));
  const fixture = {
    calls: [],
    cancelSave: false,
    holdSave: false,
    tasks: Array.from({ length: 27 }, (_, i) => ({
      id: String(i + 1), title: "样本 " + (i + 1), video_id: i + 1, ep: 1,
      source: "main", height: null, status: i === 0 ? "downloading" : "completed",
      destination: "/fixture/video-" + (i + 1) + ".mp4",
      bytes: 50, total: 100, parts: 0, total_parts: 0, error: null,
    })),
  };
  window.downloadFixture = fixture;
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command.startsWith("download_")) fixture.calls.push({ command, args });
    if (command === "download_list") return structuredClone(fixture.tasks);
    if (command === "download_add") {
      if (fixture.holdSave) await new Promise(resolve => { fixture.releaseSave = resolve; });
      if (fixture.cancelSave) return null;
      const task = {
        ...fixture.tasks[0], id: "new", status: "queued", title: args.title,
        video_id: args.videoId, ep: args.ep, height: args.height, source: args.source,
      };
      fixture.tasks.unshift(task);
      return task;
    }
    if (command === "download_action") {
      const task = fixture.tasks.find(item => item.id === args.id);
      if (args.action === "reveal" && fixture.revealError) throw fixture.revealError;
      if (args.action === "pause") task.status = "paused";
      else if (args.action === "resume") task.status = "downloading";
      else if (args.action === "cancel") task.status = "cancelled";
      else if (args.action === "remove") fixture.tasks = fixture.tasks.filter(item => item !== task);
      return null;
    }
    return invoke(command, args);
  };
}

async function browserChecks(mediaOrigin) {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  await vite.listen();
  const site = vite.resolvedUrls.local[0];
  const fixtures = JSON.stringify({ theme: "dark", titles: ["本地下载样本"] });
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.BROWSER_EXECUTABLE || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const macUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
  const open = async (userAgent, native) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, userAgent });
    await context.addInitScript({ content: '(' + installFixture.toString() + ')(' + fixtures + ');(' + installDownloadFixture.toString() + ')(' + native + ');' });
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(site).origin || url.origin === mediaOrigin) return route.continue();
      if (url.protocol === "hg:" && url.pathname === "/img") return route.fulfill({ status: 404, body: "" });
      if (url.origin === "http://hg.localhost") {
        return route.continue({ url: new URL(url.pathname + url.search, mediaOrigin).href });
      }
      report.errors.push("意外请求 " + url.origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    return { context, page };
  };
  const { context, page } = await open(macUA, true);
  const profile = new URL("/tests/ui-feedback.html", site);
  const player = new URL("/tests/player-seek.html", site);
  player.searchParams.set("proxy", mediaOrigin);
  const dialog = page.getByRole("dialog", { name: "下载管理" });
  const calls = command => page.evaluate(command => window.downloadFixture.calls.filter(call => call.command === command), command);

  await page.goto(profile.href);
  await page.getByRole("button", { name: "下载管理", exact: true }).click();
  await dialog.getByText("样本 1", { exact: true }).waitFor();
  const original = await page.evaluate(() => localStorage.getItem("hghubx_source_library_v1"));
  await dialog.getByRole("button", { name: "下一页", exact: true }).click();
  await dialog.getByText("样本 27", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "上一页", exact: true }).click();
  await dialog.getByRole("button", { name: "打开位置 样本 2", exact: true }).click();
  assert((await calls("download_action")).some(call => call.args.id === "2" && call.args.action === "reveal"));
  await dialog.getByRole("button", { name: "暂停 样本 1", exact: true }).click();
  await dialog.getByRole("button", { name: "继续 样本 1", exact: true }).click();
  const previousActions = (await calls("download_action")).length;
  await dialog.getByRole("button", { name: "取消 样本 1", exact: true }).click();
  assert.equal((await calls("download_action")).length, previousActions);
  await dialog.getByRole("button", { name: "确认取消 样本 1", exact: true }).click();
  await dialog.getByRole("button", { name: "移除记录 样本 1", exact: true }).waitFor();
  assert.deepEqual((await calls("download_action")).map(call => call.args.action), ["reveal", "pause", "resume", "cancel"]);
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_source_library_v1")), original);
  await dialog.getByRole("button", { name: "关闭下载管理", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  const expectedPolls = (await calls("download_list")).length;
  await page.waitForTimeout(1350);
  assert.equal((await calls("download_list")).length, expectedPolls);
  report.checks.push("个人页下载管理可分页、定位 Finder、暂停续传和二次确认取消，关闭后停止轮询");

  await page.goto(player.href);
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await page.mouse.move(500, 350);
  const openDownload = page.getByRole("button", { name: "下载视频", exact: true });
  await openDownload.click();
  const save = dialog.getByRole("button", { name: "选择位置并下载", exact: true });
  assert.equal(await dialog.getByLabel("剧集", { exact: true }).inputValue(), "1");
  await page.evaluate(() => { window.downloadFixture.holdSave = true; window.downloadFixture.cancelSave = true; });
  await save.evaluate(button => { button.click(); button.click(); });
  await page.waitForFunction(() => typeof window.downloadFixture.releaseSave === "function");
  assert.deepEqual((await calls("download_add")).map(call => call.args), [{
    videoId: 991, ep: 1, title: "Seek fixture", source: "main", height: null, qualityId: null, expectedSourceId: "fixture-source", episodeLabel: "第1集",
  }]);
  await page.evaluate(() => window.downloadFixture.releaseSave());
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.textContent === "选择位置并下载" && !button.disabled));
  assert.equal(await page.evaluate(() => window.downloadFixture.tasks.length), 27);
  await page.evaluate(() => window.dispatchEvent(new Event("hg:line-changed")));
  await dialog.waitFor({ state: "detached" });
  report.checks.push("真实播放器入口只传剧集和视频源身份，保存防重复，取消不建任务，切线路关闭旧面板");

  player.searchParams.set("quality", "1");
  player.searchParams.set("swipe-ep", "1");
  await page.goto(player.href);
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await page.mouse.move(510, 350);
  await page.locator(".player-quality-btn[aria-haspopup=menu]").click();
  await page.getByRole("menuitemradio", { name: /360p/i }).click();
  await openDownload.click();
  const quality = dialog.getByLabel("下载清晰度", { exact: true });
  assert.equal(await quality.inputValue(), "360p");
  await save.click();
  await dialog.getByText("已加入下载", { exact: true }).waitFor();
  assert.equal((await calls("download_add"))[0].args.height, 360);
  report.checks.push("播放器手动档位继承至下载面板，并提交对应的分辨率");
  await context.close();

  for (const [userAgent, native] of [[macUA, false], [macUA.replace("Macintosh; Intel Mac OS X 14_0", "Windows NT 10.0; Win64; x64"), true]]) {
    const other = await open(userAgent, native);
    await other.page.goto(profile.href);
    await other.page.getByRole("heading", { name: "我的", exact: true }).waitFor();
    assert.equal(await other.page.getByRole("button", { name: "下载管理", exact: true }).count(), 0);
    await other.context.close();
  }
  report.checks.push("普通浏览器与非 macOS 宿主隐藏下载入口");

  const localized = await open(macUA, true);
  const localizedPage = localized.page;
  await localizedPage.goto(profile.href);
  await localizedPage.getByRole("button", { name: "下载管理", exact: true }).waitFor();
  await localizedPage.evaluate(() => {
    const fixture = window.downloadFixture;
    Object.assign(fixture.tasks[0], { status: "failed", error: "error.downloadQualityUnavailable" });
    Object.assign(fixture.tasks[2], { status: "failed", error: '@@i18n:["error.downloadServerHttp","503"]' });
    Object.assign(fixture.tasks[3], { status: "failed", error: "下载记录损坏，原文件已保留" });
    fixture.revealError = "error.downloadCompletedFileMissing";
  });
  await localizedPage.getByRole("button", { name: "下载管理", exact: true }).click();
  await localizedPage.getByText("样本 1", { exact: true }).waitFor();
  const setLocale = locale => localizedPage.evaluate(async value => {
    const i18n = await import("/src/shared/i18n/index.ts");
    await i18n.setLocale(value);
  }, locale);
  await setLocale("en");
  const expectText = text => localizedPage.getByText(text, { exact: true }).waitFor({ timeout: 4500 });
  await expectText("The selected quality is no longer available. Choose another quality.");
  await expectText("The download server returned HTTP 503.");
  await expectText("The download records are corrupt. The original file was kept.");
  await localizedPage.getByRole("button", { name: "Show 样本 2 in Finder", exact: true }).click();
  await expectText("The downloaded file no longer exists.");
  await setLocale("zh-TW");
  await expectText("下載伺服器傳回 HTTP 503。");
  await expectText("已下載的檔案不存在。");
  await setLocale("zh-CN");
  await expectText("下载服务器返回 HTTP 503");
  await expectText("完成文件不存在");
  await localized.context.close();
  report.checks.push("下载失败、HTTP 状态、旧任务错误及 Finder 失败在三套官方语言间即时切换");

  assert.deepEqual(report.errors, []);
}

try {
  const origin = await prepare();
  if (ui) await browserChecks(origin);
  else await backend(origin);
  report.passed = true;
  console.log("PASS " + report.checks.length + " 项下载验证");
} catch (error) {
  report.passed = false;
  report.error = String(error.stack || error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite?.close();
  for (const socket of sockets) socket.destroy();
  if (server) await new Promise(done => server.close(done));
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log("Artifacts: " + output);
}
