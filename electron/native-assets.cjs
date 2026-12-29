"use strict";
const fs=require("node:fs");
const path=require("node:path");
const {fileURLToPath,pathToFileURL}=require("node:url");
const {origin}=require("./native-runtime.cjs");
const scheme={scheme:"chatcoder-ui",privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true,corsEnabled:true}};
const entries=new Set(["index.html","pet.html","microapp.html"]);
function fromUi(url){
  try{
    const u=new URL(url);
    return u.protocol==="chatcoder-ui:"&&u.host==="workspace"&&!u.username&&!u.password;
  }catch{return false;}
}
async function localAsset(front,url){
  if(!fromUi(url))throw Error("非法来源");
  const parts=new URL(url).pathname.slice(1).split("/").map(decodeURIComponent);
  if(parts.length>14||parts.some(x=>!x||x.startsWith(".")||x.endsWith(" ")||x.endsWith(".")||
      /[\\/:*?"<>|\x00-\x1f]/.test(x)))throw Error("非法路径");
  if(parts.length===1?!entries.has(parts[0]):!["assets","pdf-assets"].includes(parts[0]))throw Error("非工作台资源");
  let file=front;
  for(const part of parts){
    file=path.join(file,part);
    if((await fs.promises.lstat(file)).isSymbolicLink())throw Error("链接资源不可用");
  }
  if(!(await fs.promises.stat(file)).isFile()||await fs.promises.realpath(file)!==file)throw Error("资源不可用");
  return pathToFileURL(file).href;
}

// A BrowserWindow registration is not a project capability. Bind only the real wrapper
// instance and its entry; hashes/search parameters carry no authority.
function uiEntry(url){
  if(!fromUi(url))return;
  const name=new URL(url).pathname.slice(1);
  return entries.has(name)?name:undefined;
}
function nativeSenders(ui,fixtureLocalOnly=false){
  const trusted=new WeakMap();
  function trust(win,entry="index.html"){
    if(!entries.has(entry)||!win||win.isDestroyed())throw Error("未知窗口入口");
    const wc=win.webContents;
    if(wc.isDestroyed()||wc.session!==ui||wc.getType()!=="window")throw Error("未知窗口");
    const old=trusted.get(wc);
    if(old){
      if(old.win===win&&old.entry===entry&&!old.revoked)return;
      throw Error("窗口入口已登记");
    }
    const record={win,entry,epoch:0,revoked:false,ready:false,pending:null};
    trusted.set(wc,record);
    const revoke=()=>{record.revoked=true;record.epoch++;};
    wc.once("destroyed",revoke);
    wc.once("render-process-gone",revoke);
    win.once("closed",revoke);
    const stay=(event,legacyUrl,_same,legacyMain)=>{
      const url=event.url??legacyUrl;
      if((event.isMainFrame??legacyMain)===false||uiEntry(url)===entry)return;
      event.preventDefault();
      record.epoch++; // Also invalidate when Chromium vetoes before did-start-navigation.
    };
    wc.on("will-navigate",(event,legacyUrl,same,main)=>{
      const url=event.url??legacyUrl;
      stay(event,legacyUrl,same,main);
      // If this exact pending navigation was blocked before commit, the prior
      // document can receive new IPC; the previous lease remains invalidated.
      if((event.isMainFrame??main)!==false&&uiEntry(url)!==entry&&record.pending&&record.pending.url===url)
        record.pending=null;
    });
    wc.on("will-redirect",stay);
    // Invalidate in-flight IPC both at the start and at the commit of a document change.
    // A same-document location edit is not a document change and never grants a new entry.
    wc.on("did-start-navigation",(event,legacyUrl,legacySame,legacyMain)=>{
      if((event.isMainFrame??legacyMain)!==true||(event.isSameDocument??legacySame)===true)return;
      record.epoch++;
      record.pending={url:event.url??legacyUrl};
    });
    wc.on("did-navigate",(event,legacyUrl)=>{
      record.epoch++;
      record.pending=null;
      record.ready=uiEntry(event.url??legacyUrl)===entry;
    });
    wc.setWindowOpenHandler((details)=>{
      try{
        const url=String(details?.url||"");
        if(!fixtureLocalOnly&&/^https?:\/\//i.test(url))void require("electron").shell.openExternal(url);
      }catch{}
      return {action:"deny"};
    });
  }
  function current(wc){
    const record=wc&&trusted.get(wc);
    if(!record||record.revoked||wc.isDestroyed()||record.win.isDestroyed()||record.win.webContents!==wc||
      uiEntry(wc.getURL())!==record.entry)return;
    return record;
  }
  function exactFrame(wc,frame,record){
    return frame!=null&&frame===wc.mainFrame&&!frame.detached&&!frame.isDestroyed()&&uiEntry(frame.url)===record.entry;
  }
  function captureSender(event,entry){
    try{
      const wc=event?.sender,frame=event?.senderFrame,record=current(wc);
      if(!record||!record.ready||record.pending||(entry!==undefined&&entry!==record.entry)||!exactFrame(wc,frame,record))return;
      const epoch=record.epoch;
      return ()=>{
        try{return current(wc)===record&&record.ready&&!record.pending&&record.epoch===epoch&&exactFrame(wc,frame,record);}
        catch{return false;}
      };
    }catch{return;}
  }
  function allowRequest(wc,frame){
    try{
      const record=current(wc);
      // Electron may omit request frame context (notably some resource/WS requests).
      // Retain that compatibility for this transport only; IPC requires exact frame.
      return !!record&&(frame==null||exactFrame(wc,frame,record));
    }catch{return false;}
  }
  return {trust,allowedSender:(event,entry)=>!!captureSender(event,entry),captureSender,allowRequest};
}

// The renderer lane gets only the app-wide token from this runtime. Project capabilities
// (including any caller-supplied header spelling) must never enter this lane.
function nativeRequestHeaders(incoming,appToken){
  const headers={...incoming};
  for(const key of Object.keys(headers)){
    if(["x-chatcoder-desktop","x-chatcoder-profile-capability"].includes(key.toLowerCase()))
      delete headers[key];
  }
  if(appToken!==undefined)headers["x-chatcoder-desktop"]=appToken;
  return headers;
}

// 在主进程注入应用鉴权；项目能力和来源是单独的边界。
function mountNative({electron,runtime,frontend,observe,fixtureLocalOnly=false}){
  if(typeof fixtureLocalOnly!=="boolean")throw Error("Invalid native fixture policy");
  const {session,net,desktopCapturer}=electron;
  const ui=session.defaultSession;
  const senders=nativeSenders(ui,fixtureLocalOnly);
  const front=fs.realpathSync(frontend);
  // plan-align23-2 网页不能借用桌面系统权限，截图、登录和剪贴板使用独立的用户操作通道。
  const partitions=new Set([ui]);
  if(typeof session.fromPartition==="function"){
    for(const p of ["persist:native-browser","persist:microapp"])partitions.add(session.fromPartition(p));
  }
  const overlayFileUrl=pathToFileURL(path.join(__dirname,"overlay.html")).href.toLowerCase();
  const isTrustedVoiceSurface=(wc)=>{
    const raw=String(wc?.getURL?.()||"");
    if(uiEntry(raw)==="index.html")return true;
    try{return new URL(raw).href.split("?")[0].split("#")[0].toLowerCase()===overlayFileUrl;}catch{return false;}
  };
  const isAudioOnlyMedia=(details)=>{
    const types=details?.mediaTypes;
    if(Array.isArray(types)&&types.length)return types.every(t=>t==="audio");
    const single=details?.mediaType;
    if(typeof single==="string"&&single)return single==="audio";
    return true;
  };
  for(const lane of partitions){
    const isMainUi=lane===ui;
    // plan-r0108-3：仅向主工作台 index.html 与全屏操控覆盖层 overlay.html 放行麦克风（audio-only）权限，第三方网页与微应用仍严禁访问。
    lane.setPermissionCheckHandler((wc,permission,_origin,details)=>{
      if(!isMainUi)return false;
      if(permission==="clipboard-sanitized-write")return uiEntry(wc?.getURL?.())==="index.html";
      if(permission==="media")return isTrustedVoiceSurface(wc)&&isAudioOnlyMedia(details);
      return false;
    });
    lane.setPermissionRequestHandler((wc,permission,reply,details)=>{
      if(!isMainUi)return reply(false);
      if(permission==="clipboard-sanitized-write")return reply(uiEntry(wc?.getURL?.())==="index.html");
      if(permission==="media")return reply(isTrustedVoiceSurface(wc)&&isAudioOnlyMedia(details));
      return reply(false);
    });
    lane.setDevicePermissionHandler?.(()=>false);
  }
  const isOverlayFrame=(frame)=>{
    const raw=String(frame?.url||"");
    if(!raw)return false;
    try{return new URL(raw).href.split("?")[0].split("#")[0].toLowerCase()===overlayFileUrl;}catch{return false;}
  };
  if(typeof ui.setDisplayMediaRequestHandler==="function"&&desktopCapturer?.getSources){
    // plan-r0108-7：仅向受信任操控覆盖层 overlay.html 授予只读系统回环音频参考，用于过滤视频/外放串音；不向任何网页开放录屏或回环。
    ui.setDisplayMediaRequestHandler((request,callback)=>{
      if(!isOverlayFrame(request?.frame))return callback({});
      desktopCapturer.getSources({types:["screen"],thumbnailSize:{width:1,height:1}})
        .then(sources=>{
          const src=sources&&sources[0];
          if(!src)return callback({});
          callback({video:src,audio:"loopback"});
        })
        .catch(()=>callback({}));
    },{useSystemPicker:false});
  }
  ui.protocol.handle("chatcoder-ui",async req=>{
    if(req.method!=="GET")return new Response(null,{status:405});
    try{
      const url=await localAsset(front,req.url);
      const response=await net.fetch(url);
      if(!url.endsWith(".html"))return response;
      const headers=new Headers(response.headers);
      const port=runtime.getPort();
      if(!port)return new Response(null,{status:503});
      const extImgSource=fixtureLocalOnly?"":" https: http:";
      // 仅允许当前 index.html 两段首屏加载代码。内容变更时由构建测试复核。
      const scripts=url.endsWith("/index.html")?" 'sha256-JgC6NO09tMG/y2eheIibawphw6xy5SG00YaDvvMZrHY=' 'sha256-A/tTPiyUNoMeWLgWK97kBK51LeRLUssHmX6I4y3F2JU='":"";
      const csp="default-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; "+
        "script-src 'self'"+scripts+"; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; "+
        "img-src 'self' data: blob:"+extImgSource+" http://127.0.0.1:"+port+"; worker-src 'self' blob:; "+
        "connect-src 'self' http://127.0.0.1:"+port+" ws://127.0.0.1:"+port;
      headers.set("Content-Security-Policy",csp);
      headers.set("Referrer-Policy","no-referrer");
      return new Response(response.body,{status:response.status,headers});
    }catch{return new Response(null,{status:404});}
  });
  function allowed(d){
    const u=new URL(d.url);
    if(!["http:","https:","ws:","wss:","ftp:"].includes(u.protocol)){
      if(!fixtureLocalOnly)return null;
      if(fromUi(d.url)||u.protocol==="data:"||u.protocol==="blob:")return null;
      // Native assets are fetched through net.fetch(file:). Only the fixed
      // staged frontend is local in this lane; never allow a UNC/file host.
      if(u.protocol==="file:"&&!u.host){
        const file=fileURLToPath(u);
        const local=path.relative(front,file);
        if(local&&local!==".."&&!local.startsWith(".."+path.sep)&&!path.isAbsolute(local))return null;
      }
      return false;
    }
    if(!senders.allowRequest(d.webContents,d.frame)||uiEntry(d.webContents?.getURL())==="microapp.html")return false;
    const isLocalBackend=!u.username&&!u.password&&u.hostname==="127.0.0.1"&&!!runtime.getPort()&&u.port===String(runtime.getPort());
    // plan-fix19-24：本机后端图片请求（会话图片、附件预览等）必须优先走鉴权通道保留 x-chatcoder-desktop，
    // 只有真正的外部公开图片才剥离请求头。
    if(isLocalBackend){
      return u.protocol==="http:"&&u.pathname.startsWith("/api/")||u.protocol==="ws:"&&u.pathname.startsWith("/ws/");
    }
    // 允许拓展市场、宠物图库等外部公开图片加载（仅限非 fixtureLocalOnly 的桌面模式）。
    if(!fixtureLocalOnly && d.method==="GET" && d.resourceType==="image" &&
       (u.protocol==="https:" || u.protocol==="http:") && !u.username && !u.password)
      return "image";
    return false;
  }
  ui.webRequest.onBeforeRequest((d,done)=>{
    let permitted=false;
    try{permitted=allowed(d)!==false;}catch{}
    if(!permitted)observe?.("blocked",d);
    done({cancel:!permitted});
  });
  ui.webRequest.onBeforeSendHeaders((d,done)=>{
    try{
      const pass=allowed(d);
      if(pass===null)return done({});
      if(pass==="pet")return done({requestHeaders:{Accept:"image/webp"}});
      if(pass==="image"){
        const headers=nativeRequestHeaders(d.requestHeaders);
        return done({requestHeaders:headers});
      }
      if(!pass)return done({cancel:true});
      const token=d.method==="OPTIONS"?undefined:runtime.headers()["x-chatcoder-desktop"];
      const result=nativeRequestHeaders(d.requestHeaders,token);
      observe?.("allowed",d);
      done({requestHeaders:result});
    }catch{done({cancel:true});}
  });
  return {trust:senders.trust,allowedSender:senders.allowedSender,captureSender:senders.captureSender};
}
module.exports={mountNative,nativeSenders,nativeRequestHeaders,origin,scheme,localAsset};
