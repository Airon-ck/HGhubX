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
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const output=join(root,"test-results","video-download",new Date().toISOString().replace(/[:.]/g,"-"));await mkdir(output,{recursive:true});
const boundary=process.argv.includes("--height-boundary");
const ui=process.argv.includes("--ui")||boundary,player=process.argv.includes("--player");
const report={environment:ui||player?"真实 React 组件与模拟 IPC，无上游请求":"真实 Rust 下载、HLS、FFmpeg，本地 HTTP 与临时目录",checks:[],errors:[]};
const tool=join(root,"src-tauri/binaries/ffmpeg-universal-apple-darwin");
const probe=join(root,"test-results/quality-download/20261114-080531/tool-build/arm64/ffprobe");
let server,vite,browser;const sockets=new Set();const requests=[];let fixtures;
async function prepare(){
 fixtures=join(output,"media");await mkdir(fixtures);const original=join(root,"test-results/quality-download/media");
 // 也允许 CI 指定自己生成的本地 HLS 样本目录。
 const source=process.env.DOWNLOAD_MEDIA_DIR||original;
 for(const name of await readdir(source)){if(/^(hi)?seg\d+\.ts$|^(list|high)\.m3u8$|^hevc(?:seg\d+\.m4s|init\.mp4|\.m3u8)$/.test(name))await copyFile(join(source,name),join(fixtures,name));}
 const run=(args)=>execFileSync(tool,["-hide_banner","-loglevel","error","-y",...args],{stdio:"pipe",timeout:30000});
 run(["-i",join(fixtures,"list.m3u8"),"-map","0:v:0","-map","0:a:0?","-c","copy","-movflags","+faststart","-f","mp4",join(fixtures,"video.mp4")]);
 for(const kind of ["ranged","v","a"]){
  const path=join(fixtures,`${kind}.mp4`);run(["-i",join(fixtures,"video.mp4"),"-map",kind==="a"?"0:a:0":kind==="v"?"0:v:0":"0","-c","copy","-movflags","frag_keyframe+empty_moov","-f","mp4",path]);
  const bytes=await readFile(path);let i=0;while(i<bytes.length&&bytes.toString("ascii",i+4,i+8)!=="moof"){const size=bytes.readUInt32BE(i);assert(size>=8);i+=size;}assert(i<bytes.length);
  await writeFile(join(fixtures,`${kind}.m3u8`),`#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:91\n#EXT-X-MAP:URI="${kind}.mp4",BYTERANGE="${i}@0"\n#EXTINF:90,\n#EXT-X-BYTERANGE:${bytes.length-i}@${i}\n${kind}.mp4\n#EXT-X-ENDLIST\n`);
 }
 await writeFile(join(fixtures,"master.m3u8"),'#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="main",DEFAULT=YES,AUTOSELECT=YES,URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180,AUDIO="audio"\nv.m3u8\n');
 const key=Buffer.from("000102030405060708090a0b0c0d0e0f","hex");await writeFile(join(fixtures,"key.bin"),key);
 for(const [n,iv]of[[0,7],[1,9]])execFileSync("/usr/bin/openssl",["enc","-aes-128-cbc","-K",key.toString("hex"),"-iv",iv.toString(16).padStart(32,"0"),"-in",join(fixtures,`seg00${n}.ts`),"-out",join(fixtures,`enc${n}.ts`)]);
 await writeFile(join(fixtures,"encrypted.m3u8"),'#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:2,\nenc0.ts\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000009\n#EXTINF:2,\nenc1.ts\n#EXT-X-ENDLIST\n');
 server=httpServer(async(req,res)=>{
  let timer;res.on("close",()=>clearInterval(timer));const url=new URL(req.url,"http://localhost");let name=basename(url.pathname);
  if(["/hls","/seg"].includes(url.pathname))name=basename(new URL(url.searchParams.get("u")).pathname);
  const slow=name==="slow.mp4",wrong=name==="wrong-range",noRange=name==="no-range.mp4";if(slow||wrong||noRange)name="video.mp4";
  try{
   const body=await readFile(join(fixtures,name));let start=0,end=body.length-1,status=200;const match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||"");
   if(match&&!noRange){start=Number(match[1]);end=match[2]?Number(match[2]):end;if(start>=body.length){res.writeHead(416,{"Content-Range":`bytes */${body.length}`});res.end();return;}status=206;}
   if(wrong){start=8;end=12;status=206;}
   const headers={"Content-Type":name.endsWith("m3u8")?"application/vnd.apple.mpegurl":name.endsWith("mp4")?"video/mp4":"application/octet-stream","Content-Length":end-start+1,"ETag":`"${createHash("sha256").update(body).digest("hex")}"`,"Access-Control-Allow-Origin":"*"};
   if(status===206)headers["Content-Range"]=`bytes ${start}-${end}/${body.length}`;
   requests.push({path:url.pathname,range:req.headers.range||null,status});res.writeHead(status,headers);
   if(slow){let offset=start;res.flushHeaders();timer=setInterval(()=>{const last=Math.min(end+1,offset+32768);res.write(body.subarray(offset,last));offset=last;if(offset>end){clearInterval(timer);res.end();}},100);}else res.end(body.subarray(start,end+1));
  }catch{res.writeHead(404);res.end();}
 });server.on("connection",socket=>{sockets.add(socket);socket.on("close",()=>sockets.delete(socket));});await new Promise(done=>server.listen(0,"127.0.0.1",done));return`http://127.0.0.1:${server.address().port}`;
}
async function backend(origin){
 const env={...process.env,PATH:`${process.env.HOME}/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin`,CARGO_TARGET_DIR:join(process.env.HOME,"Library/Caches/HGhubX-build/target"),CARGO_BUILD_JOBS:"4",HGHUBX_STRICT:"0",HGHUBX_HEVC_FIXTURE:(await readdir(fixtures)).includes("hevc.m3u8")?"1":"0",HGHUBX_DOWNLOAD_FIXTURE_URL:origin,HGHUBX_DOWNLOAD_TEST_REPORT:join(output,"backend.json")};
 const log=createWriteStream(join(output,"backend.log"));const child=spawn("cargo",["test","--manifest-path",join(root,"src-tauri/Cargo.toml"),"--lib","--locked","downloads::tests::fixture_download_pipeline","--","--ignored","--exact","--test-threads=1"],{cwd:root,env});child.stdout.pipe(log);child.stderr.pipe(log);const code=await new Promise(done=>child.on("close",done));await new Promise(done=>log.end(done));assert.equal(code,0,`后端测试失败，见 ${output}/backend.log`);
 const result=JSON.parse(await readFile(join(output,"backend.json"),"utf8"));report.checks.push(...result.checks);
 const outputs=[["plain",90],["encrypted",4],["separate",90],["byterange",90]];if(env.HGHUBX_HEVC_FIXTURE==="1")outputs.push(["hevc",4]);
 for(const [name,duration]of outputs){
  const file=join(output,`${name}.mp4`);const info=JSON.parse(execFileSync(probe,["-v","error","-show_entries","stream=codec_type,codec_name,width,height:format=duration","-of","json",file],{encoding:"utf8"}));assert(info.streams.some(s=>s.codec_type==="video"));assert(info.streams.some(s=>s.codec_type==="audio"));if(name==="hevc")assert(info.streams.some(s=>s.codec_name==="hevc"));assert(Math.abs(Number(info.format.duration)-duration)<1,`${name} duration ${info.format.duration}`);
 }
 execFileSync("/usr/bin/arch",["-x86_64",tool,"-v","error","-y","-i",join(output,"plain.mp4"),"-c","copy","-f","mp4",join(output,"intel-remux.mp4")],{stdio:"pipe",timeout:30000});report.checks.push("所有输出音视频轨与时长校验、Intel Rosetta 实际封装");
 assert(requests.some(r=>r.range));assert(requests.some(r=>r.path==="/no-range.mp4"&&r.range&&r.status===200));await writeFile(join(output,"requests.json"),JSON.stringify(requests,null,2));
}
function virtualSource(origin){return `import React from 'react';import{createRoot}from'react-dom/client';import{AppProvider,useStore}from'/src/store.tsx';import{api,setNetObserver}from'/src/api.ts';import DownloadPanel from'/src/components/DownloadPanel.tsx';import Profile from'/src/pages/Profile.tsx';import Feed from'/src/components/Feed.tsx';import{ToastHost}from'/src/components/ui.tsx';import'/src/index.css';
const nativeOpen=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(method,raw,async=true){const u=new URL(String(raw),location.href);if(u.hostname==='hg.localhost'||u.protocol==='hg:')raw=${JSON.stringify(origin)}+u.pathname+u.search;return nativeOpen.call(this,method,raw,async)};
setNetObserver(r=>window.downloadFixture.observed.push(r.cmd));function Probe(){const s=useStore();window.downloadSnapshot={user:s.user,favs:s.favs,likes:s.likes,history:s.history,ready:s.strictSecurityReady};return null}
const testContext={videoId:991,ep:1,title:'本地下载样本',source:'main',height:180,levels:[{height:180,label:'180p'},{height:360,label:'360p'}],hasHevc:true};
const heightCase=new URLSearchParams(location.search).get('height-case');
if(heightCase){const values={zero:0,missing:undefined,nan:NaN,negative:-1,fraction:180.5,excessive:20000,stale:180,valid:180};testContext.height=values[heightCase];testContext.levels=heightCase==='valid'?[{height:180,label:'180p'}]:heightCase==='stale'?[{height:360,label:'360p'}]:[{height:values[heightCase],label:'原始画质'}];}
function Demo(){return <AppProvider>{new URLSearchParams(location.search).has('player')?<div style={{position:'relative',width:1000,height:650}}><Feed videoIds={[991]} mode='home' active bottomInset={0}/></div>:new URLSearchParams(location.search).has('profile')?<Profile wide/>:<DownloadPanel onClose={()=>window.downloadFixture.closed++} context={testContext}/>}<ToastHost/><Probe/></AppProvider>}createRoot(document.getElementById('root')).render(<Demo/>);`;}
async function browserChecks(origin){
 vite=await createServer({root,plugins:[{name:"download-fixture",resolveId(id){if(id==="/download-fixture.tsx")return join(root,"tests/__download_virtual.tsx");},load(id){if(id.endsWith("/__download_virtual.tsx"))return virtualSource(origin);},configureServer(s){s.middlewares.use(async(req,res,next)=>{if(req.url?.startsWith("/download-fixture.html")){res.setHeader("Content-Type","text/html");res.end(await s.transformIndexHtml(req.url,'<html><body><div id="root"></div><script type="module" src="/download-fixture.tsx"></script></body></html>')); }else next();});}}],server:{host:"127.0.0.1",port:0,strictPort:false,hmr:false,open:false}});await vite.listen();const site=vite.resolvedUrls.local[0];
 browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",args:["--autoplay-policy=no-user-gesture-required"]});
 const context=await browser.newContext({viewport:{width:1200,height:900},userAgent:"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36"});const page=await context.newPage();page.setDefaultTimeout(15000);page.on("pageerror",e=>report.errors.push(e.message));
 await page.route("**/*",route=>{const url=new URL(route.request().url());if([new URL(site).origin,origin].includes(url.origin))return route.continue();report.errors.push(`意外外部请求 ${url.hostname}`);return route.abort();});
 await page.addInitScript(()=>{
  localStorage.setItem("hghubx_app_v1",JSON.stringify({likes:[101,102],favs:[101,102],history:[{id:101,ep:1,t:12,dur:90,at:1}],follows:[],muted:true,muteOnStartup:true,volume:0.7,searchHist:[],swipeEp:true,preferHevc:false}));
  const f=window.downloadFixture={calls:[],observed:[],closed:0,saveDialogs:0,failAction:false,holdAdd:false,releaseAdd:null,cancelSave:false,tasks:Array.from({length:27},(_,i)=>({id:String(100+i),video_id:500+i,ep:1,title:'下载样本 '+(i+1),source:'main',height:180,destination:'/fixture/video-'+i+'.mp4',status:i===0?'downloading':i===1?'failed':'completed',bytes:4096,total:8192,parts:2,total_parts:4,error:i===1?'下载链接已失效':null}))};
  window.isTauri=true;window.__TAURI_INTERNALS__={async invoke(command,args={}){f.calls.push({command,args});
   if(command==='app_boot')return{user:{id:17,username:'fixture',nickname:'测试账号'},logged_in:true,strict_security:true,base:'https://fixture.invalid'};
   if(['debug_log','playback_log_write','line_cancel'].includes(command))return;
   if(command==='playback_log_status')return{enabled:false,path:'fixture.log',error:null};
   if(command==='line_state')return{base:'https://fixture.invalid',default:'https://fixture.invalid',fixed:[]};
   if(command==='api_related')return{items:[]};
   if(command==='api_video')return{id:args.id,title:'样本视频',cover:'',score:8,description:'',tags:[],episode_count:1,total_episodes:1,episodes:[{ep_num:1,title:'第一集',duration:90,status:1}],counts:{like:0,collect:0,comment:0,hot:0},author:{id:1,name:'fixture'},is_finished:true,is_original:0};
   if(command==='api_play')return{id:991,ep_num:1,title:'样本视频',duration:90,video_url:'https://media.fixture.invalid/list.m3u8'};
   if(command==='download_list')return structuredClone(f.tasks);
   if(command==='download_action'){if(f.failAction)throw'下载请求失败，请重试';const t=f.tasks.find(t=>t.id===args.id);if(args.action==='remove')f.tasks=f.tasks.filter(t=>t!==t);else if(args.action==='pause')t.status='paused';else if(args.action==='resume')t.status='queued';else if(args.action==='cancel')t.status='cancelled';return;}
   if(command==='download_add'){if(!Number.isSafeInteger(args.videoId)||args.videoId<=0||!Number.isInteger(args.ep)||args.ep<1||args.ep>100000||!['main','hevc'].includes(args.source)||args.height!=null&&(!Number.isInteger(args.height)||args.height<=0||args.height>16384))throw'下载参数无效';f.saveDialogs++;if(f.holdAdd)await new Promise(resolve=>{f.releaseAdd=resolve});if(f.cancelSave)return null;const t={...f.tasks[0],id:'999',video_id:args.videoId,title:args.title,source:args.source,height:args.height,status:'queued'};f.tasks.unshift(t);return structuredClone(t);}
   throw new Error('Unexpected IPC: '+command);
  }};
 });
 await page.goto(`${site}download-fixture.html${player?'?player=1':''}`);await page.waitForFunction(()=>window.downloadSnapshot?.ready);const dialog=page.getByRole("dialog",{name:"下载管理",exact:true});
 if(boundary){
  for(const name of ['zero','missing','nan','negative','fraction','excessive','stale','valid']){
   await page.goto(`${site}download-fixture.html?height-case=${name}`);await page.waitForFunction(()=>window.downloadSnapshot?.ready);await dialog.getByText('下载样本 1',{exact:true}).waitFor();
   const before=await page.evaluate(()=>({state:localStorage.getItem('hghubx_app_v1'),user:window.downloadSnapshot.user}));
   await dialog.getByRole('button',{name:'选择位置并下载',exact:true}).click();await page.waitForFunction(()=>window.downloadFixture.calls.some(c=>c.command==='download_add'));
   const args=await page.evaluate(()=>window.downloadFixture.calls.find(c=>c.command==='download_add').args);assert.equal(args.height,name==='valid'?180:null,`${name}: 原始画质必须提交 null，不能提交无效高度`);
   await page.waitForFunction(()=>window.downloadFixture.saveDialogs===1);assert.equal(await dialog.getByRole('alert').count(),0);assert.deepEqual(await page.evaluate(()=>({state:localStorage.getItem('hghubx_app_v1'),user:window.downloadSnapshot.user})),before);
   report.checks.push(`${name}: 参数通过严格校验，保存对话框流程可达，账号与片库不变`);
   if(name==='valid'){await dialog.getByLabel('下载清晰度',{exact:true}).selectOption('');await dialog.getByRole('button',{name:'选择位置并下载',exact:true}).click();await page.waitForFunction(()=>window.downloadFixture.saveDialogs===2);assert.equal(await page.evaluate(()=>window.downloadFixture.calls.filter(c=>c.command==='download_add').at(-1).args.height),null);report.checks.push('手动选择原始画质提交 null');}
  }
 }
 else if(player){await page.waitForFunction(()=>document.querySelector('video')?.readyState>=2);await page.mouse.move(500,500);assert.equal(await page.getByRole("button",{name:"清晰度",exact:true}).isDisabled(),true,"单档位时清晰度按钮不可点");await page.getByRole("button",{name:"下载视频",exact:true}).click();await dialog.waitFor();assert.equal(await dialog.getByLabel("剧集",{exact:true}).inputValue(),"1");await dialog.getByRole("button",{name:"选择位置并下载",exact:true}).click();await page.waitForFunction(()=>window.downloadFixture.calls.some(c=>c.command==='download_add'));const args=await page.evaluate(()=>window.downloadFixture.calls.find(c=>c.command==='download_add').args);assert.equal(args.videoId,991);assert.equal(args.ep,1);assert.equal(args.height,null,"单档位无 RESOLUTION 的真实播放器必须提交 null");await page.waitForFunction(()=>window.downloadFixture.saveDialogs===1);assert(!JSON.stringify(args).includes('https:'));report.checks.push("真实播放器下载入口、当前剧集和编码源参数，无播放地址或账号令牌下传");}
 else{
  await dialog.waitFor();await dialog.getByText('下载样本 1',{exact:true}).waitFor();for(const scheme of ['light','dark']){await page.emulateMedia({colorScheme:scheme,reducedMotion:'reduce'});await page.reload();await page.waitForFunction(()=>window.downloadSnapshot?.ready);await dialog.getByText('下载样本 1',{exact:true}).waitFor();await page.waitForTimeout(400);await dialog.screenshot({path:join(output,`panel-${scheme}.png`)});}await page.emulateMedia({colorScheme:'light',reducedMotion:null});await page.reload();await page.waitForFunction(()=>window.downloadSnapshot?.ready);await dialog.getByText('下载样本 1',{exact:true}).waitFor();const before=await page.evaluate(()=>({state:localStorage.getItem('hghubx_app_v1'),user:window.downloadSnapshot.user}));
  await dialog.getByRole('button',{name:'下一页',exact:true}).click();await dialog.getByText('下载样本 27',{exact:true}).waitFor();await dialog.getByRole('button',{name:'上一页',exact:true}).click();report.checks.push('27 条下载记录均可分页查看');
  await dialog.getByRole('button',{name:'暂停 下载样本 1',exact:true}).click();await dialog.getByRole('button',{name:'继续 下载样本 1',exact:true}).waitFor();await dialog.getByRole('button',{name:'继续 下载样本 1',exact:true}).click();report.checks.push('真实下载列表暂停和继续操作');
  await page.evaluate(()=>{window.downloadFixture.failAction=true});await dialog.getByRole('button',{name:'继续 下载样本 2',exact:true}).click();await dialog.getByRole('alert').waitFor();assert.equal(await page.evaluate(()=>window.downloadSnapshot.user.id),17);await page.evaluate(()=>{window.downloadFixture.failAction=false});await dialog.getByRole('button',{name:'关闭提示',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('[role=dialog] [role=alert]'));assert.equal(await dialog.getByRole('button',{name:'重试读取',exact:true}).count(),0,'操作失败不应显示读取重试');report.checks.push('下载失败提示可恢复且账号保持登录');const cancels=()=>page.evaluate(()=>window.downloadFixture.calls.filter(c=>c.command==='download_action'&&c.args.action==='cancel').length);const cancelBefore=await cancels();await dialog.getByRole('button',{name:'取消 下载样本 1',exact:true}).click();await dialog.getByRole('button',{name:'确认取消 下载样本 1',exact:true}).waitFor();assert.equal(await cancels(),cancelBefore,'第一次点击取消只进入确认态');await dialog.getByRole('button',{name:'确认取消 下载样本 1',exact:true}).click();await page.waitForFunction(n=>window.downloadFixture.calls.filter(c=>c.command==='download_action'&&c.args.action==='cancel').length===n+1,cancelBefore);await dialog.getByRole('button',{name:'移除记录 下载样本 1',exact:true}).waitFor();report.checks.push('取消下载需要二次确认');
  await page.evaluate(()=>{window.downloadFixture.holdAdd=true});await dialog.getByRole('button',{name:'选择位置并下载',exact:true}).evaluate(b=>{b.click();b.click()});await page.waitForFunction(()=>window.downloadFixture.releaseAdd);assert.equal(await page.evaluate(()=>window.downloadFixture.calls.filter(c=>c.command==='download_add').length),1);await page.evaluate(()=>window.downloadFixture.releaseAdd());await page.waitForFunction(()=>window.downloadFixture.tasks[0].id==='999');report.checks.push('保存对话框等待时防重复提交');
  const jobs=await page.evaluate(()=>window.downloadFixture.tasks.length);await page.evaluate(()=>{window.downloadFixture.holdAdd=false;window.downloadFixture.cancelSave=true});await dialog.getByLabel('下载清晰度',{exact:true}).selectOption('360');await dialog.getByRole('button',{name:'选择位置并下载',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('button[disabled]')?.textContent?.includes('等待选择'));assert.equal(await page.evaluate(()=>window.downloadFixture.tasks.length),jobs);report.checks.push('取消保存位置选择不创建任务');
  const after=await page.evaluate(()=>({state:localStorage.getItem('hghubx_app_v1'),user:window.downloadSnapshot.user}));assert.deepEqual(after,before);assert.equal(await page.evaluate(()=>window.downloadFixture.observed.some(c=>c.startsWith('download_'))),false);report.checks.push('下载操作不更改账号和片库，也不触发自动选线观察器');
  await page.goto(`${site}download-fixture.html?profile=1`);await page.waitForFunction(()=>window.downloadSnapshot?.ready);await page.getByRole('button',{name:'下载管理',exact:true}).click();await dialog.waitFor();report.checks.push('真实“我的”页面下载管理入口');
  await dialog.getByRole('button',{name:'关闭下载管理',exact:true}).click();await dialog.waitFor({state:'detached'});const calls=await page.evaluate(()=>window.downloadFixture.calls.filter(c=>c.command==='download_list').length);await page.waitForTimeout(1400);assert.equal(await page.evaluate(()=>window.downloadFixture.calls.filter(c=>c.command==='download_list').length),calls);report.checks.push('关闭下载管理后不再刷新任务');
  await page.setViewportSize({width:375,height:812});await page.getByRole('button',{name:'下载管理',exact:true}).click();await dialog.waitFor();const size=await dialog.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));assert(size.scroll<=size.width+1);report.checks.push('窄窗口下载列表不发生横向溢出');
 }
 assert.deepEqual(report.errors,[]);await page.screenshot({path:join(output,'ui.png')});await context.close();
}
try{const origin=await prepare();if(ui||player)await browserChecks(origin);else await backend(origin);report.passed=true;console.log(`PASS ${report.checks.length} 项下载验证`);}catch(e){report.passed=false;report.error=String(e.stack||e);console.error(report.error);process.exitCode=1;}finally{await browser?.close();await vite?.close();for(const socket of sockets)socket.destroy();if(server)await new Promise(done=>server.close(done));await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));console.log(`Artifacts: ${output}`);}
