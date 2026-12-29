import { onMounted,onBeforeUnmount,toRaw,watch } from "vue";
import { api } from "../../../client/src/api/client";
import { perfAllocator } from "../core-plugins/perfAllocator";
import { getBrowserHostPort, getDesktopOverlayPort } from "../ports/hostPort";
import { bindBrowserAgentEvents, browserHelloPayload, handleBrowserRequest, onBrowserWelcome } from "./browserHost";
import { positiveWireId,projectSessionActivity,type SessionActivity } from "../native-stream/sessionActivity";
import { globalWsClient } from "../../../client/src/api/ws";
import { inputRequestId } from "../../../client/src/store/inputReceipt";
import { requestOpenVoiceModels } from "../core/voiceApi";
import { speakReply, ttsEnabled } from "../core/voiceTts";
import type { SessionOut } from "@chatcoder/shared";
import type { NativeScope,NativeSessionReader } from "./scope";
import { workflowSessionBadges } from "./workflowSessionBadges";

type BadgePatch={sid:number;running?:boolean;title?:string};

/** 全局实时连接只有主窗口拥有；插件不自行创建连接或持有令牌。 */
export function useGlobalFeed(scope:NativeScope){
  const listeners=new Set<NativeSessionReader>();
  const tracked=new Map<number,SessionActivity>();
  const checking=new Set<number>();
  const badges=new Map<number,{version:number;projectId:number|null;running:boolean}>();
  const registered=new Map<number,()=>void>();
  const deferredBadges=new Set<number>();
  let pendingBadges=new Map<number,BadgePatch>();
  let flushTimer=0;
  let retired=false,badgeVersion=0;
  const workflowBadges=workflowSessionBadges({
    readRows:()=>scope.sessions,
    replaceRows:rows=>{scope.sessions=rows;},
    list:(project,signal)=>api.listSessions(project,false,{signal}),
    rawRow:toRaw,
    parseId:positiveWireId,
  });
  function commitBadgePatches(){
    if(!pendingBadges.size||retired)return;
    const queued=pendingBadges;
    pendingBadges=new Map();
    let next:SessionOut[]|undefined;
    for(const patch of queued.values()){
      const list=next??scope.sessions;
      const ix=list.findIndex(s=>s.id===patch.sid);
      const before=list[ix];
      if(!before)continue;
      if((patch.running===undefined||patch.running===before.has_running)&&(!patch.title||patch.title===before.title))continue;
      if(!next)next=scope.sessions.slice();
      next[ix]=workflowBadges.keepRowVersion(before,{...before,
        ...(patch.title?{title:patch.title}:{}),...(patch.running!==undefined?{has_running:patch.running}:{})});
    }
    if(next)scope.sessions=next;
  }
  function scheduleTick(){
    if(flushTimer||retired||(!deferredBadges.size&&!pendingBadges.size))return;
    // 仅在存在被 Tier 2 节流延后的徽标时启动推进，空闲期零额外唤醒，合并完成即自停。
    flushTimer=window.setInterval(()=>{
      perfAllocator.tick();
      commitBadgePatches();
      if(!deferredBadges.size&&!pendingBadges.size){
        window.clearInterval(flushTimer);
        flushTimer=0;
      }
    },160);
  }
  function ensureSessionSlot(sid:number){
    if(registered.has(sid))return;
    const id=String(sid);
    const offSlot=perfAllocator.registerSession<never,BadgePatch>(id,{
      active:scope.sessionId===sid,
      visible:scope.sessionId===sid,
      onBadgeFlush(patch){
        deferredBadges.delete(patch.sid);
        const prev=pendingBadges.get(patch.sid);
        pendingBadges.set(patch.sid,{
          sid:patch.sid,
          running:patch.running!==undefined?patch.running:prev?.running,
          title:patch.title??prev?.title,
        });
      },
    });
    registered.set(sid,offSlot);
  }
  function reconcileBadges(rows:SessionOut[],started:number){
    const alive=new Set(rows.map(row=>row.id));
    for(const [sid,offSlot] of [...registered.entries()]){
      if(!alive.has(sid)){offSlot();registered.delete(sid);deferredBadges.delete(sid);pendingBadges.delete(sid);}
    }
    workflowBadges.resetRoster();
    return rows.map(row=>{
      const newer=badges.get(row.id);
      return newer&&newer.version>started&&newer.projectId===row.project_id&&row.has_running!==newer.running?
        workflowBadges.keepRowVersion(row,{...row,has_running:newer.running}):row;
    });
  }
  function setBadge(sid:number,running?:boolean,title?:string){
    const ix=scope.sessions.findIndex(s=>s.id===sid);
    const before=scope.sessions[ix];
    if(!before)return;
    if(running!==undefined){
      badges.delete(sid);
      badges.set(sid,{version:++badgeVersion,projectId:before.project_id,running});
      if(badges.size>1024)badges.delete(badges.keys().next().value!);
    }
    if((running===undefined||running===before.has_running)&&(!title||title===before.title))return;
    // 当前激活会话保持即时反馈；后台会话统一走 perfAllocator Tier 2 <= 2Hz 节流与单次数组合并提交。
    if(sid===scope.sessionId){
      const next=scope.sessions.slice();
      next[ix]=workflowBadges.keepRowVersion(before,{...before,...(title?{title}:{}),
        ...(running!==undefined?{has_running:running}:{})});
      scope.sessions=next;
      return;
    }
    ensureSessionSlot(sid);
    const beforeFlush=perfAllocator.sessionCounters(String(sid))?.badgeUpdates??0;
    perfAllocator.pushPacket<never,BadgePatch>(String(sid),{badge:{sid,running,title}});
    perfAllocator.tick();
    const afterFlush=perfAllocator.sessionCounters(String(sid))?.badgeUpdates??0;
    if(afterFlush===beforeFlush){
      deferredBadges.add(sid);
      scheduleTick();
    }else{
      commitBadgePatches();
    }
  }
  /** 不携带轮次的轻量状态（计划待确认、活动时间）直接修补当前行；保留工作流版本标记，
   *  否则进行中的工作流失效读取会被当成不同记录丢掉，行上的运行态永远刷不下来。 */
  function patchRow(sid:number,patch:(row:SessionOut)=>SessionOut){
    const ix=scope.sessions.findIndex(s=>s.id===sid);
    if(ix<0)return;
    const before=scope.sessions[ix],row=patch(before);
    if(row===before)return;
    const next=scope.sessions.slice();
    next[ix]=workflowBadges.keepRowVersion(before,row);
    scope.sessions=next;
  }
  /** 对齐旧版全局通道的即时投影：主会话行还负责运行态、计划待确认与活动时间。
   *  只靠 HTTP 校验时，一次失败/去重就会让左栏停在旧状态一直转圈。 */
  function syncSessionRow(sid:number,event:string,payload:Record<string,unknown>){
    if(event==="session.completed"){
      // 后台子代理仍在跑时保持运行态；服务端明确给出 0 才算真的结束。
      const count=payload.subagent_pending;
      if(typeof count==="number"&&Number.isSafeInteger(count)&&count>=0)setBadge(sid,count>0);
      else verify(sid,scope.sessions.find(s=>s.id===sid)?.project_id??null);
      const ts=typeof payload.last_activity_at==="string"?payload.last_activity_at:"";
      if(ts)patchRow(sid,row=>row.last_activity_at===ts?row:{...row,last_activity_at:ts});
      return;
    }
    if(event==="turn.updated"){
      const status=String(payload.status??""),tid=positiveWireId(payload.turn_id);
      const patch=status==="awaiting_confirmation"?{plan_awaiting:true,plan_awaiting_turn_id:tid}
        :["running","completed","failed","interrupted","cancelled"].includes(status)
          ?{plan_awaiting:false,plan_awaiting_turn_id:null}:null;
      if(patch)patchRow(sid,row=>(row.plan_awaiting===patch.plan_awaiting&&
        (row.plan_awaiting_turn_id??null)===(patch.plan_awaiting_turn_id??null))?row:{...row,...patch});
      return;
    }
    if(event==="session.updated"){
      // plan-r0108-13：计划确认执行或服务端切换会话模式时，实时把最新 permission_mode 投影到本地会话列表。
      const pm=typeof payload.permission_mode==="string"?payload.permission_mode:"";
      if(["agent","plan","readonly","workflow"].includes(pm)){
        patchRow(sid,row=>row.permission_mode===pm?row:{...row,permission_mode:pm});
      }
      return;
    }
    if(event==="message.created"){
      const msg=payload.msg as Record<string,unknown>|undefined;
      const ts=typeof msg?.created_at==="string"?msg.created_at:"";
      if(ts)patchRow(sid,row=>row.last_activity_at===ts?row:{...row,last_activity_at:ts});
    }
  }
  function verify(sid:number,projectId:number|null){
    if(checking.has(sid)||checking.size>=32)return;
    const previous=tracked.get(sid);
    checking.add(sid);
    void api.getSession(sid).then(row=>{
      if(!retired&&tracked.get(sid)===previous&&row?.id===sid&&row.project_id===projectId&&
         typeof row.has_running==="boolean"&&scope.sessions.some(x=>x.id===sid&&x.project_id===projectId))
        setBadge(sid,row.has_running);
    }).catch(()=>{}).finally(()=>checking.delete(sid));
  }
  const off=globalWsClient.on(({event,payload,replay,seq})=>{
    if(replay||typeof event!=="string"||!payload)return;
    const sid=positiveWireId(payload.session_id);
    if(sid!=null){
      if(event==="workflow.run.updated")workflowBadges.invalidate(sid,payload);
      const row=scope.sessions.find(s=>s.id===sid);
      if(row){
        const signal=projectSessionActivity(tracked.get(sid),event,payload,seq,row.has_running===true);
        if(signal?.activity){
          tracked.delete(sid);
          tracked.set(sid,signal.activity);
          if(tracked.size>1024)tracked.delete(tracked.keys().next().value!);
        }
        if(signal?.verify||event==="subagent.pending"&&payload.pending==null)verify(sid,row.project_id);
        const title=event==="session.updated"&&typeof payload.title==="string"?payload.title.trim():undefined;
        setBadge(sid,signal?.running,title);
        syncSessionRow(sid,event,payload);
      }
    }
    if(event==="token.delta"||event==="thinking.delta"||event==="tool.output")return;
    // plan-ui08-1 桌面端内置浏览器宿主桥：完整处理 welcome（下发 page kit）与 16 项原语请求。
    if(event==="browser.host.welcome"){
      onBrowserWelcome(payload);
      return;
    }
    if(event==="browser.request"){
      void handleBrowserRequest(payload,scope.sessionId,(ev,data)=>globalWsClient.send(ev,data));
      return;
    }
    // plan-r0108-2：电脑操控全屏蓝光覆盖层与屏幕浮窗回复直发 Electron 主进程独立透明窗。
    if(event==="desktop.overlay"){
      getDesktopOverlayPort().update(payload);
      return;
    }
    // plan-r0108-2：双向语音播报开启时，当前活跃会话完成回复后自动朗读。
    if(event==="token.done"&&ttsEnabled.value&&sid!=null&&sid===scope.sessionId){
      const fullText=typeof payload.full_text==="string"?payload.full_text:"";
      if(fullText.trim())speakReply(fullText);
    }
    for(const fn of listeners)try{fn(event,payload);}catch{console.error("工作台全局事件处理失败");}
  });
  scope.onGlobal=fn=>{listeners.add(fn);return ()=>{listeners.delete(fn);};};
  watch(()=>scope.sessionId,sid=>{
    if(sid!=null)ensureSessionSlot(sid);
    perfAllocator.setActiveSession(sid==null?"":String(sid));
  },{immediate:true,flush:"sync"});
  let offOpen=()=>{},offBrowserEvents=()=>{},offOverlayActions=()=>{};
  onMounted(()=>{
    globalWsClient.connect();
    if(getBrowserHostPort().hasAgentPrepare){
      offOpen=globalWsClient.onOpen(()=>{
        if(!retired)globalWsClient.send("browser.host.hello",browserHelloPayload());
      });
      offBrowserEvents=bindBrowserAgentEvents(msg=>scope.notify(msg));
    }
    void import("../core/voicePrefs").then(m=>m.syncVoicePrefsToOverlay());
    offOverlayActions=getDesktopOverlayPort().onAction(action=>{
      if(retired||!action?.kind)return;
      const targetSid=action.sessionId??scope.sessionId;
      if(action.kind==="open-voice-models"){
        requestOpenVoiceModels();
        return;
      }
      if(action.kind==="stop"&&targetSid!=null){
        void api.stopSession(targetSid).catch(()=>scope.notify("停止电脑操控失败"));
        return;
      }
      if(action.kind==="barge-in"){
        void import("../core/voiceTts").then(m=>m.stopSpeaking());
        return;
      }
      if(action.kind==="voice-steer"&&action.text?.trim()&&targetSid!=null){
        // plan-r0108-4：去除生硬前缀，直接作为用户的自然实时对话指令注入当前运行轮次。
        const content=action.text.trim();
        void (async()=>{
          try{
            if(action.turnId!=null){
              const res=await api.injectTurnInput(action.turnId,{request_id:inputRequestId(),content});
              if(res?.ok&&res.queued)return;
            }
            const turns=await api.listTurns(targetSid);
            const running=turns.filter(t=>t.status==="running").sort((a,b)=>b.id-a.id)[0];
            if(running){
              const res=await api.injectTurnInput(running.id,{request_id:inputRequestId(),content});
              if(res?.ok&&res.queued)return;
            }
            await api.createTurn({session_id:targetSid,content});
          }catch{
            scope.notify("实时语音指令传达失败，请回到主窗口重试");
          }
        })();
      }
    });
  });
  onBeforeUnmount(()=>{
    retired=true;
    workflowBadges.dispose();
    if(flushTimer){window.clearInterval(flushTimer);flushTimer=0;}
    for(const offSlot of registered.values())offSlot();
    registered.clear();deferredBadges.clear();pendingBadges.clear();
    offOpen();offBrowserEvents();offOverlayActions();
    if(getBrowserHostPort().hasAgentPrepare)globalWsClient.send("browser.host.bye",{});
    off();tracked.clear();checking.clear();badges.clear();listeners.clear();
    globalWsClient.disconnect();
  });
  watch(()=>[scope.sessionId,scope.projectId],()=>{scope.panelRequest=undefined;},{flush:"sync"});
  // 同一工作区的任务选择不换列表；真正离开页面才使之前的工作流读取和页面整表凭据失效。
  watch(()=>scope.route==="chat"||scope.route==="home"?"workspace":scope.route,
    ()=>workflowBadges.resetRoster(),{flush:"sync"});
  return {reconcileBadges,badgeVersion:()=>badgeVersion,beginRosterRead:workflowBadges.beginRosterRead,
    rosterReadState:workflowBadges.rosterReadState,keepRowVersion:workflowBadges.keepRowVersion};
}

/** 文件引用不能穿过项目边界。只有路径字符串交给已有只读预览，后端仍负责真实路径校验。 */
export function workspaceFile(root:string,href:string){
  const clean=(s:string)=>s.replaceAll("\\","/").replace(/\/+$/,"");
  const project=clean(root);
  let text:string;
  try{text=decodeURIComponent(href.trim());}catch{return;}
  if(!project||!text||text.length>4096||/^\/\//.test(text)||/[\u0000-\u001f]/.test(text))return;
  let path=clean(text).replace(/#L\d+(?:-L\d+)?$/,"");
  if(path.startsWith("file:///"))path=path.slice(/^file:\/\/\/[A-Za-z]:/.test(path)?8:7);
  if(/^(?:[A-Za-z]:\/|\/)/.test(path)){
    const win=/^[A-Za-z]:/.test(project);
    const same=win?path.toLowerCase().startsWith(project.toLowerCase()+"/"):path.startsWith(project+"/");
    if(!same)return;
    path=path.slice(project.length+1);
  }
  path=path.replace(/^\.\//,"");
  if(!path||path.split("/").some(piece=>!piece||piece==="."||piece===".."||/[:*?"<>|]|[. ]$/.test(piece)))return;
  return project+"/"+path;
}
