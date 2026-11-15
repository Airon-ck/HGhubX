// Local-only headless playback checks. No upstream APIs, credentials or Tauri IPC are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createServer as createViteServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: args } = parseArgs({ options: {
  "media-dir": { type: "string" }, output: { type: "string" }, "browser-executable": { type: "string" },
  scenarios: { type: "string", default: "seek,legacy,stall,lifecycle,mms,gesture,proxy,pip,quality,fullscreen,diagnostic-queue,retry,covers" }, help: { type: "boolean" },
} });
if (args.help) {
  console.log("pnpm test:playback [--media-dir DIR] [--output NEW_DIR] [--browser-executable PATH] [--scenarios seek,legacy,stall,lifecycle,mms,gesture,proxy,pip,quality,fullscreen,diagnostic-queue,retry,covers]");
  process.exit(0);
}
const scenarios = args.scenarios.split(",");
assert(scenarios.length && scenarios.every(s => ["seek", "legacy", "stall", "lifecycle", "mms", "gesture", "proxy", "pip", "quality", "fullscreen", "diagnostic-queue", "retry", "covers"].includes(s)), "Unknown scenario");
const output = resolve(args.output || join(root, "test-results", "playback", new Date().toISOString().replace(/[:.]/g, "-")));
await mkdir(dirname(output), { recursive: true });
await mkdir(output); // Refuse to overwrite artifacts from an earlier run.
const jsonl = (file, entry) => appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
const report = { started: new Date().toISOString(), platform: process.platform, browser: "chromium", transport: "browser fixture; not Tauri/WKWebView", output, cases: [] };
let temporaryMedia, vite, media, browser;
let nextRequest = 0;
let segmentGate = null;
let rejectSegments = false;
let rejectedSegments = 0;
const requests = new Set();
// hls.js 的 worker/XHR 会直接请求 Linux 本机媒体代理；测试里统一映射到临时 fixture server。
const fixtureMediaOrigins = new Set(["http://127.0.0.1:17650", "http://hg.localhost"]);
const fixtureMediaUrl = raw => {
  const url = new URL(raw);
  return fixtureMediaOrigins.has(url.origin) ? new URL(`${url.pathname}${url.search}`, report.media).href : raw;
};

async function serveMedia(dir) {
  const manifest = await readFile(join(dir, "list.m3u8"), "utf8");
  assert(manifest.startsWith("#EXTM3U") && manifest.includes("#EXT-X-ENDLIST"), "Expected a local VOD HLS fixture");
  const server = createHttpServer(async (req, res) => {
    const started = performance.now(), request = ++nextRequest;
    const url = new URL(req.url, "http://localhost");
    let status = 200, bytes = 0, fragment;
    res.on("close", () => jsonl(join(output, "media-server.jsonl"), { request, route: url.pathname, fragment, status, bytes, elapsed_ms: Math.round(performance.now() - started), aborted: !res.writableFinished }));
    try {
      let body, kind;
      if (url.pathname === "/seg" && segmentGate) await segmentGate;
      if (url.pathname === "/seg" && rejectSegments) {
        rejectedSegments++; status = 503;
        res.writeHead(status, { "Access-Control-Allow-Origin": "*" }); res.end("fixture: segment unavailable"); return;
      }
      const target = url.searchParams.has("u") ? basename(new URL(url.searchParams.get("u")).pathname) : "list.m3u8";
      const playlistBody = text => Buffer.from(text.split("\n").map(line => !line || line.startsWith("#") ? line :
        `http://hg.localhost/seg?u=${encodeURIComponent(`https://media.fixture.invalid/${line.trim()}`)}`).join("\n"));
      if (url.pathname === "/img") {
        assert(/^99[123]\.svg$/.test(target));
        const color = { "991.svg": "#d33", "992.svg": "#3a5", "993.svg": "#36c" }[target];
        body = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="500"><rect width="300" height="500" fill="${color}"/></svg>`); kind = "image/svg+xml";
      } else if (url.pathname === "/hls" || url.pathname === "/seg" && target.endsWith(".m3u8")) {
        assert(["list.m3u8", "high.m3u8", "master.m3u8"].includes(target));
        const text = target === "master.m3u8"
          ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=550000,RESOLUTION=320x180,CODECS="avc1.42c00c,mp4a.40.2"\nlist.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2"\nhigh.m3u8\n'
          : await readFile(join(dir, target), "utf8");
        body = playlistBody(text); kind = "application/vnd.apple.mpegurl";
      } else if (url.pathname === "/seg") {
        fragment = target;
        assert(/^(hi)?seg\d+\.ts$/.test(fragment), "Unexpected fixture segment");
        await new Promise(done => setTimeout(done, 120));
        body = await readFile(join(dir, fragment)); kind = "video/mp2t";
      } else { status = 404; body = Buffer.from("not found"); kind = "text/plain"; }
      bytes = body.length;
      res.writeHead(status, { "Content-Type": kind, "Content-Length": bytes, "Access-Control-Allow-Origin": "*" });
      res.end(body);
    } catch {
      status = 404; res.writeHead(status); res.end("fixture error");
    }
  });
  server.on("connection", socket => { requests.add(socket); socket.on("close", () => requests.delete(socket)); });
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  return server;
}

const getLogs = page => page.evaluate(async () => { await window.playerSeekFixture.flushLogs(); return window.playerSeekFixture.logs; });
async function waitLog(page, event, source) {
  await page.waitForFunction(({ event, source }) => window.playerSeekFixture.logs.some(e => e.event === event && (!source || e.data.source === source)), { event, source });
  return getLogs(page);
}
async function clickProgress(page, fraction) {
  const input = page.getByRole("slider", { name: "播放进度" });
  await input.scrollIntoViewIfNeeded();
  const r = await input.boundingBox(); assert(r, "Seekbar missing");
  await page.mouse.click(r.x + r.width * fraction, r.y + r.height / 2);
}
async function loadPlayer(page, legacy = false, extra = "") {
  await page.goto(`${report.ui}/tests/player-seek.html?diagnostics=1&proxy=${encodeURIComponent(report.media)}${legacy ? "&legacy=1" : ""}${extra}`);
  await page.waitForFunction(() => document.querySelector("video")?.currentTime > 1);
}
async function speedMenuKeyboardChecks(page, paused) {
  const trigger = page.getByRole("button", { name: "倍速", exact: true });
  const menu = page.getByRole("menu", { name: "播放速度", exact: true });
  const assertFocus = async selector => {
    await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), selector);
  };
  const assertMediaState = async () => {
    assert.equal(await page.locator("video").evaluate(video => video.paused), paused, "Menu keys must preserve playback pause state");
  };
  const open = async key => {
    await trigger.focus();
    await page.keyboard.press(key);
    await menu.waitFor({ state: "visible" });
    await assertFocus('.player-speed-menu [aria-checked="true"]');
    await assertMediaState();
  };
  const assertSelection = async rate => {
    await page.waitForFunction(rate => document.querySelector("video").playbackRate === rate, rate);
    await menu.waitFor({ state: "detached" });
    await assertFocus(".player-speed");
    await assertMediaState();
  };

  // These keys reach the real Feed, so leaking Space would toggle the video.
  await open("Space");
  await page.keyboard.press("Home");
  await assertFocus('.player-speed-menu button:first-of-type');
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.locator(":focus").innerText(), "0.75x");
  await page.keyboard.press("End");
  await assertFocus('.player-speed-menu button:last-of-type');
  await page.keyboard.press("ArrowUp");
  assert.equal(await page.locator(":focus").innerText(), "1.5x");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Space");
  await assertSelection(2);

  await open("Enter");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await assertSelection(.75);

  await open("Space");
  await page.keyboard.press("Escape");
  await assertSelection(.75);

  await open("Enter");
  await page.keyboard.press("Tab");
  await menu.waitFor({ state: "detached" });
  await assertFocus(".player-volume > button");
  await assertMediaState();

  // Restore normal speed without mouse activation and preserve a useful focus.
  await open("Space");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await assertSelection(1);
}
async function coverChecks(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await loadPlayer(page, false, "&covers=1");
  const sections = page.locator('.player-root .no-bar > section');
  const image = index => sections.nth(index).locator('[data-ui="image-frame"] img');
  const sourceId = async index => {
    const src = await image(index).getAttribute('src');
    return src ? new URL(new URL(src).searchParams.get('u')).pathname : '';
  };
  assert.equal(await sourceId(1), '', '下一项详情未到时应占位，不能使用当前991封面');
  const scroll = async index => {
    await page.locator('.player-root .no-bar').evaluate((box, index) => {
      box.style.scrollSnapType = 'none'; box.scrollTop = index * box.clientHeight; box.dispatchEvent(new Event('scroll', { bubbles:true }));
    }, index);
    await page.waitForTimeout(220);
  };
  await scroll(1);
  await page.waitForFunction(() => document.querySelectorAll('.player-root section')[1].querySelector('[data-ui="image-frame"]'));
  assert.equal(await sourceId(1), '', '切到992但详情仍未到时保持占位');
  await scroll(2);
  await page.evaluate(() => window.playerSeekFixture.releaseDetail(992));
  await page.waitForTimeout(100);
  assert.equal(await sourceId(2), '', '992迟到响应不能变成993的封面');
  await page.evaluate(() => window.playerSeekFixture.releaseDetail(993));
  await page.waitForFunction(() => {
    const img = document.querySelectorAll('.player-root section')[2].querySelector('[data-ui="image-frame"] img');
    return img?.naturalWidth > 0 && img.src.includes('993.svg');
  });
  assert.equal(await sourceId(2), '/993.svg');
  await scroll(1);
  await page.waitForFunction(() => document.querySelectorAll('.player-root section')[1].querySelector('img')?.src.includes('992.svg'));
  assert.equal(await sourceId(1), '/992.svg');
  await scroll(0);
  await page.waitForFunction(() => document.querySelector('video')?.poster.includes('991.svg'));
  assert.equal(await sourceId(1), '/992.svg', '回到991后，邻接项仍使用自己的缓存封面');
  return { distinct_covers: 3, slow_details_placeholder: true, stale_details_isolated: true, cached_return_correct: true };
}

async function fullscreenChecks(page) {
  const checks = [];
  for (const mode of ["button", "rotation"]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await loadPlayer(page, false, "&fullscreen=1");
    for (const target of [1, 2]) {
      await page.evaluate(({ target, mode }) => {
        const box = document.querySelector('.player-root .no-bar');
        box.style.scrollSnapType = 'none';
        box.scrollTop = target * box.clientHeight;
        box.dispatchEvent(new Event('scroll', { bubbles: true }));
        if (mode === 'button') {
          box.querySelectorAll('section')[target].querySelector('button[aria-label="全屏"]').click();
        } else {
          Object.defineProperty(window, 'innerWidth', { configurable: true, value: 844 });
          Object.defineProperty(window, 'innerHeight', { configurable: true, value: 390 });
          window.dispatchEvent(new Event('orientationchange'));
        }
      }, { target, mode });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const initial = await page.locator('.player-root .no-bar > section').evaluateAll(sections => sections.findIndex(s => !s.classList.contains('hidden')));
      assert.equal(initial, target, `${mode}: 进入全屏时立即锁定可见视频`);
      await page.getByRole('button', { name: '退出全屏', exact: true }).waitFor();
      await page.waitForTimeout(400);
      const active = await page.locator('.player-root .no-bar > section').evaluateAll(sections => sections.findIndex(s => !s.classList.contains('hidden')));
      assert.equal(active, target, `${mode}: 全屏必须保持当前可见视频，旧滚动回调不能切剧`);
      if (mode === 'button') await page.getByRole('button', { name: '退出全屏', exact: true }).click();
      else await page.evaluate(() => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
        window.dispatchEvent(new Event('orientationchange'));
      });
      await page.getByRole('button', { name: '退出全屏', exact: true }).waitFor({ state: 'detached' });
      await page.waitForTimeout(450);
      assert.equal(await page.locator('.player-root .no-bar').evaluate(box => Math.round(box.scrollTop / box.clientHeight)), target, '退出全屏后保持列表位置');
    }
    checks.push(`${mode}：150ms 内进入第二/第三条，全屏及退出后索引不变`);
  }
  return { checks, native_orientation_verified: false };
}

async function gestureChecks(page) {
  await loadPlayer(page);
  const video = page.locator('video');
  const tap = () => page.evaluate(() => {
    const surface = document.querySelector('video').parentElement.parentElement;
    const bounds = surface.getBoundingClientRect();
    for (const type of ['pointerdown','pointerup']) surface.dispatchEvent(new PointerEvent(type, {
      bubbles:true, pointerId:91, pointerType:'touch', button:0, clientX:bounds.x+100, clientY:bounds.y+100,
    }));
  });
  const clean = () => page.locator('.player-root').getAttribute('data-clean');
  const start = Date.now();
  await tap();
  await page.waitForFunction(() => document.querySelector('.player-root')?.dataset.clean === 'true');
  const singleTapMs = Date.now()-start;
  assert(singleTapMs < 230, 'First tap must update before the old double-tap waiting window');
  await page.waitForTimeout(250);
  await tap();
  await page.waitForFunction(() => document.querySelector('.player-root')?.dataset.clean === 'false');
  await page.waitForTimeout(250);
  const wasPaused = await video.evaluate(v=>v.paused);
  await tap(); await tap();
  await page.waitForFunction(paused => document.querySelector('video').paused !== paused, wasPaused);
  assert.equal(await clean(), 'false', 'Double tap restores chrome and toggles playback once');
  return {singleTapMs};
}

async function seekChecks(page, legacy) {
  await loadPlayer(page, legacy);
  await clickProgress(page, .1);
  assert.equal((await getLogs(page)).length, 0, "Default-off must not record seeks");
  await page.getByRole("button", { name: "诊断设置", exact: true }).click();
  await page.getByRole("switch", { name: "播放诊断日志", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="播放诊断日志"]').getAttribute("aria-checked") === "true");
  await page.getByRole("button", { name: "诊断设置", exact: true }).click();
  await clickProgress(page, .8);
  let logs = await waitLog(page, "seek.resumed");
  const first = logs.find(e => e.event === "seek.request" && e.data.source === `${legacy ? "legacy" : "desktop"}_click`);
  assert(first, "Actual click must request a seek");
  for (const event of ["seek.input.down", "seek.input.change", "seek.input.up", "seek.assigned", "media.seeking", "media.seeked"]) assert(logs.some(e => e.event === event), event);
  assert(logs.some(e => e.event === "seek.resumed" && e.data.seek === first.data.seek), "Click must recover a frame with matching seek ID");

  const before = logs.length;
  const r = await page.getByRole("slider", { name: "播放进度" }).boundingBox();
  const current = await page.locator("video").evaluate(v => v.currentTime / v.duration);
  await page.mouse.move(r.x + r.width * current, r.y + r.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(r.x + r.width * (current + (.45 - current) * i / 12), r.y + r.height / 2);
    await page.waitForTimeout(30);
  }
  const duringDrag = (await getLogs(page)).slice(before);
  assert.equal(duringDrag.filter(e => e.event === "seek.request").length, 0, "Pointer movement must only preview, without seeking");
  assert(duringDrag.filter(e => e.event === "seek.input.change" && e.data.input === "drag").length > 1, "Drag must keep logging preview positions");
  const preview = await page.getByRole("slider", { name: "播放进度" }).inputValue();
  assert(Math.abs(Number(preview) - 40.5) < .5, "Seekbar must preview the target before release");
  await page.mouse.up();
  await page.waitForFunction(n => window.playerSeekFixture.logs.slice(n).some(e => e.event === "seek.resumed"), before);
  logs = (await getLogs(page)).slice(before);
  const drags = logs.filter(e => e.event === "seek.request" && e.data.source === `${legacy ? "legacy" : "desktop"}_drag`);
  assert.equal(drags.length, 1, "A whole drag must commit exactly one seek on release");
  const last = drags.at(-1);
  assert(logs.some(e => e.event === "seek.input.up" && e.data.input === "drag"));
  assert(logs.some(e => e.event === "seek.resumed" && e.data.seek === last.data.seek), "Final drag target must recover a frame");
  const fragments = (await getLogs(page)).filter(e => e.event === "hlsFragLoading" || e.event === "hlsFragLoaded");
  assert(fragments.some(e => e.event === "hlsFragLoading" && e.data.load_ms === null), "Incomplete downloads must have unknown duration");
  for (const { data } of fragments) {
    for (const key of ["load_ms", "first_byte_ms"]) {
      assert(data[key] === null || data[key] >= 0, "Fragment timings must never be negative");
    }
  }

  if (!legacy) await speedMenuKeyboardChecks(page, false);

  await page.getByRole("button", { name: "暂停", exact: true }).click();
  await clickProgress(page, .6);
  logs = await waitLog(page, "seek.ready");
  assert(await page.locator("video").evaluate(v => v.paused), "Paused seek must stay paused");
  const keyboardBefore = logs.length;
  await page.getByRole("slider", { name: "播放进度" }).focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(n => window.playerSeekFixture.logs.slice(n).some(e => e.event === "seek.ready"), keyboardBefore);
  assert((await getLogs(page)).slice(keyboardBefore).some(e => e.event === "seek.request" && e.data.source.endsWith("_keyboard")), "Native keyboard seek must still work");
  assert(await page.locator("video").evaluate(v => v.paused), "Keyboard seek must preserve pause");
  if (!legacy) await speedMenuKeyboardChecks(page, true);

  // Page changes during capture must cancel the preview rather than seek the hidden player.
  const cancelledBefore = (await getLogs(page)).length;
  const cancelBox = await page.getByRole("slider", { name: "播放进度" }).boundingBox();
  await page.mouse.move(cancelBox.x + cancelBox.width * .3, cancelBox.y + cancelBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(cancelBox.x + cancelBox.width * .7, cancelBox.y + cancelBox.height / 2);
  await page.evaluate(() => window.playerSeekFixture.setActive(false));
  await page.waitForFunction(() => document.querySelector('input[aria-label="播放进度"]').disabled);
  await page.mouse.up();
  const cancelled = (await getLogs(page)).slice(cancelledBefore);
  assert(cancelled.some(e => e.event === "seek.input.cancel"), "Deactivation must cancel the drag");
  assert(!cancelled.some(e => e.event === "seek.request"), "Cancelled drag must not commit a seek");
  await page.evaluate(() => window.playerSeekFixture.setActive(true));
  await page.waitForFunction(() => !document.querySelector('input[aria-label="播放进度"]').disabled);
  assert(await page.locator("video").evaluate(v => v.paused), "Returning must preserve manual pause");
  await page.evaluate(() => window.playerSeekFixture.setLogging(false));
  const count = (await getLogs(page)).length;
  await clickProgress(page, .2); await page.waitForTimeout(350);
  assert.equal((await getLogs(page)).length, count, "Disabled logging must stop recording");
  await page.evaluate(() => { window.playerSeekFixture.rejectLoggingSave = true; });
  const rejected = await page.evaluate(() => window.playerSeekFixture.setLogging(true).then(() => false, () => true));
  assert(rejected, "Failed persistence must reject");
  await clickProgress(page, .3);
  assert.equal((await getLogs(page)).length, count, "Failed persistence must keep logging disabled");
  return { click_ms: logs.find(e => e.event === "seek.resumed" && e.data.seek === first.data.seek)?.data.elapsed_ms, drag_requests: drags.length,
    ...(!legacy ? { speed_menu_keyboard: { playing_preserved: true, paused_preserved: true, activation: ["Space", "Enter"], navigation: ["ArrowUp", "ArrowDown", "Home", "End"], exit: ["Escape", "Tab"], focus_restored: true } } : {}) };
}
async function diagnosticQueueChecks(page) {
  await loadPlayer(page);
  await page.evaluate(async () => { await window.playerSeekFixture.setLogging(true); await window.playerSeekFixture.flushLogs(); });
  const before = (await getLogs(page)).length;
  await page.evaluate(async () => { window.playerSeekFixture.diagnosticBurst(); await window.playerSeekFixture.flushLogs(); });
  const entries = (await getLogs(page)).slice(before);
  assert(entries.length <= 512, "诊断批次必须保持有界");
  for (const event of ["seek.request", "seek.timeout", "seek.resumed"]) {
    assert(entries.some(e => e.event === event && e.data.queue_test && e.data.seek === 999), `${event} 不得被普通高频事件淘汰`);
  }
  assert(entries.some(e => e.event === "queue.dropped" && e.data.count > 0), "溢出必须记录丢弃数量");
  return { burst: 2000, bounded_entries: entries.length, critical_events_preserved: true };
}

async function stallCheck(page) {
  let release;
  const gate = new Promise(done => { release = done; });
  let stage = "准备播放";
  try {
    await loadPlayer(page);
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v.buffered.length && v.buffered.end(0) >= 30; });
    await page.evaluate(async () => { await window.playerSeekFixture.setLogging(true); window.playerSeekFixture.pauseBuffering(); });
    segmentGate = gate;
    stage = "注入延迟并等待seek超时";
    await clickProgress(page, .8);
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v.seeking && v.readyState < 3; });
    // 故障窗口由测试控制；日志缺失仍会判失败，但不能阻止故障清理。
    await page.waitForTimeout(9500);
    const timeout = (await getLogs(page)).find(e => e.event === "seek.timeout");
    stage = "解除延迟并验证恢复";
    segmentGate = null; release();
    await page.evaluate(() => window.playerSeekFixture.resumeBuffering());
    const logs = await waitLog(page, "seek.resumed");
    assert(timeout, "故障窗口必须保留seek.timeout诊断");
    assert(timeout.data.ready < 3 && timeout.data.seeking, "超时记录必须反映停滞状态");
    assert(logs.some(e => e.event === "seek.resumed" && e.data.seek === timeout.data.seek), "恢复必须关联同一次seek");
    return { fault_injected: true, mode: "delayed-response", timeout_ms: timeout.data.elapsed_ms };
  } catch (error) { throw new Error(`断流阶段「${stage}」：${error.message}`); }
  finally { segmentGate = null; release(); }
}
async function retryChecks(page) {
  let stage = "准备媒体";
  try {
    await loadPlayer(page);
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v.buffered.length && v.buffered.end(0) >= 30; });
    await page.evaluate(async () => { await window.playerSeekFixture.setLogging(true); window.playerSeekFixture.configureRetry(); });
    rejectedSegments = 0; rejectSegments = true;
    const before = await page.evaluate(() => window.playerSeekFixture.startLoads.length);
    stage = "持续503必须耗尽恢复预算";
    await clickProgress(page, .8);
    await waitLog(page, "recovery.exhausted");
    const logs = await getLogs(page);
    const scheduled = logs.filter(e => e.event === "recovery.scheduled");
    assert.equal(scheduled.length, 4, "自动恢复最多四次");
    const after = await page.evaluate(() => window.playerSeekFixture.startLoads.length);
    assert(after - before <= 5, "一次seek加最多四次自动重启，不能形成即时循环");
    assert(rejectedSegments <= 12, "每轮最多一次库内重试，故障请求数量必须有界");
    await page.waitForTimeout(2300);
    assert.equal(await page.evaluate(() => window.playerSeekFixture.startLoads.length), after, "预算耗尽后停止自动重启");
    stage = "解除故障并显式重试";
    rejectSegments = false;
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v.currentTime >= 72 && v.readyState >= 3 && !v.paused; });
    assert.equal(await page.locator("video").count(), 1);
    const failedRequests = rejectedSegments;
    stage = "后台页面不执行待恢复定时器";
    await loadPlayer(page);
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v.buffered.length && v.buffered.end(0) >= 30; });
    await page.evaluate(async () => { await window.playerSeekFixture.setLogging(true); window.playerSeekFixture.configureRetry(); });
    rejectSegments = true;
    await clickProgress(page, .8);
    await waitLog(page, "recovery.scheduled");
    await page.evaluate(() => window.playerSeekFixture.setActive(false));
    await page.waitForFunction(() => !window.playerSeekFixture.engineState().loading && document.querySelector("video").paused);
    const hidden = await page.evaluate(() => window.playerSeekFixture.startLoads.length);
    await page.waitForTimeout(2300);
    assert.equal(await page.evaluate(() => window.playerSeekFixture.startLoads.length), hidden, "后台不得被恢复定时器启动");
    rejectSegments = false;
    await page.evaluate(() => window.playerSeekFixture.setActive(true));
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v.readyState >= 3 && !v.paused; });
    return { auto_retries: scheduled.length, failed_requests: failedRequests, stopped_after_budget: true, manual_retry_restores_position: true, inactive_timer_suppressed: true };
  } catch (error) { throw new Error(`错误恢复阶段「${stage}」：${error.message}`); }
  finally { rejectSegments = false; }
}

async function managedMediaCheck(page) {
  // Chromium supplies real MSE decoding/buffering; only the MMS constructor and streaming
  // events are simulated. This tests the hls.js workaround, not macOS WebKit itself.
  await page.addInitScript(() => {
    const NativeMediaSource = window.MediaSource;
    window.__managedSources = [];
    class ManagedMediaSource extends NativeMediaSource {
      constructor() { super(); this.streaming = true; window.__managedSources.push(this); }
    }
    Object.defineProperty(window, "ManagedMediaSource", { configurable: true, value: ManagedMediaSource });
    if (new URL(location.href).searchParams.get("mms") === "only") {
      Object.defineProperty(window, "MediaSource", { configurable: true, value: undefined });
    }
  });
  const players = [];
  for (const legacy of [false, true]) {
    await loadPlayer(page, legacy, "&mms=both");
    await page.evaluate(() => window.playerSeekFixture.setLogging(true));
    let logs = await getLogs(page);
    assert(logs.some(e => e.event === "player.snapshot" && e.data.engine === "MediaSource" && e.data.prefer_managed === false), "Standard MediaSource must be preferred when both APIs exist");
    assert.equal(await page.evaluate(() => window.__managedSources.length), 0, "Avoid constructing MMS on standard MSE-capable browsers");
    await loadPlayer(page, legacy, "&mms=only");
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v.buffered.length && v.buffered.end(0) >= 30; });
    await page.evaluate(() => window.playerSeekFixture.setLogging(true));
    logs = await getLogs(page);
    assert(logs.some(e => e.event === "player.snapshot" && e.data.engine === "ManagedMediaSource"), "MMS-only environments must still play");
    await page.evaluate(() => {
      const source = window.__managedSources.find(s => s.readyState === "open");
      source.streaming = false;
      source.dispatchEvent(new Event("endstreaming"));
      // A delayed endstreaming event can also arrive after seeking has resumed loading.
      document.querySelector("video").addEventListener("seeking", () => source.dispatchEvent(new Event("endstreaming")), { once: true });
    });
    await page.waitForFunction(() => !window.playerSeekFixture.engineState().buffering);
    await clickProgress(page, .8);
    logs = await waitLog(page, "seek.resumed");
    assert(logs.some(e => e.event === "mms.endstreaming" && e.data.buffering_enabled === false), "Test must first suspend MMS buffering");
    assert(logs.some(e => e.event === "mms.endstreaming" && e.data.seeking && e.data.buffering_enabled === true), "Late endstreaming during seeking must not suspend buffering again");
    assert(!logs.some(e => e.event === "mms.startstreaming"), "Recovery must not depend on a startstreaming event");
    assert.equal(await page.evaluate(() => window.playerSeekFixture.engineState().buffering), true, "Seeking must automatically resume MMS buffering");
    assert(!logs.some(e => e.event === "seek.timeout"));
    players.push({ player: legacy ? "legacy" : "feed", version: logs.find(e => e.event === "app.snapshot")?.data.hls_version,
      prefer_standard_mse: true, mms_only_recovered_without_startstreaming: true,
      seek_ms: logs.find(e => e.event === "seek.resumed")?.data.elapsed_ms });
  }
  return { simulated_mms: true, players };
}
async function lifecyclePlayerCheck(page, legacy) {
  let release, held, holdDeadline;
  const gate = new Promise(done => { release = done; });
  const manifestHeld = new Promise(done => { held = done; });
  await page.route("**/hls?*", async route => {
    const response = await route.fetch({ url: fixtureMediaUrl(route.request().url()) }); held(); await gate;
    await route.fulfill({ response });
  });
  try {
    await page.goto(`${report.ui}/tests/player-seek.html?diagnostics=1&proxy=${encodeURIComponent(report.media)}${legacy ? "&legacy=1" : ""}`);
    await page.waitForFunction(() => window.playerSeekFixture && document.querySelector("video"));
    await Promise.race([manifestHeld, new Promise((_, reject) => { holdDeadline = setTimeout(() => reject(new Error("Manifest interception timed out")), 15000); })]);
    clearTimeout(holdDeadline);
    await page.evaluate(async () => { await window.playerSeekFixture.setLogging(true); window.playerSeekFixture.setActive(false); });
    await page.waitForFunction(() => document.querySelector('input[aria-label="播放进度"]').disabled);
    release();
    await page.waitForFunction(() => window.playerSeekFixture.engineState().levels > 0);
    await page.waitForTimeout(350);
    const state = await page.locator("video").evaluate(v => ({ time: v.currentTime, paused: v.paused, ready: v.readyState }));
    const logs = await getLogs(page);
    assert(state.paused, `BACKGROUND_AUTOPLAY: inactive page resumed after manifest returned (${JSON.stringify(state)})`);
    assert.equal(await page.evaluate(() => window.playerSeekFixture.engineState().loading), false, "Inactive player must not load fragments");
    assert(!logs.some(e => e.event === "play.request" && e.data.active === false), "Autoplay must be gated before calling play()");
    assert(!logs.some(e => e.event === "hlsFragLoading"), "Hidden manifest must not start fragment loading");
    await page.evaluate(() => window.playerSeekFixture.setActive(true));
    await page.waitForFunction(() => document.querySelector("video").currentTime > 1 && !document.querySelector("video").paused);
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await page.evaluate(() => window.playerSeekFixture.setActive(false));
    await page.waitForFunction(() => !window.playerSeekFixture.engineState().loading);
    await page.evaluate(() => window.playerSeekFixture.setActive(true));
    await page.waitForFunction(() => !document.querySelector('input[aria-label="播放进度"]').disabled);
    assert(await page.locator("video").evaluate(v => v.paused), "Manual pause must survive page reactivation");
    await page.getByRole("button", { name: "播放", exact: true }).first().click();
    await page.waitForFunction(() => !document.querySelector("video").paused);
    await page.locator("video").evaluate(v => v.pause());
    await page.evaluate(() => window.playerSeekFixture.setActive(false));
    await page.waitForFunction(() => !window.playerSeekFixture.engineState().loading);
    await page.evaluate(() => window.playerSeekFixture.setActive(true));
    await page.waitForFunction(() => !document.querySelector('input[aria-label="播放进度"]').disabled);
    assert(await page.locator("video").evaluate(v => v.paused), "Native/PiP pause must survive page reactivation");
    return { inactive_paused: state.paused, inactive_fragment_loading: false, manual_pause_preserved: true, native_pause_preserved: true };
  } finally { clearTimeout(holdDeadline); release(); await page.unroute("**/hls?*"); }
}
async function lifecycleCheck(page) {
  const feed = await lifecyclePlayerCheck(page, false);
  const legacy = await lifecyclePlayerCheck(page, true);
  // The video mounts after the parent's inactive effect, just like a late API response.
  await page.goto(`${report.ui}/tests/player-seek.html?diagnostics=1&inactive=1&proxy=${encodeURIComponent(report.media)}`);
  await page.waitForFunction(() => document.querySelector("video") && window.playerSeekFixture.engineState().levels > 0);
  await page.waitForTimeout(350);
  assert(await page.locator("video").evaluate(v => v.paused), "Late-mounted inactive player must not autoplay");
  assert.equal(await page.evaluate(() => window.playerSeekFixture.engineState().loading), false);
  return { feed, legacy, late_mount_paused: true };
}

async function proxyRecoveryCheck(page) {
  const players = [];
  for (const legacy of [false, true]) {
    let broken = true, release, held;
    const gate = new Promise(done => { release = done; });
    const intercepted = new Promise(done => { held = done; });
    await page.route("**/hls?*", async route => {
      if (broken) {
        held(); await gate;
        return route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "manifest unavailable" });
      }
      const response = await route.fetch({ url: fixtureMediaUrl(route.request().url()) });
      return route.fulfill({ response });
    });
    try {
      await page.goto(`${report.ui}/tests/player-seek.html?diagnostics=1&proxy=${encodeURIComponent(report.media)}${legacy ? "&legacy=1" : ""}`);
      await page.waitForFunction(() => window.playerSeekFixture && document.querySelector("video"));
      await intercepted;
      await page.evaluate(() => window.playerSeekFixture.setLogging(true));
      release();
      await page.waitForFunction(() => window.playerSeekFixture.logs.some(e => e.event === "hls.error" && e.data.detail === "manifestLoadError" && e.data.fatal));
      assert.equal(await page.locator("video").evaluate(v => v.currentTime), 0, "Fault must prevent initial playback");
      broken = false;
      await page.evaluate(() => window.dispatchEvent(new Event("hg:proxy-changed")));
      await page.waitForFunction(() => document.querySelector("video").currentTime > 1 && !document.querySelector("video").paused);

      // A subsequent proxy change must retain the same DOM video, current episode,
      // playback position and the user's paused state.
      await page.locator("video").evaluate(v => { v.pause(); v.currentTime = 20; window.__proxyVideo = v; });
      await page.waitForFunction(() => !document.querySelector("video").seeking && document.querySelector("video").readyState >= 2);
      const before = (await getLogs(page)).filter(e => e.event === "proxy.restored").length;
      await page.evaluate(() => window.dispatchEvent(new Event("hg:proxy-changed")));
      await page.waitForFunction(before => window.playerSeekFixture.logs.filter(e => e.event === "proxy.restored").length > before, before);
      await page.waitForFunction(() => document.querySelector("video").readyState >= 2);
      const paused = await page.locator("video").evaluate(v => ({ paused: v.paused, time: v.currentTime, sameElement: v === window.__proxyVideo }));
      assert(paused.paused && Math.abs(paused.time - 20) < 0.5 && paused.sameElement, `Pause/position must survive: ${JSON.stringify(paused)}`);

      // Hidden pages reload metadata but must not start playing until reactivated.
      await page.evaluate(() => window.playerSeekFixture.setActive(false));
      await page.evaluate(() => window.dispatchEvent(new Event("hg:proxy-changed")));
      await page.waitForFunction(() => window.playerSeekFixture.engineState().levels > 0);
      assert(await page.locator("video").evaluate(v => v.paused), "Hidden retry must stay paused");
      await page.evaluate(() => window.playerSeekFixture.setActive(true));
      await page.waitForFunction(() => document.querySelector("video").readyState >= 2);
      assert(await page.locator("video").evaluate(v => v.paused), "Reactivation must retain manual pause");
      await page.getByRole("button", { name: "播放", exact: true }).first().click();
      await page.waitForFunction(() => !document.querySelector("video").paused && document.querySelector("video").currentTime > 20);
      const playingAt = await page.locator("video").evaluate(v => v.currentTime);
      const playingRetries = (await getLogs(page)).filter(e => e.event === "proxy.restored").length;
      await page.evaluate(() => window.dispatchEvent(new Event("hg:proxy-changed")));
      await page.waitForFunction(before => window.playerSeekFixture.logs.filter(e => e.event === "proxy.restored").length > before, playingRetries);
      await page.waitForFunction(time => !document.querySelector("video").paused && document.querySelector("video").currentTime >= time, playingAt);
      const logs = await getLogs(page);
      const current = logs.filter(e => e.data.video_id).map(e => e.data.video_id);
      assert(current.every(id => id === 991), "Proxy save must retain current video");
      players.push({ player: legacy ? "legacy" : "feed", fatal_manifest_recovered: true, paused_time: paused.time,
        same_video_element: paused.sameElement, hidden_stayed_paused: true, playing_resumed: true });
    } finally { release(); await page.unroute("**/hls?*"); }
  }

  // API resolution can fail before a video element exists. Retrying must not
  // depend on mounting the media engine or navigating away from the current item.
  await page.goto(`${report.ui}/tests/player-seek.html?diagnostics=1&api-failure=1&proxy=${encodeURIComponent(report.media)}`);
  await page.getByText("fixture playback API unavailable", { exact: true }).waitFor();
  assert.equal(await page.locator("video").count(), 0);
  await page.evaluate(() => { window.playerSeekFixture.rejectPlaybackApi = false; window.dispatchEvent(new Event("hg:proxy-changed")); });
  await page.waitForFunction(() => document.querySelector("video")?.currentTime > 1);
  return { players, failed_api_resolution_retried: true };
}

async function pipChecks(page) {
  // Mock only OS PiP APIs; Feed, controls, real video/HLS and pointer events remain real.
  await page.addInitScript(() => {
    const mode = new URLSearchParams(location.search).get("pip-api") || "webkit";
    const f = window.pipFixture = { mode, current: null, calls: [], reject: "", delay: 0, ready: true };
    const nativeReady = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "readyState").get;
    Object.defineProperty(HTMLVideoElement.prototype, "readyState", { configurable: true, get() { return f.ready ? nativeReady.call(this) : 0; } });
    const transition = (video, on) => {
      f.current = on ? video : null;
      video.dispatchEvent(new Event(mode === "standard" ? on ? "enterpictureinpicture" : "leavepictureinpicture" : "webkitpresentationmodechanged"));
    };
    f.close = () => { if (f.current) transition(f.current, false); };
    Object.defineProperty(document, "pictureInPictureEnabled", { configurable: true, get: () => mode === "standard" || mode === "both" });
    Object.defineProperty(document, "pictureInPictureElement", { configurable: true, get: () => mode === "standard" ? f.current : null });
    HTMLVideoElement.prototype.requestPictureInPicture = function () {
      f.calls.push({ api: "standard", active: navigator.userActivation.isActive });
      if (f.hold) return new Promise((_resolve, reject) => { f.rejectPending = reject; });
      if (f.reject || mode === "both") return Promise.reject(new DOMException("fixture", f.reject || "NotSupportedError"));
      return new Promise(resolve => setTimeout(() => { transition(this, true); resolve({}); }, f.delay));
    };
    document.exitPictureInPicture = async () => { f.calls.push({ api: "standard-exit" }); f.close(); };
    Object.defineProperty(HTMLVideoElement.prototype, "webkitPresentationMode", { configurable: true, get() { return f.current === this ? "picture-in-picture" : "inline"; } });
    HTMLVideoElement.prototype.webkitSupportsPresentationMode = function () { return mode === "webkit" || mode === "both"; };
    HTMLVideoElement.prototype.webkitSetPresentationMode = function (value) {
      f.calls.push({ api: "webkit", value, active: navigator.userActivation.isActive });
      if (f.reject) throw new DOMException("fixture", f.reject);
      if (f.delay) setTimeout(() => transition(this, value === "picture-in-picture"), f.delay);
      else transition(this, value === "picture-in-picture");
    };
  });
  const button = page.getByRole("button", { name: "画中画", exact: true });
  const clickPip = async () => { await page.mouse.move(400, 350); await page.mouse.move(401, 351); await button.click(); };
  const pressed = async value => {
    await page.waitForFunction(value => document.querySelector('button[aria-label="画中画"]')?.getAttribute("aria-pressed") === String(value), value);
  };
  const open = async mode => { await loadPlayer(page, false, `&pip-api=${mode}`); await page.mouse.move(400, 350); await page.evaluate(() => window.playerSeekFixture.setLogging(true)); };
  const metrics = [];
  await open("both");
  await page.locator("video").evaluate(v => { v.pause(); v.currentTime = 12; v.volume = 0.4; v.playbackRate = 1.25; });
  await page.waitForFunction(() => !document.querySelector("video").seeking);
  const before = await page.locator("video").evaluate(v => ({ t: v.currentTime, paused: v.paused, volume: v.volume, rate: v.playbackRate }));
  await clickPip();
  await page.waitForFunction(() => window.pipFixture.current !== null, null, { timeout: 3000 });
  await pressed(true);
  assert.deepEqual(await page.evaluate(() => window.pipFixture.calls.map(c => c.api)), ["webkit"], "Prefer supported WebKit path over a rejecting standard API");
  assert.equal(await page.evaluate(() => window.pipFixture.calls[0].active), true, "Preserve click user activation");
  await clickPip(); await pressed(false);
  assert.deepEqual(await page.locator("video").evaluate(v => ({ t: v.currentTime, paused: v.paused, volume: v.volume, rate: v.playbackRate })), before);
  metrics.push("WebKit 优先、进入退出、播放进度/暂停/音量/倍速不变");

  for (const mode of ["webkit", "standard"]) {
    await open(mode); await clickPip(); await pressed(true);
    await page.evaluate(() => window.pipFixture.close()); await pressed(false);
    await page.evaluate(() => { window.pipFixture.delay = 350; });
    await button.evaluate(b => { b.click(); b.click(); });
    await pressed(true);
    assert.equal(await page.evaluate(() => window.pipFixture.calls.length), 2, "Ignore rapid repeated requests while pending");
    await clickPip(); await pressed(false);
    metrics.push(`${mode} 单独支持、系统关闭同步、重复点击保护`);
  }
  await open("standard");
  for (const [name, message] of [["NotAllowedError", "系统未允许画中画，请再次点击重试"], ["NotSupportedError", "当前视频或系统不支持画中画"], ["InvalidStateError", "视频尚未准备好，请播放出画面后重试"]]) {
    await page.evaluate(name => { window.pipFixture.reject = name; }, name);
    await clickPip();
    await page.waitForFunction(() => document.querySelector('button[aria-label="画中画"]').getAttribute("aria-busy") === "false");
    const error = (await getLogs(page)).filter(e => e.event === "pip.error").at(-1);
    assert.equal(error?.data.name, name); assert.equal(error?.data.message, message);
    await pressed(false); assert.equal(await button.isEnabled(), true, "Rejected requests must be retryable");
  }
  await page.evaluate(() => { window.pipFixture.reject = ""; window.pipFixture.ready = false; document.querySelector("video").dispatchEvent(new Event("emptied")); });
  await page.waitForFunction(() => document.querySelector('button[aria-label="画中画"]').disabled);
  assert.equal(await button.getAttribute("title"), "视频准备中，请播放出画面后重试");
  await page.evaluate(() => { window.pipFixture.ready = true; document.querySelector("video").dispatchEvent(new Event("loadedmetadata")); });
  await page.waitForFunction(() => !document.querySelector('button[aria-label="画中画"]').disabled);
  await clickPip(); await pressed(true);
  metrics.push("错误分类、拒绝后重试、视频重载与就绪恢复");
  await page.evaluate(() => window.pipFixture.close()); await pressed(false);
  await page.evaluate(() => { window.pipFixture.hold = true; });
  await clickPip();
  await page.waitForFunction(() => document.querySelector('button[aria-label="画中画"]').getAttribute("aria-busy") === "false", null, { timeout: 7000 });
  const failures = (await getLogs(page)).filter(e => e.event === "pip.error").length;
  await page.evaluate(() => { window.pipFixture.hold = false; });
  await clickPip(); await pressed(true);
  await page.evaluate(() => window.pipFixture.rejectPending(new DOMException("old request", "NotAllowedError")));
  assert.equal((await getLogs(page)).filter(e => e.event === "pip.error").length, failures, "Late rejection from a timed out request must not affect a newer request");
  await pressed(true);
  metrics.push("超时可重试，旧请求迟到失败不干扰新请求");
  await open("unsupported");
  assert.equal(await button.isDisabled(), true);
  assert.equal(await button.getAttribute("title"), "当前环境不支持画中画");
  assert.deepEqual(await page.evaluate(() => window.pipFixture.calls), []);
  metrics.push("不支持时禁用并说明原因");
  return { checks: metrics, native_window_verified: false };
}

async function qualityChecks(page) {
  await loadPlayer(page, false, "&quality=1");
  await page.locator("video").evaluate(v => { v.pause(); v.currentTime = 12; v.volume = 0.4; v.playbackRate = 1.25; });
  const trigger = page.getByRole("button", { name: "清晰度", exact: true });
  const choose = async name => {
    await page.mouse.move(400, 350); await page.mouse.move(401, 351); await trigger.click();
    await page.getByRole("menuitemradio", { name, exact: true }).click();
  };
  await trigger.waitFor({ timeout: 3000 });
  await choose("360p");
  await page.waitForFunction(() => window.playerSeekFixture.engineState().manualLevel === 1);
  assert.equal(await page.locator("video").evaluate(v => v.paused), true);
  assert(Math.abs(await page.locator("video").evaluate(v => v.currentTime) - 12) < 0.3);
  await choose("自动");
  await page.waitForFunction(() => window.playerSeekFixture.engineState().manualLevel === -1);
  await choose("HEVC 编码");
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2 && document.querySelector("video").currentTime > 11);
  assert.deepEqual(await page.locator("video").evaluate(v => ({ paused: v.paused, volume: v.volume, rate: v.playbackRate })), { paused: true, volume: 0.4, rate: 1.25 });
  await choose("主源");
  await page.waitForFunction(() => window.playerSeekFixture.engineState().levels === 2 && document.querySelector("video")?.readyState >= 2 && document.querySelector("video").currentTime > 11.7);
  assert(Math.abs(await page.locator("video").evaluate(v => v.currentTime) - 12) < 0.3);
  await page.locator("video").evaluate(v => v.play());
  await choose("HEVC 编码");
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2 && !document.querySelector("video").paused && document.querySelector("video").currentTime > 11);
  await loadPlayer(page);
  await page.mouse.move(400, 350); await trigger.waitFor();
  // 单档位且没有 HEVC 源时没有可选项：按钮禁用，也不能出现凭空编造的档位。
  assert.equal(await trigger.isDisabled(), true, "Single-level video disables the quality menu");
  await trigger.click({ force: true });
  assert.equal(await page.getByRole("menuitemradio").count(), 0);
  return { real_hls_levels: [180, 360], auto_and_manual: true, source_switch_preserves_state: true, no_invented_levels: true, single_level_disabled: true };
}

try {
  let mediaDir = args["media-dir"] && resolve(args["media-dir"]);
  if (!mediaDir) {
    temporaryMedia = await mkdtemp(join(tmpdir(), "hghubx-playback-")); mediaDir = temporaryMedia;
    try {
      execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=15", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "90", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_filename", join(mediaDir, "seg%03d.ts"), join(mediaDir, "list.m3u8")], { timeout: 60000, stdio: "pipe" });
    } catch { throw new Error("Cannot generate HLS fixture: install FFmpeg (libx264/AAC), set FFMPEG_PATH, or pass --media-dir DIR"); }
  }
  vite = await createViteServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, open: false } });
  await vite.listen(); report.ui = `http://127.0.0.1:${vite.httpServer.address().port}`;
  media = await serveMedia(mediaDir); report.media = `http://127.0.0.1:${media.address().port}`;
  browser = await chromium.launch({ headless: true, executablePath: args["browser-executable"], args: ["--autoplay-policy=no-user-gesture-required"] });
  report.browser_version = browser.version();
  for (const name of scenarios) {
    const dir = join(output, name); await mkdir(dir);
    const context = await browser.newContext({ ...(name === "covers" ? {userAgent:"Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36",hasTouch:true} : ["gesture", "fullscreen"].includes(name) ? {userAgent:"Mozilla/5.0 (iPhone; CPU iPhone OS 17_1_1 like Mac OS X) AppleWebKit/605.1.15 Version/17.1 Mobile/15E148 Safari/604.1",hasTouch:true} : {}), viewport: { width: 1000, height: 900 } });
    if (["fullscreen", "covers"].includes(name)) await context.addInitScript(() => { window.__TAURI_INTERNALS__ = { invoke: async () => undefined }; });
    await context.exposeBinding("collectPlaybackLogs", (_source, entries) => {
      for (const e of entries) jsonl(join(dir, "playback.jsonl"), { ts: e.data.at, event: `web.${e.event}`, data: e.data, transport: "browser-fixture" });
    });
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage(), pageErrors = [], externalRequests = [];
    page.setDefaultTimeout(15000);
    // Nothing in these tests should contact an upstream service.
    await context.route("**/*", route => {
      const raw = route.request().url(), url = new URL(raw), mapped = fixtureMediaUrl(raw);
      if (mapped !== raw) return route.continue({ url: mapped });
      if ([report.ui, report.media].includes(url.origin)) return route.continue();
      externalRequests.push({ protocol: url.protocol, host: url.hostname }); return route.abort("blockedbyclient");
    });
    const ids = new WeakMap(); let requestId = 0;
    page.on("request", req => { ids.set(req, ++requestId); jsonl(join(dir, "network.jsonl"), { request: requestId, event: "request", method: req.method(), path: new URL(req.url()).pathname }); });
    page.on("response", response => jsonl(join(dir, "network.jsonl"), { request: ids.get(response.request()), event: "response", status: response.status() }));
    page.on("requestfailed", req => jsonl(join(dir, "network.jsonl"), { request: ids.get(req), event: "failed", error: req.failure()?.errorText }));
    page.on("console", msg => jsonl(join(dir, "console.jsonl"), { type: msg.type(), text: msg.text() }));
    page.on("pageerror", error => { pageErrors.push(error.message); jsonl(join(dir, "console.jsonl"), { type: "pageerror", text: error.message }); });
    const result = { name, status: "running", started: new Date().toISOString() }; report.cases.push(result);
    let deadline;
    try {
      const action = name === "covers" ? coverChecks(page) : name === "retry" ? retryChecks(page) : name === "diagnostic-queue" ? diagnosticQueueChecks(page) : name === "fullscreen" ? fullscreenChecks(page) : name === "quality" ? qualityChecks(page) : name === "pip" ? pipChecks(page) : name === "proxy" ? proxyRecoveryCheck(page) : name === "gesture" ? gestureChecks(page) : name === "seek" || name === "legacy" ? seekChecks(page, name === "legacy") : name === "stall" ? stallCheck(page) : name === "mms" ? managedMediaCheck(page) : lifecycleCheck(page);
      result.metrics = await Promise.race([action, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("Scenario exceeded 45 seconds")), 45000); })]);
      assert.deepEqual(pageErrors, [], "Browser script errors");
      assert.deepEqual(externalRequests, [], "Unexpected external network requests");
      result.status = "passed"; console.log(`PASS ${name}: ${JSON.stringify(result.metrics)}`);
    } catch (error) {
      result.status = "failed"; result.error = error.message;
      console.error(`FAIL ${name}: ${error.message}`);
    } finally {
      clearTimeout(deadline);
      await getLogs(page).catch(() => {});
      result.page_errors = pageErrors; result.external_requests = externalRequests;
      await page.screenshot({ path: join(dir, "final.png") }).catch(() => {});
      await context.tracing.stop({ path: join(dir, "trace.zip") }).catch(() => {});
      await context.close();
      result.finished = new Date().toISOString();
      await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
    }
  }
} catch (error) {
  report.setup_error = error.message; console.error(error.message);
} finally {
  await browser?.close();
  for (const socket of requests) socket.destroy();
  if (media) await new Promise(done => media.close(done));
  await vite?.close();
  if (temporaryMedia) await rm(temporaryMedia, { recursive: true, force: true });
  report.finished = new Date().toISOString();
  report.passed = report.cases.filter(c => c.status === "passed").length;
  report.failed = report.cases.filter(c => c.status !== "passed").length + (report.setup_error ? 1 : 0);
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`Playback checks: ${report.passed} passed, ${report.failed} failed. Artifacts: ${output}`);
  process.exitCode = report.failed ? 1 : 0;
}
