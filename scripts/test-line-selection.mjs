import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "line-selection", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
const report = { environment: "真实 Settings/Profile、store、autoLine；模拟 IPC，不访问真实账号或内容服务", passed: [], failed: [], external: [] };
const MAIN = "https://main.fixture.invalid";
const MIRROR = "https://mirror-one.fixture.invalid";
const NEW_KEY = "hghubx_auto_line";
let vite, browser, page;
const errors = [];

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });

  async function open(seed = {}, mobile = false, options = {}) {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      ...(mobile ? { userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36" } : {}),
    });
    page = await context.newPage();
    page.setDefaultTimeout(5000);
    if (options.clock) await page.clock.install();
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
      report.external.push(route.request().url());
      return route.abort();
    });
    await page.addInitScript(({ seed, MAIN, MIRROR, options }) => {
      if (!sessionStorage.getItem("line-fixture-seeded")) {
        localStorage.clear();
        for (const [key, value] of Object.entries(seed)) localStorage.setItem(key, value);
        if (options.profile) {
          localStorage.setItem("hghubx_app_v1", JSON.stringify({favs:Array.from({length:25},(_,i)=>i+1),likes:[901,902],history:Array.from({length:25},(_,i)=>({id:101+i,ep:3,t:55,dur:180,at:i+1})),follows:[77],searchHist:["保留"],volume:0.42,swipeEp:false,preferHevc:true}));
          localStorage.setItem("hghubx_swipe_ep_v2","1");
        }
        sessionStorage.setItem("line-fixture-seeded", "1");
      }
      const fixture = { base: options.base||MAIN, sessionOrigin:options.sessionOrigin||options.base||MAIN, calls: [], lineChanged: 0, failSet: false, failMirrors: false, autoMode: "success", loggedIn: options.loggedIn!==false, generation: 0, holdAuto: false, autoFinished: 0, autoCancelled: 0, autoWaiters: [], autoTarget:MIRROR, healthOk:true, mainReady:false, holdBoot:false, bootWaiters:[], bootFinished:0, videoFailures:false };
      const user={id:17,username:"fixture-user",nickname:"测试用户",avatar:"",avatar_color:"#63748b",counts:{}};
      window.addEventListener("hg:line-changed", () => fixture.lineChanged++);
      Object.assign(window, {
        isTauri: true,
        lineSelectionFixture: fixture,
        __TAURI_INTERNALS__: { async invoke(command, args = {}) {
          fixture.calls.push({ command, args });
          if (command === "app_boot") {
            let restored=false;
            if(options.restoreSession && fixture.loggedIn && fixture.base!==fixture.sessionOrigin) {fixture.base=fixture.sessionOrigin;restored=true;}
            const snapshot={strict_security:true,base:fixture.base,user:fixture.loggedIn&&fixture.base===fixture.sessionOrigin?user:null,session_protected:fixture.loggedIn,line_restored:restored};
            if(fixture.holdBoot) await new Promise(resolve=>fixture.bootWaiters.push(resolve));
            fixture.bootFinished++;
            return snapshot;
          }
          if(command === "api_login") {fixture.generation++;fixture.loggedIn=true;fixture.sessionOrigin=fixture.base;return {user};}
          if(command === "api_video") {
            if(fixture.videoFailures) throw "connection timed out: fixture";
            return {id:args.id,title:"测试内容 "+args.id,cover:"",tags:[],score:8,episode_count:24,is_finished:true,episodes:[],counts:{}};
          }
          if (command === "debug_log" || command === "playback_log_write") return;
          if (command === "playback_log_status") return { enabled: false, path: "fixture.log", error: null };
          if (command === "proxy_state") return { mode: "system", url: "", effective: null, system_proxy: false, env_proxy: false };
          if (command === "line_state") return { base: fixture.base, default: MAIN, fixed: [
            { name: "固定线路 1", url: MAIN }, { name: "固定线路 2", url: "https://secondary.fixture.invalid" },
          ] };
          if (command === "line_mirrors") {
            if (fixture.failMirrors) throw "fixture: mirror publisher unavailable";
            return { source: "fixture publisher", recommended: [{ host: "recommended.fixture.invalid", url: "https://recommended.fixture.invalid" }], items: [{ host: "mirror-one.fixture.invalid", url: MIRROR }] };
          }
          if (command === "line_set") {
            fixture.generation++;
            if (fixture.failSet) throw "fixture: line rejected";
            fixture.base = args.url;
            fixture.loggedIn = false;
            return fixture.base;
          }
          if (command === "line_cancel") { fixture.generation++; return; }
          if (command === "line_probe") return args.urls.map(url => ({ url, ok: true, status: 200, ms: 42 }));
          if (command === "line_health") return { base: fixture.base, ok: fixture.healthOk, ms: 4, status: fixture.healthOk?200:503 };
          if (command === "line_try_main") {
            const previous=fixture.base;
            if(fixture.mainReady) fixture.base=MAIN;
            return {previous,base:fixture.base,switched:previous!==fixture.base,probe:{ok:fixture.mainReady,base:MAIN,tier:"main",ms:5,status:fixture.mainReady?200:null}};
          }
          if (command === "line_auto") {
            const generation = ++fixture.generation;
            const mode = fixture.autoMode;
            if (fixture.holdAuto) await new Promise(resolve => fixture.autoWaiters.push(resolve));
            const previous = fixture.base;
            const cancelled = generation !== fixture.generation;
            fixture.autoFinished++;
            if (cancelled) {
              fixture.autoCancelled++;
              return { previous, base: previous, switched: false, cancelled: true, pick: { base: MIRROR, tier: "mirror", ms: 34, reason: "mirror-fallback", candidates: [] } };
            }
            if (mode === "all-down") return { previous, base: previous, switched: false, cancelled: false, pick: { base: previous, tier: "none", ms: 0, reason: "all-down", candidates: [] } };
            fixture.base = fixture.autoTarget;
            return { previous, base: fixture.base, switched: previous !== fixture.base, cancelled: false, pick: { base: fixture.base, tier: "mirror", ms: 34, reason: "mirror-fallback", candidates: [{ tier: "mirror", url: fixture.base, ok: true, reachable: true, ms: 34, status: 200 }] } };
          }
          throw new Error(`Unexpected IPC: ${command}`);
        } },
      });
    }, { seed, MAIN, MIRROR, options });
    await page.goto(`${origin}tests/line-selection.html${options.profile?"?profile=1":""}`);
    await page.waitForFunction(() => window.lineSelectionSnapshot?.ready);
    return { context, page };
  }

  const calls = (page, command) => page.evaluate(command => window.lineSelectionFixture.calls.filter(call => call.command === command), command);
  const sourceButton = page => page.getByRole("button").filter({ has: page.getByText("播放源", { exact: true }) });

  {
    const { context, page } = await open({ "hg.autoLine": "off" });
    assert.equal(await page.evaluate(() => window.lineSelectionControls.autoLineEnabled()), false);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), NEW_KEY), "off");
    assert.equal(await page.evaluate(() => localStorage.getItem("hg.autoLine")), null);
    assert.equal((await calls(page, "line_auto")).length, 0);
    await page.evaluate(async () => {
      await window.lineSelectionControls.pickLine("fixture-disabled", true);
      window.dispatchEvent(new Event("online"));
    });
    assert.equal((await calls(page, "line_auto")).length, 0);
    await page.reload();
    await page.waitForFunction(() => window.lineSelectionSnapshot?.ready);
    assert.equal(await page.evaluate(() => window.lineSelectionControls.autoLineEnabled()), false);
    assert.equal((await calls(page, "line_auto")).length, 0);
    report.passed.push("Legacy automatic-line opt-out migrates to HGhubX storage, survives reload and suppresses boot/manual/online auto selection");
    await context.close();
  }

  {
    const { context, page } = await open({ "hg.autoLine": "on", [NEW_KEY]: "off" });
    assert.equal(await page.evaluate(() => window.lineSelectionControls.autoLineEnabled()), false);
    assert.equal((await calls(page, "line_auto")).length, 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("hg.autoLine")), null);
    report.passed.push("The HGhubX preference takes precedence over conflicting legacy storage");
    await context.close();
  }

  for (const mobile of [false, true]) {
    const { context, page } = await open({ [NEW_KEY]: "off" }, mobile);
    await sourceButton(page).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByText("固定线路 2", { exact: true }).waitFor();
    await dialog.getByText("mirror-one.fixture.invalid", { exact: true }).waitFor();
    await dialog.getByText("recommended.fixture.invalid", { exact: true }).waitFor();
    assert.equal((await calls(page, "line_mirrors")).length, 1);
    await dialog.getByRole("button").filter({ hasText: "mirror-one.fixture.invalid" }).click();
    await page.waitForFunction(() => window.lineSelectionFixture.base === "https://mirror-one.fixture.invalid" && window.lineSelectionSnapshot.lineEpoch === 1);
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.lineChanged), 1);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.user), null);
    assert.deepEqual((await calls(page, "line_set")).map(call => call.args), [{ url: MIRROR }]);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await sourceButton(page).getByText("mirror-one.fixture.invalid", { exact: true }).waitFor();
    await sourceButton(page).click();
    await dialog.waitFor();
    assert.equal((await calls(page, "line_mirrors")).length, 1);
    await page.screenshot({ path: join(output, mobile ? "line-picker-android.png" : "line-picker-desktop.png"), fullPage: true, animations: "disabled" });
    report.passed.push(`${mobile ? "Android-sized sheet" : "Desktop dialog"}: Settings opens the real picker; fixed/recommended/mirror rows load; successful selection updates current line, store epoch and settings host and clears stale user UI`);
    await context.close();
  }

  {
    const { context, page } = await open({ [NEW_KEY]: "off" });
    await sourceButton(page).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("mirror-one.fixture.invalid", { exact: true }).waitFor();
    await page.evaluate(() => { window.lineSelectionFixture.failSet = true; });
    await dialog.getByRole("button").filter({ hasText: "mirror-one.fixture.invalid" }).click();
    await page.getByText("fixture: line rejected", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.base), MAIN);
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.lineChanged), 0);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.lineEpoch), 0);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.user?.id), 17);
    report.passed.push("Rejected manual selection retains line, login UI and content epoch without emitting line-changed");
    await context.close();
  }

  {
    const { context, page } = await open({ [NEW_KEY]: "off" }, false, {loggedIn:false});
    const toggle = page.getByRole("switch", { name: "自动选择线路", exact: true });
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    await toggle.click();
    await page.waitForFunction(() => window.lineSelectionFixture.base === "https://mirror-one.fixture.invalid");
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), NEW_KEY), "on");
    await sourceButton(page).getByText("mirror-one.fixture.invalid", { exact: true }).waitFor();
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), NEW_KEY), "off");
    const before = (await calls(page, "line_auto")).length;
    await page.evaluate(async () => { window.dispatchEvent(new Event("online")); await window.lineSelectionControls.pickLine("disabled-after-enable", true); });
    assert.equal((await calls(page, "line_auto")).length, before);
    report.passed.push("The real automatic-line switch persists its state, selects on enable, refreshes settings host and prevents later selection after disable");
    await context.close();
  }

  {
    const { context, page } = await open({ [NEW_KEY]: "on" }, false, {loggedIn:false});
    await page.waitForFunction(() => window.lineSelectionFixture.base === "https://mirror-one.fixture.invalid" && window.lineSelectionSnapshot.ready);
    await page.evaluate(() => { window.lineSelectionFixture.autoMode = "all-down"; });
    const before = await page.evaluate(() => ({ base: window.lineSelectionFixture.base, changes: window.lineSelectionFixture.lineChanged, epoch: window.lineSelectionSnapshot.lineEpoch }));
    await page.evaluate(() => window.lineSelectionControls.pickLine("fixture-all-down", true));
    const after = await page.evaluate(() => ({ base: window.lineSelectionFixture.base, changes: window.lineSelectionFixture.lineChanged, epoch: window.lineSelectionSnapshot.lineEpoch }));
    assert.deepEqual(after, before);
    await page.getByText("线路全部不可用，请检查网络或代理", { exact: true }).waitFor();
    report.passed.push("All-down automatic selection keeps the existing line and content epoch and reports failure instead of a successful switch");
    await context.close();
  }

  {
    const { context, page } = await open({ [NEW_KEY]: "off" }, false, {loggedIn:false});
    const toggle = page.getByRole("switch", { name: "自动选择线路", exact: true });
    await page.evaluate(() => { window.lineSelectionFixture.holdAuto = true; });
    await toggle.click();
    await page.waitForFunction(() => window.lineSelectionFixture.autoWaiters.length === 1);
    await toggle.click();
    await page.waitForFunction(() => window.lineSelectionFixture.calls.some(call => call.command === "line_cancel"));
    await page.evaluate(() => { window.lineSelectionFixture.autoWaiters.splice(0).forEach(resolve => resolve()); });
    await page.waitForFunction(() => window.lineSelectionFixture.autoFinished === 1);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.base), MAIN);
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.autoCancelled), 1);
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.lineChanged), 0);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.lineEpoch), 0);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), NEW_KEY), "off");
    const sequence = (await page.evaluate(() => window.lineSelectionFixture.calls)).map(call => call.command);
    assert(sequence.indexOf("line_cancel") > sequence.indexOf("line_auto"));
    report.passed.push("Disabling auto selection while its IPC request is pending invokes cancellation; a delayed cancelled response cannot switch lines or emit line-changed (generation-aware IPC fixture)");
    await context.close();
  }

  {
    const { context, page } = await open({ [NEW_KEY]: "off" }, false, {loggedIn:false});
    const toggle = page.getByRole("switch", { name: "自动选择线路", exact: true });
    await page.evaluate(() => { window.lineSelectionFixture.holdAuto = true; });
    await toggle.click();
    await page.waitForFunction(() => window.lineSelectionFixture.autoWaiters.length === 1);
    await sourceButton(page).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("固定线路 2", { exact: true }).waitFor();
    await dialog.getByRole("button").filter({ hasText: "固定线路 2" }).click();
    await page.waitForFunction(() => window.lineSelectionFixture.base === "https://secondary.fixture.invalid" && window.lineSelectionSnapshot.lineEpoch === 1);
    await page.evaluate(() => { window.lineSelectionFixture.autoWaiters.splice(0).forEach(resolve => resolve()); });
    await page.waitForFunction(() => window.lineSelectionFixture.autoFinished === 1);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.base), "https://secondary.fixture.invalid");
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.autoCancelled), 1);
    assert.equal(await page.evaluate(() => window.lineSelectionFixture.lineChanged), 1);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.lineEpoch), 1);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), NEW_KEY), "off");
    const sequence = (await page.evaluate(() => window.lineSelectionFixture.calls)).map(call => call.command);
    assert(sequence.indexOf("line_cancel") > sequence.indexOf("line_auto"));
    assert(sequence.indexOf("line_set") > sequence.indexOf("line_cancel"));
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await sourceButton(page).getByText("secondary.fixture.invalid", { exact: true }).waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    report.passed.push("Manual selection cancels the pending automatic request before line_set, pauses auto mode and remains selected when stale auto results arrive (generation-aware IPC fixture)");
    await context.close();
  }

  const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  async function authTest(name, options, check) {
    const {context,page}=await open({[NEW_KEY]:options.autoOff?"off":"on"},false,options);
    try {await check(page);report.passed.push(name);}
    catch(error) {report.failed.push({name,error:String(error.stack||error)});await page.screenshot({path:join(output,`auth-failure-${report.failed.length}.png`)}).catch(()=>{});}
    finally {await context.close();}
  }
  await authTest("已登录：收藏/历史翻页和详情网络失败不改变站点或账号",{profile:true,base:MIRROR},async page=>{
    await page.waitForFunction(()=>document.querySelectorAll('.ios-poster-title').length===12);
    assert.equal(await page.evaluate(()=>window.lineSelectionSnapshot.user?.id),17);
    const before=await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")));
    await page.evaluate(()=>{const f=window.lineSelectionFixture;f.videoFailures=true;f.healthOk=false;f.autoTarget="https://main.fixture.invalid";});
    await page.getByRole("button",{name:"下一页",exact:true}).click();
    await page.waitForFunction(()=>document.querySelectorAll('[aria-label^="重试收藏 "]').length===12);
    await frame(page);
    assert.equal(await page.evaluate(()=>window.lineSelectionSnapshot.user?.id),17);
    assert.equal(await page.evaluate(()=>window.lineSelectionFixture.base),MIRROR);
    assert.equal((await calls(page,"line_auto")).length,0);
    assert.equal((await calls(page,"line_health")).length,0);
    await page.evaluate(()=>{window.lineSelectionFixture.videoFailures=false;});
    await page.getByRole("button",{name:"上一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 1",exact:true}).waitFor();
    await page.getByRole("button",{name:"下一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 13",exact:true}).waitFor();
    await page.getByRole("button",{name:"下一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 25",exact:true}).waitFor();
    await page.getByRole("button",{name:"上一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 13",exact:true}).waitFor();
    await page.getByRole("button",{name:"上一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 1",exact:true}).waitFor();
    await page.getByRole("button",{name:"观看历史",exact:true}).click();
    await page.getByRole("button",{name:"下一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 113",exact:true}).waitFor();
    await page.getByRole("button",{name:"下一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 125",exact:true}).waitFor();
    await page.getByRole("button",{name:"上一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 113",exact:true}).waitFor();
    await page.getByRole("button",{name:"上一页",exact:true}).click();
    await page.getByRole("button",{name:"测试内容 101",exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.lineSelectionSnapshot.user?.id),17);
    assert.equal(await page.evaluate(()=>window.lineSelectionFixture.base),MIRROR);
    assert.equal((await calls(page,"line_auto")).length,0);
    assert.equal((await calls(page,"api_logout")).length,0);
    const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")));
    assert.deepEqual(saved,before);
  });
  await authTest("已登录：前后台切换、定时检测与联网事件均不自动回主站",{profile:true,base:MIRROR,clock:true},async page=>{
    await page.waitForFunction(()=>window.lineSelectionSnapshot.user?.id===17);
    await page.evaluate(()=>{
      const f=window.lineSelectionFixture;f.mainReady=true;f.visibility="hidden";
      Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>f.visibility});
      document.dispatchEvent(new Event("visibilitychange"));f.visibility="visible";document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
    });
    await frame(page);await page.clock.fastForward(121000);await frame(page);
    assert.equal(await page.evaluate(()=>window.lineSelectionFixture.base),MIRROR);
    assert.equal(await page.evaluate(()=>window.lineSelectionSnapshot.user?.id),17);
    assert.equal((await calls(page,"line_try_main")).length,0);
    assert.equal((await calls(page,"line_auto")).length,0);
  });
  await authTest("登录中：旧自动探测被取消，晚返回不能覆盖新登录",{autoOff:true,loggedIn:false},async page=>{
    await page.evaluate(()=>{window.lineSelectionFixture.holdAuto=true;});
    await page.getByRole("switch",{name:"自动选择线路",exact:true}).click();
    await page.waitForFunction(()=>window.lineSelectionFixture.autoWaiters.length===1);
    await page.evaluate(()=>window.lineSelectionControls.login());
    await page.waitForFunction(()=>window.lineSelectionFixture.calls.some(c=>c.command==="line_cancel"));
    await page.evaluate(()=>window.lineSelectionFixture.autoWaiters.splice(0).forEach(resolve=>resolve()));
    await page.waitForFunction(()=>window.lineSelectionFixture.autoFinished===1);await frame(page);
    assert.equal(await page.evaluate(()=>window.lineSelectionFixture.base),MAIN);
    assert.equal(await page.evaluate(()=>window.lineSelectionSnapshot.user?.id),17);
    assert.equal(await page.evaluate(()=>window.lineSelectionFixture.lineChanged),0);
  });
  await authTest("账号读取竞态：登录前发出的旧 boot 响应不能覆盖新登录",{autoOff:true,loggedIn:false},async page=>{
    await page.evaluate(()=>{window.lineSelectionFixture.holdBoot=true;window.dispatchEvent(new Event("hg:proxy-changed"));});
    await page.waitForFunction(()=>window.lineSelectionFixture.bootWaiters.length===1);
    await page.evaluate(()=>window.lineSelectionControls.login());
    const finished=await page.evaluate(()=>window.lineSelectionFixture.bootFinished);
    await page.evaluate(()=>{window.lineSelectionFixture.holdBoot=false;window.lineSelectionFixture.bootWaiters.splice(0).forEach(resolve=>resolve());});
    await page.waitForFunction(n=>window.lineSelectionFixture.bootFinished>n,finished);await frame(page);
    assert.equal(await page.evaluate(()=>window.lineSelectionSnapshot.user?.id),17);
  });
  await authTest("启动恢复：已有错位会话恢复原站点，重载后保持登录与本地数据",{profile:true,base:MAIN,sessionOrigin:MIRROR,restoreSession:true},async page=>{
    await page.waitForFunction(()=>window.lineSelectionSnapshot.user?.id===17);
    assert.equal((await calls(page,"line_auto")).length,0);
    assert.equal(await page.evaluate(()=>window.lineSelectionFixture.base),MIRROR);
    await page.reload();await page.waitForFunction(()=>window.lineSelectionSnapshot.user?.id===17);
    assert.equal(await page.evaluate(()=>window.lineSelectionFixture.base),MIRROR);
    assert.equal((await calls(page,"line_auto")).length,0);
    assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")).favs.length),25);
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(report.external, []);
  if(report.failed.length) process.exitCode=1;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = String(error.stack || error);
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
  console.log(`Artifacts: ${output}`);
}
