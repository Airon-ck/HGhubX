// Chromium 开发构建与模拟IPC基准，不访问真实账号或内容服务。
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";
const root=new URL("../",import.meta.url).pathname;
const output=`${root}test-results/ui-performance/${Date.now()}`;
await mkdir(output,{recursive:true});
const report={environment:"Chromium开发构建；4倍CPU减速；点击至两个动画帧，非原生性能实测",samples:[],workloads:[],errors:[],remoteRequests:0};
const server=await createServer({root,server:{host:"127.0.0.1",port:0}});
let browser;
const frame=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
try {
 await server.listen();const origin=server.resolvedUrls.local[0];
 browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
 async function open({mobile=true,library=false}={}) {
  const context=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1280,height:900},
   ...(mobile?{isMobile:true,hasTouch:true,userAgent:"Mozilla/5.0 (iPhone; CPU iPhone OS 17_1_1 like Mac OS X) AppleWebKit/605.1.15 Version/17.1 Mobile/15E148 Safari/604.1"}:
    {userAgent:"Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.1 Safari/605.1.15"})});
  const page=await context.newPage();page.setDefaultTimeout(10000);
  page.on("pageerror",error=>report.errors.push(error.message));
  await page.addInitScript(installFixture,{theme:"light",titles:["城市与晚风","重逢在夏日以后","星河旅人","无声的答案","我的奇妙假期","晴天来信"]});
  if(library) await page.addInitScript(()=>{
   const state={favs:Array.from({length:405},(_,i)=>i+1),likes:Array.from({length:406},(_,i)=>901+i),
    history:Array.from({length:1000},(_,i)=>({id:801+i,ep:3,t:i,dur:2000,at:123+i})),muted:true,muteOnStartup:true,volume:0.7,searchHist:[],follows:[],swipeEp:true,preferHevc:false};
   localStorage.setItem("hghubx_app_v1",JSON.stringify(state));localStorage.setItem("hghubx_auto_line","off");
   const fixture=window.performanceFixture={details:[]};const original=window.__TAURI_INTERNALS__.invoke;
   window.__TAURI_INTERNALS__.invoke=async(command,args={})=>{
    if(command!=="api_video") return original(command,args);
    fixture.details.push(args.id);
    return {id:args.id,title:"测试内容 "+args.id,cover:"",tags:[],score:8,episode_count:4,is_finished:true,episodes:[],counts:{}};
   };
  });
  await page.route("**/*",route=>{
   if(new URL(route.request().url()).origin===new URL(origin).origin) return route.continue();
   // 站外封面只在本地替换，所有上游网络请求均被截断。
   return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="#789"/></svg>'});
  });
  const started=Date.now();await page.goto(origin);
  await page.getByRole("navigation",{name:"主导航",exact:true}).waitFor();await frame(page);
  const readyMs=Date.now()-started;const cdp=await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate",{rate:4});await cdp.send("Performance.enable");
  return {context,page,cdp,readyMs};
 }
 // 保留原基准的18次切换协议，首次加载也包含在分位数中。
 {
  const {context,page,readyMs}=await open();report.readyMs=readyMs;
  for(let i=0;i<18;i++) {
   const label=["搜索","分类","我的"][i%3];
   report.samples.push(await page.evaluate(async label=>{
    const button=[...document.querySelectorAll('nav[aria-label="主导航"] button')].find(b=>b.textContent===label);
    const start=performance.now();button.click();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    return {label,ms:Math.round((performance.now()-start)*10)/10,committed:button.getAttribute("aria-current")==="page"};
   },label));
  }
  const times=report.samples.map(x=>x.ms).sort((a,b)=>a-b);
  report.p50=times[Math.floor(times.length*.5)];report.p95=times[Math.floor(times.length*.95)];
  assert(report.samples.every(x=>x.committed));await context.close();
 }
 for(const mobile of [false,true]) {
  const {context,page,cdp,readyMs}=await open({mobile,library:true});
  const nav=page.getByRole("navigation",{name:"主导航",exact:true});
  const before=await page.evaluate(()=>localStorage.getItem("hghubx_app_v1"));
  const startupRequests=await page.evaluate(()=>window.performanceFixture.details.length);
  assert.equal(startupRequests,0,"未进入个人页不得请求收藏/点赞详情");
  await nav.getByRole("button",{name:"我的",exact:true}).click();
  await page.getByRole("button",{name:"测试内容 12",exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.performanceFixture.details.length),12);
  await page.getByRole("button",{name:"我的点赞",exact:true}).click();
  await page.getByRole("button",{name:"测试内容 912",exact:true}).waitFor();
  await page.getByRole("combobox",{name:"点赞页码"}).selectOption("34");
  await page.getByRole("button",{name:"测试内容 1306",exact:true}).waitFor();
  const loadedRequests=await page.evaluate(()=>window.performanceFixture.details.length);
  await nav.getByRole("button",{name:"首页",exact:true}).click();await frame(page);
  await nav.getByRole("button",{name:"我的",exact:true}).click();
  await page.getByRole("button",{name:"测试内容 1306",exact:true}).waitFor();
  assert.equal(await page.getByRole("combobox",{name:"点赞页码"}).inputValue(),"34");
  assert.equal(await page.evaluate(()=>window.performanceFixture.details.length),loadedRequests);
  assert.equal(await page.evaluate(()=>localStorage.getItem("hghubx_app_v1")),before);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const metrics=(await cdp.send("Performance.getMetrics")).metrics;
  report.workloads.push({layout:mobile?"390px移动端":"1280px桌面端",readyMs,favorites:405,likes:406,history:1000,
   startupDetailRequests:startupRequests,firstFavoritePageRequests:12,loadedDetailRequests:loadedRequests,cachedReturnExtraRequests:0,
   jsHeapUsedBytes:metrics.find(x=>x.name==="JSHeapUsedSize")?.value,dataUnchanged:true});
  await page.screenshot({path:`${output}/${mobile?"mobile":"desktop"}.png`});await context.close();
 }
 if(process.env.UI_PERF_BASELINE) {
  const before=JSON.parse(await readFile(process.env.UI_PERF_BASELINE,"utf8"));
  report.baselineReference={path:process.env.UI_PERF_BASELINE,p50:before.p50,p95:before.p95,
   note:"仅作历史参照；开发服务器、冷热缓存及首次加载会影响分位数，不能据此断言原生提速比例"};
 }
 assert.deepEqual(report.errors,[]);
} catch(error) {report.error=String(error.stack||error);process.exitCode=1;}
finally {
 await writeFile(`${output}/report.json`,JSON.stringify(report,null,2));await browser?.close();await server.close();
 console.log(JSON.stringify({...report,output},null,2));
}
