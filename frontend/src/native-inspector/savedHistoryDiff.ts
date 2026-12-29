import { readonly, shallowRef, toRaw, watch, type Ref } from "vue";
import type { NativeScope } from "../native/scope";

export type SavedHistoryKey=Readonly<{
  projectId:number;sessionId:number;turnId:number;messageId:number;callKey:string;
}>;
export type SavedHistoryLine=Readonly<{
  type:"ctx"|"add"|"del";text:string;old_no:number|null;new_no:number|null;
}>;
export type SavedHistoryDiff=Readonly<{
  path:string;action:"added"|"modified"|"deleted";lines:readonly SavedHistoryLine[];
  truncated:boolean;additions:number;deletions:number;
}>;
export type SavedHistoryPrepared=Readonly<{
  current():boolean;read(signal:AbortSignal):Promise<SavedHistoryDiff|null>;
  title?(guard:()=>boolean):SavedHistoryPrepared|undefined;
}>;
export type SavedHistoryPrepare=(key:SavedHistoryKey)=>SavedHistoryPrepared|undefined;
export type SavedHistoryView=Readonly<{
  serial:number;phase:"loading"|"ready"|"unavailable";diff?:SavedHistoryDiff;
}>;
type Ticket={serial:number;key:SavedHistoryKey;panelRev:number|undefined;controller:AbortController;
  proof:SavedHistoryPrepared;origin:Element|null;proofStop?:()=>void;started:boolean;wait?:ReturnType<typeof setTimeout>;visible?:()=>boolean;deadline:number;viaTitle?:true};
type Workbench={id:number;ticket?:Ticket;prepare?:SavedHistoryPrepare;view:Ref<SavedHistoryView|null>;stop?:()=>void};
const slots=new WeakMap<NativeScope,Workbench>();
const none=readonly(shallowRef<SavedHistoryView|null>(null));
const positive=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
function good(k:SavedHistoryKey){
  return !!k&&typeof k==="object"&&positive(k.projectId)&&positive(k.sessionId)&&positive(k.turnId)&&positive(k.messageId)&&
    typeof k.callKey==="string"&&k.callKey.length>0&&k.callKey.length<=128&&k.callKey===k.callKey.trim()&&
    new TextEncoder().encode(k.callKey).length<=128&&!/[\x00-\x1f\x7f-\x9f]/u.test(k.callKey);
}
function same(a:SavedHistoryKey,b:SavedHistoryKey){
  return a.projectId===b.projectId&&a.sessionId===b.sessionId&&a.turnId===b.turnId&&a.messageId===b.messageId&&a.callKey===b.callKey;
}
function owned(s:NativeScope,k:SavedHistoryKey){
  return s.route==="chat"&&s.projectId===k.projectId&&s.sessionId===k.sessionId;
}
function slot(scope:NativeScope){
  const key=toRaw(scope);
  let x=slots.get(key);
  if(!x){x={id:0,view:shallowRef(null)};slots.set(key,x);}
  return x;
}
function clear(x:Workbench){
  const t=x.ticket;
  x.ticket=undefined;
  t?.proofStop?.();clearTimeout(t?.wait);t?.controller.abort();
  x.view.value=null;
}
function proofAlive(t:Ticket){
  try{return t.proof.current();}catch{return false;}
}
function loseProof(x:Workbench,t:Ticket){
  if(x.ticket!==t||t.controller.signal.aborted)return;
  t.proofStop?.();clearTimeout(t.wait);t.controller.abort();
  // 同一右栏保留明确空态，不能把“证据丢失”偷偷换成实时文件。
  x.view.value={serial:t.serial,phase:"unavailable"};
}

/** 只有工作台的历史读取器能登记准备函数。视图请求不能注入文件路径、响应或替代加载器。 */
export function registerSavedHistoryReader(scope:NativeScope,prepare:SavedHistoryPrepare){
  const x=slot(scope);
  x.stop?.();clear(x);x.prepare=prepare;
  const stop=watch(
    ()=>[scope.route,scope.projectId,scope.sessionId,scope.panel,scope.panelRequest?.sequence] as const,
    ()=>{
      const t=x.ticket;
      if(t&&(!owned(scope,t.key)||scope.panel!=="files"||t.panelRev!==scope.panelRequest?.sequence))clear(x);
    },{flush:"sync"},
  );
  x.stop=stop;
  return ()=>{
    if(x.stop!==stop)return;
    x.stop=undefined;x.prepare=undefined;stop();clear(x);
  };
}

/** 入口只从经过中央历史认证的显式点击调用；普通 Files 请求仍走原链。 */
export function openSavedHistoryDiff(scope:NativeScope,key:SavedHistoryKey){
  if(!good(key)||!owned(scope,key))return false;
  const x=slots.get(toRaw(scope));
  if(!x?.prepare)return false;
  if(x.ticket&&same(x.ticket.key,key)&&x.view.value?.phase!=="unavailable")return true;
  const captured=Object.freeze({projectId:key.projectId,sessionId:key.sessionId,turnId:key.turnId,
    messageId:key.messageId,callKey:key.callKey});
  let proof:SavedHistoryPrepared|undefined;
  try{proof=x.prepare(captured);}catch{return false;}
  if(!proof)return false;
  const t:Ticket={
    serial:++x.id,key:captured,panelRev:scope.panelRequest?.sequence,
    controller:new AbortController(),proof,started:false,deadline:performance.now()+15_000,origin:typeof document==="undefined"?null:document.activeElement,
  };
  if(!proofAlive(t))return false;
  clear(x);x.ticket=t;x.view.value={serial:t.serial,phase:"loading"};
  scope.openPanel("files");
  if(x.ticket!==t||!owned(scope,captured)||scope.panel!=="files"){if(x.ticket===t)clear(x);return false;}
  observeProof(x,t);
  // 窄窗暂藏只保留短时身份，不拉正文也不跟着导航自动重开。
  t.wait=setTimeout(()=>{if(!t.started)loseProof(x,t);},15_000);
  return true;
}
function observeProof(x:Workbench,t:Ticket){
  t.proofStop?.();
  t.proofStop=watch(()=>proofAlive(t),ok=>{if(!ok)loseProof(x,t);},{flush:"sync"});
}
/** 只有真实标题按钮在旧窄栏全屏分支，能把未读选择移交给即将显示的同一文件面板。 */
export function openSavedHistoryThroughTitle(scope:NativeScope,event:MouseEvent|undefined,open:()=>void){
  const x=slots.get(toRaw(scope)),t=x?.ticket;
  const button=event?.currentTarget;
  const valid=!!x&&!!t&&!!event?.isTrusted&&event.type==="click"&&event.button===0&&
    button instanceof HTMLButtonElement&&button.isConnected&&button.matches(".wc-slot-panel .wc-btn")&&
    button.getAttribute("aria-expanded")==="false"&&!button.closest("[inert]")&&
    !scope.full&&scope.panel==="files"&&owned(scope,t.key)&&!t.started&&!t.viaTitle&&
    !t.controller.signal.aborted&&scope.panelRequest?.sequence===t.panelRev&&
    performance.now()<t.deadline&&proofAlive(t);
  if(!valid||!x||!t){open();return;}
  const state=shallowRef<"opening"|"open"|"retired">("opening");
  // opening 发生在同步真事件内；成功后不得接受关闭再重开的全屏。
  const guard=()=>!t.controller.signal.aborted&&x.ticket===t&&owned(scope,t.key)&&
    scope.panel==="files"&&scope.panelRequest?.sequence===t.panelRev&&
    (state.value==="opening"||(state.value==="open"&&scope.full));
  let next:SavedHistoryPrepared|undefined;
  try{next=t.proof.title?.(guard);}catch{/* 阅读证明不足，沿用默认拒绝 */}
  if(!next){open();return;}
  t.proof=next;t.viaTitle=true;observeProof(x,t);
  try{open();}finally{
    state.value=scope.full?"open":"retired";
    if(!proofAlive(t))loseProof(x,t);
  }
}
/** 右栏确实显示时才发历史 GET，且同一次点击最多读取一次。 */
export function beginSavedHistoryDiff(scope:NativeScope,serial:number,visible:()=>boolean){
  const x=slots.get(toRaw(scope)),t=x?.ticket;
  if(!x||!t||t.serial!==serial||t.controller.signal.aborted||
      !owned(scope,t.key)||scope.panel!=="files")return false;
  t.visible=visible;
  if(!visibleNow(t)){if(t.started)loseProof(x,t);return false;}
  if(t.started)return false;
  if(performance.now()>=t.deadline){loseProof(x,t);return false;}
  clearTimeout(t.wait);t.started=true;void load(x,t);return true;
}
function visibleNow(t:Ticket){
  try{return !!t.visible?.();}catch{return false;}
}
async function load(x:Workbench,t:Ticket){
  if(!proofAlive(t)||!visibleNow(t)){loseProof(x,t);return;}
  let diff:SavedHistoryDiff|null;
  try{diff=await t.proof.read(t.controller.signal);}catch{diff=null;}
  if(x.ticket!==t||t.controller.signal.aborted)return;
  // 不能等 ResizeObserver 才作废：回执可能抢在缩窄通知前到达。
  if(!proofAlive(t)||!visibleNow(t)||!diff){loseProof(x,t);return;}
  x.view.value={serial:t.serial,phase:"ready",diff};
}
export function savedHistoryView(scope:NativeScope){
  // 即使组件先懒加载、认证读取器后挂载，也观察同一槽位，不调用任何活文件 API。
  return scope?readonly(slot(scope).view):none;
}
export function closeSavedHistoryDiff(scope:NativeScope,serial:number){
  const x=slots.get(toRaw(scope));
  if(!x||x.ticket?.serial!==serial)return false;
  clear(x);return true;
}
export function focusSavedHistoryEntry(scope:NativeScope,serial:number,button:HTMLElement){
  const x=slots.get(toRaw(scope)),t=x?.ticket;
  if(t?.serial===serial&&!t.viaTitle&&button.isConnected&&button.getClientRects().length>0&&!button.closest("[inert]")&&
      (document.activeElement===t.origin||document.activeElement===document.body))
    button.focus({preventScroll:true});
}
