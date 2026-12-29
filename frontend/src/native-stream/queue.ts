/** 队列只驻留在本窗口，按会话隔离。只在同轮正常完成时续发，未知回执永不重投。 */
import {computed,onBeforeUnmount,onMounted,ref,shallowReactive,watch,type Ref} from "vue";
import {api,type ComposerRefOut} from "../../../client/src/api/client";
import {inputRequestId,receipt} from "../../../client/src/store/inputReceipt";
import type {BrowserRefItem} from "../native/scope";
import type {NativeStreamState} from "./types";
export {NativeQueue} from "./queueView";

type Draft={text:string;attachments:Record<string,unknown>[];refs:ComposerRefOut[];browserRefs?:BrowserRefItem[]};
type Host={
  state:NativeStreamState;draft:Ref<Draft>;
  setDraft:(d:Partial<Draft>)=>void;send:(explicit?:Draft)=>Promise<boolean|void>;
  /** 用户手动发出的新建轮次：回落新建时必须带 manual 语义（老版 chat.submission 同口径）。 */
  sendManual?:(draft:Draft)=>Promise<boolean|void>;
  busy:Ref<boolean>;stopping:Ref<boolean>;waiting:Ref<boolean>;uploading:Ref<boolean>;
  decisionPending:Readonly<Ref<boolean>>;disabled?:()=>boolean;en:()=>boolean;modelId:()=>number|null;
  notify:(message:string)=>void;syncBlocked?:()=>boolean;
};
type Job={key:string;draft:Draft;model:number|null;changed?:boolean};
type InjectionOutcome="accepted"|"not_sent"|"unknown";
type Pause=""|"ended"|"away"|"unknown"|"model";
type Lane={items:Job[];owner:number|null;pending:string;pause:Pause};
function empty():Draft{return {text:"",attachments:[],refs:[],browserRefs:[]};}
function has(d:Draft){return !!(d.text.trim()||d.refs.length||d.attachments.length||d.browserRefs?.length);}
function canInject(d:Draft){
  return !d.attachments.length&&!d.browserRefs?.length&&d.refs.every(r=>["session","file","dir"].includes(r.kind));
}
function lane():Lane{return {owner:null,pending:"",pause:"",items:[]};}
function hold(list:Lane,reason:"away"|"model"){
  // Navigation, another turn and model changes do not turn a missing delivery receipt into a known one.
  if(list.pause!=="unknown")list.pause=reason;
}

function holdUnknown(list:Lane,item:Job){
  // The tray labels the head as requiring review. Keep the attempted item there.
  list.items=[item,...list.items.filter(x=>x!==item)];
  list.pause="unknown";
}

export function useNativeQueue(host:Host){
  const {state}=host;
  const en=computed(host.en),immediate=ref(false);
  const lanes=new Map<number,Lane>(),revision=ref(0);
  const direct=shallowReactive(new Map<number,string>());
  const tickets=new WeakMap<Draft,{id:number;turns:Map<number,{key:string;model?:number}>}>();
  const delivered=new WeakMap<Draft,number>();
  const delivering=computed(()=>state.sessionId!=null&&direct.has(state.sessionId));
  const current=()=>(state.sessionId&&lanes.get(state.sessionId))||lane();
  const view=computed(()=>{
    void revision.value;
    // 更新后的视图与原队列不得共用可变引用；否则 Vue 会跳过连续入队和暂停提示。
    const list=current();
    return {...list,items:list.items.slice()};
  });
  const label=computed(()=>immediate.value?(en.value?"Send now":"立即补充"):(en.value?"Queue":"排队"));
  let active=true,changed=false;
  const update=()=>revision.value++;
  const locked=()=>!!host.disabled?.()||!active||host.busy.value||host.stopping.value||host.waiting.value||
    host.uploading.value||host.decisionPending.value||delivering.value||!!view.value.pending;
  const syncBlocked=()=>!!host.syncBlocked?.();
  const say=(zh:string,eng:string)=>host.notify(en.value?eng:zh);
  function preferences(e:Event){
    const mode=(e as CustomEvent).detail?.queueMessageMode;
    if(mode==="queue"||mode==="immediate"){changed=true;immediate.value=mode==="immediate";}
  }
  onMounted(()=>{
    window.addEventListener("chatcoder:global-settings",preferences);
    void api.getGlobalSettings().then(v=>{
      if(!changed&&active)immediate.value=v.queue_message_mode==="immediate";
    }).catch(()=>{});
  });
  onBeforeUnmount(()=>{active=false;window.removeEventListener("chatcoder:global-settings",preferences);});

  function append(id:number,owner:number,draft:Draft){
    const list=lanes.get(id)??lane();
    if(list.items.length===0)list.owner=owner;
    else if(list.owner!==owner)hold(list,"away");
    list.items.push({key:inputRequestId(),draft,model:host.modelId()});
    lanes.set(id,list);update();
    if(host.draft.value===draft)host.setDraft(empty());
  }
  /** 老版 findBackendRunningTurnId：向服务端核实真正运行中的轮次。undefined 表示查询失败，
   *  不得当成「已结束」去新开轮次。 */
  async function runningTurnOf(id:number):Promise<number|null|undefined>{
    try{
      const turns=await api.listTurns(id);
      const running=turns.filter(t=>t.status==="running").sort((a,b)=>b.id-a.id)[0];
      return running?running.id:null;
    }catch{return undefined;}
  }
  async function inject(id:number,turn:number,draft:Draft):Promise<InjectionOutcome>{
    if(direct.has(id))return "not_sent";
    if(!canInject(draft)){
      say("立即补充支持文字及文件、目录、会话引用，其他内容请排队发送。",
          "Queue attachments and other extensions for the next turn.");
      return "not_sent";
    }
    if(draft.refs.length&&!draft.text.trim()){
      say("请补充引用说明后再发送。","Add a message for these references.");
      return "not_sent";
    }
    // 同一草稿每个轮次保留独立幂等号（包括原轮已结束后换轮的人工重试）。
    function ticketFor(target:number){
      let history=tickets.get(draft);
      if(!history||history.id!==id){history={id,turns:new Map()};tickets.set(draft,history);}
      let ticket=history.turns.get(target);
      if(!ticket){ticket={key:inputRequestId(),model:host.modelId()??undefined};history.turns.set(target,ticket);}
      return ticket;
    }
    async function push(target:number){
      const {key,model}=ticketFor(target);
      try{
        return receipt(await api.injectTurnInput(target,{
          request_id:key,content:draft.text.trim(),model_id:model,
          ...(draft.refs.length?{refs:draft.refs}:{}),
        }));
      }catch(error){
        const status=(error as {status?:number})?.status;
        if(draft.refs.length&&status&&[400,403,409,413,422,429].includes(status)){
          host.notify(error instanceof Error?error.message:"引用未发送，请核对后重试。");
          return "not_sent" as const;
        }
        return "unknown" as const;
      }
    }
    function finish(outcome:InjectionOutcome):InjectionOutcome{
      if(outcome==="accepted"&&active){
        if(state.sessionId!==id)delivered.set(draft,id);
        else if(host.draft.value===draft)host.setDraft(empty());
      }
      return outcome;
    }
    const deliveryKey=ticketFor(turn).key;
    // 原轮已结束后的查询/换轮/新建轮次也属于同一次投递，期间禁止再次提交。
    direct.set(id,deliveryKey);
    try{
      const outcome=await push(turn);
      if(outcome==="not_sent")return outcome;
      if(outcome==="accepted")return finish("accepted");
      if(!active||state.sessionId!==id)return outcome==="stopped"?"not_sent":"unknown";
      if(outcome==="stopped"){
        // 老版 chat.submission tryInjectToTurn：仅明确未接收才允许换轮或新建轮次。
        const next=await runningTurnOf(id);
        if(!active||state.sessionId!==id)return "not_sent";
        if(next===undefined){
          say("未能确认当前任务状态。请检查连接后再发送。",
              "Could not confirm the running task. Check the connection before resending.");
          return "not_sent";
        }
        if(next===turn){
          say("任务状态正在同步，请先核对会话再发送。",
              "The task state is still syncing. Review the conversation before resending.");
          return "not_sent";
        }
        if(next!=null){
          const retry=await push(next);
          if(retry==="not_sent")return retry;
          if(retry==="accepted")return finish("accepted");
          if(!active||state.sessionId!==id)return retry==="stopped"?"not_sent":"unknown";
          if(retry==="stopped"){
            // 两个轮次先后结束，此时不能猜第三个轮次是否已开始。
            say("任务已切换，请核对当前会话后再发送。",
                "The task changed. Review the conversation before resending.");
            return "not_sent";
          }
          say("发送未获确认，请先核对会话再决定是否重发。","Delivery was not confirmed. Check the conversation before retrying.");
          return "unknown";
        }
        // 后端已无运行中轮次：清掉陈旧的运行态，走新建轮次流程立即发出（老版同口径）。
        state.running=false;
        state.runId=null;
        let sent=false;
        try{
          // sendManual 返回 undefined 不是「没走」，不能再用 send 重投一次。
          const attempt=host.sendManual?host.sendManual(draft):host.send(draft);
          sent=(await attempt)===true;
        }catch{/* 未知回执保留草稿，不重投。 */}
        if(sent)return finish("accepted");
        if(active&&state.sessionId===id)say("发送未获确认，请先核对会话再决定是否重发。","Delivery was not confirmed. Check the conversation before retrying.");
        return "unknown";
      }
      say("发送未获确认，请先核对会话再决定是否重发。","Delivery was not confirmed. Check the conversation before retrying.");
      return "unknown";
    }finally{
      if(direct.get(id)===deliveryKey)direct.delete(id);
    }
  }
  function submit(reverse=false){
    if(locked()||!has(host.draft.value))return;
    if(!state.running){void host.send();return;}
    const id=state.sessionId,turn=state.runId;
    if(!id||!turn)return;
    if(immediate.value!==reverse)void inject(id,turn,host.draft.value);
    else append(id,turn,host.draft.value);
  }
  function key(e:KeyboardEvent){
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||e.key!=="Enter"||e.shiftKey)return;
    e.preventDefault();
    if(!e.repeat)submit(e.altKey);
  }

  async function deliver(id:number,list:Lane,item:Job){
    if(state.sessionId!==id||locked()||syncBlocked()||state.running||list.pending)return;
    // 文件选择只授权给入队时的模型。改变目标后即使再切回，仍需用户移回输入框、核对再发。
    if((item.draft.attachments.length||item.draft.refs.length)&&(item.changed||item.model!==host.modelId())){
      item.changed=true;
      list.pause="model";update();return;
    }
    const last=state.turns.at(-1)?.id??0;
    list.pending=item.key;
    update();
    let ok=false;
    try{ok=(await host.send(item.draft))===true;}catch{/* 未知回执保留原队列。 */}
    list.pending="";
    if(ok){
      list.items=list.items.filter(x=>x!==item);
      if(!list.items.length)lanes.delete(id);
      else if(state.sessionId===id&&list.pause!=="away"){
        const next=state.turns.find(t=>t.session_id===id&&!t.inherited&&t.id>last);
        list.owner=next?.id??null;
        list.pause=next?"":"unknown";
      }
    }else holdUnknown(list,item); // a model change is not a delivery receipt
    update();
    advance();
  }
  async function flushWhileRunning(id:number,turn:number,list:Lane,item:Job){
    if(list.pending)return;
    if(item.draft.refs.length&&(item.changed||item.model!==host.modelId())){
      hold(list,"model");update();
      say("模型已变化，请移回输入框核对引用后再发送。","The model changed. Review references in the composer.");
      return;
    }
    if(!canInject(item.draft)){
      say("含附件或扩展的消息请等待当前任务结束后发送。",
          "Wait for the current turn to finish for attachments and extensions.");
      return;
    }
    list.pending=item.key;
    update();
    let outcome:InjectionOutcome="unknown";
    try{outcome=await inject(id,turn,item.draft);}
    catch{/* An unexpected error is not a proven rejection. */}
    finally{
      list.pending="";
      if(outcome==="accepted"){
        list.items=list.items.filter(x=>x!==item);
        if(!list.items.length)lanes.delete(id);
      }else if(outcome==="unknown"){
        // Keep the uncertain job as the first review item (even if the user flushed a later job).
        // A completion/reconnect/model switch cannot transform an unknown receipt into a rejection.
        holdUnknown(list,item);
      }
      update();
      if(state.sessionId===id)advance();
    }
  }
  function resume(key:string){
    const id=state.sessionId,list=current(),item=list.items.find(x=>x.key===key);
    // Guard before changing the lane: a sync-blocked click may not unlock a later advance.
    // Unknown delivery needs explicit review/removal, never the direct flush button.
    if(!id||!item||locked()||list.pause==="unknown"||syncBlocked())return;
    // plan-1223-parity-fixes-1：运行中点击排队项「立即发送」按老版 flushQueuedInput 直接注入当前轮次。
    if(state.running){
      if(state.runId!=null)void flushWhileRunning(id,state.runId,list,item);
      return;
    }
    list.pause="";
    void deliver(id,list,item);
  }
  function alter(key:string,op:"up"|"down"|"restore"|"remove"){
    const id=state.sessionId,list=current();
    if(!id||locked())return;
    if(list.pause==="unknown"&&(op==="up"||op==="down"))return; // keep the review marker on its item
    const i=list.items.findIndex(x=>x.key===key);
    if(i<0)return;
    const item=list.items[i];
    if(op==="restore"){
      if(has(host.draft.value)){
        say("先处理输入框中的草稿。","Finish your current draft first.");return;
      }
      host.setDraft(item.draft);
      window.dispatchEvent(new Event("chatcoder:focus-composer"));
    }
    const reviewedUnknownHead=list.pause==="unknown"&&i===0&&(op==="restore"||op==="remove");
    list.items.splice(i,1);
    if(op==="up"||op==="down")list.items.splice(Math.max(0,i+(op==="up"?-1:1)),0,item);
    if(!list.items.length)lanes.delete(id);
    else if(reviewedUnknownHead)list.pause="away"; // explicit review permits manual flush of other items, never auto-advance
    update();
  }
  function advance(){
    const id=state.sessionId,list=id&&lanes.get(id);
    if(!list||!list.items.length||list.pending||list.pause||!active)return;
    // plan-20261218-w04: 重连补读未完成或处于只读恢复态时禁止自动续发排队消息。
    if(host.syncBlocked?.()){list.pause="away";update();return;}
    const turn=state.turns.find(t=>t.session_id===id&&t.id===list.owner&&!t.inherited);
    if(host.stopping.value||turn&&["cancelled","interrupted","failed","blocked"].includes(turn.status)){
      list.pause="ended";update();return;
    }
    if(locked())return;
    if(state.running){
      if(state.runId&&list.owner!==state.runId){list.pause="away";update();}
      return;
    }
    if(turn?.status!=="completed"||state.turns.at(-1)?.id!==list.owner){
      list.pause="away";update();return;
    }
    void deliver(id,list,list.items[0]);
  }
  function pauseForReset(id:number|null){
    if(id==null)return;
    const list=lanes.get(id);
    if(list&&list.items.length&&!list.pause){list.pause="away";update();}
  }
  watch(host.modelId,model=>{
    const list=current();
    let changed=false;
    for(const job of list.items){
      if((job.draft.attachments.length||job.draft.refs.length)&&job.model!==model&&!job.changed){
        job.changed=true;changed=true;
      }
    }
    if(changed){hold(list,"model");update();}
  },{flush:"sync"});
  watch([()=>state.sessionId,host.draft],([id,draft])=>{
    if(id!==null&&delivered.get(draft)===id)host.setDraft(empty());
  },{flush:"post"});
  watch(()=>state.sessionId,(_,old)=>{
    const list=old&&lanes.get(old);
    if(list){hold(list,"away");update();}
  },{flush:"sync"});
  watch([()=>state.turns,()=>state.running,()=>state.runId,host.busy,host.waiting,
    host.decisionPending,host.uploading,host.stopping,delivering],advance,{flush:"post"});
  return {view,en,label,key,submit,resume,alter,pauseForReset,locked,syncBlocked,delivering,running:()=>state.running};
}
export type NativeQueueControl=ReturnType<typeof useNativeQueue>;
