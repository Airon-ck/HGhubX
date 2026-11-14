// 真实 Profile/Store + 本地模拟 IPC；不读取应用数据，不访问内容站点。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "test-results", "profile-pagination", new Date().toISOString().replace(/[:.]/g, "-"));
const entry = resolve(root, "__profile-pagination-fixture.tsx");
const report = { transport: "本地浏览器与模拟 IPC；无账号、真实内容或原生应用数据", passed: [], failed: [], external: [], errors: [] };
const fixtureSource = `
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import Profile from "/src/pages/Profile";
import { AppProvider, useStore } from "/src/store";
import "/src/index.css";
function Probe() {
  const store = useStore();
  useEffect(() => {
    Object.assign(window.profilePaginationFixture, {
      stack: store.stack,
      removeFavorites: ids => ids.forEach(store.toggleFavLocal),
      addFavorite: store.toggleFavLocal,
      addHistory: store.addHistory,
      history: store.history,
      favs: store.favs,
      likes: store.likes,
      removeLikes: ids => ids.forEach(store.toggleLikeLocal),
    });
  }, [store]);
  return null;
}
function ProfilePage() {
  const [active,setActive]=useState(window.profilePaginationFixture.initialActive);
  useEffect(()=>{window.profilePaginationFixture.setActive=setActive;},[]);
  return <Profile active={active} wide={innerWidth>640} />;
}
const app = <AppProvider>
  <div style={{ position: "relative", width: "100%", height: "100vh" }}>
    <ProfilePage /><Probe />
  </div>
</AppProvider>;
createRoot(document.getElementById("root")).render(window.profilePaginationFixture.strictMode ? <StrictMode>{app}</StrictMode> : app);
`;

let vite, browser, lastPage;
await mkdir(output, { recursive: true });
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false }, plugins: [{
    name: "profile-pagination-fixture",
    resolveId(id) { if (id === "/__profile-pagination-fixture.tsx") return entry; },
    load(id) { if (id === entry) return fixtureSource; },
  }] });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  const html = await vite.transformIndexHtml("/__profile-pagination.html", '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/__profile-pagination-fixture.tsx"></script></body></html>');
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });

  async function open({ count = 389, failures = [], mobile = false, width = 390, strictMode = false, historyCount = 2, held = false, theme = "dark", longTitles = false, initialActive = true, likeCount = 2, loggedIn = false } = {}) {
    const context = await browser.newContext({ viewport: mobile ? { width, height: 844 } : { width: 1100, height: 900 } });
    const page = lastPage = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => report.errors.push(error.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(origin).origin) { report.external.push(url.href); return route.abort(); }
      if (url.pathname === "/__profile-pagination.html") return route.fulfill({ contentType: "text/html", body: html });
      return route.continue();
    });
    await page.addInitScript({ content: `(() => {
        const saved = sessionStorage.getItem("profile-seeded") ? localStorage.getItem("hghubx_app_v1") : null;
        (${installFixture.toString()})(${JSON.stringify({ theme, titles: ["本地测试"] })});
        const state = {
          favs: Array.from({length:${count}}, (_,i) => i+1), likes: Array.from({length:${likeCount}},(_,i)=>901+i), follows: [77],
          history: Array.from({length:${historyCount}},(_,i)=>({id:801+i,ep:3,t:55+i,dur:180,at:123+i})),
          searchHist: ["保留测试历史"], volume:0.42, muted:false, muteOnStartup:false, swipeEp:false, preferHevc:true
        };
        localStorage.setItem("hghubx_app_v1", saved ?? JSON.stringify(state));
        sessionStorage.setItem("profile-seeded", "1");
        localStorage.setItem("hghubx_auto_line", "off");
        const f = window.profilePaginationFixture = {
          calls:[], active:0, peak:0, failures:${JSON.stringify(failures)}, held:${held}, pending:[], line:0, strictMode:${strictMode}, failSave:false,initialActive:${initialActive},
          release() { this.held=false; this.pending.splice(0).forEach(done => done()); },
          releaseOne() { this.pending.shift()?.(); },
          changeLine() { this.line++; window.dispatchEvent(new Event("hg:line-changed")); },
        };
        const setItem=Storage.prototype.setItem;
        Storage.prototype.setItem=function(key,value) {
          if(this===localStorage && key==="hghubx_app_v1" && f.failSave) throw new DOMException("fixture: quota","QuotaExceededError");
          return setItem.call(this,key,value);
        };
        const original = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (command,args={}) => {
          if(command==="app_boot" && ${loggedIn}) return {strict_security:true,logged_in:true,user:{id:17,username:"fixture-user",nickname:"测试用户",counts:{like:999,collect:888,following:7}}};
          if(command !== "api_video") return original(command,args);
          const line=f.line;
          f.calls.push({id:args.id,line}); f.active++; f.peak=Math.max(f.peak,f.active);
          try {
            await new Promise(done => f.held ? f.pending.push(done) : setTimeout(done, 8 + args.id % 4 * 4));
            if(f.failures.includes(args.id)) throw "HTTP 410 Gone: fixture";
            return {id:args.id,title:(${longTitles} && args.id%2===0 ? "用于验证两行标题高度的较长测试内容标题 " : "测试内容 ")+args.id+(line ? " · 线路"+line : ""),cover:"",tags:${longTitles} && args.id%2===0 ? ["测试标签"] : [],score:8,
              episode_count:24,total_episodes:24,is_finished:true,is_original:0,description:"本地模拟详情",
              counts:{like:0,collect:0,comment:0,hot:0},episodes:[],author:{id:77,name:"测试作者"}};
          } finally {f.active--;}
        };
      })();` });
    await page.goto(`${origin}__profile-pagination.html`);
    await page.waitForFunction(() => window.profilePaginationFixture?.removeFavorites);
    return { context, page };
  }
  const titles = page => page.locator(".ios-media-grid .ios-poster-title").allTextContents();
  const expected = (first, last, line = 0) => Array.from({ length: last - first + 1 }, (_, i) => `测试内容 ${first + i}${line ? ` · 线路${line}` : ""}`);
  async function settled(page, first, last, line = 0) {
    const want = expected(first, last, line);
    await page.waitForFunction(want => {
      const got = [...document.querySelectorAll(".ios-media-grid .ios-poster-title")].map(el => el.textContent);
      return JSON.stringify(got) === JSON.stringify(want);
    }, want);
    assert.deepEqual(await titles(page), want);
  }
  const selectPage = (page, number) => page.getByRole("combobox", { name: "收藏页码" }).selectOption(String(number));
  const selectHistoryPage = (page, number) => page.getByRole("combobox", { name: "历史页码" }).selectOption(String(number));
  async function clearHistoryConfirmed(page) {
    await page.getByRole("button",{name:"清空观看历史",exact:true}).click();
    await page.getByRole("dialog",{name:"清空观看历史"}).getByRole("button",{name:"确认清空",exact:true}).click();
  }
  async function checkCase(name,options,check) {
    const {context,page}=await open(options);
    try {await check(page);report.passed.push(name);}
    catch(error) {report.failed.push({name,error:String(error.stack||error)});}
    finally {await context.close();}
  }
  await checkCase("超过80条不丢历史，更新进度不重复，1001条记录重载仍保留",{count:1,historyCount:80},async page=>{
    await settled(page,1,1);
    await page.evaluate(()=>window.profilePaginationFixture.addHistory(900001,4,88,180));
    await page.waitForFunction(()=>window.profilePaginationFixture.history.length===81);
    assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")).history.at(-1).id),880);
    await page.evaluate(()=>{
      for(let id=900002;id<=900921;id++) window.profilePaginationFixture.addHistory(id,2,20,180);
      window.profilePaginationFixture.addHistory(801,3,88,180);
    });
    await page.waitForFunction(()=>window.profilePaginationFixture.history.length===1001);
    const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")));
    assert.equal(new Set(saved.history.map(x=>x.id)).size,1001);
    assert.equal(saved.history[0].id,801);assert.equal(saved.history[0].t,88);
    await page.reload();await page.waitForFunction(()=>window.profilePaginationFixture?.history?.length===1001);
    assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1"))),saved);
  });
  await checkCase("清空历史先确认，取消不写数据，确认只清空历史",{count:1,historyCount:2},async page=>{
    await settled(page,1,1);
    await page.getByRole("button",{name:"观看历史",exact:true}).click();await settled(page,801,802);
    const saved=await page.evaluate(()=>localStorage.getItem("hghubx_app_v1"));
    await page.getByRole("button",{name:"清空观看历史",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"清空观看历史"});await dialog.waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem("hghubx_app_v1")),saved);
    await dialog.getByRole("button",{name:"取消",exact:true}).click();
    await dialog.waitFor({state:"hidden"});assert.equal(await page.evaluate(()=>localStorage.getItem("hghubx_app_v1")),saved);
    await clearHistoryConfirmed(page);await page.getByText("还没有观看记录",{exact:true}).waitFor();
    const after=await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")));
    assert.deepEqual(after,{...JSON.parse(saved),history:[]});
  });
  await checkCase("保存失败显式提示且保留旧磁盘数据，重试保存当前变化并跨重载保留",{count:1},async page=>{
    await settled(page,1,1);const saved=await page.evaluate(()=>localStorage.getItem("hghubx_app_v1"));
    await page.evaluate(()=>{const f=window.profilePaginationFixture;f.failSave=true;f.addFavorite(900001);f.addHistory(900002,2,77,180);});
    await page.getByRole("alert",{name:"本地数据未保存"}).waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem("hghubx_app_v1")),saved);
    assert(await page.evaluate(()=>window.profilePaginationFixture.favs.includes(900001)));
    await page.evaluate(()=>{window.profilePaginationFixture.failSave=false;});
    await page.getByRole("button",{name:"重试保存",exact:true}).click();
    await page.getByRole("alert",{name:"本地数据未保存"}).waitFor({state:"hidden"});
    const after=await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")));
    assert.deepEqual(after.favs,[900001,1]);assert.equal(after.history[0].id,900002);assert.equal(after.history[0].t,77);
    assert.deepEqual(after.likes,[901,902]);await page.reload();
    await page.waitForFunction(()=>window.profilePaginationFixture?.history?.[0]?.id===900002);
    assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1"))),after);
  });
  await checkCase("未打开个人页零详情请求，离开停止队列，重新进入保留页码和缓存",{count:25,initialActive:false,held:true},async page=>{
    await page.waitForFunction(()=>typeof window.profilePaginationFixture.setActive==="function");
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(()=>window.profilePaginationFixture.calls.length),0);
    await page.evaluate(()=>window.profilePaginationFixture.setActive(true));
    await page.waitForFunction(()=>window.profilePaginationFixture.pending.length===4);
    await page.evaluate(()=>{const f=window.profilePaginationFixture;f.setActive(false);});
    await page.evaluate(()=>window.profilePaginationFixture.release());
    await page.waitForFunction(()=>window.profilePaginationFixture.active===0);
    assert.equal(await page.evaluate(()=>window.profilePaginationFixture.calls.length),4);
    await page.evaluate(()=>window.profilePaginationFixture.setActive(true));await settled(page,1,12);
    assert.equal(await page.evaluate(()=>window.profilePaginationFixture.calls.length),12);
    await selectPage(page,3);await settled(page,25,25);
    const count=await page.evaluate(()=>window.profilePaginationFixture.calls.length);
    await page.evaluate(()=>window.profilePaginationFixture.setActive(false));
    await page.evaluate(()=>window.profilePaginationFixture.setActive(true));await settled(page,25,25);
    assert.equal(await page.getByRole("combobox",{name:"收藏页码"}).inputValue(),"3");
    assert.equal(await page.evaluate(()=>window.profilePaginationFixture.calls.length),count);
    assert(await page.evaluate(()=>window.profilePaginationFixture.peak<=4));
  });
  await checkCase("406条点赞完整分页与尾页播放，移除后校正，三个列表页码互相独立",{count:25,likeCount:406,historyCount:25},async page=>{
    await settled(page,1,12);await selectPage(page,3);await settled(page,25,25);
    await page.getByRole("button",{name:"我的点赞",exact:true}).click();await settled(page,901,912);
    const all=[...await titles(page)];
    for(let n=2;n<=34;n++) {
      await page.getByRole("button",{name:"下一页",exact:true}).click();
      await settled(page,901+(n-1)*12,Math.min(900+n*12,1306));all.push(...await titles(page));
    }
    assert.deepEqual(all,expected(901,1306));
    await page.getByRole("button",{name:"测试内容 1306",exact:true}).click();
    const stack=await page.evaluate(()=>window.profilePaginationFixture.stack.at(-1));
    assert.equal(stack.title,"我的点赞");assert.equal(stack.index,9);assert.equal(stack.videoIds.at(-1),1306);
    await page.getByRole("button",{name:"我的收藏",exact:true}).click();await settled(page,25,25);
    await page.getByRole("button",{name:"观看历史",exact:true}).click();await settled(page,801,812);
    await selectHistoryPage(page,2);await settled(page,813,824);
    await page.getByRole("button",{name:"我的点赞",exact:true}).click();await settled(page,1297,1306);
    await page.evaluate(()=>window.profilePaginationFixture.removeLikes(Array.from({length:10},(_,i)=>1297+i)));
    await settled(page,1285,1296);
    assert.equal(await page.getByRole("combobox",{name:"点赞页码"}).inputValue(),"33");
    const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem("hghubx_app_v1")));
    assert.equal(saved.favs.length,25);assert.equal(saved.history.length,25);assert.equal(saved.likes.length,396);
  });
  await checkCase("登录后明确显示本机计数，点赞失败可单条重试且空列表正确",{count:2,likeCount:2,loggedIn:true,failures:[901]},async page=>{
    await settled(page,1,2);
    await page.getByText(/^本机点赞\s*2$/).waitFor();
    await page.getByText(/^本机收藏\s*2$/).waitFor();
    await page.getByRole("button",{name:"我的点赞",exact:true}).click();
    await page.getByRole("button",{name:"重试点赞 901",exact:true}).waitFor();
    await page.evaluate(()=>{window.profilePaginationFixture.failures=[];});
    await page.getByRole("button",{name:"重试点赞 901",exact:true}).click();await settled(page,901,902);
    await page.evaluate(()=>window.profilePaginationFixture.removeLikes([901,902]));
    await page.getByText("还没有点赞",{exact:true}).waitFor();
    assert.equal(await page.getByRole("navigation",{name:"点赞分页"}).count(),0);
    assert.equal(await page.evaluate(()=>window.profilePaginationFixture.favs.length),2);
  });

  {
    const { context, page } = await open({ historyCount: 80 });
    await settled(page, 1, 12);
    await selectPage(page, 33); await settled(page, 385, 389);
    await page.getByRole("button", { name: "观看历史", exact: true }).click();
    await settled(page, 801, 812);
    // 旧实现只加载前 12 条；80 条历史必须能够从这里进入其余页面。
    await page.getByRole("navigation", { name: "历史分页" }).waitFor();
    assert(await page.getByRole("button", { name: "上一页", exact: true }).isDisabled());
    const all = [...await titles(page)];
    for (let number = 2; number <= 7; number++) {
      await page.getByRole("button", { name: "下一页", exact: true }).click();
      await settled(page, 801 + (number - 1) * 12, Math.min(800 + number * 12, 880));
      all.push(...await titles(page));
    }
    assert.deepEqual(all, expected(801, 880), "80 条观看历史全部可访问且顺序不变");
    assert.match(await page.getByRole("navigation", { name: "历史分页" }).innerText(), /80.*7\s*\/\s*7/);
    assert(await page.getByRole("button", { name: "下一页", exact: true }).isDisabled());
    await page.getByRole("button", { name: "测试内容 880", exact: true }).click();
    await page.waitForFunction(() => window.profilePaginationFixture.stack.length === 1);
    assert.deepEqual(await page.evaluate(() => {
      const p=window.profilePaginationFixture.stack[0]; return {ids:p.videoIds,index:p.index,ep:p.startEp,t:p.startTime};
    }), {ids:[873,874,875,876,877,878,879,880],index:7,ep:3,t:134});
    const count = await page.evaluate(() => window.profilePaginationFixture.calls.length);
    await selectHistoryPage(page, 1); await settled(page, 801, 812);
    assert.equal(await page.evaluate(() => window.profilePaginationFixture.calls.length), count, "历史详情使用缓存");
    await selectHistoryPage(page, 7); await settled(page, 873, 880);
    await page.getByRole("button", { name: "我的收藏", exact: true }).click(); await settled(page, 385, 389);
    assert.equal(await page.getByRole("combobox", { name: "收藏页码" }).inputValue(), "33");
    await page.getByRole("button", { name: "观看历史", exact: true }).click(); await settled(page, 873, 880);
    assert.equal(await page.getByRole("combobox", { name: "历史页码" }).inputValue(), "7");
    await clearHistoryConfirmed(page);
    await page.getByText("还没有观看记录", { exact: true }).waitFor();
    assert.equal(await page.getByRole("navigation", { name: "历史分页" }).count(), 0);
    await page.evaluate(() => window.profilePaginationFixture.addHistory(999,4,88,180));
    await settled(page, 999, 999);
    assert.equal(await page.getByRole("combobox", { name: "历史页码" }).inputValue(), "1");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("hghubx_app_v1")));
    assert.equal(saved.favs.length, 389); assert.deepEqual(saved.likes, [901,902]);
    assert.equal(saved.history.length, 1); assert.equal(saved.history[0].t, 88);
    await context.close();
    report.passed.push("80 条历史/7 页/尾页 8 条全部可达，跨页续播、缓存、独立页码、清空后页码复位与其他数据保留");
  }
  {
    const { context, page } = await open({ historyCount: 80, failures: [813] });
    await settled(page, 1, 12);
    await page.getByRole("button", { name: "观看历史", exact: true }).click(); await settled(page, 801, 812);
    await selectHistoryPage(page, 2);
    await page.getByRole("button", { name: "重试记录 813", exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".ios-media-grid .ios-poster-title").length === 11);
    assert.equal(await page.locator("[data-profile-id]").count(), 12);
    const count=await page.evaluate(() => window.profilePaginationFixture.calls.length);
    await page.evaluate(() => { window.profilePaginationFixture.failures=[]; });
    await page.getByRole("button", { name: "重试记录 813", exact: true }).click(); await settled(page, 813, 824);
    assert.equal(await page.evaluate(() => window.profilePaginationFixture.calls.length), count+1);
    await page.evaluate(() => { window.profilePaginationFixture.held=true; });
    await selectHistoryPage(page, 3); await page.waitForFunction(() => window.profilePaginationFixture.active === 4);
    await selectHistoryPage(page, 4); await page.evaluate(() => window.profilePaginationFixture.release());
    await settled(page, 837, 848);
    assert.deepEqual(await page.evaluate(() => window.profilePaginationFixture.calls.filter(c=>c.id>=825&&c.id<=836).map(c=>c.id)), [825,826,827,828]);
    await page.evaluate(() => { window.profilePaginationFixture.held=true; });
    await selectHistoryPage(page, 5); await page.waitForFunction(() => window.profilePaginationFixture.active === 4);
    await clearHistoryConfirmed(page);
    await page.evaluate(() => window.profilePaginationFixture.release());
    await page.getByText("还没有观看记录", { exact: true }).waitFor();
    await page.waitForFunction(() => window.profilePaginationFixture.active === 0);
    assert.equal(await page.locator("[data-profile-id]").count(), 0);
    assert(await page.evaluate(() => window.profilePaginationFixture.peak <= 4));
    await context.close(); report.passed.push("历史失败单条重试、快速翻页停止旧队列、加载中清空不会被旧响应恢复");
  }

  {
    const { context, page } = await open();
    await settled(page, 1, 12);
    // 原实现恰好显示 12 条，但没有入口访问第 13 条；此断言应先在旧代码失败。
    await page.getByRole("navigation", { name: "收藏分页" }).waitFor();
    assert(await page.getByRole("button", { name: "上一页", exact: true }).isDisabled());
    const all = [...await titles(page)];
    for (let number = 2; number <= 33; number++) {
      await page.getByRole("button", { name: "下一页", exact: true }).click();
      await settled(page, (number - 1) * 12 + 1, Math.min(number * 12, 389));
      all.push(...await titles(page));
    }
    assert.deepEqual(all, expected(1, 389), "389 条记录全部可访问且保持原顺序");
    assert(await page.getByRole("button", { name: "下一页", exact: true }).isDisabled());
    assert.match(await page.getByRole("navigation", { name: "收藏分页" }).innerText(), /389.*33\s*\/\s*33/);
    assert.equal(await page.evaluate(() => window.profilePaginationFixture.calls.length), 389);
    await selectPage(page, 1); await settled(page, 1, 12);
    assert.equal(await page.evaluate(() => window.profilePaginationFixture.calls.length), 389, "返回已加载页使用缓存");
    await selectPage(page, 33); await settled(page, 385, 389);
    await page.getByRole("button", { name: "测试内容 389", exact: true }).click();
    await page.waitForFunction(() => window.profilePaginationFixture.stack.length === 1);
    assert.deepEqual(await page.evaluate(() => {
      const p=window.profilePaginationFixture.stack[0];return {ids:p.videoIds,index:p.index};
    }), { ids: [385, 386, 387, 388, 389], index: 4 });
    await page.evaluate(() => window.profilePaginationFixture.removeFavorites([385,386,387,388,389]));
    await settled(page, 373, 384);
    assert.equal(await page.getByRole("combobox", { name: "收藏页码" }).inputValue(), "32");
    assert(await page.getByRole("button", { name: "下一页", exact: true }).isDisabled());
    await page.getByRole("button", { name: "观看历史", exact: true }).click();
    await settled(page, 801, 802);
    await page.getByRole("button", { name: "测试内容 801", exact: true }).click();
    await page.waitForFunction(() => window.profilePaginationFixture.stack.at(-1)?.startEp === 3);
    assert.equal(await page.evaluate(() => window.profilePaginationFixture.stack.at(-1).startTime), 55);
    await clearHistoryConfirmed(page);
    await page.getByText("还没有观看记录", { exact: true }).waitFor();
    await page.getByRole("button", { name: "我的收藏", exact: true }).click();
    await settled(page, 373, 384);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("hghubx_app_v1")));
    assert.deepEqual(saved.likes, [901, 902]); assert.deepEqual(saved.follows, [77]);
    assert.deepEqual(saved.searchHist, ["保留测试历史"]); assert.equal(saved.volume, 0.42);
    assert(saved.preferHevc && saved.swipeEp === false && saved.favs.length === 384);
    assert(await page.evaluate(() => window.profilePaginationFixture.peak <= 4));
    report.passed.push("389 条/33 页/尾页 5 条、顺序、缓存、末页点击、移除后校正、历史续播和清空、其他数据保留");
    await page.screenshot({ path: join(output, "desktop.png") });
    await context.close();
  }
  {
    const { context, page } = await open({ failures: [2] });
    await page.getByRole("button", { name: "重试收藏 2", exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".ios-media-grid .ios-poster-title").length === 11);
    assert.equal(await page.locator("[data-profile-id]").count(), 12);
    assert.equal((await titles(page)).length, 11);
    assert.equal(await page.getByText("还没有收藏", { exact: true }).count(), 0);
    await page.evaluate(() => { window.profilePaginationFixture.failures=[]; });
    await page.getByRole("button", { name: "重试收藏 2", exact: true }).click();
    await settled(page, 1, 12);
    assert.equal(await page.evaluate(() => window.profilePaginationFixture.calls.length), 13);
    await page.evaluate(() => { window.profilePaginationFixture.failures=Array.from({length:12},(_,i)=>i+13); });
    await selectPage(page, 2);
    await page.waitForFunction(() => document.querySelectorAll('[aria-label^="重试收藏 "]').length === 12);
    assert.equal(await page.getByText("还没有收藏", { exact: true }).count(), 0);
    await page.getByRole("button", { name: "下一页", exact: true }).click(); await settled(page, 25, 36);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("hghubx_app_v1")).favs.length), 389);
    report.passed.push("单项失败保留位置并单独重试、整页失败可继续翻页、不删除收藏");
    await context.close();
  }
  {
    const { context, page } = await open(); await settled(page, 1, 12);
    await page.evaluate(() => { window.profilePaginationFixture.held=true; });
    await selectPage(page, 2);
    await page.waitForFunction(() => window.profilePaginationFixture.active === 4);
    await selectPage(page, 3);
    await page.evaluate(() => window.profilePaginationFixture.release());
    await settled(page, 25, 36);
    assert.deepEqual(await page.evaluate(() => window.profilePaginationFixture.calls.filter(c=>c.id>=13&&c.id<=24).map(c=>c.id)), [13,14,15,16], "旧页未开始的请求停止派发");
    await page.evaluate(() => { window.profilePaginationFixture.held=true; });
    await selectPage(page, 4); await page.waitForFunction(() => window.profilePaginationFixture.active === 4);
    await page.getByRole("button", { name: "观看历史", exact: true }).click();
    await page.evaluate(() => window.profilePaginationFixture.release()); await settled(page, 801, 802);
    await page.getByRole("button", { name: "我的收藏", exact: true }).click(); await settled(page, 37, 48);
    await page.evaluate(() => { window.profilePaginationFixture.held=true; });
    await selectPage(page, 5); await page.waitForFunction(() => window.profilePaginationFixture.active === 4);
    await page.evaluate(() => { window.profilePaginationFixture.changeLine(); window.profilePaginationFixture.release(); });
    await settled(page, 49, 60, 1);
    await selectPage(page, 1); await settled(page, 1, 12, 1);
    assert(await page.evaluate(() => window.profilePaginationFixture.peak <= 4), "切页/切线路后的总并发仍不超过 4");
    report.passed.push("快速切页、切历史、切线路均忽略旧响应，取消旧队列，清理旧线路缓存，总并发不超过 4");
    await context.close();
  }
  {
    const { context, page } = await open({ count: 0 });
    await page.getByText("还没有收藏", { exact: true }).waitFor();
    assert.equal(await page.getByRole("navigation", { name: "收藏分页" }).count(), 0);
    assert.equal(await page.evaluate(() => window.profilePaginationFixture.calls.length), 0);
    await context.close(); report.passed.push("零收藏无详情请求、无无效分页");
  }
  {
    const { context, page } = await open({ count: 1, strictMode: true });
    await settled(page, 1, 1);
    assert(await page.getByRole("button", { name: "上一页", exact: true }).isDisabled());
    assert(await page.getByRole("button", { name: "下一页", exact: true }).isDisabled());
    assert(await page.evaluate(() => window.profilePaginationFixture.peak <= 4));
    await context.close(); report.passed.push("单收藏边界与 React StrictMode 重挂载正常");
  }
  {
    const { context, page } = await open({ mobile: true }); await settled(page, 1, 12);
    await selectPage(page, 33); await settled(page, 385, 389);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "移动端分页不横向溢出");
    await page.screenshot({ path: join(output, "mobile.png") });
    await context.close(); report.passed.push("390px 移动布局可跳转尾页且无横向溢出");
  }
  // 慢请求只挂起模拟 IPC；验证真实布局，无原生应用或账号数据访问。
  const geometry = page => page.locator("[data-profile-id]").evaluateAll(nodes => nodes.map(node => {
    const r=node.getBoundingClientRect();return {id:node.getAttribute("data-profile-id"),x:r.x,y:r.y,width:r.width,height:r.height};
  }));
  function sameGeometry(before,after) {
    assert.deepEqual(before.map(x=>x.id),after.map(x=>x.id));
    for(let i=0;i<before.length;i++) for(const key of ["x","y","width","height"])
      assert(Math.abs(before[i][key]-after[i][key])<1,`条目 ${before[i].id} 的 ${key} 发生跳动：${before[i][key]} → ${after[i][key]}`);
  }
  for(const {mobile,width} of [{mobile:false,width:1100},{mobile:true,width:390},{mobile:true,width:450}]) {
    const variant=mobile?`mobile-${width}`:"desktop";
    const name=mobile?`${width}px 移动浅色`:"桌面深色";
    const {context,page}=await open({count:25,historyCount:25,mobile,width,theme:mobile?"light":"dark",held:true,longTitles:true});
    try {
      await page.waitForFunction(()=>window.profilePaginationFixture.pending.length===4);
      const beforeData=await page.evaluate(()=>localStorage.getItem("hghubx_app_v1"));
      const first=await geometry(page);
      await page.screenshot({path:join(output,`loading-${variant}.png`)});
      const fills=await page.locator('[data-profile-id] > :first-child').evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).backgroundColor));
      assert(fills.every(color=>color==="rgba(0, 0, 0, 0)"),"加载条目不应显示整块有色占位");
      assert.equal(await page.locator('[data-profile-id] .ios-loader').count(),0,"不显示逐项转圈");
      assert.equal(await page.getByRole("status",{name:"本页加载状态"}).innerText(),"正在加载本页…");
      assert.equal(await page.getByRole("button",{name:/^测试内容 /}).count(),0,"未完成详情不可点击");
      await page.evaluate(()=>window.profilePaginationFixture.releaseOne());
      await page.waitForFunction(()=>document.querySelectorAll('.ios-media-grid .ios-poster-title').length===1);
      sameGeometry(first,await geometry(page));
      assert.equal(await page.getByRole("status",{name:"本页加载状态"}).innerText(),"正在加载本页…");
      await page.evaluate(()=>window.profilePaginationFixture.release());
      await page.waitForFunction(()=>document.querySelectorAll('.ios-media-grid .ios-poster-title').length===12);
      sameGeometry(first,await geometry(page));
      assert.equal(await page.getByRole("status",{name:"本页加载状态"}).innerText(),"");
      await page.screenshot({path:join(output,`loaded-${variant}.png`)});
      await page.evaluate(()=>{window.profilePaginationFixture.held=true;window.profilePaginationFixture.failures=[813];});
      await page.getByRole("button",{name:"观看历史",exact:true}).click();
      await page.waitForFunction(()=>window.profilePaginationFixture.pending.length===4);
      const historyFirst=await geometry(page);
      assert.equal(await page.locator('[data-profile-id] .ios-loader').count(),0);
      await page.evaluate(()=>window.profilePaginationFixture.release());
      await page.waitForFunction(()=>document.querySelectorAll('.ios-media-grid .ios-poster-title').length===12);
      sameGeometry(historyFirst,await geometry(page));
      await selectHistoryPage(page,2);
      await page.getByRole("button",{name:"重试记录 813",exact:true}).waitFor();
      await page.waitForFunction(()=>document.querySelectorAll('.ios-media-grid .ios-poster-title').length===11);
      const failed=await geometry(page);
      const radius=await page.locator('[data-profile-id="813"] .ios-profile-placeholder-art').evaluate(node=>parseFloat(getComputedStyle(node).borderTopLeftRadius));
      assert.equal(radius,22,"失败重试保持正常海报圆角");
      await page.evaluate(()=>{window.profilePaginationFixture.held=true;window.profilePaginationFixture.failures=[];});
      await page.getByRole("button",{name:"重试记录 813",exact:true}).click();
      await page.waitForFunction(()=>window.profilePaginationFixture.pending.length===1);
      assert.equal(await page.locator('[data-profile-id="813"] .ios-loader').count(),0);
      sameGeometry(failed,await geometry(page));
      await page.evaluate(()=>window.profilePaginationFixture.release());
      await page.waitForFunction(()=>document.querySelectorAll('.ios-media-grid .ios-poster-title').length===12);
      sameGeometry(failed,await geometry(page));
      const callsBefore=await page.evaluate(()=>window.profilePaginationFixture.calls.length);
      await selectHistoryPage(page,1);
      await page.waitForFunction(()=>document.querySelector('[data-profile-id="801"] .ios-poster'));
      assert.equal(await page.getByRole("status",{name:"本页加载状态"}).innerText(),"");
      assert.equal(await page.evaluate(()=>window.profilePaginationFixture.calls.length),callsBefore);
      assert.equal(await page.evaluate(()=>localStorage.getItem("hghubx_app_v1")),beforeData,"加载与重试不改本地记录或进度");
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      report.passed.push(`${name}：慢请求透明占位、单处提示、逐项完成无跳动、长短标题与标签等高、历史重试及缓存回页、数据保留`);
    } catch(error) {
      report.failed.push({name,error:String(error.stack||error)});
      await page.screenshot({path:join(output,`loading-failure-${variant}.png`)}).catch(()=>{});
    } finally {await context.close();}
  }
  if(report.failed.length) process.exitCode=1;
  assert.deepEqual(report.external, [], "未请求任何真实内容服务");
  assert.deepEqual(report.errors, [], "没有未处理的页面错误");
} catch (error) {
  report.error = String(error.stack || error);
  await lastPage?.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser?.close(); await vite?.close();
  console.log(JSON.stringify({ ...report, output }, null, 2));
}
