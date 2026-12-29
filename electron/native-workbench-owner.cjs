"use strict";
// Vue 只能建议打开候选。只有 Electron 原生菜单能启动两步打开与可信原生确认。
const positive=n=>Number.isSafeInteger(n)&&n>0;
function safeScope(s,pid,sid){
  return s?.project===pid&&s?.session===sid&&[s.project_name,s.session_name,s.path].every(v=>
    typeof v==="string"&&v.length<=1024&&!/[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(v));
}
const bounded=v=>typeof v==="string"&&v.length<=320&&
  !/[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(v);
const validTarget=(t,scope)=>t?.project_id===scope.project&&t?.session_id===scope.session&&
  [t.program_id,t.source_id,t.target_id].every(positive)&&t.source_id!==t.target_id&&
  [t.project,t.session,t.program,t.flow,t.source,t.target,t.effect].every(bounded);
const stopOffer=/^[0-9a-f]{64}$/;
const stopCount=n=>Number.isSafeInteger(n)&&n>=0&&n<=64;
const stopOutcomes={
  signal_requested:"已请求停止；任务是否退出仍需核对。",
  partial:"仅部分任务的停止请求已获确认；未确认其余任务，未重试。",
  not_confirmed:"未核对到已提交的停止请求；没有重试。",
  delivery_unknown:"本次停止请求的交付未知；没有重试。",
  accepted_delivery_unknown:"已找到停止请求记录；是否送达、任务是否退出均未核对。"
};
const esc=s=>String(s).replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[ch]);
function createOwnedWorkbenchSurface({BrowserWindow,parent,scope,closed,purpose="rework"}){
  const stop=purpose==="stop";
  const viewTitle=stop?"整会话停止核对":"桌面工作台";
  const win=new BrowserWindow({parent,show:false,modal:false,width:530,height:330,
    useContentSize:true,title:viewTitle,autoHideMenuBar:true,webPreferences:{
      sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,devTools:false}});
  let closing=false;
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",event=>event.preventDefault());
  win.webContents.on("will-attach-webview",event=>event.preventDefault());
  win.on("closed",closed);
  win.on("hide",closed);
  win.on("minimize",closed);
  const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'+
    '<title>'+esc(viewTitle)+'</title><style>body{font:15px system-ui,sans-serif;margin:24px;color:#17212c}'+
    'h1{font-size:21px;margin:0 0 16px}dl{margin:0}dt{color:#5b6570;margin-top:12px}dd{margin:3px 0;overflow-wrap:anywhere}'+
    'p{color:#5b6570;margin-top:22px}</style><h1 id="workbench-state">'+(stop?"核对所选会话":"正在核对桌面工作台")+'</h1><dl>'+
    '<dt>项目</dt><dd>'+esc(scope.project_name||"未命名项目")+(stop?"":"（#"+scope.project+"）")+'</dd>'+
    '<dt>会话</dt><dd>'+esc(scope.session_name||"未命名会话")+(stop?"":"（#"+scope.session+"）")+'</dd>'+
    (stop?'</dl><p>此范围来自本机工作台名单。打开此窗不会停止任务；记录请求、送达与执行退出是不同状态。</p>':
      '<dt>项目位置</dt><dd>'+esc(scope.path)+'</dd></dl>'+
      '<p>这里显示最近一次本机核对范围。保留本窗口可见，再用主窗口「桌面工作台」菜单核对返工；打开本窗口不等于批准。</p>')+'</html>';
  return {
    async prepare(){try{await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html));return !win.isDestroyed();}
      catch{return false;}},
    show(){if(closing||win.isDestroyed())return false;win.show();return win.isVisible();},
    visible(){return !closing&&!win.isDestroyed()&&!(win.isMinimized?.()===true)&&win.isVisible();},
    async markReady(){
      try{return await win.webContents.executeJavaScript("document.getElementById('workbench-state').textContent='已打开的桌面工作台';true");}
      catch{return false;}
    },
    close(){
      if(closing)return;
      closing=true;
      // Scope retirement is synchronous; Win32 must finish its minimize/hide
      // callback before destroying this owned BrowserWindow.
      setImmediate(()=>{if(!win.isDestroyed())win.destroy();});
    }
  };
}

function installOwnedWorkbench({ipcMain,dialog,BrowserWindow,captureMain,mainWindow,pipe,openSurface=createOwnedWorkbenchSurface,canRequestStop=()=>false}){
  let generation=0,routeEpoch=0,advisory=null,active=null,stopView=null,busy=false;
  const connected=()=>pipe.connected();
  function closeSurface(){
    const old=active;active=null;
    try{old?.surface.close();}catch{/* 没有可见宿主视图即不得继续。 */}
  }
  function closeStopSurface(){
    const old=stopView;stopView=null;
    old?.detach?.();
    try{old?.surface?.close();}catch{/* 已撤销，不能沿用显示状态。 */}
  }
  function retire(clear=true){
    if(clear)advisory=null;
    const next=++generation;
    closeSurface();closeStopSurface();
    try{if(connected()&&!pipe.revoke(next))pipe.close();}catch{pipe.close();}
  }
  pipe.onClosed(()=>{advisory=null;++generation;closeSurface();closeStopSurface();});
  const takeCandidate=(e,...args)=>{
    if(args.length!==2||!args.every(positive)||!connected())return;
    const current=captureMain(e);
    if(current?.())advisory={project:args[0],session:args[1],current};
  };
  ipcMain.on("workbench-view:candidate",takeCandidate);
  function currentWindow(focused){
    const win=mainWindow();
    if(!win||focused!==win||win.isDestroyed()||win.isMinimized?.()===true||!win.isVisible())return;
    const wc=win.webContents;
    const now=captureMain({sender:wc,senderFrame:wc.mainFrame});
    if(now?.())return {win,now};
  }
  async function open(focused){
    const a=advisory,context=currentWindow(focused);
    if(!connected()||busy||stopView||!a||!context||!a.current())return false;
    busy=true;const edge=++generation;closeSurface();
    const allowed=()=>connected()&&generation===edge&&advisory===a&&a.current()&&context.now()&&context.win.isVisible()&&context.win.isMinimized?.()!==true;
    let surface;
    try{
      const proposed=await pipe.call("offer",{generation:edge,project:a.project,session:a.session});
      if(!allowed()||!safeScope(proposed?.scope,a.project,a.session)||!/^[0-9a-f]{64}$/.test(proposed?.offer))return false;
      const {scope}=proposed;
      const answer=await dialog.showMessageBox(context.win,{type:"question",title:"打开桌面工作台",
        message:"确认在桌面打开以下项目和会话？",
        detail:"项目："+(scope.project_name||"未命名项目")+"（#"+scope.project+"）\n会话："+
          (scope.session_name||"未命名会话")+"（#"+scope.session+"）\n位置："+scope.path+
          "\n此操作只打开并核对工作台，不批准或执行返工。",
        buttons:["取消","在桌面打开"],defaultId:0,cancelId:0,noLink:true});
      if(answer?.response!==1||!allowed())return false;
      // 先就绪宿主独占的实际窗口内容；不接受 Vue 声明已经呈现了什么。
      surface=openSurface({BrowserWindow,parent:context.win,scope,closed:()=>{
        if(active?.surface===surface||generation===edge)retire(false);
      }});
      if(!await surface.prepare()||!allowed()||!surface.show()||!surface.visible())return false;
      const confirmed=await pipe.call("confirm",{generation:edge,offer:proposed.offer});
      if(!allowed()||confirmed?.host_owned!==true||!safeScope(confirmed?.scope,a.project,a.session)||
         JSON.stringify(confirmed.scope)!==JSON.stringify(scope)||!surface.visible())return false;
      if(surface.markReady && !await surface.markReady())return false;
      if(!allowed()||!surface.visible())return false;
      active={edge,scope,surface,context,routeEpoch};
      return true;
    }catch{return false;}
    finally{
      if(active?.surface!==surface || !active){
        try{surface?.close();}catch{}
        if(generation===edge)retire(false);
      }
      busy=false;
    }
  }
  async function show(focused){
    const view=active;
    if(!view||!currentWindow(focused)||!view.context.now()||!view.surface.visible()||busy)return false;
    try{
      const checked=await pipe.call("status",{generation:view.edge});
      if(active===view&&view.context.now()&&view.surface.visible()&&checked?.host_owned===true&&
         safeScope(checked?.scope,view.scope.project,view.scope.session)&&
         JSON.stringify(checked.scope)===JSON.stringify(view.scope)){return view.surface.show();}
    }catch{}
    if(active===view)retire(false);
    return false;
  }
  const held=(view,context)=>active===view&&generation===view.edge&&connected()&&
    view.context.now()&&context.now()&&view.surface.visible()&&context.win.isVisible()&&
    context.win.isMinimized?.()!==true;
  const resultDialog=(context,result)=>dialog.showMessageBox(context.win,{type:"info",
    title:"桌面工作台返工状态",
    message:result?.accepted===true&&positive(result.sequence)?"已接受，已加入返工队列":"本次返工结果未核对",
    detail:result?.accepted===true&&positive(result.sequence)
      ?(result.handoff==="pending_verification"?"已保存原队列，交付尚待核对；没有重送，也不代表已执行。":"排队不代表已经执行。")
      :"没有重新提交。可查看当前工作流历史确认。",
    buttons:["关闭"],defaultId:0,cancelId:0,noLink:true});
  async function checkReceipt(view,context){
    if(!view.attempt||!held(view,context))return false;
    let result;
    try{result=await pipe.call("rework_receipt",{generation:view.edge,offer:view.attempt});}catch{}
    if(!held(view,context))return false;
    await resultDialog(context,result);
    return result?.accepted===true;
  }
  async function rework(focused,{readonly=false}={}){
    const view=active,context=currentWindow(focused);
    if(!view||!context||busy||!held(view,context))return false;
    busy=true;
    let proposed;
    try{
      if(view.attempt||readonly)return await checkReceipt(view,context);
      proposed=await pipe.call("rework_offer",{generation:view.edge});
      const t=proposed?.target;
      if(!held(view,context)||!/^[0-9a-f]{64}$/.test(proposed?.offer)||!validTarget(t,view.scope))return false;
      const vote=await dialog.showMessageBox(context.win,{type:"question",title:"确认返工一个校验步骤",
        message:"将以下已完成的校验步骤重新加入队列？",
        detail:"项目："+t.project+"（#"+t.project_id+"）\n会话："+t.session+"（#"+t.session_id+"）"+
          "\n工作流："+t.program+"（#"+t.program_id+"） / "+t.flow+
          "\n来源："+t.source+"（#"+t.source_id+"）\n目标："+t.target+"（#"+t.target_id+"）"+
          "\n仅本地验证，不调用模型、执行命令或写项目文件。排队不代表已执行。",
        buttons:["取消","确认并排队"],defaultId:0,cancelId:0,noLink:true});
      if(vote?.response!==1||!held(view,context))return false;
      view.attempt=proposed.offer; // 不管回执怎样，此视图只允许查询，永远不再提交这次申请。
      let accepted;
      try{accepted=await pipe.call("rework_commit",{generation:view.edge,offer:view.attempt});}catch{}
      if(!held(view,context)){
        // A lost transport may report only uncertainty in the unchanged main
        // document; never present A's success after navigation or closure.
        if(!connected()&&view.routeEpoch===routeEpoch&&context.now()&&context.win.isVisible()&&context.win.isMinimized?.()!==true)
          await resultDialog(context,null);
        return false;
      }
      if(accepted?.accepted===true&&positive(accepted.sequence)){
        await resultDialog(context,accepted);return true;
      }
      return await checkReceipt(view,context);
    }catch{
      if(held(view,context)&&!proposed)try{await dialog.showMessageBox(context.win,{type:"info",
        title:"桌面工作台",message:"没有唯一可确认的本地校验返工步骤，或工作台已失效。",
        detail:"没有提交返工。",buttons:["关闭"],defaultId:0,cancelId:0,noLink:true});}catch{}
      return false;
    }
    finally{
      if(proposed?.offer&&!view.attempt&&held(view,context))
        try{await pipe.call("rework_drop",{generation:view.edge,offer:proposed.offer});}catch{}
      busy=false;
    }
  }
  // 原生名单独立于 Vue 建议。和返工共享同一个 generation、单飞和撤销边界。
  const stopDocument=(view,context)=>view.routeEpoch===routeEpoch&&context.now()&&
    context.win.webContents.session===view.profile&&context.win.isVisible()&&context.win.isMinimized?.()!==true;
  const stopHeld=(view,context,surface=false)=>stopView===view&&generation===view.edge&&connected()&&
    canRequestStop()===true&&stopDocument(view,context)&&(!surface||view.surface?.visible()===true);
  const message=(context,headline,detail="")=>dialog.showMessageBox(context.win,{type:"info",
    title:"整会话停止",message:headline,detail,buttons:["关闭"],defaultId:0,cancelId:0,noLink:true});
  async function showStopResult(context,result,readonly=false){
    const valid=result?.worker_exit===null&&Object.hasOwn(stopOutcomes,result.result)&&(!readonly||result.read_only===true);
    const headline=valid?stopOutcomes[result.result]:stopOutcomes.delivery_unknown;
    const counts=valid&&[result.pending_wakeups_cancelled,result.workflow_paused].every(stopCount)
      ?"已记录撤销待唤醒 "+result.pending_wakeups_cancelled+" 项、暂停工作流 "+result.workflow_paused+" 个。":"";
    const committed=valid&&stopCount(result.background_agents_committed)?result.background_agents_committed:null;
    const signalled=valid&&!readonly&&stopCount(result.background_agents_signalled)?result.background_agents_signalled:null;
    const background=committed===null?"":"已记录 "+committed+" 个本机后台子代理的停止请求。"+
      (signalled===null?"":"已向 "+signalled+" 个核对的原实例发出信号。");
    await message(context,headline,counts+background+"不会补发请求；这些信息不是工作器已经退出的证明。");
    return valid;
  }
  async function stopReceipt(focused){
    const view=stopView,context=currentWindow(focused);
    if(!view?.attempt||!context||busy||!stopHeld(view,context,true))return false;
    busy=true;
    try{
      let result;
      try{result=await pipe.call("stop_receipt",{generation:view.edge,offer:view.attempt});}catch{}
      return stopHeld(view,context,true)?await showStopResult(context,result,true):false;
    }catch{return false;}
    finally{busy=false;}
  }
  async function requestStop(focused){
    const context=currentWindow(focused);
    if(!context||!context.win.webContents.session||busy||!connected()||canRequestStop()!==true)return false;
    if(stopView?.attempt)return await stopReceipt(focused); // 该持有视图永不第二次提交。
    if(active)return message(context,"请先关闭已打开的桌面工作台，再核对整会话停止。").then(()=>false,()=>false);
    busy=true;
    const view=stopView={edge:++generation,routeEpoch,profile:context.win.webContents.session};
    const invalidate=()=>{if(stopView===view)retire(false);};
    const events=["close","hide","minimize"];
    for(const event of events)context.win.on(event,invalidate);
    view.detach=()=>{for(const event of events)context.win.removeListener(event,invalidate);};
    const still=(surface=false)=>stopHeld(view,context,surface);
    try{
      const menu=await pipe.call("stop_native_list",{generation:view.edge});
      if(!still())return false;
      if(menu?.confirmation_required!==true||!Array.isArray(menu.choices)||menu.choices.length>16||
        !menu.choices.every((x,i)=>x?.index===i&&bounded(x.project)&&x.project.trim()&&bounded(x.session)&&x.session.trim())){
        await message(context,"本机停止范围未能核对；未发送停止请求。");return false;
      }
      const rows=menu.choices.map(({index,project,session})=>Object.freeze({index,project,session}));
      const display=x=>x.project+" / "+x.session;
      const labels=rows.map(display);
      // 标签相同就不猜用户所指；仍不读取或信任主页面当前所选 ID。
      if(!rows.length||new Set(labels.map(x=>x.normalize("NFKC").replace(/\s+/gu," ").trim().toLowerCase())).size!==rows.length){
        await message(context,"没有可区分、可核对的普通会话；未发送停止请求。");return false;
      }
      const selected=await dialog.showMessageBox(context.win,{type:"question",title:"选择要核对的会话",
        message:"请选择本机工作台名单中的普通会话。此步骤不会停止任务。",
        detail:"仅使用下方原生选择。不会自动选取当前聊天页、历史或子会话。",
        buttons:["取消",...labels.map(x=>x.replaceAll("&","&&"))],defaultId:0,cancelId:0,noLink:true});
      if(!still()||!Number.isSafeInteger(selected?.response)||selected.response<1||selected.response>rows.length)return false;
      const row=rows[selected.response-1];
      const choice=await pipe.call("stop_native_choose",{generation:view.edge,index:row.index});
      if(!still()||choice?.explicit_confirmation_required!==true||choice.whole_session_stop!==false||
        choice.project!==row.project||choice.session!==row.session)return false;
      view.surface=openSurface({BrowserWindow,parent:context.win,purpose:"stop",scope:{project_name:row.project,session_name:row.session},
        closed:()=>{if(stopView===view)retire(false);}});
      if(!await view.surface.prepare()||!still()||!view.surface.show()||!still(true))return false;
      const offer=await pipe.call("stop_offer",{generation:view.edge});
      if(!still(true)||!stopOffer.test(offer?.offer||"")||offer.explicit_confirmation_required!==true||offer.worker_exit!==null||
        offer.project!==row.project||offer.session!==row.session||
        ![offer.eligible_turns,offer.eligible_steps,offer.eligible_background_agents,offer.pending_wakeups,offer.workflow_programs,offer.workflow_running,offer.workflow_waiting].every(stopCount)||
        ![offer.eligible_turns,offer.eligible_steps,offer.eligible_background_agents,offer.pending_wakeups,offer.workflow_programs].some(Boolean)){
        if(still(true))await message(context,"当前范围不可核对或没有可请求停止的工作；没有提交。");
        return false;
      }
      const vote=await dialog.showMessageBox(context.win,{type:"warning",title:"确认整会话停止请求",message:display(row),
        detail:"普通轮次 "+offer.eligible_turns+"，本机步骤 "+offer.eligible_steps+"，本机后台子代理 "+offer.eligible_background_agents+"，待触发唤醒 "+offer.pending_wakeups+
          "，工作流 "+offer.workflow_programs+"（运行 "+offer.workflow_running+"，在途/排队 "+offer.workflow_waiting+
          "）。仅操作本次核对的范围；写入成功不表示任务已经退出。",
        buttons:["取消","确认请求停止"],defaultId:0,cancelId:0,noLink:true});
      if(vote?.response!==1||!still(true))return false;
      view.attempt=offer.offer;
      let result;
      try{result=await pipe.call("stop_commit",{generation:view.edge,offer:view.attempt});}catch{}
      if(still(true))return await showStopResult(context,result);
      if(!connected()&&stopDocument(view,context))await showStopResult(context,null);
      return false;
    }catch{
      if(still()){
        try{
          if(view.attempt)await showStopResult(context,null);
          else await message(context,"当前停止功能不可用或范围无法核对；未发送停止请求。");
        }catch{/* 原生窗关闭后不递交或重试。 */}
      }
      return false;
    }finally{
      if(stopView===view&&!view.attempt)retire(false);
      busy=false;
    }
  }
  return Object.freeze({open,show,rework,requestStop,stopReceipt,receipt:focused=>rework(focused,{readonly:true}),close:focused=>{if(currentWindow(focused))retire(false);},
    revoke:win=>{if(win===mainWindow()){++routeEpoch;retire();}},
    dispose(){ipcMain.removeListener("workbench-view:candidate",takeCandidate);retire();}});
}

module.exports={installOwnedWorkbench,createOwnedWorkbenchSurface};
