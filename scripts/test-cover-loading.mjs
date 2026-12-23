// 封面隔离复现：真实 Img、合成 PNG、独立浏览器/WKWebView；不调用上游或真实应用 IPC。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";
import { build } from "vite";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values: args } = parseArgs({ options: {
  engine: { type: "string", default: process.platform === "darwin" ? "all" : "chromium" },
  "slow-ms": { type: "string", default: "17000" },
  "browser-executable": { type: "string", default: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  output: { type: "string" },
  case: { type: "string" },
  "component-ref": { type: "string" },
} });
assert(["all", "chromium", "webkit"].includes(args.engine));
const caseNames = ["cold-small", "cold-large", "slow-large", "cached-remount", "same-url-different-sources", "large-grid", "late-response-after-source-switch", "late-response-after-remount", "lazy-show-hide-return", "transient-failure-remount-recovery", "viewport-priority", "observer-fallback", "empty-source"];
assert(!args.case || caseNames.includes(args.case));
const slowMs = Number(args["slow-ms"]);
assert(Number.isInteger(slowMs) && slowMs >= 0 && slowMs <= 30000);
const output = resolve(args.output || join(root, "test-results/cover-loading", new Date().toISOString().replace(/[:.]/g, "-")));
await mkdir(dirname(output), { recursive: true });
await mkdir(output); // 拒绝覆盖先前结果。
const report = { description: "真实 React Img；本地合成图片，无上游、账号、真实应用存储访问", slow_ms: slowMs,
  component_ref: args["component-ref"] || "工作区", selected_case: args.case || "all", engines: {}, requests: [], errors: [] };
let server, browser;
const timers = new Set();

const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = bytes => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};
function png(width, height, noisyColumns) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  let seed = 918273;
  for (let y = 0; y < height; y++) for (let x = 0; x < noisyColumns * 3; x++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    rows[y * (width * 3 + 1) + 1 + x] = seed & 255;
  }
  const chunk = (name, body) => {
    const type = Buffer.from(name), length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(Buffer.concat([type, body])));
    return Buffer.concat([length, type, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
const images = { small: png(64, 96, 64), large: png(1086, 1448, 800) };
report.fixtures = { small_bytes: images.small.length, large_bytes: images.large.length, large_dimensions: [1086, 1448] };
assert(images.large.length > 3_000_000 && images.large.length < 4_000_000);

const fixture = String.raw`
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Img } from "/src/shared/ui/ui";
import { cover } from "/src/shared/api/api";
import "/src/index.css";
let change;
const events = [], problems = [], cases = [];
const send = value => window.webkit?.messageHandlers?.coverTest?.postMessage(value);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const settle = async () => { await sleep(50); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); };
const check = (value, message) => { if (!value) throw new Error(message); };
window.addEventListener("error", e => { if (e.message) problems.push(e.message); });
window.addEventListener("unhandledrejection", e => problems.push(String(e.reason)));
document.addEventListener("load", e => { if (e.target instanceof HTMLImageElement) events.push({ type: "load", source: e.target.currentSrc, at: performance.now() }); }, true);
document.addEventListener("error", e => { if (e.target instanceof HTMLImageElement) events.push({ type: "error", source: e.target.currentSrc || e.target.src, at: performance.now() }); }, true);
function Fixture() {
  const [state, setState] = useState({ revision: 0, items: [], shown: true });
  change = setState;
  return <main className="cover-fixture" data-shown={state.shown}>
    {state.items.map((item, i) => <div className="cover-slot" key={state.revision + ":" + i}>
      <Img src={!item.source ? "" : location.search.includes("native=1") ? item.source : location.origin + "/image?engine=chromium&" + new URL(cover(item.source, 480, item.sourceId)).search.slice(1)}
        sourceId={item.sourceId}
        raw={!location.search.includes("native=1")} eager={item.eager !== false} loadingIndicator={item.indicator} alt={"隔离封面 " + i} />
    </div>)}
  </main>;
}
createRoot(document.getElementById("root")).render(<Fixture />);
const source = (kind, id, delay = 0, extra = "") => "https://cover.fixture.invalid/" + kind + ".png?id=" + id + "&delay=" + delay + extra;
const snapshot = () => [...document.querySelectorAll(".cover-slot")].map(slot => {
  const image = slot.querySelector("img"), style = image && getComputedStyle(image);
  return { source: image?.currentSrc || image?.src || "", complete: !!image?.complete,
    width: image?.naturalWidth || 0, height: image?.naturalHeight || 0,
    opacity: style?.opacity, display: style?.display, error: !!slot.querySelector(".ios-image-error"),
    shimmer: !!slot.querySelector(".shimmer"), classes: image?.className };
});
const visible = image => image?.complete && image.width > 0 && Number(image.opacity) > 0.99 && !image.error && !image.shimmer;
const wait = async (fn, label, timeout = 7000) => {
  const start = performance.now();
  while (performance.now() - start < timeout) { if (fn()) return; await sleep(30); }
  throw new Error(label + "；状态=" + JSON.stringify(snapshot()));
};
let revision = 0;
async function show(items, remount = true, shown = true) {
  if (remount) revision++;
  change({ revision, items, shown }); await settle();
}
async function test(name, action) {
  if (new URLSearchParams(location.search).get("case") && new URLSearchParams(location.search).get("case") !== name) return;
  const start = performance.now(), eventStart = events.length;
  const result = { name, status: "running" }; cases.push(result);
  try { result.metrics = await action(); result.status = "passed"; }
  catch (error) { result.status = "failed"; result.error = String(error.message || error) + "\n" + (error.stack || ""); result.snapshot = snapshot(); }
  result.seconds = (performance.now() - start) / 1000; result.events = events.slice(eventStart);
  send({ type: "case", result });
}
async function run() {
  await wait(() => typeof change === "function", "React 未就绪");
  const slow = Number(new URLSearchParams(location.search).get("slow"));
  await test("cold-small", async () => {
    await show([{ source: source("small", "cold") }]); await wait(() => snapshot().every(visible), "小图未显示");
    return snapshot();
  });
  await test("cold-large", async () => {
    await show([{ source: source("large", "cold") }]); await wait(() => snapshot().every(visible), "大图未显示");
    return snapshot();
  });
  await test("slow-large", async () => {
    await show([{ source: source("large", "slow", slow) }]);
    if (slow > 500) check(snapshot()[0].shimmer && !snapshot()[0].error, "等待期间未保持加载状态");
    await wait(() => snapshot().every(visible), "慢图返回后仍未显示", slow + 8000); return snapshot();
  });
  await test("cached-remount", async () => {
    const item = { source: source("large", "warm") };
    await show([item]); await wait(() => snapshot().every(visible), "预热失败");
    for (let i = 0; i < 25; i++) {
      await show([]); await show([item]);
      await wait(() => snapshot().every(visible), "缓存重挂载第 " + i + " 次空白", 3000);
    }
    return { rounds: 25, final: snapshot() };
  });
  await test("same-url-different-sources", async () => {
    const shared = source("small", "shared");
    const a = { source: shared, sourceId: "fixture-a" };
    const b = { source: shared, sourceId: "fixture-b" };
    const matches = (first, second) => {
      const imgs = snapshot();
      return imgs.length === 2 && imgs.every(visible) && imgs[0].width === first && imgs[1].width === second;
    };
    await show([a, b]);
    await wait(() => matches(64, 1086), "同地址跨源封面串图");
    await show([b, a], false);
    await wait(() => matches(1086, 64), "切源后仍显示旧图");
    return snapshot();
  });
  await test("large-grid", async () => {
    await show(Array.from({ length: 8 }, (_, i) => ({ source: source("large", "grid-" + i) })));
    await wait(() => snapshot().length === 8 && snapshot().every(visible), "大图并发网格未全部显示", 15000); return snapshot();
  });
  await test("late-response-after-source-switch", async () => {
    await show([{ source: source("large", "late", 900) }]); await sleep(150);
    await show([{ source: source("small", "replacement") }], false);
    await wait(() => snapshot().every(visible), "替换图未显示"); await sleep(1200);
    check(snapshot().every(visible), "旧响应干扰了新图状态"); return snapshot();
  });
  await test("late-response-after-remount", async () => {
    const item = { source: source("large", "remount", 700) };
    await show([item]); await sleep(120); await show([]); await show([item]);
    await wait(() => snapshot().every(visible), "重进页面后慢图未恢复", 5000); return snapshot();
  });
  await test("lazy-show-hide-return", async () => {
    const items = [{ source: source("large", "lazy-return"), eager: false }];
    await show(items, true, false); await sleep(100); await show(items, false, true);
    await wait(() => snapshot().every(visible), "隐藏页重新进入后懒加载未完成");
    await show(items, false, false); await show(items, false, true);
    check(snapshot().every(visible), "返回已加载页面后封面空白"); return snapshot();
  });
  await test("transient-failure-remount-recovery", async () => {
    const item = { source: source("small", "transient", 0, "&failOnce=1") };
    await show([item]);
    if (location.search.includes("native=1")) {
      await wait(() => snapshot().every(visible), "封面代理未从一次性 503 自动恢复");
      return { after_retry: snapshot() };
    }
    await wait(() => snapshot()[0]?.error, "没有观察到真实 503 错误");
    const afterFailure = snapshot();
    await show([item], false, false); await show([item], false, true); await sleep(250);
    const sameMount = snapshot();
    await show([]); await show([item]); await wait(() => snapshot().every(visible), "重新挂载后仍无法恢复");
    return { afterFailure, same_mount_error_stays: sameMount[0].error, after_remount: snapshot(),
      note: "该场景故意返回503，用于观察恢复边界，不用于解释本次全部200的实机现象" };
  });
  await test("viewport-priority", async () => {
    const items = Array.from({ length: 64 }, (_, i) => ({ source: source("small", "viewport-" + i), eager: false }));
    await show(items);
    await wait(() => snapshot().slice(0, 4).every(visible), "首排不可见");
    await sleep(250);
    const loaded = () => snapshot().filter(image => image.complete && image.width > 0).length;
    const initial = loaded();
    check(initial >= 4 && snapshot().slice(-4).every(image => !image.width), "远离视口的尾排提前下载：" + initial);
    const first = snapshot()[0].source;
    const scroller = document.querySelector(".cover-fixture");
    scroller.scrollTop = scroller.scrollHeight;
    await settle();
    const tail = document.querySelector(".cover-slot:last-child").getBoundingClientRect();
    check(tail.top >= 0 && tail.top < innerHeight, "尾排没有进入浏览器视口：" + tail.top);
    await wait(() => snapshot().slice(-4).every(visible), "滚动后尾排未加载");
    check(snapshot()[0].source === first, "已加载图片不应因滚出而卸载");
    const final = loaded();
    scroller.scrollTop = 0; await show([]);
    return { initial, final, total: items.length };
  });
  await test("observer-fallback", async () => {
    const saved = window.IntersectionObserver;
    try {
      window.IntersectionObserver = undefined;
      await show([{source:source("small", "fallback"),eager:false}]);
      await wait(()=>snapshot().every(visible), "无Observer时未降级加载");
    } finally { window.IntersectionObserver=saved; }
    return snapshot();
  });
  await test("empty-source", async () => {
    await show([{source:"",eager:false,indicator:true}]);
    check(!document.querySelector(".cover-slot img")?.hasAttribute("src"), "空地址不应发起请求");
    check(!snapshot()[0].shimmer && !document.querySelector(".cover-slot .spinner"), "空地址应保持静态占位");
    return snapshot();
  });
  const result = { cases, errors: problems, passed: cases.filter(c => c.status === "passed").length,
    failed: cases.filter(c => c.status === "failed").length, transport: location.search.includes("native=1") ? "macOS WKWebView，自定义 hg 协议" : "Chromium，本地 HTTP 图片（保留浏览器缓存）", events };
  window.coverTestResult = result; send({ type: "result", result });
}
run().catch(error => { const result = { fatal: String(error.stack || error), cases, errors: problems, failed: 1 }; window.coverTestResult = result; send({ type: "result", result }); });
`;

try {
  const virtual = resolve(root, "__cover-loading.tsx");
  const componentPath = resolve(root, "src/shared/ui/ui.tsx");
  let componentSource;
  if (args["component-ref"]) {
    const ref = execFileSync("git", ["rev-parse", "--verify", args["component-ref"] + "^{commit}"], { cwd: root, encoding: "utf8" }).trim();
    componentSource = execFileSync("git", ["show", ref + ":src/shared/ui/ui.tsx"], { cwd: root, encoding: "utf8" });
    report.component_commit = ref;
  }
  const bundle = await build({ root, configFile: join(root, "vite.config.ts"),
    plugins: [{ name: "cover-loading-fixture", resolveId(id) { if (id === "cover-loading-entry") return virtual; }, load(id) {
      if (id === virtual) return fixture;
      // 默认直接加载生产文件；只有显式比较旧提交时才提供历史模块。
      if (id === componentPath && componentSource !== undefined) return componentSource;
    } }],
    build: { write: false, minify: false, sourcemap: false, rollupOptions: { input: "cover-loading-entry", output: { entryFileNames: "fixture.js", assetFileNames: "[name][extname]" } } },
  });
  const assets = new Map();
  for (const file of (Array.isArray(bundle) ? bundle : [bundle]).flatMap(b => b.output)) {
    assets.set("/" + file.fileName, Buffer.from(file.type === "chunk" ? file.code : file.source));
  }
  const css = [...assets.keys()].filter(k => k.endsWith(".css"));
  const csp = JSON.parse(await readFile(join(root, "src-tauri/tauri.conf.json"), "utf8")).app.security.csp;
  const html = Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">${css.map(p => `<link rel="stylesheet" href="${p}">`).join("")}<style>.cover-fixture{display:grid;align-content:start;height:100vh;overflow-y:auto;grid-template-columns:repeat(4,180px);gap:12px;padding:16px}.cover-fixture[data-shown=false]{display:none}.cover-slot{position:relative;width:180px;height:220px}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
  const attempts = new Map();
  async function imageResponse(raw, engine) {
    const outer = new URL(raw), target = new URL(outer.searchParams.get("u"));
    assert.equal(target.hostname, "cover.fixture.invalid", "拒绝上游或非合成图片地址");
    const sid = outer.searchParams.get("sid");
    const key = engine + ":" + sid + ":" + target.href, n = (attempts.get(key) || 0) + 1; attempts.set(key, n);
    const started = performance.now(), delay = Number(target.searchParams.get("delay")) || 0;
    if (delay) await new Promise(resolve => { const timer = setTimeout(() => { timers.delete(timer); resolve(); }, delay); timers.add(timer); });
    const status = target.searchParams.has("failOnce") && n === 1 ? 503 : 200;
    const body = status === 200 ? images[sid === "fixture-b" || target.pathname.includes("large") ? "large" : "small"] : Buffer.from("fixture unavailable");
    const headers = { "content-type": status === 200 ? "image/png" : "text/plain", "content-length": String(body.length),
      "accept-ranges": "bytes", "access-control-expose-headers": "Content-Length, Content-Type, Accept-Ranges",
      "x-content-type-options": "nosniff", "cache-control": status === 200 ? "public, max-age=86400" : "no-store" };
    report.requests.push({ engine, sid, id: target.searchParams.get("id"), attempt: n, status, bytes: body.length, elapsed_ms: Math.round(performance.now() - started) });
    return { status, headers, body };
  }
  server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/image") {
        const response = await imageResponse(url.href, url.searchParams.get("engine") || "webkit"); res.writeHead(response.status, response.headers); res.end(response.body);
      } else if (url.pathname === "/fixture.html") { res.writeHead(200, { "Content-Type": "text/html" }); res.end(html); }
      else if (assets.has(url.pathname)) { res.writeHead(200, { "Content-Type": url.pathname.endsWith(".css") ? "text/css" : "text/javascript" }); res.end(assets.get(url.pathname)); }
      else { res.writeHead(404); res.end(); }
    } catch (error) { report.errors.push(String(error)); res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (args.engine !== "webkit") {
    browser = await chromium.launch({ executablePath: args["browser-executable"], headless: true });
    const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36" });
    const page = await context.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    // 不使用 page.route：Playwright 路由会关闭 HTTP 缓存，导致“缓存命中”测试失真。
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.origin !== origin) report.errors.push("意外外部请求: " + url.origin);
    });
    await page.goto(origin + `/fixture.html?slow=${slowMs}&case=${encodeURIComponent(args.case || "")}`);
    await page.waitForFunction(() => window.coverTestResult, null, { timeout: slowMs + 90000 });
    report.engines.chromium = await page.evaluate(() => window.coverTestResult);
    await page.screenshot({ path: join(output, "chromium-final.png") });
    await context.close(); await browser.close(); browser = undefined;
    console.log("Chromium:", JSON.stringify({ passed: report.engines.chromium.passed, failed: report.engines.chromium.failed }));
  }
  if (args.engine !== "chromium") {
    assert.equal(process.platform, "darwin", "原生 WKWebView 测试需要 macOS");
    const resultFile = join(output, "webkit.json");
    const child = spawn("/usr/bin/swift", [join(root, "scripts/fixtures/cover-webkit.swift"), origin + `/fixture.html?native=1&performance=1&slow=${slowMs}&case=${encodeURIComponent(args.case || "")}`, resultFile], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; process.stdout.write(chunk); }); child.stderr.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), slowMs + 120000);
    const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); }); clearTimeout(timer);
    await writeFile(join(output, "webkit-process.log"), stdout + "\n" + stderr);
    assert.equal(code, 0, "原生测试进程异常，见 webkit-process.log");
    report.engines.webkit = JSON.parse(await readFile(resultFile, "utf8"));
  }
  for (const [engine, result] of Object.entries(report.engines)) {
    assert.equal(result.failed, 0, engine + "存在失败用例"); assert.equal(result.errors.length, 0, engine + "存在页面错误");
  }
  assert.deepEqual(report.errors, []);
} catch (error) { report.error = String(error.stack || error); process.exitCode = 1; }
finally {
  await browser?.close(); for (const timer of timers) clearTimeout(timer);
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  report.passed = !report.error;
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ output, passed: report.passed, engines: Object.fromEntries(Object.entries(report.engines).map(([k, v]) => [k, { passed: v.passed, failed: v.failed }])) }));
}
