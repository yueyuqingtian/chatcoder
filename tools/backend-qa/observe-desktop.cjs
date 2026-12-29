'use strict';
// 仅由 tools/bench-desktop-preview.cjs 的临时合成包复制为观察入口，不在正式 ASAR 文件清单中。
const fs=require('node:fs');
const path=require('node:path');
const {app,dialog,session}=require('electron');
const started=Date.now();
const out=process.env.CHATCODER_QA_RESULT;
if (!app.isPackaged || process.env.CHATCODER_DESKTOP_PREVIEW!=='rust-synthetic' ||
    !path.basename(path.dirname(out)).startsWith('chatcoder-offline-') ||
    path.basename(out)!=='preview-result.json' || fs.existsSync(out)) throw Error('only a fresh synthetic bundle');
const summary={packaged:app.isPackaged,observed:[],failed:[],consoleErrors:0,visible:false};
let closed=false;
function finish(error){
  if(closed)return;
  closed=true;
  summary.duration=Date.now()-started;
  if(error)summary.problem=String(error.message||error).slice(0,240);
  fs.writeFileSync(out,JSON.stringify(summary),{flag:'wx'});
  app.quit();
}
dialog.showMessageBox=async(...args)=>{
  // Report only coarse, known failure categories, never a profile path or raw exception.
  const message=String(args.at(-1)?.message || "");
  const kind=["未找到桌面后端","本地服务意外退出","启动已取消","端口","后端进程","就绪","后端健康","测试库","超时","数据库","ENOENT","EACCES","EPERM"].find(s=>message.includes(s))||"unclassified";
  const dir=app.getPath("userData");
  if(path.basename(path.dirname(dir)).startsWith("chatcoder-preview-")){
    try{
      const log=fs.readFileSync(path.join(dir,"logs","backend.log"),"utf8");
      summary.sidecar={ready:log.includes('"event":"ready"'),empty:!log,category:["database","SQLite","无法","failed","denied","busy","address","port","bind"].find(s=>log.includes(s))||null};
    }catch{summary.sidecar={missing:true};}
  }
  finish(Error('unexpected dialog: '+kind));return {response:0};
};
dialog.showErrorBox=()=>finish(Error('unexpected error'));
const wait=ms=>new Promise(ok=>setTimeout(ok,ms));
async function verify(win){
  const wc=win.webContents;
  summary.frontLoaded=Date.now()-started;
  summary.opened=wc.getURL()==='chatcoder-ui://workspace/index.html';
  const port=await wc.executeJavaScript("window.chatcoderAPI.getBackendPort()");
  if(!Number.isSafeInteger(port)||port===Number(process.env.CHATCODER_PORT))throw Error("expected a distinct bound port");
  const log=fs.readFileSync(path.join(app.getPath("userData"),"logs","main.log"),"utf8");
  const owned=log.match(/启动自有后端，端口: (\d+) pid: (\d+)/);
  if(!owned||Number(owned[1])!==port||!log.includes("后端就绪，端口: "+port))throw Error("unverified endpoint");
  summary.port=port;
  const base='http://127.0.0.1:'+summary.port+'/api/';
  const health=await (await fetch(base+'health')).json();
  if(health.pid!==Number(owned[2]))throw Error("owner mismatch");
  summary.pid=health.pid;
  summary.engine=health.engine;
  const profile=path.dirname(app.getPath('userData'));
  summary.fresh=path.basename(profile).startsWith('chatcoder-preview-') &&
    fs.realpathSync.native(health.database.path)===fs.realpathSync.native(path.join(profile,'fresh.sqlite3'));
  summary.rendererHealth=await wc.executeJavaScript('fetch('+JSON.stringify(base+'health')+').then(r=>r.json()).then(v=>v.pid)');
  const shell="!!document.querySelector('.es-composer .composer-input') && !!document.querySelector('[data-prompt-renderer=vue]')";
  for(let i=0;i<120;i++){
    if (await wc.executeJavaScript(shell)){summary.composer=Date.now()-started;break;}
    await wait(100);
  }
  await wait(1300);
  summary.live=(await (await fetch(base+'diagnostics/performance')).json()).websocket.connections;
  summary.view=await wc.executeJavaScript('({width:innerWidth,widgets:document.querySelectorAll("button").length,overflow:document.documentElement.scrollWidth-innerWidth})');
  summary.empty=(await (await fetch(base+'sessions')).json()).length===0;
  // 仅读取一次性预览档案中的枚举结果，不记录任何原始 localStorage 值。
  if(process.env.CHATCODER_QA_PAINT==='1'){
  summary.prepaint=await wc.executeJavaScript(`(()=>{
    const el=document.querySelector('.wb-shell .wb-home .es-composer textarea.composer-input[data-prompt-renderer="vue"]');
    const root=document.documentElement;
    const box=el?.getBoundingClientRect();
    const theme=root.dataset.theme;
    return {
      editor:!!el&&!el.disabled&&box.width>0&&box.height>0&&getComputedStyle(el).visibility==='visible',
      released:!root.hasAttribute("data-initial-paint"),
      light:theme==='light',valid:['dark','light'].includes(theme),
      defaultWorld:root.dataset.world==='graphite',
      rendererStored:localStorage.getItem('chatcoder.world')==='graphite',
    };
  })()`);
  const profile=app.getPath('userData');
  if(!path.basename(path.dirname(profile)).startsWith('chatcoder-preview-'))throw Error('not a fresh theme profile');
  const view=JSON.parse(fs.readFileSync(path.join(profile,'theme-pref.json'),'utf8'));
  summary.prepaint.mirrorMatch=view.theme===(summary.prepaint.light?'light':'dark')&&view.tone==='graphite';
  }
  summary.visible=win.isVisible();
  summary.nullOrigin=(await fetch(base+'health',{headers:{Origin:'null'}})).status;
  summary.otherOrigin=(await fetch(base+'health',{headers:{Origin:'https://example.invalid'}})).status;
  summary.goodOrigin=(await fetch(base+'health',{headers:{Origin:'chatcoder-ui://workspace'}})).headers.get("access-control-allow-origin");
  finish();
}
app.on('browser-window-created',(_,win)=>{
  // 唯一 UI 差异：不显示、不抢焦点。渲染器、IPC、主入口和后端均为候选的原文件。
  win.show=()=>{};win.showInactive=()=>{};
  const wc=win.webContents;
  wc.on('did-start-navigation',(event,oldURL)=>{
    const raw=event.url||oldURL;
    if(!raw||!raw.startsWith("file:"))return;
    const url=new URL(raw);
    if(!url.pathname.endsWith('/loading.html'))return;
    summary.loading={light:url.searchParams.get('theme')==='light',valid:['dark','light'].includes(url.searchParams.get('theme')),defaultWorld:url.searchParams.get('tone')==='graphite'};
  });
  wc.on('console-message',(_e,level)=>{
    if(level>=3||level?.level==="error")summary.consoleErrors++;
  });
  wc.on('preload-error',()=>finish(Error("preload-error")));
  wc.on('did-fail-load',(_e,n,_d,_url,main)=>{if(main&&n!==-3)finish(Error("navigation "+n));});
  wc.on('did-finish-load',()=>{
    if(wc.getURL()==='chatcoder-ui://workspace/index.html')verify(win).catch(finish);
  });
});
app.whenReady().then(()=>{
  const capture=info=>{
    const url=new URL(info.url);
    const error=info.error&&info.error!=='net::OK'?info.error:null;
    if(url.host==='workspace'&&(error||info.statusCode>=400))summary.failed.push(['asset',error||info.statusCode]);
    if(url.pathname==='/ws/global'&&(info.statusCode===101||error==='net::ERR_WS_UPGRADE')){
      // Chromium 此处把已切换的连接从 HTTP 生命周期移交 WebSocket。另验 Rust 活跃订阅数。
      summary.globalUpgrade=(summary.globalUpgrade||0)+1;return;
    }
    if(url.hostname==='127.0.0.1'&&['/api/','/ws/'].some(s=>url.pathname.startsWith(s))){
      if(error||info.statusCode>=400)summary.failed.push([url.pathname,error||info.statusCode]);
      else if(url.pathname.startsWith('/api/')&&!(info.statusCode>=200&&info.statusCode<300))summary.failed.push([url.pathname,info.statusCode]);
      else if(!summary.observed.includes(url.pathname))summary.observed.push(url.pathname);
    }
  };
  session.defaultSession.webRequest.onCompleted(capture);
  session.defaultSession.webRequest.onErrorOccurred(capture);
}).catch(finish);
setTimeout(()=>finish(Error('timeout')),35000).unref();
try{require('./main.cjs');}catch(e){finish(e);}
