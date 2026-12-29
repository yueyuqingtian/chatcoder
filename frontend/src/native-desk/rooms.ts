import {effectScope,useTemplateRef,ref,nextTick,shallowRef,computed,watch,onBeforeUnmount,onMounted} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {createEarlierPage} from "./roomEarlierPage";
import {collaborationHttp as http} from "../../../client/src/api/client";
import {names,type Pending,type QueuedRound,type Room,type Page,type Round,type Job,type Source,type Choice,type Agent,type CollabMode} from "../../../client/src/components/collaboration/model";
import {unavailable} from "../native/profile";
import type {NativeScope} from "../native/scope";
import {memberReplayResources} from "../features/collaboration/replayJobResources";
import {roomDrafts} from "./roomDrafts";
import {previousRoom,saveRoom,roomProject,visibleRestoredRoom,restoreTranscript,roomObservation,observationQuery,type RoomObservation} from "./roomEntryRestore";
import type {HistoryRound} from "../features/collaboration/roomHistory";
import {projectName} from "./projects";
import {mergeRounds,recipients,titleOf} from "../../../client/src/components/collaboration/model";
import {waits} from "./roomChoice";
import {roomExportOwnerMatches,roomExportRoundKind,type RoomExportOwner} from "../features/collaboration/roomExport";
import {isFinishedRoomCard,legacyJobTools,verifiedJobTimeline,visibleLegacyThinking,type RoomTimelineOwner,type VerifiedTimelineStep} from "../core/roomTimeline";
import {codexAccount,type BoundChoice,type BoundSource} from "../adapters/codexRooms";
import {roomFeed} from "../plugins/roomFeed";
import {watchRoomObservation} from "./roomObservationFeed";
import {useLocalRoomWorkbench} from "./localRoomWorkbench";
import {scanAgents} from "./roomAgentSources";
import {teamDirectory,isV2,type SetupDraft} from "../features/collaboration/team";
import "./room.css";
const base="/collaboration/rooms";
function buildRooms(s:NativeScope,managed:boolean,back?:SetupDraft){
  const rooms=shallowRef<Room[]>([]),sources=shallowRef<BoundSource[]>([]),page=shallowRef<Page>(),entry=ref<number>();
  const failure=ref(""),reading=ref(false),listReady=ref(false),creating=ref(false),scanning=ref(false),title=ref("");
  const choices=ref<BoundChoice[]>([]),mode=ref<CollabMode>("parallel");
  const visible=computed(()=>rooms.value.filter(r=>!!r.archived===archived.value).sort((a,b)=>Number(b.pinned)-Number(a.pinned)||b.updated-a.updated));
  const active=computed(()=>visible.value.find(r=>r.id===entry.value));
  const {draft,restoreQueued,afterSettings,remember,acknowledge,busy,revision}=roomDrafts(s,active);
  const project=ref<number|null>(s.projectId),targets=ref<Agent[]>([]),archived=ref(false);
  const assign=ref(false);
  const older=ref(false),rename=ref<number>(),label=ref("");
  const earlierPolicy=createEarlierPage(()=>page.value?.rounds[0]?.id);
  const {ready:canReadMore,readyStrict:canReadStrictEarlier,failure:earlierFailure}=earlierPolicy;
  const answered=ref(new Set<string>());
  type StagedAttachment={file_id:string;filename:string;size?:number;mime_type?:string};
  type StagedSession={kind:"chat"|"collaboration";id:number;title:string;project_name?:string};
  type StagedExtension={kind:"skill"|"mcp";name:string;label?:string;agents:Agent[]};
  const stagedAttachments=ref<StagedAttachment[]>([]);
  const stagedPaths=ref<string[]>([]);
  const stagedSessions=ref<StagedSession[]>([]);
  const stagedExtensions=ref<StagedExtension[]>([]);
  function clearStaged(){
    stagedAttachments.value=[];
    stagedPaths.value=[];
    stagedSessions.value=[];
    stagedExtensions.value=[];
  }
  const hasStagedResources=computed(()=>!!(stagedAttachments.value.length||stagedPaths.value.length||stagedSessions.value.length||stagedExtensions.value.length));
  let epoch=0,timer=0,retired=false;
  const directory=teamDirectory(s,back);
  if(directory.intent){creating.value=true;void scan();}
  let saved=directory.intent?undefined:previousRoom(),explicitRoom:number|undefined,restoreRequest:AbortController|undefined;
  const restoring=ref(saved!==undefined);
  const restoredHistory=shallowRef<HistoryRound[]>();
  const previewProof=shallowRef<RoomObservation>();
  const opening=ref(false),observing=ref(false),openFailure=ref("");
  let openRequest:AbortController|undefined,stopObservation:(()=>void)|undefined,observeRefresh=0;
  function cancelOpening(){
    openRequest?.abort();openRequest=undefined;
    stopObservation?.();stopObservation=undefined;
    window.clearTimeout(observeRefresh);observeRefresh=0;
    opening.value=false;observing.value=false;
  }
  function cancelWindowOpening(){
    if(!opening.value)return;
    cancelOpening();
    openFailure.value="窗口状态已变化，请重新打开协作。";
  }
  const localWorkbench=useLocalRoomWorkbench(s,active,()=>restoredHistory.value?previewProof.value:undefined,
    cancelOpening,rows=>{if(restoredHistory.value)restoredHistory.value=rows;});
  const hiddenDuringOpen=()=>{if(document.visibilityState==="hidden")cancelWindowOpening();};
  window.addEventListener("blur",cancelWindowOpening);
  document.addEventListener("visibilitychange",hiddenDuringOpen);
  function cancelRestore(){
    saved=undefined;
    restoreRequest?.abort();restoreRequest=undefined;
    restoring.value=false;
  }
  function discardRestoredView(){
    if(!restoredHistory.value)return;
    entry.value=undefined;
    restoredHistory.value=undefined;previewProof.value=undefined;openFailure.value="";
  }
  // 同一窗口横跨选择、项目或路由的请求一律撤销；不靠最终数字恰好相等判断。
  watch([()=>s.projectId,()=>roomProject(s)?.path,()=>s.route,archived],([id,path,route], [was,oldPath])=>{
    if(route!=="collaboration"||archived.value||(was!=null&&(id!==was||path!==oldPath))){
      cancelOpening();cancelRestore();discardRestoredView();
    }
  },{flush:"sync"});
  watch(()=>s.loading,loading=>{if(!loading&&restoring.value&&!retired)void read();},{flush:"post"});
  // 普通分页的本地代次不代表后端房间代次，不能用于回执授权。
  type EarlierRead={pageKey:symbol;cursor:number;controller:AbortController};
  let earlierPageKey=Symbol(),earlierRead:EarlierRead|undefined,explicitEarlierKey:symbol|undefined;
  // Export must not infer ownership from matching numeric round IDs in a merged view.
  type ExportLane=RoomExportOwner&{epoch:number;workspace:number|null;projectPath:string};
  type TimelineLane=RoomTimelineOwner&{epoch:number};
  const exportEpoch=ref(0),timelineEpoch=ref(0);
  let roomReceipts=new WeakSet<Round>();
  let oldToolReceipts=new WeakMap<Job,Round>();
  let timelineReceipts=new WeakMap<Job,VerifiedTimelineStep[]>();
  function exportProject(){
    const candidates=s.projects.filter(p=>p.id===active.value?.project);
    const project=candidates[0];
    if(candidates.length===1&&project.archived===false&&typeof project.path==="string"&&project.path.trim())return project.path;
  }
  function forgetExportHistory(){
    roomReceipts=new WeakSet<Round>();
    exportEpoch.value++;
  }
  function forgetTimelineHistory(){
    oldToolReceipts=new WeakMap();
    timelineReceipts=new WeakMap<Job,VerifiedTimelineStep[]>();
    timelineEpoch.value++;
  }
  watch([()=>active.value?.id,()=>active.value?.project,()=>active.value?.archived,()=>s.route,
    ()=>s.projectId,()=>creating.value,exportProject],forgetExportHistory,{flush:"sync"});
  watch([()=>active.value?.id,()=>active.value?.project,()=>active.value?.archived,()=>s.route,
    ()=>s.projectId,()=>creating.value,()=>archived.value,exportProject],forgetTimelineHistory,{flush:"sync"});
  function timelineLane(room:Room|undefined):TimelineLane|undefined{
    if(retired||s.route!=="collaboration"||creating.value||archived.value||!room||room!==active.value||
      room.archived!==false||room.project!==s.projectId||!exportProject()||
      !Number.isSafeInteger(room.id)||room.id<=0||!Number.isSafeInteger(room.project)||room.project<=0)return;
    return {room:room.id,project:room.project,workspaceProjectId:s.projectId,epoch:timelineEpoch.value};
  }
  function noteTimelineHistory(owner:TimelineLane|undefined,receipt:Page,rows:Round[]){
    const shown=timelineLane(active.value);
    if(!owner||!shown||owner.epoch!==shown.epoch||owner.room!==shown.room||
      owner.project!==shown.project||owner.workspaceProjectId!==shown.workspaceProjectId)return;
    if(!roomExportOwnerMatches(receipt,owner))return;
    for(const round of rows){
      if(!roomExportOwnerMatches(round,owner))continue;
      for(const job of round.jobs){
        const steps=verifiedJobTimeline(round,job,owner);
        if(steps)timelineReceipts.set(job,steps);
        else if(legacyJobTools(round,job,owner))oldToolReceipts.set(job,round);
      }
    }
  }
  function timelineOf(round:Round,job:Job):VerifiedTimelineStep[]|undefined{
    if(!timelineLane(active.value)||!isFinishedRoomCard(round,job))return;
    return timelineReceipts.get(job);
  }
  function hasLegacyTools(round:Round,job:Job){
    const owner=timelineLane(active.value);
    return !!owner && oldToolReceipts.get(job)===round && legacyJobTools(round,job,owner);
  }
  function legacyThinkingOf(round:Round,job:Job):string{
    return visibleLegacyThinking(round,job);
  }
  function exportLane(room:Room|undefined):ExportLane|undefined{
    const projectPath=exportProject();
    if(retired||s.route!=="collaboration"||creating.value||!room||room!==active.value||
      room.archived!==false||!projectPath||!Number.isSafeInteger(room.id)||room.id<=0||
      !Number.isSafeInteger(room.project)||room.project<=0)return;
    return {room:room.id,project:room.project,epoch:exportEpoch.value,workspace:s.projectId,projectPath};
  }
  function noteExportHistory(owner:ExportLane|undefined,receipt:Page,rows:Round[]){
    const shown=exportLane(active.value);
    if(!owner||!shown||owner.epoch!==shown.epoch||owner.workspace!==shown.workspace||
      owner.room!==shown.room||owner.project!==shown.project||owner.projectPath!==shown.projectPath)return;
    const ids=new Set<number>();
    if(!roomExportOwnerMatches(receipt,owner)||!receipt.rounds.length||!receipt.rounds.every(row=>{
      if(!roomExportOwnerMatches(row,owner)||!Number.isSafeInteger(row.id)||row.id<=0||ids.has(row.id))return false;
      ids.add(row.id);
      return true;
    })){
      // A conflicting receipt invalidates even an old in-memory export view of this lane.
      forgetExportHistory();
      return;
    }
    for(const row of rows)roomReceipts.add(row);
  }
  function captureExportHistory(){
    const owner=exportLane(active.value);
    const rows=page.value?.rounds;
    if(!owner||!rows||reading.value||older.value||busy.value||failure.value)return;
    const history:Round[]=[];
    let prior=0;
    for(const row of rows){
      if(!roomReceipts.has(row)||!Number.isSafeInteger(row.id)||row.id<=prior)return;
      prior=row.id;
      const kind=roomExportRoundKind(row);
      if(kind==="invalid")return;
      if(kind==="history")history.push(row);
    }
    if(history.length)return {owner:{room:owner.room,project:owner.project},rows:history};
  }
  // plan-ui02-1 摘录中的邮箱、装饰器和成员名均为原文，不应改变接收人。
  const parseTask=(text:string,room:Room)=>{
    const lines=text.split("\n");
    const direct=lines.map(line=>line.startsWith("> ")?"":line).join("\n");
    const parsed=recipients(direct,room.members);
    if(!parsed.targets.length)return {...parsed,prompt:text.trim()};
    return {...parsed,prompt:lines.map(line=>{
      if(line.startsWith("> ")||!line.includes("@"))return line;
      const part=recipients(line,room.members);
      return part.targets.length?part.prompt:line;
    }).join("\n").trim()};
  };
  const selectedTargets = (r:Room) => {
    const mentioned = parseTask(draft.value, r).targets;
    return mentioned.length ? mentioned : targets.value;
  };
  const hasTarget=(r:Room)=>selectedTargets(r).some(t=>r.members.some(x=>x.agent===t));
  function stopEarlier(){
    earlierPageKey=Symbol();
    const prior=earlierRead;
    earlierRead=undefined;
    prior?.controller.abort();earlierPolicy.reset();
    older.value=false;
  }
  // 页面清空/切换立即撤销在途读取；同房正常刷新页或队列不抢占锁。
  watch([()=>active.value?.id,()=>active.value?.project,()=>active.value?.archived,()=>s.projectId,
    ()=>roomProject(s)?.path,exportProject,()=>s.route,creating,archived,
    ()=>!!restoredHistory.value,()=>page.value!==undefined],stopEarlier,{flush:"sync"});
  function earlierScope(room:Room){
    const key=earlierPageKey;
    return {key,room:room.id,project:room.project,current:()=>!retired&&key===earlierPageKey&&s.route==="collaboration"&&
      !restoredHistory.value&&!creating.value&&active.value?.id===room.id&&active.value?.project===room.project};
  }
  async function earlier(room:Room,right=false){
    const before=page.value?.rounds[0]?.id;
    if(retired||s.route!=="collaboration"||restoredHistory.value||creating.value||
      active.value!==room||before==null||busy.value||earlierRead)return false;
    const request=earlierPolicy.plan(earlierPageKey,before,right);
    if(!request)return false;
    const owner=earlierRead={pageKey:earlierPageKey,cursor:before,controller:new AbortController()};
    const exportOwner=exportLane(room);
    const timelineOwner=timelineLane(room);
    const current=()=>!retired&&!owner.controller.signal.aborted&&earlierRead===owner&&
      earlierPageKey===owner.pageKey&&s.route==="collaboration"&&page.value?.rounds[0]?.id===owner.cursor&&
      active.value?.id===room.id&&active.value?.project===room.project;
    older.value=true;
    try{
      const wire=await http.get<unknown>(request.path,owner.controller.signal,{verifyCurrent:current});
      const latest=page.value;
      if(!latest||!current())return false;
      const result=earlierPolicy.accept(request,wire);
      if(!result)throw Error();
      noteExportHistory(exportOwner,result.page,result.rows);
      noteTimelineHistory(timelineOwner,result.page,result.rows);
      page.value={...latest,rounds:mergeRounds(result.rows,latest.rounds)};
      earlierPolicy.complete(request,result);return true;
    }catch{if(!current())return false;
      if(request.mode.kind==="strict")earlierPolicy.refuse(request);else failure.value="未能读取更早的对话。";
      return true;}
    finally{if(earlierRead===owner){earlierRead=undefined;older.value=false;}}
  }
  // plan-ui07-1 只接受当前房间快照，HTTP 用于补历史和断线恢复，不覆盖途中收到的新队列。
  let queueEpoch=0,refreshTimer=0;
  function refreshBound(){if(!refreshTimer)refreshTimer=window.setTimeout(()=>{refreshTimer=0;if(!retired)void read();},160);}
  function refreshAfterEvent(){window.clearTimeout(refreshTimer);refreshTimer=0;refreshBound();}
  const stopFeed=watch([()=>active.value?.id,()=>active.value?.project,()=>s.route,creating,restoredHistory],
    ([id,owner,route,setup,preview],_,cleanup)=>{
      if(!id || !owner || route!=="collaboration" || setup || preview || retired)return;
      const valid=()=>!retired&&entry.value===id&&active.value?.project===owner&&s.route==="collaboration";
      const off=roomFeed(id,owner,{
        snapshots(rows){
          if(!valid())return;
          const live=active.value;
          if(isV2(live)&&rows.some(r=>!("generation" in r)||r.generation!==live.generation)){refreshBound();return;}
          if(earlierPolicy.boundPage()){refreshBound();return;} // 绑定页只合并复核为同代的新正文
          if(!page.value){refreshAfterEvent();return;}
          page.value={...page.value,rounds:mergeRounds(page.value.rounds,rows)};
          if(rows.some(r=>!r.running))refreshAfterEvent();
        },
        queue(items){if(valid()&&page.value&&earlierPolicy.readQueueAllowed()){queueEpoch++;page.value={...page.value,queue:items};}},
        room(room){if(valid())rooms.value=rooms.value.map(r=>r.id===id?room:r);},
        error(message){if(valid())s.notify(message);},
        refresh:refreshAfterEvent,
      });
      cleanup(()=>{off();window.clearTimeout(refreshTimer);refreshTimer=0;});
    },{flush:"sync"});
  async function read(){
    if(openRequest||earlierPolicy.readingHead())return;
    const token=++epoch;
    window.clearTimeout(timer);reading.value=true;failure.value="";
    const scopeAtRequest=roomProject(s);
    let attemptedRestore=false;
    try{
      const list=await http.get<Room[]>(base);
      if(retired||token!==epoch)return;
      if(!Array.isArray(list))throw Error();
      const previous=active.value;
      rooms.value=list;listReady.value=true;
      if(restoredHistory.value){
        if(entry.value==null||!scopeAtRequest||!visibleRestoredRoom(list,entry.value,scopeAtRequest.id)){
          discardRestoredView();
          failure.value="上次的协作已不可用，请重新选择。";
        }
        return; // 只读位置不启动实时订阅、不查询排队或批准信息。
      }
      const restored=afterSettings(list);if(restored&&isV2(restored)){cancelRestore();explicitRoom=restored.id;}
      if(saved!=null&&entry.value==null&&!creating.value&&!archived.value){
        if(!scopeAtRequest&&s.loading)return;
        attemptedRestore=true;
        const id=saved;
        if(!scopeAtRequest||scopeAtRequest.id!==s.projectId||roomProject(s)?.path!==scopeAtRequest.path||
          !visibleRestoredRoom(list,id,scopeAtRequest.id))throw Error();
        restoreRequest?.abort();
        const ctl=restoreRequest=new AbortController();
        const current=()=>!retired&&token===epoch&&!ctl.signal.aborted&&s.route==="collaboration"&&
          saved===id&&entry.value==null&&!creating.value&&!archived.value&&s.projectId===scopeAtRequest.id&&
          roomProject(s)?.path===scopeAtRequest.path&&!!visibleRestoredRoom(rooms.value,id,scopeAtRequest.id);
        const wire=await http.get<unknown>(base+"/"+id+"?restore_project_id="+scopeAtRequest.id+"&generation_receipt=1",
          ctl.signal,{verifyCurrent:current});
        if(!current())return;
        const history=restoreTranscript(wire,id,scopeAtRequest.id);
        if(!history)throw Error();
        targets.value=[];clearStaged();
        // 先安装只读标记，再公布房间；同步订阅的观察者也看不到可写瞬态。
        restoredHistory.value=history;previewProof.value=roomObservation(wire,id,scopeAtRequest.id);
        entry.value=id;
        mode.value=active.value?.default_mode||"parallel";
        cancelRestore();
        return;
      }
      if(restored&&!creating.value&&entry.value==null){
        entry.value=restored.id;
        mode.value=restored.default_mode||"parallel";
        // 重新进入只还原文本和位置，外部账号重新授权后也需用户重新选择接收人。
        targets.value=[];
      }
      const id=entry.value;
      if(id==null)return;
      if(!active.value||(previous&&previous.project!==active.value.project)){
        entry.value=undefined;page.value=undefined;targets.value=[];return;
      }
      const exportOwner=exportLane(active.value);
      const timelineOwner=timelineLane(active.value);
      const selected=active.value,owner=earlierScope(selected),first=!page.value,beforeQueue=queueEpoch;
      const explicit=first&&explicitEarlierKey===owner.key&&id===explicitRoom&&selected.archived===false&&roomProject(s)?.id===selected.project;
      const result=await earlierPolicy.newest(owner,first,explicit,()=>token===epoch&&(!first||!page.value));
      if(!result||retired||token!==epoch||!owner.current()||(first&&page.value))return;
      const {data}=result;if(!Array.isArray(data?.rounds))throw Error();
      if(id===explicitRoom&&roomProject(s)?.id===selected.project&&selected.archived===false)saveRoom(id);
      noteExportHistory(exportOwner,data,data.rounds);noteTimelineHistory(timelineOwner,data,data.rounds);
      page.value=page.value?{...data,queue:beforeQueue===queueEpoch?
        (result.mode==="strict"?data.queue??page.value.queue:data.queue):page.value.queue,rounds:mergeRounds(page.value.rounds,data.rounds)}:data;
      if(first){earlierPolicy.install(earlierScope(selected),result);if(result.proof&&(selected.queued??0)>0)refreshBound();}
      if(active.value.running||data.rounds.some(r=>r.running))timer=window.setTimeout(read,1800);
    }catch{
      if(token===epoch&&!retired){
        if(attemptedRestore&&!restoring.value)return;
        if(attemptedRestore||restoring.value){cancelRestore();failure.value="未能核对上次的协作，请重新选择。";}
        else failure.value="协作内容读取失败，请重试。";
      }
    }
    finally{if(token===epoch)reading.value=false;}
  }
  async function openRestoredRoom(event:MouseEvent){
    if(!event.isTrusted||opening.value||!restoredHistory.value||retired)return;
    const project=roomProject(s),proof=previewProof.value,room=active.value;
    if(!proof||!project||!room||proof.project!==project.id||proof.room!==room.id||room.project!==project.id){
      openFailure.value="无法核对房间代次，仍可查看已完成对话。";return;
    }
    const token=++epoch,ctl=openRequest=new AbortController();
    const current=()=>!retired&&!ctl.signal.aborted&&openRequest===ctl&&epoch===token&&
      s.route==="collaboration"&&s.projectId===project.id&&roomProject(s)?.path===project.path&&
      entry.value===room.id&&previewProof.value===proof&&!creating.value&&!archived.value;
    opening.value=true;openFailure.value="";reading.value=false;
    const failed=()=>{
      if(!current())return;
      cancelOpening();
      openFailure.value="实时观察未能核对或已断开，已保留只读历史。";
    };
    let refreshing=false,refreshAgain=false;
    const refresh=async()=>{
      if(!current()||!observing.value)return;
      if(refreshing){refreshAgain=true;return;}
      refreshing=true;
      try{
        const wire=await http.get<unknown>(base+"/"+room.id+"?"+observationQuery(proof),ctl.signal,{verifyCurrent:current});
        if(!current())return;
        const observation=roomObservation(wire,room.id,project.id);
        const history=restoreTranscript(wire,room.id,project.id);
        if(observation?.generation!==proof.generation||!history)failed();
        else restoredHistory.value=history;
      }catch{failed();}
      finally{
        refreshing=false;
        if(refreshAgain){refreshAgain=false;void refresh();}
      }
    };
    try{
      const wire=await http.get<unknown>(base+"/"+room.id+"?"+observationQuery(proof,true),ctl.signal,{verifyCurrent:current});
      if(!current())return;
      const observed=roomObservation(wire,room.id,project.id);
      const history=restoreTranscript(wire,room.id,project.id);
      if(!observed||observed.generation!==proof.generation||observed.epoch!==proof.epoch||!history){failed();return;}
      // 仍是只读：HTTP 完成不能展示编辑器。握手校验同一生命周期后才允许更新文字。
      removeQuote();targets.value=[];clearStaged();assign.value=false;
      stopObservation=watchRoomObservation(observed,{
        ready(){if(current()){
          restoredHistory.value=history;opening.value=false;observing.value=true;
          void refresh();
        }},
        changed(){
          if(!current()||!observing.value)return;
          window.clearTimeout(observeRefresh);
          observeRefresh=window.setTimeout(()=>void refresh(),180);
        },
        failed,
      });
    }catch{failed();}
  }

  async function retryRestore(){
    const id=entry.value,project=roomProject(s);
    if(opening.value||!restoredHistory.value||id==null||!project||retired||
      !visibleRestoredRoom(rooms.value,id,project.id))return;
    cancelOpening();
    const old=previewProof.value,token=++epoch,ctl=openRequest=new AbortController();
    const current=()=>!retired&&token===epoch&&openRequest===ctl&&!ctl.signal.aborted&&
      s.route==="collaboration"&&roomProject(s)?.id===project.id&&roomProject(s)?.path===project.path&&
      entry.value===id&&!archived.value&&!creating.value;
    opening.value=true;openFailure.value="";
    try{
      const wire=await http.get<unknown>(base+"/"+id+"?restore_project_id="+project.id+"&generation_receipt=1",
        ctl.signal,{verifyCurrent:current});
      if(!current())return;
      const history=restoreTranscript(wire,id,project.id),proof=roomObservation(wire,id,project.id);
      if(!history)throw Error();
      // 同实体保留已挂载的阅读区域和键盘焦点，换代绝不把旧文字拼接进新实体。
      restoredHistory.value=history;previewProof.value=proof;
      if(old&&proof?.generation!==old.generation)openFailure.value="协作已换代，请先核对当前只读内容。";
    }catch{
      if(current())openFailure.value="未能重新核对当前协作，仍保留只读。";
    }finally{
      if(openRequest===ctl){openRequest=undefined;opening.value=false;}
    }
  }

  function enterTeam(event:MouseEvent){
    const room=active.value;
    if(!event.isTrusted||!isV2(room)||!restoredHistory.value||room.project!==roomProject(s)?.id||room.archived)return;
    cancelOpening();discardRestoredView();select(room.id);
  }
  function select(id?:number){
    // 点击左栏当前的预览房间不等于打开实时连接。
    if(id!=null&&id===entry.value&&restoredHistory.value)return;
    // 数值房号没变也会重建普通页，不能继承上一页的读取锁。
    stopEarlier();
    cancelOpening();cancelRestore();discardRestoredView();
    explicitRoom=id;
    forgetExportHistory();
    forgetTimelineHistory();
    clearStaged();
    entry.value=id;creating.value=assign.value=false;page.value=undefined;explicitEarlierKey=id==null?undefined:earlierPageKey;
    targets.value=active.value?.members.map(m=>m.agent)??[];
    mode.value=active.value?.default_mode||"parallel";void read();
  }
  function dispose(){
    if(retired)return;
    if(!restoredHistory.value)remember();
    localWorkbench.clear();cancelOpening();cancelRestore();retired=true;
    window.removeEventListener("blur",cancelWindowOpening);
    document.removeEventListener("visibilitychange",hiddenDuringOpen);
    stopFeed();window.clearTimeout(refreshTimer);epoch++;forgetExportHistory();forgetTimelineHistory();stopEarlier();window.clearTimeout(timer);
  }
  if(managed){
    void read();
  }else{
    onMounted(read);
    onBeforeUnmount(dispose);
  }
  watch(revision,()=>{if(!retired)void read();});
  watch(()=>s.projectId,()=>{if(!creating.value)project.value=s.projectId;});
  async function scan(force=false){
    if(scanning.value)return;
    scanning.value=true;
    const next:BoundSource[]=await scanAgents(force,!!s.profile?.isolated,s.profile?.codexAccounts);
    if(!retired){
      sources.value=next;scanning.value=false;
      if(force)choices.value=choices.value.filter(c=>next.some(v=>v.agent===c.agent&&v.account_id===c.account_id&&v.models.some(m=>m.id===c.model)));
    }
  }
  async function run(action:()=>Promise<void>){
    if(busy.value||restoredHistory.value)return;
    busy.value=true;failure.value="";
    try{await action();if(!retired)await read();}
    catch{failure.value="操作结果待核对，请刷新确认后再继续。";}
    finally{busy.value=false;if(retired)revision.value++;}
  }
  function blocked(members:Choice[],sending=true,selected?:Agent[]){
    if(!s.profile?.isolated)return "";
    if(members.some(m=>m.agent!=="chatcoder"&&m.agent!=="antigravity"&&!(m.agent==="codex"&&s.profile?.codexAccounts&&codexAccount(members))))
      return "本机未连接该外部成员。可查看历史，或新建本地协作。";
    if(!sending||!members.length)return "";
    const picked=selected?members.filter(m=>selected.includes(m.agent)):members;
    if(!picked.length)return "请选择接收任务的成员。";
    const native=picked.find(m=>m.agent==="chatcoder");
    return native?unavailable(s,Number(native.model),"room"):"";
  }
  /** 成员详情的单聊动作只创建同项目、同成员的新房间。浏览详情不发送也不建会话。 */
  async function createSolo(room:Room,member:Room["members"][number]){
    if(room!==active.value||!room.members.includes(member)||busy.value||room.archived||blocked([member],false))return false;
    let done=false;
    await run(async()=>{
      const created=await http.post<Room>(base,{project:room.project,members:[{agent:member.agent,model:member.model,effort:member.effort}]});
      if(!created?.id||created.id===room.id||created.project!==room.project||created.members?.length!==1||
        created.members[0].agent!==member.agent||created.members[0].model!==member.model)throw Error();
      if(!retired&&entry.value===room.id&&s.route==="collaboration"){select(created.id);done=true;}
    });return done;
  }
  function create(){
    const chosen=project.value;
    if(blocked(choices.value,false)||chosen==null||!s.projects.some(p=>p.id===chosen)||!choices.value.length)return;
    void run(async()=>{
      const created=await http.post<Room>(base,{project:chosen,title:title.value.trim(),members:choices.value,default_mode:mode.value});
      if(!created?.id||created.project!==chosen||!Array.isArray(created.members))throw Error();
      targets.value=created.members.map(m=>m.agent);archived.value=false;
      if(!retired){entry.value=created.id;page.value=undefined;creating.value=false;choices.value=[];title.value="";}
    });
  }
  // plan-ui02-1 本轮只读授权不随草稿、队列或房间切换保留。
  const readTarget=computed(()=>{
    const room=active.value;
    if(!room || !s.profile?.isolated || !page.value || room.running || current.value || reason.value ||
       room.members.length!==1 || room.members[0].agent!=="chatcoder" || !timelineLane(room))return;
    const model=s.models.find(m=>m.id===Number(room.members[0].model));
    if(!model?.desktop_project_read)return;
    return {project:room.project,model:model.id,revision:model.provider_revision};
  });
  type ReplyRef={room:number;project:number;round:number;source:Agent;jobKey:string;target:Agent};
  // 暂存引用的身份而非历史正文；切房间不会把前一房间的回复送给当前成员。
  const replyRefs=new Map<string,ReplyRef>(),replyVersion=ref(0);
  const ownerKey=(r:Room)=>r.project+":"+r.id;
  const quotedReply=computed(()=>{void replyVersion.value;const r=active.value;
    if(!r)return;const ref=replyRefs.get(ownerKey(r));if(!ref)return;
    const job=page.value?.rounds.find(x=>x.id===ref.round)?.jobs.find(j=>j.agent===ref.source&&(j.job_id||j.agent)===ref.jobKey);
    return {ref,text:job?.state==="done"&&r.members.some(m=>m.agent===ref.target)?job.text:undefined};
  });
  function removeQuote(){const r=active.value;if(r){replyRefs.delete(ownerKey(r));replyVersion.value++;}}
  function prepareReply(r:Room,round:Round,job:Job,target:Agent,forward=false){
    if(active.value!==r||r.archived||s.route!=="collaboration"||!page.value?.rounds.includes(round)||!round.jobs.includes(job)||
      !r.members.some(m=>m.agent===target)||job.state!=="done"||(forward&&(!job.text||target===job.agent)))return false;
    const parsed=parseTask(draft.value,r);
    if(parsed.unknown.length){s.notify("请先核对草稿中的接收成员。");return false;}
    draft.value=(r.members.length>1?"@"+names[target]+" ":"")+parsed.prompt;
    targets.value=[target];
    if(forward)replyRefs.set(ownerKey(r),{room:r.id,project:r.project,round:round.id,source:job.agent,jobKey:job.job_id||job.agent,target});
    else replyRefs.delete(ownerKey(r));
    replyVersion.value++;return true;
  }
  function replayMember(r:Room,round:Round,job:Job,submit:boolean){
    const lane=timelineLane(r);
    if(!lane||busy.value||reading.value||!roomReceipts.has(round)||!roomExportOwnerMatches(round,lane)||
      !page.value?.rounds.includes(round)||!round.jobs.includes(job)||typeof round.prompt!=="string"||!round.prompt.trim()||
      !["failed","stopped"].includes(job.state)||r.members.filter(m=>m.agent===job.agent).length!==1||
      !roomExportOwnerMatches(job,lane))return false;
    const resource=memberReplayResources(round.resources,job.agent);
    if(!resource){s.notify("该轮资源信息不完整，未重试或改写草稿。");return false;}
    if(!submit){
      if(hasStagedResources.value){s.notify("请先处理输入框中已有的附件或引用。");return false;}
      targets.value=[job.agent];removeQuote();draft.value="@"+names[job.agent]+" "+round.prompt;
      stagedAttachments.value=resource.files;stagedPaths.value=resource.paths;
      stagedSessions.value=resource.sessions;stagedExtensions.value=resource.extensions;return true;
    }
    if(r.running||current.value||round.running||page.value.rounds.some(x=>x.running))return false;
    const selected=[job.agent],reason=blocked(r.members,true,selected);if(reason){s.notify(reason);return false;}
    const matched=r.members.find(m=>m.agent===job.agent);
    if(job.model&&matched?.model&&String(job.model)!==String(matched.model)){s.notify("成员模型已更改，请重新填写并核对后发送。");return false;}
    const account=s.profile?.codexAccounts&&job.agent==="codex"?codexAccount(r.members):undefined;
    const model=job.agent==="chatcoder"?s.models.find(m=>m.id===Number(matched?.model)):undefined;
    const revision=model&&["workbuddy","antigravity","kiro","trae","ta3"].includes(model.api_format??"")?model.provider_revision:undefined;
    // 显式重试等价于该成员的一次 relay 发送，并非重试整个房间；不消费当前正在编辑的稿或资源。
    void run(async()=>{
      const result=await http.post<{id?:number;room_id?:number;project_id?:number}>(base+"/"+r.id+"/send",
        {prompt:round.prompt,targets:selected,mode:"relay",...resource.body,...(account?{account_id:account}:{}),...(revision?{provider_revision:revision}:{})});
      if(!Number.isSafeInteger(result?.id)||Number(result.id)<=0||!roomExportOwnerMatches(result,lane))throw Error();
    });return true;
  }
  function send(room:Room){
    const original=draft.value,raw=original.trim();
    if(room.archived || (!raw&&!hasStagedResources.value)||busy.value||!page.value||!hasTarget(room)||room!==active.value)return;
    const parsed=parseTask(raw,room);
    if(parsed.unknown.length){s.notify("本次协作没有成员 @"+parsed.unknown.join("、@"));return;}
    const selected=parsed.targets.length?parsed.targets:room.members.filter(m=>targets.value.includes(m.agent)).map(m=>m.agent);
    const warning=blocked(room.members,true,selected);
    if(warning){s.notify(warning);return;}
    const account=s.profile?.codexAccounts&&selected.includes("codex")?codexAccount(room.members):undefined;
    const quote=quotedReply.value;
    if(quote&&(!quote.text||selected.length!==1||selected[0]!==quote.ref.target)){s.notify("请核对转交的成员与原回复，或移除转交引用。");return;}
    if(!parsed.prompt&&!hasStagedResources.value&&!quote){s.notify("请在成员名后输入任务。");return;}
    const queue=room.running||page.value?.rounds.some(r=>r.running);
    const grant=queue||hasStagedResources.value?undefined:readTarget.value;
    const local=room.members.find(m=>m.agent==="chatcoder"&&selected.includes(m.agent));
    const model=local?s.models.find(m=>m.id===Number(local.model)):undefined;
    const external=model&&["workbuddy","antigravity","kiro","trae","ta3"].includes(model.api_format??"");
    const revision=external?model?.provider_revision:undefined;
    const attachments=stagedAttachments.value.map(f=>({file_id:f.file_id,filename:f.filename}));
    const project_paths=[...stagedPaths.value];
    const session_refs=stagedSessions.value.map(r=>({kind:r.kind,id:r.id}));
    const extensions=stagedExtensions.value
      .map(ext=>({kind:ext.kind,name:ext.name,agents:ext.agents.filter(a=>selected.includes(a))}))
      .filter(ext=>ext.agents.length>0);
    const resourcePayload={
      ...(attachments.length?{attachments}:{}),
      ...(project_paths.length?{project_paths}:{}),
      ...(session_refs.length?{session_refs}:{}),
      ...(extensions.length?{extensions}:{}),
    };
    void run(async()=>{
      const result=await http.post<{id?:number;queued?:boolean;round?:Round}>(base+"/"+room.id+(queue?"/queue":"/send"),
        {prompt:quote?(parsed.prompt||"请核对并继续处理。")+"\n\n转交自 "+names[quote.ref.source]+" 的回复\n"+quote.text:parsed.prompt||"请查阅所附资源并给出分析和建议。",targets:selected,mode:mode.value,...resourcePayload,...(revision?{provider_revision:revision}:{}),...(grant?{project_read:grant}:{}),...(account?{account_id:account}:{})});
      if(queue?!(result?.queued||result?.round?.id):!result?.id)throw Error();
      acknowledge(room,original);
      if(quote&&replyRefs.get(ownerKey(room))===quote.ref){replyRefs.delete(ownerKey(room));replyVersion.value++;}
      clearStaged();
    });
  }
  // plan-ui06-1 切换时立即使用本地模式，同一会话串行保存，避免慢回执覆盖新选择。
  let modeWrites=Promise.resolve();
  function changeMode(room:Room,next:CollabMode){
    if(room!==active.value||room.archived||!options.value.some(o=>o.value===next&&!o.disabled))return;
    mode.value=next;
    if(room.running||current.value)return;
    modeWrites=modeWrites.then(async()=>{
      if(retired)return;
      const result=await http.patch<Room>(base+"/"+room.id,{default_mode:next});
      if(result?.id!==room.id||result.project!==room.project||result.default_mode!==next)throw Error();
      if(!retired)rooms.value=rooms.value.map(r=>r.id===room.id&&r.project===room.project?{...r,default_mode:next}:r);
    }).catch(()=>{if(!retired&&active.value?.id===room.id&&mode.value===next)s.notify("默认模式未保存，本次仍按所选模式发送。");});
  }
  function choose(agent:Agent,model:Source["models"][number]){
    const id=sources.value.find(v=>v.agent===agent)?.account_id;
    choices.value=choices.value.filter(c=>c.agent!==agent).concat({agent,model:model.id,effort:model.default||model.efforts?.[0]||"",...(id?{account_id:id}:{})});
  }
  // plan-20261217-frontcore：新建按钮与表单互斥；键盘进入和取消后都把焦点还给可操作控件。
  const roomRoot=managed?ref<HTMLElement|null>(null):useTemplateRef<HTMLElement>("roomRoot");
  let sidebarEl:HTMLElement|null=null;
  let centerEl:HTMLElement|null=null;
  function setSidebarEl(el:HTMLElement|null){sidebarEl=el;}
  function setCenterEl(el:HTMLElement|null){centerEl=el;}
  function editRoom(open:boolean,targetProject?:number){
    if(open){localWorkbench.clear();cancelOpening();cancelRestore();discardRestoredView();}
    if(open&&targetProject!=null&&s.projects.some(p=>!p.archived&&p.id===targetProject)){
      project.value=targetProject;
    }
    if(open)archived.value=false;
    creating.value=open;
    if(open)void scan();
    void nextTick(()=>{
      if(retired||creating.value!==open||(document.activeElement!==document.body&&!sidebarEl?.contains(document.activeElement)))return;
      const scopeCenter=centerEl??roomRoot.value;
      const scopeSide=sidebarEl??roomRoot.value;
      const valid=(el:HTMLElement|null)=>!!el?.isConnected&&!el.closest("[inert],[hidden]");
      const input=valid(scopeCenter)?scopeCenter!.querySelector<HTMLElement>('input[aria-label="协作名称"]'):null;
      const picker=valid(scopeCenter)?scopeCenter!.querySelector<HTMLElement>('.desk-form [role="combobox"],.co-setup [role="combobox"],.co2-setup .desk-project-picker'):null;
      const button=valid(scopeSide)?scopeSide!.querySelector<HTMLElement>('[data-room-action="new"]'):null;
      const control=open?(project.value==null?picker??input:input):button;
      control?.focus();
      if(document.activeElement===document.body&&open)input?.focus();
    });
  }
  async function patch(room:Room,values:{title?:string;pinned?:boolean;archived?:boolean}){
    if(values.archived&&room.running){s.notify("请先停止当前协作。");return;}
    if(values.archived&&!(await confirmDialog({message:"归档「"+titleOf(room)+"」？可在已归档中恢复。",danger:true})))return;
    // plan-co25-1 侧栏需等列表回读后核对名称，避免弹窗停在一次已成功的保存上。
    await run(async()=>{
      const data=await http.patch<Room>(base+"/"+room.id,values);
      if(!data||data.id!==room.id||Object.entries(values).some(([key,value])=>data[key as keyof Room]!==value))throw Error();
      rename.value=undefined;
    });
  }

  const projects=computed(()=>s.projects.filter(p=>!p.archived).map(p=>({value:p.id,label:projectName(p)})));
  const options=computed(()=>[
    {label:"并行",value:"parallel"},{label:"接力",value:"relay"},
    {label:"编排",value:"orchestrated",disabled:false},
  ]);
  const members=computed(()=>sources.value.map(src=>{
    const item=choices.value.find(c=>c.agent===src.agent);
    const model=src.models.find(m=>m.id===item?.model);
    return {src,item,model};
  }));
  function pick(src:Source,id?:string){
    const model=src.models.find(m=>m.id===id);
    if(model)choose(src.agent,model);
    else choices.value=choices.value.filter(c=>c.agent!==src.agent);
  }
  const current=computed(()=>page.value?.rounds.find(r=>r.running));
  const reason=computed(()=>active.value?.archived?"已归档协作仅供查看，请先恢复。":active.value?blocked(active.value.members,true,selectedTargets(active.value)):"");
  const issue=computed(()=>blocked(choices.value,false));
  function finishAssignment(saved?:boolean){
    assign.value=false;
    if(saved){s.notify("已保存角色分工");void read();}
  }
  function stop(){
    const round=current.value,room=active.value;
    if(!room||!round||round.stopping)return;
    void run(async()=>{await http.postCancel(base+"/"+room.id+"/stop?round_id="+round.id);});
  }
  async function editQueued(item:QueuedRound){
    const room=active.value;
    if(!room||room.archived||item.flushing||busy.value||!page.value?.queue?.includes(item))return false;
    if(item.resources){s.notify("该消息带有资源，请保留原队列项，避免丢失附件。");return false;}
    if(draft.value.trim()){s.notify("请先处理输入框中的草稿，再编辑排队消息。");return false;}
    let restored=false;
    await run(async()=>{
      const result=await http.del<{removed:boolean}>(base+"/"+room.id+"/queue/"+encodeURIComponent(item.id));
      if(result?.removed!==true)throw Error();
      // plan-ui06-1 删除回执到达前可能已切换房间，文字始终退回原房间的草稿。
      restoreQueued(room,item.prompt);
      if(retired||active.value?.id!==room.id||active.value.project!==room.project)return;
      targets.value=item.targets.filter(a=>room.members.some(m=>m.agent===a));
      if(options.value.some(o=>o.value===item.mode&&!o.disabled))mode.value=item.mode;
      restored=true;
    });
    return restored;
  }
  function flush(id:string,remove=false){
    const room=active.value;
    if(!room||!page.value?.queue?.some(q=>q.id===id&&!q.flushing)||room.archived)return;
    const url=base+"/"+room.id+"/queue/"+encodeURIComponent(id);
    void run(async()=>{
      if(remove){
        const v=await http.del<{removed:boolean}>(url);
        if(!v?.removed)throw Error();
      }else{
        const v=await http.post<{started:boolean;flushing?:boolean}>(url+"/flush",{});
        if(!v?.started&&!v?.flushing)throw Error();
      }
    });
  }
  function prompt(room:Room,round:Round,pending:Pending){
    const token=room.id+":"+round.id+":"+pending.id;
    return {token,respond:(id:string,approved:boolean,answers:Record<string,string|string[]>)=>{
      if(room.id!==entry.value||id!==pending.id||answered.value.has(token)||
         !page.value?.rounds.some(r=>r.id===round.id&&waits(r).includes(pending)))return;
      void run(async()=>{
        await http.post(base+"/"+room.id+"/answer",{id,approved,answers});
        answered.value.add(token);
      });
    }};
  }
  function sourceFor(member:BoundChoice) {
    return sources.value.find(src=>src.agent===member.agent && src.account_id===member.account_id);
  }
  // plan-ui05-1 校验成员变更回执，防止切换房间后把接收人写回别的会话。
  async function editMembers(room:Room, body:{add?:BoundChoice[];remove?:Agent[];order?:Agent[];reset_contexts?:(Agent|"*")[]}){
    if(room!==active.value||room.archived||room.running||current.value||busy.value||!page.value)return;
    const before=room.members.map(m=>m.agent);
    const expected=body.order??[...before.filter(a=>!body.remove?.includes(a)),...(body.add??[]).map(m=>m.agent)];
    await run(async()=>{
      const updated=await http.patch<Room>(base+"/"+room.id,body);
      if(updated?.id!==room.id||updated.project!==room.project||updated.members?.length!==expected.length||
        expected.some((a,i)=>updated.members[i]?.agent!==a)||
        body.reset_contexts?.some(a=>a==="*"?Object.keys(updated.contexts??{}).length:updated.contexts?.[a])||
        body.add?.some(m=>!updated.members.some((v:BoundChoice)=>v.agent===m.agent&&v.model===m.model&&v.account_id===m.account_id)))throw Error();
      if(retired||active.value?.id!==room.id||active.value.project!==room.project)return;
      const all=before.every(a=>targets.value.includes(a));
      targets.value=expected.filter(a=>targets.value.includes(a)||(!s.profile?.isolated&&all));
    });
  }
  function changeModel(room:Room,member:BoundChoice,id:string,effort?:string){
    const model=sourceFor(member)?.models.find(m=>m.id===id);
    if(!model||room!==active.value||room.archived||room.running||current.value||busy.value||
      !room.members.some(m=>m===member)||!page.value)return;
    const depth=effort??model.default??model.efforts?.[0]??"";
    if(effort && !model.efforts?.includes(effort))return;
    const next={agent:member.agent,account_id:member.account_id,model:id,effort:depth,roles:member.roles};
    void run(async()=>{
      const data=await http.patch<Room>(base+"/"+room.id,{update:[next]});
      if(data?.id!==room.id||data.project!==room.project||!data.members?.some((m:BoundChoice)=>
        m.agent===next.agent&&m.model===id&&m.account_id===next.account_id&&(!depth||m.effort===depth)))throw Error();
    });
  }
  function key(e:KeyboardEvent){
    if(e.isComposing||e.keyCode===229||e.shiftKey||e.altKey||e.ctrlKey||e.metaKey||e.defaultPrevented||e.key!=="Enter"||!page.value||!active.value)return;
    e.preventDefault();if(!e.repeat)send(active.value);
  }
  return {s,rooms,entry,directory,sources,acknowledge,enterTeam,restoring,restoredHistory,opening,observing,openFailure,openRestoredRoom,retryRestore,localWorkbench,select,editRoom,editMembers,changeMode,create,createSolo,send,read,patch,earlier,busy,reading,failure,active,visible,archived,rename,label,
    listReady,creating,choices,mode,project,title,scanning,draft,assign,canReadMore,canReadStrictEarlier,earlierFailure,earlierViewKey:()=>earlierPageKey,older,targets,answered,blocked,hasTarget,
    stagedAttachments,stagedPaths,stagedSessions,stagedExtensions,hasStagedResources,clearStaged,
    page,projects,options,members,pick,current,reason,issue,finishAssignment,stop,flush,editQueued,prompt,key,scan,captureExportHistory,
    timelineOf,hasLegacyTools,legacyThinkingOf,replayMember,prepareReply,quotedReply,removeQuote,sourceFor,changeModel,parseTask,selectedTargets,setSidebarEl,setCenterEl,dispose};
}
export function useRooms(s:NativeScope){
  return buildRooms(s,false);
}
export type RoomsVM=ReturnType<typeof buildRooms>;
export function createRoomsHost(s:NativeScope,back?:SetupDraft){
  const scope=effectScope();
  const vm=scope.run(()=>buildRooms(s,true,back))!;
  return {
    vm,
    dispose(){
      vm.dispose();
      scope.stop();
    },
  };
}
export {scanAgents} from "./roomAgentSources";
