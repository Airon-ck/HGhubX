// 检测真实列表页面的多页入口；只使用隔离浏览器、模拟 IPC 和虚拟入口。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "test-results/list-pagination-audit", new Date().toISOString().replace(/[:.]/g, "-"));
const entry = resolve(root, "__list-pagination-audit.tsx");
const report = { transport: "真实组件、模拟 IPC、无真实账号或应用存储访问", passed: [], failed: [], external: [], errors: [] };
const fixtureSource = `
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useStore } from "/src/store";
import Search from "/src/pages/Search";
import { InplaceSearch } from "/src/components/InplaceSearch";
import { FollowingPage, UserPage } from "/src/pages/User";
import { TagPage, TopicPage, TopicsPage } from "/src/pages/Discover";
import { PostsPage } from "/src/pages/Posts";
import { CommentsPanel } from "/src/components/Panels";
import "/src/index.css";
const mode = window.listAudit.mode;
const noop = () => {};
function Content() {
  const store = useStore();
  const [identity,setIdentity] = useState("fixture");
  const [commentScope,setCommentScope] = useState({videoId:1,ep:1,kind:"video"});
  useEffect(() => { Object.assign(window.listAudit,{changeIdentity:setIdentity,changeComment:setCommentScope,changeUser:store.setUser,stack:store.stack}); },[store]);
  if (!store.strictSecurityReady) return null;
  const page = mode.startsWith("inplace") || mode.startsWith("original")
  ? <InplaceSearch kind={mode.endsWith("post") ? "post" : "video"} scope={mode.startsWith("original") ? "original" : undefined} onClose={noop} wide />
  : mode.startsWith("search") ? <Search active wide />
  : mode === "user" ? <UserPage id={77} onBack={noop} wide />
  : mode === "following" ? <FollowingPage onBack={noop} wide />
  : mode.startsWith("tag") ? <TagPage tag={identity} name="测试标签" onBack={noop} wide />
  : mode === "posts" ? <PostsPage onBack={noop} wide />
  : mode === "comments" ? <CommentsPanel {...commentScope} total={45} onClose={noop} />
  : mode === "topics" ? <TopicsPage onBack={noop} wide />
  : <TopicPage slug={identity} name="测试专题" onBack={noop} wide />;
  return <div style={{position:"relative",height:"100vh"}}>{page}</div>;
}
createRoot(document.getElementById("root")).render(<AppProvider><Content /></AppProvider>);
`;
let vite, browser, lastPage;
await mkdir(output, { recursive: true });
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false }, plugins: [{
    name: "list-pagination-audit",
    resolveId(id) { if (id === "/__list-pagination-audit.tsx") return entry; },
    load(id) { if (id === entry) return fixtureSource; },
  }] });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  const html = await vite.transformIndexHtml("/__list-pagination-audit.html", '<!doctype html><html><body><div id="root"></div><script type="module" src="/__list-pagination-audit.tsx"></script></body></html>');
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });

  async function open(mode) {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    const page = lastPage = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => report.errors.push({ mode, error: error.message }));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(origin).origin) { report.external.push(url.href); return route.abort(); }
      if (url.pathname === "/__list-pagination-audit.html") return route.fulfill({ contentType: "text/html", body: html });
      return route.continue();
    });
    await page.addInitScript({ content: `(${installFixture.toString()})(${JSON.stringify({ theme: "dark", titles: ["模拟"] })});
      (() => {
        localStorage.setItem("hghubx_auto_line","off");
        const f = window.listAudit = { mode:${JSON.stringify(mode)}, calls:[], observers:new Set(), active:0,
          failures:${JSON.stringify(mode === "tag-failure" ? [2] : [])},held:false,pending:[],responseMode:"normal",line:0,
          sendCalls:[],heldSend:false,pendingSends:[],failSend:false,
          releaseSends(){this.heldSend=false;this.pendingSends.splice(0).forEach(done=>done());},
          release(){this.held=false;this.pending.splice(0).forEach(done=>done());},
          changeLine(){this.line++;window.dispatchEvent(new Event("hg:line-changed"));},
          intersect() { for (const observer of [...this.observers]) observer.callback([...observer.targets].map(target=>({target,isIntersecting:true,intersectionRatio:1}))); }
        };
        window.IntersectionObserver = class {
          constructor(callback) {this.callback=callback;this.targets=new Set();f.observers.add(this);}
          observe(target) {this.targets.add(target);} unobserve(target){this.targets.delete(target);}
          disconnect(){f.observers.delete(this);}
        };
        const original = window.__TAURI_INTERNALS__.invoke;
        const user = {id:77,username:"fixture",nickname:"测试用户",counts:{}};
        window.__TAURI_INTERNALS__.invoke = async (command,args={}) => {
          if(command === "app_boot") return {user,logged_in:true,strict_security:true};
          if(command === "api_comment_send") {
            f.sendCalls.push({args,line:f.line});
            if(f.heldSend) await new Promise(done=>f.pendingSends.push(done));
            if(f.failSend) throw "模拟发送失败";
            return {ok:true};
          }
          if(command === "api_user") return user;
          if(command === "api_user_stats") return {video_count:45};
          if(!["api_search","api_tag_videos","api_user_videos","api_following","api_post_category","api_comments","api_post_comments","api_topic","api_topics"].includes(command)) return original(command,args);
          const p=args.page||1;
          const line=f.line;
          f.calls.push({command,page:p,args,line}); f.active++;
          try {
            await new Promise(done=>f.held?f.pending.push(done):setTimeout(done,15));
            if(f.failures.includes(p)) throw "HTTP 500: 模拟翻页失败";
            if(f.responseMode==="malformed") return null;
            if(command==="api_topics") {
              const size=args.size||100,total=125,start=(p-1)*size;
              return {items:Array.from({length:Math.max(0,Math.min(size,total-start))},(_,i)=>({id:start+i+1,slug:"topic-"+(start+i+1),title:"专题 "+(start+i+1),cover:"",video_count:45})),
                pagination:{page:p,pages:Math.ceil(total/size),size,total}};
            }
            const start=p===1?1:p===2?20:39, end=p===1?20:p===2?39:45;
            const identity=args.slug||args.tag||"fixture";
            let items=Array.from({length:end-start+1},(_,i)=>({id:start+i,title:(args.q==="旧关键词"?"过期内容 ":"列表内容 ")+(start+i)+(identity==="fixture"?"":" · "+identity)+(line?" · 线路"+line:""),
              cover:"",tags:[],score:8,hot:5,episode_count:24,is_finished:true,is_original:f.mode.startsWith("original")&&p<3&&args.q!=="旧关键词"?0:1,
              nickname:"测试用户",user_id:77,text:"测试评论 "+(start+i)+(args.ep&&args.ep!==1?" · 集"+args.ep:"")+(args.id&&args.id!==1?" · 视频"+args.id:"")+(line?" · 线路"+line:""),time:"刚刚",like_count:0,reply_count:0}));
            if(f.responseMode==="repeat"&&p>1) items=Array.from({length:20},(_,i)=>({...items[0],id:i+1,title:"列表内容 "+(i+1)}));
            if(f.responseMode==="empty") items=[];
            const result={items,pagination:{page:f.responseMode==="wrong-page"?1:p,pages:3,size:20,total:45}};
            if(f.responseMode==="no-pagination") delete result.pagination;
            if(command==="api_topic") return {topic:{id:1,title:"测试专题",slug:"fixture",video_count:45},videos:result,related:[]};
            return result;
          } finally {f.active--;}
        };
      })();` });
    await page.goto(`${origin}__list-pagination-audit.html`);
    await page.waitForFunction(() => window.listAudit.changeIdentity);
    return { context, page };
  }
  const titles = page => page.locator(".ios-media-grid .ios-poster-title").allTextContents();
  async function waitCount(page, count, comments = false) {
    await page.waitForFunction(({count,comments}) => {
      const elements=comments ? [...document.querySelectorAll("p")].filter(el=>/^测试评论 \d+$/.test(el.textContent)) : document.querySelectorAll(".ios-media-grid .ios-poster-title");
      return elements.length===count;
    }, {count,comments});
  }
  const frame = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  async function test(name, mode, group, check) {
    if (process.env.LIST_PAGINATION_GROUP && process.env.LIST_PAGINATION_GROUP !== group) return;
    if (process.env.LIST_PAGINATION_CASE && !name.includes(process.env.LIST_PAGINATION_CASE)) return;
    const { context, page } = await open(mode);
    const snapshot = () => page.evaluate(() => {
      const {favs,likes,history,volume,follows}=JSON.parse(localStorage.getItem("hghubx_app_v1"));
      return {favs,likes,history,volume,follows};
    });
    await frame(page);
    const before=await snapshot();
    try {
      await check(page);
      assert.deepEqual(await snapshot(),before,"列表操作不改变收藏、点赞、历史及其他设置");
      report.passed.push(name);
    } catch(error) {
      report.failed.push({name,error:String(error.stack||error)});
      await page.screenshot({path:join(output,`failure-${report.failed.length}.png`)}).catch(()=>{});
    } finally { await context.close(); }
  }

  for (const mode of ["search-video", "search-post", "inplace-video", "inplace-post", "tag", "user", "following", "posts", "comments"]) {
    await test(`${mode}：3 页共 45 条，跨页去重，后续入口可用`,mode,"normal",async page=>{
    if (mode.startsWith("search") || mode.startsWith("inplace")) {
      const query=page.getByRole("textbox").first(); await query.fill("分页测试"); await query.press("Enter");
      if(mode === "search-post") {
        await waitCount(page,20);
        await page.getByRole("button", {name:"帖子",exact:true}).click();
        await page.waitForFunction(() => window.listAudit.calls.some(c=>c.args.kind==="post")&&window.listAudit.active===0);
        await frame(page);
      }
    }
    const comments=mode==="comments";
    const count=n => waitCount(page,n,comments);
    await count(20);
    for (const expectedCount of [39,45]) {
      if (mode.startsWith("search") || mode.startsWith("inplace")) await page.getByRole("button",{name:"加载更多",exact:true}).click();
      else if(comments) await page.getByRole("button",{name:"查看更多",exact:true}).click();
      else await page.evaluate(() => window.listAudit.intersect());
      await count(expectedCount);
      await frame(page);
    }
    if (!comments) assert.deepEqual(await titles(page),Array.from({length:45},(_,i)=>"列表内容 "+(i+1)));
    const calls=await page.evaluate(() => window.listAudit.calls.filter(c=>window.listAudit.mode!=="search-post"||c.args.kind==="post").map(c=>c.page));
    assert.deepEqual(calls,[1,2,3]);
    });
  }
  await test("专题列表：125 项全部可达，刷新失败保留旧数据并重试第一页","topics","remote",async page=>{
    const count=()=>page.locator(".ios-topic-card .clamp-1").count();
    await page.locator(".ios-topic-card").first().waitFor();
    while(await count()<125) {
      const before=await count();
      await page.getByRole("button",{name:"加载更多",exact:true}).click();
      await page.waitForFunction(n=>document.querySelectorAll(".ios-topic-card .clamp-1").length>n,before);
    }
    assert.deepEqual(await page.locator(".ios-topic-card .clamp-1").allTextContents(),Array.from({length:125},(_,i)=>"专题 "+(i+1)));
    const calls=await page.evaluate(()=>window.listAudit.calls);
    assert(calls.every(c=>c.args.size===20));
    assert.deepEqual(calls.map(c=>c.page),[1,2,3,4,5,6,7]);
    await page.evaluate(()=>{window.listAudit.failures=[1];});
    await page.getByRole("button",{name:"刷新",exact:true}).click();
    await page.getByRole("button",{name:"重试",exact:true}).waitFor();
    assert.equal(await count(),125);
    await page.evaluate(()=>{window.listAudit.failures=[];});
    await page.getByRole("button",{name:"重试",exact:true}).click();
    await page.waitForFunction(()=>document.querySelectorAll(".ios-topic-card .clamp-1").length===20);
    assert.equal(await page.evaluate(()=>window.listAudit.calls.at(-1).page),1);
  });
  await test("专题详情：真实传递页码，3 页追加去重，末项播放队列正确","topic","remote",async page=>{
    await waitCount(page,20);
    for(const count of [39,45]) {
      await page.getByRole("button",{name:"加载更多",exact:true}).click(); await waitCount(page,count);
    }
    assert.deepEqual(await titles(page),Array.from({length:45},(_,i)=>"列表内容 "+(i+1)));
    assert.deepEqual(await page.evaluate(()=>window.listAudit.calls.map(c=>[c.page,c.args.size])),[[1,20],[2,20],[3,20]]);
    await page.getByRole("button",{name:"列表内容 45",exact:true}).click();
    await page.waitForFunction(()=>window.listAudit.stack.length===1);
    assert.deepEqual(await page.evaluate(()=>({ids:window.listAudit.stack[0].videoIds,index:window.listAudit.stack[0].index})),{ids:Array.from({length:45},(_,i)=>i+1),index:44});
  });
  await test("原创搜索：连续两批无匹配仍可翻页，失败显式重试且不自动扫描","original-empty","search",async page=>{
    const query=page.getByRole("textbox").first(); await query.fill("分页测试"); await query.press("Enter");
    await page.getByRole("button",{name:"加载更多",exact:true}).waitFor();
    assert.equal((await titles(page)).length,0);
    assert.equal(await page.evaluate(()=>window.listAudit.calls.length),1);
    await page.evaluate(()=>{window.listAudit.failures=[2];});
    await page.getByRole("button",{name:"加载更多",exact:true}).click();
    await page.getByRole("button",{name:"重试",exact:true}).waitFor();
    await page.evaluate(()=>{window.listAudit.failures=[];});
    await page.getByRole("button",{name:"重试",exact:true}).click();
    await page.getByRole("button",{name:"加载更多",exact:true}).waitFor();
    assert.equal((await titles(page)).length,0);
    await page.getByRole("button",{name:"加载更多",exact:true}).click(); await waitCount(page,7);
    assert.deepEqual(await titles(page),Array.from({length:7},(_,i)=>"列表内容 "+(i+39)));
    assert.deepEqual(await page.evaluate(()=>window.listAudit.calls.map(c=>c.page)),[1,2,2,3]);
  });
  await test("标签：第二页失败保留首批，停止自动重试，手动重试原页继续追加","tag-failure","remote",async page=>{
    await waitCount(page,20);
    await page.evaluate(() => window.listAudit.intersect());
    await page.getByRole("button",{name:"重试",exact:true}).waitFor();
    await page.evaluate(()=>{window.listAudit.intersect();window.listAudit.intersect();});
    await frame(page);
    assert.equal((await titles(page)).length,20);
    assert.equal(await page.evaluate(()=>window.listAudit.calls.length),2);
    await page.evaluate(()=>{window.listAudit.failures=[];});
    await page.getByRole("button",{name:"重试",exact:true}).click(); await waitCount(page,39);
    await page.getByRole("button",{name:"加载更多",exact:true}).click(); await waitCount(page,45);
    assert.deepEqual(await page.evaluate(()=>window.listAudit.calls.map(c=>c.page)),[1,2,2,3]);
  });
  for(const mode of ["topic","tag"]) await test(`${mode}：换页面和切线路丢弃旧响应，重复点击只派发一次`,mode,"remote",async page=>{
    await waitCount(page,20);
    await page.evaluate(()=>{window.listAudit.held=true;});
    await page.getByRole("button",{name:"加载更多",exact:true}).click();
    await page.waitForFunction(()=>window.listAudit.active===1);
    await page.evaluate(()=>{window.listAudit.intersect();window.listAudit.intersect();});
    assert.equal(await page.evaluate(()=>window.listAudit.calls.length),2);
    await page.evaluate(()=>{window.listAudit.held=false;window.listAudit.changeIdentity("next");});
    await page.getByRole("button",{name:"列表内容 1 · next",exact:true}).waitFor();
    await waitCount(page,20);
    await page.evaluate(()=>window.listAudit.release());
    await page.waitForFunction(()=>window.listAudit.active===0); await frame(page);
    assert((await titles(page)).every(title=>title.endsWith(" · next")));
    assert.equal((await titles(page)).length,20);
    await page.evaluate(()=>{window.listAudit.held=true;});
    await page.getByRole("button",{name:"加载更多",exact:true}).click();
    await page.waitForFunction(()=>window.listAudit.active===1);
    await page.evaluate(()=>{window.listAudit.held=false;window.listAudit.changeLine();});
    await page.getByRole("button",{name:"列表内容 1 · next · 线路1",exact:true}).waitFor();
    await page.evaluate(()=>window.listAudit.release());
    await page.waitForFunction(()=>window.listAudit.active===0); await frame(page);
    assert.deepEqual(await titles(page),Array.from({length:20},(_,i)=>`列表内容 ${i+1} · next · 线路1`));
  });
  await test("异常分页：重复页、错误页码、空白中间页均保留旧内容并可重试","topic","remote",async page=>{
    await waitCount(page,20);
    for(const responseMode of ["repeat","wrong-page","empty","malformed"]) {
      await page.evaluate(mode=>{window.listAudit.responseMode="normal";window.listAudit.changeIdentity(mode);},responseMode);
      await page.getByRole("button",{name:`列表内容 1 · ${responseMode}`,exact:true}).waitFor();
      await page.evaluate(mode=>{window.listAudit.responseMode=mode;},responseMode);
      const before=await page.evaluate(()=>window.listAudit.calls.length);
      await page.getByRole("button",{name:"加载更多",exact:true}).click();
      await page.getByRole("button",{name:"重试",exact:true}).waitFor();
      if(responseMode==="malformed") await page.getByText("专题内容暂不可用，请重试",{exact:true}).waitFor();
      await page.evaluate(()=>{window.listAudit.intersect();window.listAudit.intersect();}); await frame(page);
      assert.equal((await titles(page)).length,20);
      assert.equal(await page.evaluate(()=>window.listAudit.calls.length),before+1);
      await page.evaluate(()=>{window.listAudit.responseMode="normal";});
      await page.getByRole("button",{name:"重试",exact:true}).click(); await waitCount(page,39);
    }
    await page.evaluate(()=>{window.listAudit.responseMode="no-pagination";window.listAudit.changeIdentity("legacy");});
    await page.getByRole("button",{name:"列表内容 1 · legacy",exact:true}).waitFor(); await waitCount(page,20);
    assert.equal(await page.getByRole("button",{name:"加载更多",exact:true}).count(),0);
  });
  await test("原创搜索：换词丢弃旧结果，首批失败重试，末页全被过滤正确结束","original-race","search",async page=>{
    const query=page.getByRole("textbox").first();
    await page.evaluate(()=>{window.listAudit.held=true;});
    await query.fill("旧关键词"); await query.press("Enter");
    await page.waitForFunction(()=>window.listAudit.active===1);
    await page.evaluate(()=>{window.listAudit.held=false;});
    await query.fill("新关键词"); await query.press("Enter");
    await page.getByRole("button",{name:"加载更多",exact:true}).waitFor();
    await page.evaluate(()=>window.listAudit.release());
    await page.waitForFunction(()=>window.listAudit.active===0); await frame(page);
    assert.equal((await titles(page)).length,0);
    await page.evaluate(()=>{window.listAudit.failures=[1];});
    await query.fill("第三关键词"); await query.press("Enter");
    await page.getByRole("button",{name:"重试",exact:true}).waitFor();
    await page.evaluate(()=>{window.listAudit.failures=[];});
    await page.getByRole("button",{name:"重试",exact:true}).click();
    await page.getByRole("button",{name:"加载更多",exact:true}).waitFor();
    await page.getByRole("button",{name:"加载更多",exact:true}).click();
    await page.getByRole("button",{name:"加载更多",exact:true}).waitFor();
    await page.evaluate(()=>{window.listAudit.responseMode="empty";});
    await page.getByRole("button",{name:"加载更多",exact:true}).click();
    await page.getByText("没有找到相关内容",{exact:true}).waitFor();
    assert.equal(await page.getByRole("button",{name:"加载更多",exact:true}).count(),0);
  });
  await test("原创搜索：区分过滤后的空批次与重复原始页，异常页码可重试","original-repeat","search",async page=>{
    const query=page.getByRole("textbox").first(); await query.fill("分页测试"); await query.press("Enter");
    await page.getByRole("button",{name:"加载更多",exact:true}).waitFor();
    for(const responseMode of ["repeat","wrong-page"]) {
      await page.evaluate(mode=>{window.listAudit.responseMode=mode;},responseMode);
      await page.getByRole("button",{name:"加载更多",exact:true}).click();
      await page.getByRole("button",{name:"重试",exact:true}).waitFor();
      await page.evaluate(()=>{window.listAudit.responseMode="normal";});
      await page.getByRole("button",{name:"重试",exact:true}).click();
      if(responseMode==="repeat") await page.getByRole("button",{name:"加载更多",exact:true}).waitFor();
      else await waitCount(page,7);
    }
    assert.deepEqual(await page.evaluate(()=>window.listAudit.calls.map(c=>c.page)),[1,2,2,3,3]);
  });
  await test("栏目搜索：加载后续页时重新提交同词，从第一页重载且旧页不会追加","inplace-video","search",async page=>{
    const query=page.getByRole("textbox").first(); await query.fill("相同关键词"); await query.press("Enter");
    await waitCount(page,20);
    await page.evaluate(()=>{window.listAudit.held=true;});
    await page.getByRole("button",{name:"加载更多",exact:true}).click();
    await page.waitForFunction(()=>window.listAudit.active===1);
    await page.evaluate(()=>{window.listAudit.held=false;});
    await query.press("Enter");
    await page.waitForFunction(()=>window.listAudit.calls.filter(c=>c.page===1).length===2);
    await waitCount(page,20);
    await page.evaluate(()=>window.listAudit.release());
    await page.waitForFunction(()=>window.listAudit.active===0); await frame(page);
    assert.deepEqual(await titles(page),Array.from({length:20},(_,i)=>"列表内容 "+(i+1)));
    assert.deepEqual(await page.evaluate(()=>window.listAudit.calls.map(c=>c.page)),[1,2,1]);
  });
  for (const mode of ["search-video", "inplace-video"]) {
    await test(`${mode}：首批和第二页失败可重试原页`, mode, "search-fixes", async page => {
      const query = page.getByRole("textbox").first();
      await page.evaluate(() => { window.listAudit.failures = [1]; });
      await query.fill("恢复测试"); await query.press("Enter");
      await page.getByRole("button", { name: "重试", exact: true }).waitFor();
      await page.evaluate(() => { window.listAudit.failures = [2]; });
      await page.getByRole("button", { name: "重试", exact: true }).click(); await waitCount(page, 20);
      await page.getByRole("button", { name: "加载更多", exact: true }).click();
      await page.getByRole("button", { name: "重试", exact: true }).waitFor();
      assert.equal((await titles(page)).length, 20);
      await page.evaluate(() => { window.listAudit.failures = []; });
      await page.getByRole("button", { name: "重试", exact: true }).click(); await waitCount(page, 39);
      assert.deepEqual(await page.evaluate(() => window.listAudit.calls.map(c => c.page)), [1, 1, 2, 2]);
    });
    await test(`${mode}：同步提交去重且切线路忽略旧响应`, mode, "search-fixes", async page => {
      const query = page.getByRole("textbox").first(); await query.fill("线路测试");
      await page.evaluate(() => { window.listAudit.held = true; const form = document.querySelector("form"); form.requestSubmit(); form.requestSubmit(); });
      await page.waitForFunction(() => window.listAudit.active > 0);
      assert.equal(await page.evaluate(() => window.listAudit.calls.length), 1, "同轮提交只请求一次");
      await page.evaluate(() => { window.listAudit.held = false; window.listAudit.changeLine(); });
      await page.getByRole("button", { name: "列表内容 1 · 线路1", exact: true }).waitFor();
      await page.evaluate(() => window.listAudit.release());
      await page.waitForFunction(() => window.listAudit.active === 0); await frame(page);
      assert((await titles(page)).every(title => title.endsWith(" · 线路1")), "旧线路结果不能覆盖新线路");
      await page.getByRole("button", { name: "加载更多", exact: true }).click(); await waitCount(page, 39);
    });
  }
  await test("全局搜索：换词与类型切换不混入迟到结果", "search-video", "search-fixes", async page => {
    const query = page.getByRole("textbox").first();
    await page.evaluate(() => { window.listAudit.held = true; });
    await query.fill("旧关键词"); await query.press("Enter");
    await page.waitForFunction(() => window.listAudit.active === 1);
    await page.evaluate(() => { window.listAudit.held = false; });
    await query.fill("新关键词"); await query.press("Enter"); await waitCount(page, 20);
    await page.getByRole("button", { name: "帖子", exact: true }).click();
    await page.waitForFunction(() => window.listAudit.calls.some(c => c.args.kind === "post"));
    await page.evaluate(() => window.listAudit.release());
    await page.waitForFunction(() => window.listAudit.active === 0); await frame(page);
    assert((await titles(page)).every(title => !title.startsWith("过期内容")));
    assert.equal(await page.getByRole("button", { name: "帖子", exact: true }).getAttribute("aria-pressed"), "true");
  });
  await test("评论：首批失败可重试，失败不冒充空列表", "comments", "comment-fixes", async page => {
    await waitCount(page,20,true);
    await page.evaluate(() => { window.listAudit.failures=[1]; window.listAudit.changeComment({videoId:2,ep:1,kind:"video"}); });
    await page.getByText("评论加载失败", {exact:true}).waitFor();
    assert.equal(await page.getByText("还没有评论", {exact:true}).count(), 0);
    await page.evaluate(() => { window.listAudit.failures=[]; });
    await page.getByRole("button", {name:"重试",exact:true}).click();
    await page.getByText("测试评论 20 · 视频2", {exact:true}).waitFor();
  });
  await test("评论：第二页失败保留已有评论，重试原页且重复点击去重", "comments", "comment-fixes", async page => {
    await waitCount(page,20,true); await page.evaluate(() => { window.listAudit.failures=[2]; });
    await page.getByRole("button", {name:"查看更多",exact:true}).click();
    await page.getByRole("button", {name:"重试",exact:true}).waitFor(); await waitCount(page,20,true);
    await page.evaluate(() => { window.listAudit.failures=[]; window.listAudit.held=true; });
    await page.getByRole("button", {name:"重试",exact:true}).evaluate(b=>{b.click();b.click();});
    await page.waitForFunction(()=>window.listAudit.active>0);
    assert.deepEqual(await page.evaluate(()=>window.listAudit.calls.map(c=>c.page)),[1,2,2]);
    await page.evaluate(()=>window.listAudit.release()); await waitCount(page,39,true);
    await page.getByRole("button", {name:"查看更多",exact:true}).click(); await waitCount(page,45,true);
  });
  await test("评论：切集、切视频及线路后丢弃旧响应", "comments", "comment-fixes", async page => {
    await waitCount(page,20,true); await page.evaluate(()=>{window.listAudit.held=true;});
    await page.getByRole("button", {name:"查看更多",exact:true}).click();
    await page.waitForFunction(()=>window.listAudit.active===1);
    await page.evaluate(()=>{window.listAudit.held=false;window.listAudit.changeComment({videoId:2,ep:2,kind:"video"});});
    await page.getByText("测试评论 20 · 集2 · 视频2",{exact:true}).waitFor();
    await page.evaluate(()=>window.listAudit.release()); await page.waitForFunction(()=>window.listAudit.active===0); await frame(page);
    assert.equal(await page.getByText("测试评论 21",{exact:true}).count(),0);
    await page.evaluate(()=>window.listAudit.changeLine());
    await page.getByText("测试评论 20 · 集2 · 视频2 · 线路1",{exact:true}).waitFor();
    await page.evaluate(()=>window.listAudit.changeComment({videoId:3,ep:1,kind:"post"}));
    await page.waitForFunction(()=>window.listAudit.calls.some(c=>c.command==="api_post_comments"));
  });
  await test("评论：发送同步去重、失败保留草稿并可重试", "comments", "comment-fixes", async page => {
    await waitCount(page,20,true); const input=page.getByRole("textbox").first(); await input.fill("需要保留的草稿");
    await page.evaluate(()=>{window.listAudit.heldSend=true;window.listAudit.failSend=true;const form=document.querySelector("form");form.requestSubmit();form.requestSubmit();});
    await page.waitForFunction(()=>window.listAudit.sendCalls.length>0);
    assert.equal(await page.evaluate(()=>window.listAudit.sendCalls.length),1);
    await page.evaluate(()=>window.listAudit.releaseSends());
    await page.waitForFunction(()=>!document.querySelector('button[type="submit"]').disabled);
    assert.equal(await input.inputValue(),"需要保留的草稿");
    await page.evaluate(()=>{window.listAudit.failSend=false;});await page.locator("form").evaluate(f=>f.requestSubmit());
    await page.waitForFunction(()=>document.querySelector("input").value==="");
    assert.equal(await page.evaluate(()=>window.listAudit.sendCalls.length),2);
  });
  await test("评论：旧发送结果不清空新剧集草稿或刷新新列表", "comments", "comment-fixes", async page => {
    await waitCount(page,20,true); await page.getByRole("textbox").fill("旧草稿");
    await page.evaluate(()=>{window.listAudit.heldSend=true;document.querySelector("form").requestSubmit();});
    await page.waitForFunction(()=>window.listAudit.sendCalls.length===1);
    await page.evaluate(()=>window.listAudit.changeComment({videoId:1,ep:2,kind:"video"}));
    await page.getByText("测试评论 20 · 集2",{exact:true}).waitFor();
    await page.getByRole("textbox").fill("新剧集草稿");
    const calls=await page.evaluate(()=>window.listAudit.calls.length);
    await page.evaluate(()=>window.listAudit.releaseSends());await frame(page);
    assert.equal(await page.getByRole("textbox").inputValue(),"新剧集草稿");
    assert.equal(await page.evaluate(()=>window.listAudit.calls.length),calls);
  });
  await test("评论：换账号后旧发送结果不影响新账号草稿", "comments", "comment-fixes", async page => {
    await waitCount(page,20,true); await page.getByRole("textbox").fill("旧账号草稿");
    await page.evaluate(()=>{window.listAudit.heldSend=true;document.querySelector("form").requestSubmit();});
    await page.waitForFunction(()=>window.listAudit.sendCalls.length===1);
    await page.evaluate(()=>window.listAudit.changeUser({id:88,username:"new-user",nickname:"新账号"}));
    await page.waitForFunction(()=>!document.querySelector("input").disabled); await waitCount(page,20,true);
    await page.getByRole("textbox").fill("新账号草稿");
    const calls=await page.evaluate(()=>window.listAudit.calls.length);
    await page.evaluate(()=>window.listAudit.releaseSends()); await frame(page);
    assert.equal(await page.getByRole("textbox").inputValue(),"新账号草稿");
    assert.equal(await page.evaluate(()=>window.listAudit.calls.length),calls);
  });
  await test("评论：异常数据与页码不清空已有评论，恢复后重试原页", "comments", "comment-fixes", async page => {
    await waitCount(page,20,true);
    for (const responseMode of ["malformed","wrong-page"]) {
      await page.evaluate(mode=>{window.listAudit.responseMode=mode;},responseMode);
      await page.getByRole("button",{name:"查看更多",exact:true}).click();
      await page.getByRole("button",{name:"重试",exact:true}).waitFor();
      assert.equal(await page.locator('p').filter({hasText:/^测试评论 /}).count(),responseMode==="malformed"?20:39);
      await page.evaluate(()=>{window.listAudit.responseMode="normal";});
      await page.getByRole("button",{name:"重试",exact:true}).click();
      await waitCount(page,responseMode==="malformed"?39:45,true);
    }
  });
  assert.deepEqual(report.external,[]); assert.deepEqual(report.errors,[]);
  if(report.failed.length) process.exitCode=1;
} catch(error) {
  report.error=String(error.stack||error);
  await lastPage?.screenshot({path:join(output,"failure.png")}).catch(()=>{});
  process.exitCode=1;
} finally {
  await writeFile(join(output,"report.json"),JSON.stringify(report,null,2));
  await browser?.close(); await vite?.close();
  console.log(JSON.stringify({...report,output},null,2));
}
