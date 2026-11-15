// 真实登录组件与 Store；本地虚拟入口、模拟 IPC，不读取真实账号。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
const root = fileURLToPath(new URL("../", import.meta.url));
const entry = resolve(root, "__login-submit.tsx");
const output = resolve(root, "test-results/login-submit", new Date().toISOString().replace(/[:.]/g, "-"));
const report = { environment: "真实 LoginModal/AppProvider、隔离浏览器、模拟 IPC", passed: [], failed: [], errors: [], external: [] };
const source = `import {useEffect,useState} from 'react';import {createRoot} from 'react-dom/client';
import {AppProvider,useStore} from '/src/store';import LoginModal from '/src/components/LoginModal';import {ToastHost} from '/src/components/ui';import '/src/index.css';
function Harness(){const s=useStore();const [shown,setShown]=useState(true);useEffect(()=>{s.setLoginOpen(true);},[]);
Object.assign(window.loginFixture,{state:{user:s.user,open:s.loginOpen,ready:s.strictSecurityReady},hide:()=>setShown(false),setOpen:s.setLoginOpen});
return <>{shown&&<LoginModal/>}<ToastHost/></>;}
createRoot(document.getElementById('root')).render(<AppProvider><Harness/></AppProvider>);`;
let vite, browser;
await mkdir(output, { recursive: true });
try {
  vite = await createServer({ root, define: { __APP_VERSION__: JSON.stringify("2.0.0") }, server: { host: "127.0.0.1", port: 0, strictPort: false, open: false }, plugins: [{
    name: "login-submit-fixture", resolveId(id) { if (id === "/__login-submit.tsx") return entry; }, load(id) { if (id === entry) return source; },
  }] });
  await vite.listen(); const origin = vite.resolvedUrls.local[0];
  const html = await vite.transformIndexHtml("/__login-submit.html", '<html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__login-submit.tsx"></script></html>');
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  async function test(name, check, mobile = false) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1100, height: 900 },
      ...(mobile ? { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" } : {}) });
    const page = await context.newPage(); page.setDefaultTimeout(5000);
    page.on("pageerror", e => report.errors.push(e.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(origin).origin) { report.external.push(url.href); return route.abort(); }
      if (url.pathname === "/__login-submit.html") return route.fulfill({ contentType: "text/html", body: html });
      return route.continue();
    });
    await page.addInitScript(() => {
      window.__APP_VERSION__ = "2.0.0";
      localStorage.setItem("hghubx_auto_line", "off");
      const f = window.loginFixture = { calls: [], pending: [], held: true, fail: false,
        release() { this.held = false; this.pending.splice(0).forEach(done => done()); } };
      window.__TAURI_INTERNALS__ = { async invoke(command, args = {}) {
        if (command === "app_boot") return { user: null, logged_in: false, strict_security: true, base: "https://fixture.invalid" };
        if (command === "api_login" || command === "api_register") {
          f.calls.push({ command, args });
          if (f.held) await new Promise(done => f.pending.push(done));
          if (f.fail) throw "模拟登录失败";
          return { user: { id: 17, username: args.username, nickname: "测试账号" } };
        }
        if (command === "playback_log_status") return { enabled: false, path: null, error: null };
      } };
    });
    try {
      await page.goto(`${origin}__login-submit.html`);
      await page.waitForFunction(() => window.loginFixture.state?.ready);
      await check(page); report.passed.push(name);
    } catch (e) { report.failed.push({ name, error: String(e.stack || e) }); await page.screenshot({ path: resolve(output, `failure-${report.failed.length}.png`) }).catch(() => {}); }
    finally { await context.close(); }
  }
  const fill = async page => { await page.getByRole("textbox", { name: "账号", exact: true }).fill("fixture-user"); await page.getByLabel("密码", { exact: true }).fill("fixture-password"); };
  const burst = page => page.locator("form").evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
  const frame = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  for (const mobile of [false, true]) {
    await test(`${mobile ? "手机" : "桌面"}：同轮提交只发送一次`, async page => {
      await fill(page); await burst(page); await page.waitForFunction(() => window.loginFixture.calls.length > 0);
      assert.equal(await page.evaluate(() => window.loginFixture.calls.length), 1);
      await page.evaluate(() => window.loginFixture.release());
      await page.waitForFunction(() => window.loginFixture.state.user?.id === 17 && !window.loginFixture.state.open);
    }, mobile);
    await test(`${mobile ? "手机" : "桌面"}：等待时保护模式、输入和关闭；失败保留输入并可重试`, async page => {
      await fill(page); await page.evaluate(() => { window.loginFixture.fail = true; });
      await page.locator("form").evaluate(form => form.requestSubmit());
      await page.waitForFunction(() => window.loginFixture.calls.length === 1);
      assert(await page.getByRole("button", { name: "注册", exact: true }).isDisabled());
      assert(await page.getByRole("button", { name: "关闭登录", exact: true }).isDisabled());
      assert(await page.getByLabel("账号", { exact: true }).evaluate(input => input.readOnly));
      await page.keyboard.press("Escape");
      await page.locator(".ios-overlay-backdrop").evaluate(button => button.click()); await frame(page);
      assert.equal(await page.evaluate(() => window.loginFixture.state.open), true);
      await page.evaluate(() => window.loginFixture.release()); await page.getByRole("alert").waitFor();
      assert.equal(await page.getByLabel("账号", { exact: true }).inputValue(), "fixture-user");
      assert.equal(await page.getByLabel("密码", { exact: true }).inputValue(), "fixture-password");
      await page.evaluate(() => { window.loginFixture.fail = false; });
      await burst(page); await page.waitForFunction(() => window.loginFixture.state.user?.id === 17);
      assert.equal(await page.evaluate(() => window.loginFixture.calls.length), 2);
    }, mobile);
  }
  await test("注册同样防重复，成功调用现有账号状态更新", async page => {
    await page.getByRole("button", { name: "注册", exact: true }).click(); await fill(page);
    await page.getByLabel("邮箱", { exact: true }).fill("fixture@example.invalid"); await burst(page);
    assert.equal(await page.evaluate(() => window.loginFixture.calls.length), 1);
    assert.equal(await page.evaluate(() => window.loginFixture.calls[0].command), "api_register");
    await page.evaluate(() => window.loginFixture.release()); await page.waitForFunction(() => window.loginFixture.state.user?.id === 17);
  });
  await test("卸载后迟到登录结果不更新用户", async page => {
    await fill(page); await page.locator("form").evaluate(form => form.requestSubmit());
    await page.waitForFunction(() => window.loginFixture.calls.length === 1);
    await page.evaluate(() => window.loginFixture.hide()); await frame(page);
    await page.evaluate(() => window.loginFixture.release()); await frame(page);
    assert.equal(await page.evaluate(() => window.loginFixture.state.user), null);
  });
  await test("正常关闭后清理密码和错误，重新打开可提交", async page => {
    await fill(page); await page.getByRole("button", { name: "关闭登录", exact: true }).click();
    await page.waitForFunction(() => !window.loginFixture.state.open);
    await page.evaluate(() => window.loginFixture.setOpen(true));
    await page.getByLabel("密码", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("密码", { exact: true }).inputValue(), "");
  });
  assert.deepEqual(report.errors, []); assert.deepEqual(report.external, []);
  if (report.failed.length) process.exitCode = 1;
} catch (e) { report.error = String(e.stack || e); process.exitCode = 1; }
finally { await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2)); await browser?.close(); await vite?.close(); console.log(JSON.stringify({ ...report, output }, null, 2)); }
