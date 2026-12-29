/** 每个选择各自持有代次，过期 GET、上传、发送和 WS 不能覆盖新会话。 */
import { computed,onBeforeUnmount,shallowReactive,shallowRef,watch,ref,type ShallowRef } from "vue";
import { useNativeQueue } from "../native-stream/queue";
import { WsClient } from "../../../client/src/api/ws";
import { api,type MessageOut,type SessionOut,type TaskSuggestionOut } from "../../../client/src/api/client";
import { get } from "../../../client/src/api/client.transport";
import { useTurnContext } from "../native-stream/turnContext";
import { useHistoryWindow } from "./historyWindow";
import { getCapabilitiesPort } from "../ports/hostPort";
import { attachmentCapability } from "./profile";
import { connectReferences } from "./references";
import { useTextFiles } from "./textFiles";
import { useTurnOptions } from "./turnOptions";
import { useLocalFirst } from "./localFirst";
import { canStageLongPaste,isStagedLongPasteFile } from "../features/session/composerLongPasteStage";
import { failedReply } from "../core/failedReply";
import { restoreActiveErrorState, saveActiveError, syncActiveErrorState } from "../core/dismissedErrors";
import { captureStopped } from "../core/stoppedReply";
import { loadedReferenceOwner,loadedReferenceProof,noLoadedReferenceView,registerLoadedReferenceReader,sameLoadedReferenceOwner } from "../core/loadedExtensionReferences";
import {
  buildReconciledRuntimePatch, isRunningTurn, mergeResetMessages, mergeResetTurns, resetGapStep, resetLatestTail, sameResetScope,
  type ResetScopeStamp,
} from "../core/wsReset";
import { createConversationActions, createSavedToolEdit, type ConversationDraft, type ConversationUndo } from "./conversationActions";
import { bindScopeDraftHooks, createLiveBucketCache } from "./conversationDraftHooks";
import { createConversationSender } from "./conversationSend";
import { createStreamReducer,mergeHistoryTurns } from "../native-stream/stream";
import type { CompactRestoreReceipt,NativeStreamState,NativeTranscriptModel } from "../native-stream/types";
import { exactBookmarkTurn,forgetReading,initialReadingMembership,readingBookmarkTurn,sameVerifiedTurn,
  type ReadingBookmark,type ReadingPositionPort,type ReadingResume } from "../native-stream/readingPosition";
import {turnChangesReader} from "../native-stream/turnChanges";
import { positiveId,savedToolProof } from "../native-stream/savedToolEdit";
import type { NativeScope,NativeSessionReader } from "./scope";

type Draft=ConversationDraft; type Undo=ConversationUndo;
const empty=():Draft=>({text:"",attachments:[],refs:[],browserRefs:[]});
const consumed=(value:Draft):Draft=>({text:"",attachments:[],refs:value.refs.filter(r=>r.kind==="microapp"),browserRefs:[]});
const initial=(id:number|null):NativeStreamState=>({sessionId:id,messages:[],turns:[],live:"",thinking:"",running:false,runId:null,
  preview:null,approvals:[],error:undefined,status:undefined,compacting:null,compactFailure:"",errorTurnId:null,errorOwner:null,toolOutput:{},toolEvents:{},flowOrder:undefined,liveMarks:[],toolTrimmed:false});
function join<T extends {id:number}>(a:readonly T[],b:readonly T[]):T[]{
  const items=new Map<number,T>(); for(const row of a)items.set(row.id,row); for(const row of b)items.set(row.id,row);
  return [...items.values()].sort((x,y)=>x.id-y.id);
}
const existing=<T extends {session_id:number}>(rows:T[],id:number)=>rows.filter(row=>row.session_id===id);
const running=isRunningTurn;

export function useConversation(
  scope:NativeScope,accept:(value:SessionOut)=>void,notify:NativeSessionReader,
  navSnapshot?:ShallowRef<{readonly epoch:number;readonly route:NativeScope["route"];readonly projectId:number|null;readonly sessionId:number|null}>,
  /** 保留行的工作流版本标记：替换行对象时丢弃它，会让进行中的工作流运行态读取被当成旧记录丢弃。 */
  keepRow:(previous:SessionOut,next:SessionOut)=>SessionOut=(_previous,next)=>next,
){
  const state=shallowReactive<NativeStreamState>(initial(null));
  // plan-1223-rootfix-1 / plan-r0108-13：实时态按会话分桶，上限 6 个并带 3 分钟空闲过期回收。
  const liveBuckets=createLiveBucketCache(6);
  const ws=new WsClient();
  const waiting=ref(false),older=ref(false),more=ref(false),busy=ref(false),uploading=ref(false);
  const stopping=ref(false),resyncPending=ref(false),syncError=ref("");
  const awaitingAck=ref(true),syncNeeded=ref(false);
  const suggestion=shallowRef<TaskSuggestionOut|null>(null),suggestionBusy=ref(false),suggestionError=ref("");
  const options=useTurnOptions(scope);
  const localFiles=useTextFiles(scope);
  const undo=shallowRef<Undo|null>(null);
  const drafts=new Map<string,Draft>();
  const draft=shallowRef<Draft>(empty());
  const owner=()=>scope.sessionId===null?"p:"+scope.projectId:"s:"+scope.sessionId;
  let key=owner(),generation=0,ticket=0,prior:number|null=null,read:AbortController|undefined;
  let resyncRead:AbortController|undefined,wsEpoch=0,syncTicket=0,resyncQueued=false;
  let undoEpoch=0,approvalEpoch=0,routeEpoch=0,suggestionEpoch=0;
  let restTailId:number|null=null;
  const compactionReceipts=shallowReactive(new Map<string,CompactRestoreReceipt>());
  const restoreKey=(mid:number,cid:string)=>JSON.stringify([scope.projectId,scope.sessionId,mid,cid]);
  function syncStamp():ResetScopeStamp{
    return {projectId:scope.projectId,sessionId:scope.sessionId,generation,wsEpoch,ticket:syncTicket};
  }
  function cancelResync(clearState=false){
    syncTicket++;resyncQueued=false;
    resyncRead?.abort();resyncRead=undefined;
    resyncPending.value=false;
    if(clearState){syncNeeded.value=false;syncError.value="";}
  }
  watch(()=>navSnapshot?navSnapshot.value.route:scope.route,()=>{routeEpoch++;},{flush:"sync"});
  const decisionPending=computed(()=>options.saving.value||!!state.approvals?.length||state.turns.some(
    x=>x.session_id===scope.sessionId&&!x.inherited&&x.status==="awaiting_confirmation"));
  const historyChecked=ref<number|null>(null);
  const local=useLocalFirst({
    owner:()=>({key,epoch:generation+":"+routeEpoch,projectId:scope.projectId,sessionId:scope.sessionId,chat:scope.route==="chat"}),
    draft:()=>draft.value,en:()=>scope.language==="en",
    plain:()=>options.current.value.mode==="agent"&&options.current.value.approval==="ask"&&!options.current.value.effort,
    session:()=>scope.sessions.find(s=>s.id===scope.sessionId),
    emptyVerified:()=>scope.sessionId!=null&&state.sessionId===scope.sessionId&&historyChecked.value===scope.sessionId&&
      !waiting.value&&!state.running&&state.messages.length===0&&state.turns.length===0,
    consume(own,value){
      if(key===own.key&&draft.value===value)draft.value=empty();
      if(drafts.get(own.key)===value)drafts.delete(own.key);
    },
    progress(id){
      if(scope.sessionId===id)refresh();
      else void scope.reload();
    },
  });
  function error(e:unknown){
    state.errorTurnId=null;state.errorOwner=null;
    state.error=String(e instanceof Error?e.message:e).slice(0,320);
    // plan-fix24-10：未显式叉掉的报错按会话持久化，切会话或重启软件后仍保持展示。
    if(scope.sessionId!=null)saveActiveError(scope.sessionId,{text:state.error,turnId:null,owner:null});
    scope.notify(state.error);
  }
  const savedEdits=savedToolProof();
  const loadedRefs=loadedReferenceProof();
  const referenceOwner=computed(()=>loadedReferenceOwner(scope,scope.projects,scope.sessions));
  const referenceBinding=shallowRef<ReturnType<typeof loadedReferenceOwner>>();
  const referenceRevision=ref(0), referenceResetting=ref(false);
  function revokeReferenceProof(reset=false){
    if(reset)referenceResetting.value=true;
    loadedRefs.reset(referenceBinding.value);
    referenceRevision.value++;
  }
  watch(referenceOwner,owner=>{
    if(sameLoadedReferenceOwner(owner,referenceBinding.value))return;
    // If the same numeric owners acquire different physical roster metadata
    // within a conversation generation, never relabel already in-flight pages.
    referenceBinding.value=undefined;
    revokeReferenceProof();
  },{flush:"sync"});
  function startReferenceProof(sid:number,reset=false){
    const own=referenceBinding.value;
    if(own?.session!==sid||state.sessionId!==sid||!sameLoadedReferenceOwner(own,referenceOwner.value)||
        (referenceResetting.value&&!reset))return;
    return loadedRefs.begin(own);
  }
  const windowed=useHistoryWindow(state,error,(items,sid)=>savedEdits.note(items,sid),sid=>startReferenceProof(sid),startBookmarkProof,{
    head:()=>prior,
    prepend(before,hasBefore){
      if(prior==null||before<=prior){prior=before;more.value=hasBefore;}
    },
  });
  // V74 only marks the already accepted initial REST page. It never reads history on its own.
  const readingWindow={};
  type ReadingOwner=NonNullable<typeof referenceBinding.value>;
  type ReadingOpen={owner:ReadingOwner;generation:number;route:number;ws:number;continuity:object};
  const readingPage=shallowRef<{owner:ReadingOwner;contains:(row:MessageOut)=>boolean}>();
  let readingContinuity={},readingOpening:ReadingOpen|undefined,readingBaseline:ReadingOpen|undefined;
  let bookmarkItems=new WeakSet<MessageOut>();
  const readingIdentity=(owner:ReadingOwner)=>JSON.stringify([
    owner.project,owner.path,owner.projectCreated,owner.session,owner.sessionCreated,
  ]);
  function invalidateReading(dropAnchor=false){
    const owner=referenceBinding.value;
    if(dropAnchor&&owner&&state.sessionId===owner.session&&sameLoadedReferenceOwner(owner,referenceOwner.value)){
      forgetReading({window:readingWindow,identity:readingIdentity(owner)});
    }
    readingPage.value=undefined;
    readingOpening=readingBaseline=undefined;
    readingContinuity={};
    bookmarkItems=new WeakSet();
  }
  function sameReadingOpen(open:ReadingOpen|undefined):open is ReadingOpen{
    return !!open&&open.generation===generation&&open.route===routeEpoch&&open.continuity===readingContinuity&&
      open.owner===referenceBinding.value&&sameLoadedReferenceOwner(open.owner,referenceOwner.value)&&
      scope.route==="chat"&&state.sessionId===open.owner.session;
  }
  function markBookmarkPage(items:readonly MessageOut[],sid:number){
    const member=initialReadingMembership(items,sid);
    if(member)for(const row of items)if(member(row))bookmarkItems.add(row);
  }
  function acceptReadingPage(open:ReadingOpen,items:readonly MessageOut[]){
    const contains=initialReadingMembership(items,open.owner.session);
    if(contains)readingPage.value={owner:open.owner,contains};
  }
  const readingVisit=computed(()=>{
    const owner=referenceBinding.value;
    if(!owner||!sameLoadedReferenceOwner(owner,referenceOwner.value)||state.sessionId!==owner.session||
        scope.route!=="chat"||scope.loading||scope.full||scope.commands)return;
    return {owner,identity:readingIdentity(owner),visit:{}};
  });
  watch([referenceBinding,referenceResetting,syncNeeded,resyncPending],([owner,reset,needed,resyncing])=>{
    if(reset||needed||resyncing||readingPage.value?.owner!==owner)readingPage.value=undefined;
  },{flush:"sync"});
  function readingReady(visit:typeof readingVisit.value,page=readingPage.value){
    return !!visit&&!!page&&page.owner===visit.owner&&!waiting.value&&!awaitingAck.value&&!syncNeeded.value&&
      !resyncPending.value&&!syncError.value&&!referenceResetting.value;
  }
  function startBookmarkProof(sid:number){
    const visit=readingVisit.value,token=readingContinuity,owner=generation,epoch=wsEpoch;
    if(!visit||visit.owner.session!==sid||!readingReady(visit))return;
    return (items:readonly MessageOut[])=>{
      if(visit===readingVisit.value&&token===readingContinuity&&owner===generation&&epoch===wsEpoch&&readingReady(visit))
        markBookmarkPage(items,sid);
    };
  }
  function knownRustBookmarkTransport(){
    const profile=scope.profile;
    return profile?.isolated===true&&profile.checkModels===true&&typeof window!=="undefined"&&window.top===window&&
      window.location.protocol==="chatcoder-ui:"&&window.location.host==="workspace"&&window.location.pathname==="/index.html"&&
      getCapabilitiesPort().hasNativeCapabilities;
  }
  const bookmarkInput=computed(()=>{
    const currentDraft=draft.value;
    const blocked=busy.value||uploading.value||stopping.value||decisionPending.value||local.managed||queue.delivering.value;
    return {currentDraft,blocked,token:{}};
  });
  function readingPosition():ReadingPositionPort|undefined{
    const visit=readingVisit.value,page=readingPage.value,input=bookmarkInput.value;
    if(!visit)return;
    const baseReady=readingReady(visit,page),bookmarkReady=baseReady&&!input.blocked,ready=baseReady&&!windowed.slice.value;
    const currentPage=(row:MessageOut)=>!!page&&page===readingPage.value&&page.contains(row);
    return {window:readingWindow,identity:visit.identity,visit:visit.visit,ready,bookmarkReady,bookmarkIntent:input.token,
      contains:(row)=>ready&&currentPage(row),
      containsBookmark:(row)=>bookmarkReady&&visit===readingVisit.value&&readingReady(visit)&&
        (currentPage(row)||bookmarkItems.has(row)),
      bookmarkTurn:(row)=>{
        const proof=windowed.slice.value?.bookmark;
        return bookmarkReady&&visit===readingVisit.value&&proof?.message===row?proof.turn:undefined;
      },
      async resumeBookmark(spot:ReadingBookmark,signal:AbortSignal,visible:()=>boolean,beforeCommit:(receipt:ReadingResume)=>boolean){
        const owner=generation,epoch=wsEpoch,continuity=readingContinuity,sid=visit.owner.session;
        const owns=()=>!signal.aborted&&owner===generation&&epoch===wsEpoch&&continuity===readingContinuity&&
          visit===readingVisit.value&&readingReady(visit)&&input===bookmarkInput.value&&draft.value===input.currentDraft&&visible();
        if(!bookmarkReady||!owns())return;
        return windowed.locateBookmark(spot,signal,owns,async(message,verifyCurrent)=>{
          const known=context.visible.value.filter(turn=>turn.id===message.turn_id);
          if(known.length)return known.length===1&&readingBookmarkTurn(message,known[0])?known[0]:undefined;
          if(!knownRustBookmarkTransport()||!verifyCurrent())return;
          const current=()=>verifyCurrent()&&knownRustBookmarkTransport();
          const value=await get<unknown>("/turns/sessions/"+sid+"?turn_ids="+spot.turn,signal,{verifyCurrent:current});
          if(current())return exactBookmarkTurn(value,message);
        },(message,proof)=>{
          const live=context.visible.value.filter(turn=>turn.id===message.turn_id);
          // Deep metadata can still be absent here. A newly known conflict must be honored.
          if(!live.length)return true;
          return live.length===1&&sameVerifiedTurn(message,live[0],proof);
        },beforeCommit);
      }};
  }
  const context=useTurnContext({sessionId:()=>scope.sessionId,rows:()=>windowed.rows.value,turns:()=>state.turns,
    bookmarkWindow:()=>windowed.bookmarkWindow.value});
  const savedToolEdit=createSavedToolEdit({
    scope,state,rows:()=>windowed.rows.value,turns:()=>context.visible.value,
    waiting,syncNeeded,savedEdits,getGeneration:()=>generation,
  });
  const turnChanges=turnChangesReader(scope,()=>context.visible.value,
    ()=>!waiting.value&&!syncNeeded.value&&!resyncPending.value&&scope.sessionId===state.sessionId,
    ()=>generation,()=>savedToolEdit.revision);
  function reachableTurn(id:number){
    return context.visible.value.some(t=>t.id===id&&t.session_id===scope.sessionId&&!t.inherited&&
      t.status!=="rolled_back")&&windowed.rows.value.some(m=>m.session_id===scope.sessionId&&m.thread_id==null&&
        m.turn_id===id&&m.sender_type==="user"&&!m.content?.fork_history);
  }
  function setDraft(next:Partial<Draft>){draft.value={...draft.value,...next};}
  connectReferences(scope,()=>draft.value.refs,refs=>setDraft({refs}));
  bindScopeDraftHooks({
    scope,state,draft,setDraft,uploading,busy,
    localManaged:()=>local.managed,
    stageLocalFiles:(attachments,files)=>localFiles.stage(attachments,files),
  });
  function refresh(){void history(false);}
  // 只把会话专线上的线程帧交给订阅者；不向桌面全局转发正文。
  const subscribers=new Map<number,Set<NativeSessionReader>>();
  scope.onThread=(threadId,fn)=>{
    if(!Number.isSafeInteger(threadId)||threadId<1||scope.sessionId==null)return ()=>{};
    const listeners=subscribers.get(threadId)??new Set<NativeSessionReader>();
    listeners.add(fn);
    subscribers.set(threadId,listeners);
    return ()=>{
      listeners.delete(fn);
      if(!listeners.size&&subscribers.get(threadId)===listeners)subscribers.delete(threadId);
    };
  };
  const reducer=createStreamReducer({
    read:()=>state,
    write:patch=>{Object.assign(state,patch);if("error" in patch||"errorTurnId" in patch||"errorOwner" in patch)syncActiveErrorState(state);},
    thread(frame){
      if(!subscribers.size||scope.sessionId==null||frame.replay)return;
      const outer=frame.payload;
      const msg=outer.msg&&typeof outer.msg==="object"?outer.msg as Record<string,unknown>:outer;
      if(outer.session_id!=null&&Number(outer.session_id)!==scope.sessionId||
        msg.session_id!=null&&Number(msg.session_id)!==scope.sessionId)return;
      const tid=Number(msg.thread_id??outer.thread_id);
      if(!Number.isSafeInteger(tid)||tid<1||outer.thread_id!=null&&Number(outer.thread_id)!==tid)return;
      const targets=subscribers.get(tid);
      if(targets)for(const listener of targets)try{listener(frame.event,outer);}catch{console.error("线程接收失败");}
    },
    refresh,
  });
  let off:(()=>void)|undefined;
  async function pending(){
    if(syncNeeded.value||resyncQueued||resyncPending.value)return;
    const id=scope.sessionId,owner=generation,turn=++approvalEpoch;
    const at=state.approvals;
    if(id==null)return;
    try{
      const result=await api.getPendingApprovals();
      if(owner===generation&&scope.sessionId===id&&turn===approvalEpoch&&at===state.approvals)
        reducer.replaceApprovals(result.items);
    }catch{/* 快照不可用时保留仍有效的会话审批，绝不自行同意。 */}
  }
  async function history(reset:boolean,opening=false){
    const id=scope.sessionId;
    if(id===null)return;
    // plan-20261218-w04: 正在执行或排队执行重连补读时，不让普通尾部刷新中断完整对账。
    if(!reset&&(syncNeeded.value||resyncPending.value||resyncQueued))return;
    const stamp=++ticket,current=generation,expectedProject=scope.projectId;
    read?.abort();
    const controller=new AbortController();
    read=controller;
    if(reset)waiting.value=true;
    if(reset&&!opening)invalidateReading();
    const openingRead=opening?readingOpening:undefined;
    const at=state.messages,lastTurns=state.turns;
    const noteProof=startReferenceProof(id);
    try{
      // plan-1223-parity-fixes-1：先查 listTurns 再查 messagePage。因为后端在单笔事务里同时提交
      // turns 终态与全部 tool_call/tool_result/text，顺序读取可彻底消除「读到终态却拿到提交前空消息页」
      // 从而把运行中工具调用清空的跨事务竞态。
      const turns=await api.listTurns(id,true);
      if(generation!==current||ticket!==stamp||scope.projectId!==expectedProject||scope.sessionId!==id)return;
      const page=await api.messagePage(id,{limit:100},controller.signal);
      if(generation!==current||ticket!==stamp||scope.projectId!==expectedProject||scope.sessionId!==id)return;
      if(!Array.isArray(page?.items)||!Array.isArray(turns))throw Error("无法核实会话历史");
      historyChecked.value=id;
      const incoming=existing(page.items,id);
      const pageTail=resetLatestTail(page,id);
      // 刷新最新页只有在覆盖原尾边界时才能前移已核证的 REST 尾游标。
      if(pageTail!=null&&(reset||!page.has_before||(restTailId!=null&&page.before_id!=null&&page.before_id<=restTailId)))
        restTailId=Math.max(reset?0:restTailId??0,pageTail);
      const merged=join(existing(page.context??[],id),incoming);
      savedEdits.note(incoming,id);
      noteProof?.(incoming,turns);
      if(sameReadingOpen(openingRead)&&wsEpoch===openingRead.ws+(awaitingAck.value?0:1)&&pageTail!=null&&
          !referenceResetting.value&&!syncNeeded.value&&!resyncPending.value)acceptReadingPage(openingRead,page.items);
      state.messages=at!==state.messages?join(merged,state.messages):reset?merged:join(at,merged);
      const snapshot=mergeHistoryTurns(state.turns,existing(turns,id));
      const changed=lastTurns!==state.turns;
      state.turns=changed?join(snapshot,state.turns):snapshot;
      const active=[...state.turns].reverse().find(running);
      if(!changed&&(!state.running||!state.runId||snapshot.some(t=>t.id===state.runId))){
        if(!active||state.runId!==active.id)state.liveMarks=[];
        state.running=!!active;
        state.runId=active?.id??null;
        // 切回后若历史确认该轮已不在运行，清掉分桶恢复的残留实时态，只保留已落库内容。
        if(!active&&(state.live||state.thinking||Object.keys(state.toolEvents??{}).length)){
          state.live="";state.thinking="";state.toolEvents={};state.toolOutput={};state.preview=null;
          state.flowOrder=undefined;state.toolTrimmed=false;
        }
      }
      if(reset||prior==null){
        prior=page.before_id??merged[0]?.id??null;
        more.value=page.has_before&&prior!=null;
      }
    }catch(e){if(generation===current&&ticket===stamp&&scope.projectId===expectedProject&&!controller.signal.aborted)error(e);}
    finally{if(generation===current&&ticket===stamp)waiting.value=false;}
  }
  async function resync(){
    const id=scope.sessionId;
    if(id===null||awaitingAck.value)return;
    // One original first-handshake attempt owns this. Failure and later manual retries cannot reuse it.
    const firstBaseline=readingBaseline;
    readingBaseline=undefined;
    syncTicket++;
    ticket++;
    const expected=syncStamp();
    const stillValid=()=>sameResetScope(syncStamp(),expected);
    resyncQueued=false;
    resyncRead?.abort();
    read?.abort();
    const controller=new AbortController();
    resyncRead=controller;
    read=controller;
    resyncPending.value=true;
    const noteProof=startReferenceProof(id,true);
    const baseMsgs=state.messages;
    // sync.response 前可能已派发新帧，不能将最高的实时 ID 当连续历史游标。
    const baseTailId=restTailId;
    const baseTurns=state.turns;
    const baseLastTurnId=baseTurns.at(-1)?.id??0;
    const baseRunId=state.runId??null;
    const wasRunning=state.running;
    const startApprovalEpoch=++approvalEpoch; // invalidate pre-reset pending() snapshots
    const atApprovals=state.approvals;
    try{
      // plan-1223-parity-fixes-1：重同步同样先读 turns 再读 messagePage，确保终态判定与已落库工具消息线性一致。
      const [turns,pendingRes]=await Promise.all([
        api.listTurns(id,true),
        api.getPendingApprovals().catch(()=>({items:[]})),
      ]);
      if(!stillValid())return;
      const page=await api.messagePage(id,{limit:100},controller.signal);
      if(!stillValid())return;
      if(!Array.isArray(page?.items)||!Array.isArray(turns))
        throw Error(scope.language==="en"?"Session is not synced: invalid server snapshot":"会话尚未同步：服务端快照格式无效");
      const fetched:MessageOut[]=[
        ...existing(page.context??[],id).filter(m=>m.thread_id==null),
        ...existing(page.items,id).filter(m=>m.thread_id==null),
      ];
      const proofPages=[page.items];
      const boundary=page.before_id;
      const strictTail=resetLatestTail(page,id);
      const pageTail=strictTail??(baseMsgs.length===0?(fetched.at(-1)?.id??0):null);
      if(pageTail==null)throw Error("Invalid latest message boundary");
      if(baseTailId!=null&&page.has_before&&boundary!=null&&boundary>baseTailId){
        let cursor=baseTailId;
        // 只桥接到本次冻结的目标页；不追逐移动的实时尾部，也不提交未核实的片段。
        while(cursor<boundary){
          const nextPage=await api.messagePage(id,{after_id:cursor,limit:100},controller.signal);
          if(!stillValid())return;
          if(!Array.isArray(nextPage?.items))throw Error("Invalid message bridge");
          const step=resetGapStep(nextPage.items,nextPage.after_id,nextPage.has_after,id,cursor,boundary);
          if(step==="invalid"||nextPage.after_id==null)throw Error("Unverified message bridge");
          proofPages.push(nextPage.items);
          fetched.push(...existing(nextPage.context??[],id).filter(m=>m.thread_id==null),...nextPage.items);
          if(step==="complete")break;
          cursor=nextPage.after_id;
        }
      }
      // 先刷新当前帧缓冲再合并，避免旧帧延迟写出覆盖对账后状态，同时冻结排队防止只读恢复误续发。
      reducer.flush();
      if(!stillValid())return;
      queue.pauseForReset(id);
      const nextTurns=mergeResetTurns({sessionId:id,baseTurns,currentTurns:state.turns,incomingTurns:turns,mergeHistoryTurns});
      const rolledBackTurnIds=new Set(nextTurns.filter(t=>t.status==="rolled_back").map(t=>t.id));
      const nextMessages=mergeResetMessages({
        sessionId:id,base:baseMsgs,fetched,current:state.messages,rolledBackTurnIds,
      });
      const runtimePatch=buildReconciledRuntimePatch({
        sessionId:id,en:scope.language==="en",wasRunning,baseRunId,baseLastTurnId,state,
        liveRunId:state.running?state.runId??null:null,
        messages:nextMessages,turns:nextTurns,computeFailedReply:failedReply,captureStoppedReply:captureStopped,
      });
      for(const items of proofPages)savedEdits.note(items,id);
      state.turns=nextTurns;
      state.messages=nextMessages;
      Object.assign(state,runtimePatch);
      if(prior==null){
        prior=page.before_id??nextMessages[0]?.id??null;
        more.value=!!(page.has_before&&prior!=null);
      }
      const baseApprovals=atApprovals??[];
      if(startApprovalEpoch===approvalEpoch&&atApprovals===state.approvals){
        reducer.replaceApprovals(pendingRes.items);
      }else{
        const baseApprovalIds=new Set(baseApprovals.map(a=>a.id));
        const inFlight=(state.approvals??[]).filter(a=>a.sessionId===id&&!baseApprovalIds.has(a.id))
          .map(a=>({approval_id:a.id,session_id:a.sessionId,detail:a.detail}));
        reducer.replaceApprovals([...pendingRes.items,...inFlight]);
      }
      restTailId=pageTail;
      historyChecked.value=id;
      waiting.value=false;
      if(!stillValid())return;
      ws.confirmCursorSnapshot(); // Only this still-valid, successful W04 REST reconciliation may promote the ACK.
      // Old base objects may survive W04's merge. Only this completed read's
      // rows and turn objects can acquire provenance for the new epoch.
      for(const items of proofPages)noteProof?.(items);
      noteProof?.(undefined,turns);
      referenceResetting.value=false;
      syncNeeded.value=false;
      syncError.value="";
      if(sameReadingOpen(firstBaseline)&&wsEpoch===firstBaseline.ws+1)acceptReadingPage(firstBaseline,page.items);
      void loadSuggestion(id);
    }catch{
      if(!stillValid()||controller.signal.aborted)return;
      // 补读失败保留现有画面，明确提示会话尚未同步，不显示假成功，也不做无限自动重试。
      syncNeeded.value=true;
      const notice=scope.language==="en"
        ?"Session is not yet synced. Existing view kept; please retry."
        :"会话尚未同步，已保留当前画面，请重试。";
      syncError.value=notice;
      scope.notify(notice);
    }finally{
      if(stillValid()){
        resyncPending.value=false;
        if(resyncRead===controller)resyncRead=undefined;
        if(read===controller)read=undefined;
        waiting.value=false;
      }
    }
  }
  function scheduleResync(){
    const id=scope.sessionId;
    if(id===null)return;
    syncNeeded.value=true;
    queue.pauseForReset(id);
    if(resyncQueued)return;
    resyncQueued=true;
    const queued=syncStamp();
    queueMicrotask(()=>{
      if(!resyncQueued||!sameResetScope(syncStamp(),queued))return;
      resyncQueued=false;
      void resync();
    });
  }
  async function loadSuggestion(id=scope.sessionId){
    if(id==null||local.managed)return;
    const stamp=++suggestionEpoch,expectedGen=generation,expectedProject=scope.projectId;
    try{
      const res=await api.getLatestSuggestion(id);
      if(stamp!==suggestionEpoch||expectedGen!==generation||scope.sessionId!==id||scope.projectId!==expectedProject)return;
      const item=res?.suggestion;
      suggestion.value=item&&item.session_id===id?item:null;
      suggestionError.value="";
    }catch{/* 后续建议属于辅助入口；查询失败不覆盖或阻塞主对话流。 */}
  }
  async function earlier(){
    if(windowed.slice.value)return windowed.extend(false);
    const id=scope.sessionId,before=prior,current=generation;
    if(id===null||!more.value||before==null||older.value||windowed.later.value)return;
    older.value=true;
    const noteProof=startReferenceProof(id),noteBookmark=startBookmarkProof(id);
    try{
      const page=await api.messagePage(id,{before_id:before,limit:200});
      if(generation!==current||scope.sessionId!==id||prior!==before)return;
      const prev=join(existing(page.context??[],id),existing(page.items,id));
      savedEdits.note(page.items,id);
      noteProof?.(page.items);
      noteBookmark?.(page.items);
      state.messages=join(prev,state.messages);
      windowed.finishBookmarkHold();
      prior=page.before_id??prev[0]?.id??null;
      more.value=!!(page.has_before&&prior!=null&&prior<before);
    }catch(e){if(generation===current)error(e);}
    finally{if(generation===current)older.value=false;}
  }
  // host.ts 经 navSnapshot 原子提交 projectId/sessionId/route，避免切换会话时拆成两次同步失效。
  const navSession=()=>navSnapshot?navSnapshot.value.sessionId:scope.sessionId;
  const navProject=()=>navSnapshot?navSnapshot.value.projectId:scope.projectId;
  watch([navSession,navProject,
    ()=>{const sid=navSession(),pid=navProject();return sid!=null&&scope.sessions.some(s=>s.id===sid&&(s.project_id==null||s.project_id===pid));}
  ],([sid,project,bound])=>{
    const leaving=state.sessionId;
    if(leaving!==null&&leaving!==sid){
      // plan-1223-parity-fixes-1：切走前先 flush reducer 挂起批次，避免最近 16~120ms 内的 tool.call/result 丢失；
      // 快速 A->B->A 未完成加载的空闲中间态不覆盖已有活跃桶。
      reducer.flush();
      liveBuckets.saveOnLeave(leaving,sid,state,historyChecked.value);
    }
    drafts.set(key,draft.value);
    key=owner();
    invalidateReading();
    awaitingAck.value=true;
    draft.value=drafts.get(key)??empty();
    generation++;wsEpoch++;ticket++;undoEpoch++;suggestionEpoch++;historyChecked.value=null;prior=null;restTailId=null;windowed.latest();subscribers.clear();
    savedEdits.clear();
    cancelResync(true);read?.abort();off?.();off=undefined;ws.disconnect();reducer.reset();
    waiting.value=older.value=more.value=busy.value=uploading.value=stopping.value=false;
    undo.value=null;suggestion.value=null;suggestionBusy.value=false;suggestionError.value="";
    Object.assign(state,initial(bound?sid:null));
    if(bound&&sid!==null){liveBuckets.restore(sid,state);restoreActiveErrorState(sid,state);}
    referenceBinding.value=bound?referenceOwner.value:undefined;
    referenceResetting.value=false;
    revokeReferenceProof();
    if(sid!==null&&bound){
      const epoch=generation;
      queueMicrotask(()=>{
      const current=()=>epoch===generation&&scope.sessionId===sid&&scope.projectId===project;
      if(!current())return;
      const readingOwner=referenceBinding.value;
      if(readingOwner&&scope.route==="chat")readingOpening={owner:readingOwner,generation,route:routeEpoch,ws:wsEpoch,continuity:readingContinuity};
      ws.connect(sid,{onDisconnect:()=>{
        if(!current())return;
        invalidateReading();
        awaitingAck.value=true;
        queue.pauseForReset(sid); // a replayed completion must never release a queued send
        wsEpoch++;approvalEpoch++;
        // plan-20261218-v77: 实际 WS 断线时即通知当前会话右栏放弃旧的继承历史状态，即使 HTTP 仍在线。
        notify("sync.local_disconnect",{session_id:sid});
        if(syncNeeded.value){
          cancelResync(false);waiting.value=false;
          syncError.value=scope.language==="en"?"Session is not yet synced. Waiting for reconnection.":"会话尚未同步，等待重新连接。";
        }
      }});
      off=ws.on(frame=>{
        if(!current())return;
        if(awaitingAck.value)queue.pauseForReset(sid); // includes jobs queued during the outage
        if(frame.event==="sync.response"){
          const opening=readingOpening;
          readingOpening=undefined;
          if(frame.payload.reset_required===true){
            // Negotiated Rust asks for a full first baseline even on a normal session selection.
            if(awaitingAck.value&&sameReadingOpen(opening)&&opening.ws===wsEpoch&&
                typeof frame.payload.cursor_generation==="string"&&frame.payload.cursor_generation){
              readingBaseline=opening;
            }else invalidateReading();
            revokeReferenceProof(true);
          }
          awaitingAck.value=false;
          if(frame.payload.reset_required===true)reducer.clearReplaySequence();
        }
        if(frame.event==="turn.rolled_back"&&frame.payload.session_id===sid&&positiveId(frame.payload.turn_id)){
          invalidateReading(true);
          revokeReferenceProof();
        }
        if(!frame.replay&&frame.payload.session_id===sid){
          if(frame.event==="approval.remembered"){
            scope.notify(frame.payload.saved===true
              ?(frame.payload.scope==="global"?"本次已允许，已保存全局规则":"本次已允许，已保存会话规则")
              :"本次已允许，但授权规则保存失败，下次可能需要重新确认");
          }else if(frame.event==="usage.unconfirmed"){
            scope.notify("本次模型用量尚未确认写入，将在本轮结束时补记");
          }
        }
        if(frame.event.startsWith("approval."))approvalEpoch++;
        reducer.receive(frame);
        if(frame.event!=="token.delta"&&frame.event!=="thinking.delta"&&frame.event!=="tool.output"&&
          !frame.replay&&frame.payload&&(frame.payload.session_id==null||frame.payload.session_id===scope.sessionId))
          notify(frame.event,frame.payload);
        if(frame.event==="sync.response"){
          wsEpoch++;
          if(frame.payload?.reset_required===true||syncNeeded.value)scheduleResync();
          else void pending();
          return;
        }
        if(!frame.replay){
          if(frame.event==="turn.started"){suggestionEpoch++;suggestion.value=null;suggestionError.value="";}
          else if(frame.event==="turn.completed"||frame.event==="turn.failed"||frame.event==="turn.interrupted"||frame.event==="turn.cancelled"||frame.event==="session.completed"||frame.event==="suggestion.created"){
            if(frame.event!=="suggestion.created"){
              const idx=scope.sessions.findIndex(s=>s.id===sid);
              if(idx>=0&&scope.sessions[idx].has_running){
                const next=scope.sessions.slice();
                next[idx]=keepRow(next[idx],{...next[idx],has_running:false});
                scope.sessions=next;
              }
            }
            if(frame.event==="turn.completed"||frame.event==="session.completed"||frame.event==="suggestion.created")
              void loadSuggestion(scope.sessionId);
          }
          else if(frame.event==="compact.completed")refresh();
        }
      });
      void pending();
      void history(true,true);
      void loadSuggestion(sid);
      });
    }
  },{flush:"sync"});
  async function upload(files:File[],signal?:AbortSignal){
    if(signal?.aborted||local.managed||!files.length)return;
    const cap=attachmentCapability(scope);
    if(cap==="unknown"){
      scope.notify(scope.language==="en"?"Attachment capability is unconfirmed; draft kept.":"当前工作区附件能力尚未确认或握手失败，已保留原草稿。");
      return;
    }
    if(cap==="isolated-disabled"){
      void localFiles.capable();
      return;
    }
    if(uploading.value){
      scope.notify(scope.language==="en"?"Wait for the current upload to finish.":"请等待当前附件上传完成后再继续添加。");
      return;
    }
    if(cap==="isolated-text"){
      const next=localFiles.stage(draft.value.attachments,files);
      if(next)setDraft({attachments:next});
      return;
    }
    const start=generation;
    uploading.value=true;
    try{
      for(const file of files){
        if(signal?.aborted||generation!==start)return;
        const value=await api.uploadFile(file,signal);
        if(signal?.aborted||generation!==start)return;
        setDraft({attachments:[...draft.value.attachments,{...value}]});
      }
    }catch(e){if(generation===start&&!signal?.aborted)error(e);}
    finally{if(generation===start)uploading.value=false;}
  }
  function stagePastedTxt(file:File,owns:()=>boolean):"attached"|"not_staged"{
    const profile=scope.profile,profileState=scope.profileState;
    if(uploading.value||!canStageLongPaste(profile,profileState)||!isStagedLongPasteFile(file))return "not_staged";
    const caps=getCapabilitiesPort(),bridge=caps.bridgeToken();
    const start=generation,epoch=routeEpoch,project=scope.projectId,session=scope.sessionId,route=scope.route;
    function binding(){
      if(!canStageLongPaste(profile,profileState)||scope.profile!==profile||scope.profileState!==profileState||caps.bridgeToken()!==bridge||
        scope.loading||scope.commands||scope.full||local.managed||
        scope.route!==route||scope.projectId!==project||scope.sessionId!==session||!positiveId(project))return;
      const projects=scope.projects.filter(row=>row.id===project);
      const row=projects.length===1?projects[0]:undefined;
      if(!row||row.archived!==false||typeof row.path!=="string"||!row.path.trim()||
        typeof row.created_at!=="string"||!Number.isFinite(Date.parse(row.created_at)))return;
      if(route==="home")return session===null&&state.sessionId===null?JSON.stringify([row.path,row.created_at]):undefined;
      if(route!=="chat"||!positiveId(session)||state.sessionId!==session)return;
      const sessions=scope.sessions.filter(item=>item.id===session);
      const source=sessions.length===1?sessions[0]:undefined;
      if(!source||source.project_id!==project||source.status!=="active"||source.side_parent_id!==null||
        source.side_kind!==null||typeof source.created_at!=="string"||!Number.isFinite(Date.parse(source.created_at)))return;
      return JSON.stringify([row.path,row.created_at,source.created_at,source.worktree_path]);
    }
    const witness=binding(),name=file.name.toLowerCase();
    function current(){
      try{return !uploading.value&&start===generation&&epoch===routeEpoch&&witness!==undefined&&
        witness===binding()&&owns()===true;}
      catch{return false;}
    }
    if(!current())return "not_staged";
    const prior=draft.value.attachments;
    if(prior.some(item=>[item.filename,item.name].some(label=>typeof label==="string"&&label.toLowerCase()===name)))return "not_staged";
    // Keep the exact WeakMap-owned entries from the existing text picker. No upload or turn dispatch.
    const next=localFiles.stage(prior,[file]);
    const item=next?.at(-1);
    if(!next||next.length!==prior.length+1||!item||item.filename!==file.name||item.size!==file.size||item.type!=="text"||
      next.slice(0,-1).some((record,index)=>record!==prior[index])||!current()||draft.value.attachments!==prior)return "not_staged";
    setDraft({attachments:next});
    return "attached";
  }
  const send=createConversationSender({
    scope,state,draft,drafts,getKey:()=>key,emptyDraft:empty,consumedDraft:consumed,
    busy,stopping,uploading,waiting,decisionPending,
    localManaged:()=>local.managed,localSend:()=>local.send(),
    localFilesValid:(attachments,text,plan)=>localFiles.valid(attachments,text,plan),
    localFilesStage:(attachments,files)=>localFiles.stage(attachments,files),
    localFilesPrepare:(attachments,sid,still)=>localFiles.prepare(attachments,sid,still),
    localFilesConsume:attachments=>localFiles.consume(attachments),
    currentOptions:()=>options.current.value,accept,
    getGeneration:()=>generation,getRouteEpoch:()=>routeEpoch,
    bumpSuggestionEpoch:()=>{suggestionEpoch++;},suggestion,suggestionError,refresh,error,
  });
  // 队列自动续发不是用户手动点击发送；对 TA3 显式传 manual=false，防止冒用 manual_text_v1。
  // 回落新建轮次（原轮已结束）是用户的显式发送动作，另经 sendManual 以 manual=true 发出。
  const queue=useNativeQueue({state,draft,setDraft,send:(explicit)=>send(explicit,explicit===undefined),sendManual:(value)=>send(value,true),busy,stopping,waiting,uploading,decisionPending,disabled:()=>local.managed,
    en:()=>scope.language==="en",modelId:()=>scope.modelId??scope.sessions.find(s=>s.id===scope.sessionId)?.model_id??null,
    notify:(s:string)=>scope.notify(s),syncBlocked:()=>awaitingAck.value||resyncPending.value||syncNeeded.value});
  scope.adjustWorkflow=async(sid,text)=>{
    if(scope.route!=="chat"||scope.sessionId!==sid||state.sessionId!==sid||!sid||
        typeof text!=="string"||!text.trim()||queue.locked()||state.running)return false;
    const stamp=generation;
    const sent=await send({text,refs:[],attachments:[]},false);
    if(!sent)return false;
    if(stamp!==generation||scope.sessionId!==sid||scope.route!=="chat"){
      scope.notify(scope.language==="en"?"Sent. Review the original plan before cancelling.":
        "调整要求已发送，旧计划未取消。请回到原任务核对。");
      return false;
    }
    return true;
  };
  const {stop,confirmUndo,action}=createConversationActions({
    scope,state,draft,undo,suggestion,suggestionBusy,suggestionError,busy,stopping,waiting,decisionPending,
    resyncPending,syncNeeded,localManaged:()=>local.managed,wsConnected:()=>ws.connected,
    wsSend:(event,payload)=>ws.send(event,payload),getGeneration:()=>generation,
    nextUndoEpoch:()=>++undoEpoch,getUndoEpoch:()=>undoEpoch,reachableTurn,
    rows:()=>windowed.rows.value,patchLoadedMessage:windowed.patchLoadedMessage,
    resetWindowLatest:windowed.latest,returnAfterSend:windowed.returnAfterSend,
    invalidateReading,revokeReferenceProof,cancelResync,
    clearRestTail:()=>{restTailId=null;},resetStream:sid=>{reducer.reset();Object.assign(state,initial(sid));},
    refresh,resync,history,send,error,reselectLocalFiles:()=>localFiles.reselect(),
    compactionReceipts,restoreKey,restored:sid=>notify("compact.restored",{session_id:sid}),
  });
  // 只由读到该字段的子树订阅。流式增量不改变 model 身份，避免每个 token 更新整个工作区。
  // /clear 仅隐藏当前视图中此前到达的消息和轮次；绝不删除服务端历史，也不改变真实执行/审批状态。
  const cleared=shallowRef<{session:number;message:number;turn:number}>();
  watch(()=>[scope.projectId,scope.sessionId,scope.route],()=>{cleared.value=undefined;},{flush:"sync"});
  const reportCutoff=(data:readonly {id:number}[])=>data.reduce((n,row)=>Math.max(n,row.id),0);
  function clearLocalView(){
    if(scope.route==="home")return scope.sessionId===null;
    const id=scope.sessionId;
    if(scope.route!=="chat"||id===null||state.sessionId!==id||waiting.value||state.running||busy.value||decisionPending.value)return false;
    cleared.value={session:id,message:Math.max(reportCutoff(windowed.rows.value),reportCutoff(state.messages)),
      turn:Math.max(reportCutoff(context.visible.value),reportCutoff(state.turns))};return true;
  }
  const visibleMessages=computed(()=>cleared.value?.session===state.sessionId ? windowed.rows.value.filter(r=>r.id>cleared.value!.message):windowed.rows.value);
  const visibleTurns=computed(()=>cleared.value?.session===state.sessionId ? context.visible.value.filter(r=>r.id>cleared.value!.turn):context.visible.value);
  const model=computed<NativeTranscriptModel>(()=>({
    get sessionId(){return state.sessionId;},get messages(){return visibleMessages.value;},get turns(){return visibleTurns.value;},
    get projectId(){return scope.projectId;},get projectPath(){return scope.projects.find(p=>p.id===scope.projectId)?.path??"";},
    get live(){return windowed.gap.value?"":state.live;},get thinking(){return windowed.gap.value?"":state.thinking;},get running(){return state.running;},
    get runId(){return state.runId;},get error(){return state.error;},get errorTurnId(){return state.errorTurnId;},
    get liveMarks(){return state.liveMarks;},
    get approvals(){return state.approvals;},get singleUseFiles(){return attachmentCapability(scope)!=="ordinary";},localSendOnly:local.managed,
    get errorOwner(){return state.errorOwner;},get toolEvents(){return state.toolEvents;},get flowOrder(){return state.flowOrder;},get toolTrimmed(){return state.toolTrimmed;},
    get status(){return state.status;},get compacting(){return state.compacting;},get compactFailure(){return state.compactFailure;},get preview(){return state.preview;},get toolOutput(){return state.toolOutput;},
    readingPosition,
    get bookmarkWindow(){return windowed.bookmarkWindow.value;},
    get loading(){return waiting.value;},get syncError(){return syncError.value||undefined;},
    get syncPending(){return resyncPending.value;},get suggestion(){return suggestion.value;},
    get suggestionBusy(){return suggestionBusy.value;},get suggestionError(){return suggestionError.value||undefined;},
    get more(){return windowed.slice.value?.more??more.value;},
    get loadingEarlier(){return windowed.slice.value?windowed.earlier.value:older.value;},
    get newer(){return windowed.gap.value;},get loadingLater(){return windowed.later.value;},
    get tailRequest(){return windowed.tailRequest.value;},onBrowse:windowed.onBrowse,
    onWindow:windowed.locate,onLatest:windowed.latest,onLater:()=>void windowed.extend(true),
    get en(){return scope.language==="en";},get disabled(){return busy.value||stopping.value;},
    onEarlier:earlier,onAction:action,savedToolEdit,turnChanges,
    compactRestoreReceipt:(id,cid)=>compactionReceipts.get(restoreKey(id,cid)),
  }));
  const unbindLoadedReferences=registerLoadedReferenceReader(scope,shown=>{
    // Private revocation must redraw even if the stream keeps old objects.
    void referenceRevision.value;
    const own=referenceBinding.value;
    if(!own||shown.projectId!==own.project||shown.sessionId!==own.session||
        scope.route!=="chat"||scope.full||state.sessionId!==own.session||waiting.value||
        awaitingAck.value||referenceResetting.value||syncNeeded.value||resyncPending.value||
        !sameLoadedReferenceOwner(own,referenceOwner.value))return noLoadedReferenceView;
    const visible=model.value;
    return loadedRefs.read(own,visible.messages,state.turns,
      visible.more||visible.newer===true||visible.loadingEarlier||visible.loadingLater===true);
  });
  onBeforeUnmount(()=>{liveBuckets.dispose();referenceBinding.value=undefined;unbindLoadedReferences();loadedRefs.reset();scope.addBrowserRef=undefined;scope.stageScreenshot=undefined;scope.addQuote=undefined;scope.adjustWorkflow=undefined;scope.onThread=undefined;subscribers.clear();generation++;wsEpoch++;suggestionEpoch++;cancelResync(true);off?.();read?.abort();windowed.latest();reducer.dispose();ws.disconnect();});
  return {model,state,draft,setDraft,clearLocalView,queue,local,options,files:localFiles,upload,stagePastedTxt,uploading,send,stop,busy,stopping,decisionPending,refresh,undo,confirmUndo};
}
