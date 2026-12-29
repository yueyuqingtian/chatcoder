/** 会话内查找：不抢输入焦点，也不把远端结果直接并入当前分页。 */
import {useTemplateRef,nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {type InputInst} from "naive-ui";
import {api} from "../../../client/src/api/client";
import type {NativeTranscriptModel} from "./types";
import type {useReading} from "./scroll";
import {textOf} from "./records";

export function useTranscriptFind(read:()=>NativeTranscriptModel,viewport:ReturnType<typeof useReading>){
  const showing=ref(false),query=ref(""),input=useTemplateRef<InputInst>("queryInput");
  const matches=shallowRef<number[]>([]),ordinal=ref(-1),hit=ref<number>();
  const pending=ref(false),locating=ref(false),failed=ref(false),missing=ref(false);
  const before=ref<number|null>(null);
  let activator:HTMLElement|undefined;
  let controller:AbortController|undefined,move:AbortController|undefined;
  let timer=0;
  function reset(){
    if(timer)window.clearTimeout(timer);
    timer=0;
    viewport.interruptRecall();
    controller?.abort();move?.abort();
    matches.value=[];before.value=null;ordinal.value=-1;hit.value=undefined;
    pending.value=locating.value=failed.value=missing.value=false;
  }
  function focusable(){
    const el=viewport.flow.value;
    return !!el&&el.isConnected&&el.ownerDocument.visibilityState==="visible"&&el.ownerDocument.hasFocus()&&
      !el.closest("[hidden],[inert],[aria-hidden='true']");
  }
  function close(returnFocus=true){
    showing.value=false;query.value="";reset();
    const target=activator;
    activator=undefined;
    const scope=read().findScope,sid=read().sessionId;
    scope?.accept("");
    if(returnFocus)void nextTick(()=>{
      if(scope!==read().findScope||sid!==read().sessionId||!focusable())return;
      (target?.isConnected&&!target.closest("[hidden],[inert],[aria-hidden='true']")?target:viewport.flow.value)?.focus({preventScroll:true});
    });
  }
  function open(origin?:HTMLElement|null,trusted=true){
    const scope=read().findScope,sid=read().sessionId;
    if(scope===null)return;
    // plan-20261218-v76: 搜索打开时必须先同步撤回 provisional recall，再推进 browse intent，防止旧回执留存或抢焦点。
    viewport.interruptRecall();
    read().onBrowse?.(trusted);
    if(origin)activator=origin;
    else if(!showing.value&&document.activeElement instanceof HTMLElement)activator=document.activeElement;
    showing.value=true;
    void nextTick(()=>{
      if(scope!==read().findScope||sid!==read().sessionId||!showing.value||!focusable())return;
      input.value?.focus();input.value?.select();
    });
  }
  function shortcut(e:KeyboardEvent){
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||!viewport.flow.value?.isConnected)return;
    if(!read().embedded&&e.target instanceof Element&&e.target.closest("[data-native-embedded]"))return;
    if(read().findScope===null)return;
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="f"&&!e.altKey&&!e.shiftKey){
      if(document.querySelector('[role="dialog"][aria-modal="true"]'))return;
      e.preventDefault();
      if(read().findScope)e.stopPropagation();
      open(undefined,e.isTrusted);
    }else if(showing.value&&e.key==="Escape"){
      e.preventDefault();e.stopPropagation();close();
    }
  }
  onBeforeUnmount(reset);
  watch([()=>read().sessionId,()=>read().findScope],()=>close(false),{flush:"sync"});

  function local(){
    const model=read(),needle=query.value.trim().toLowerCase();
    const ids:number[]=[];
    for(const row of model.messages){
      if(row.thread_id!=null||row.session_id!==model.sessionId)continue;
      const output=row.content?.output;
      const value=textOf(row)||(typeof output==="string"?output:"");
      if(value.toLowerCase().includes(needle))ids.push(row.id);
    }
    return ids;
  }

  async function locate(n:number){
    move?.abort();
    const at=matches.value[n];
    if(!at)return;
    viewport.interruptRecall();
    const signal=(move=new AbortController()).signal;
    const model=read(),id=model.sessionId,scope=model.findScope;
    if(scope===null)return;
    const current=()=>!signal.aborted&&id===read().sessionId&&scope===read().findScope;
    const visibleItem=()=> (!scope||scope.hasItem(at)) &&
      read().messages.some(m=>m.id===at&&m.session_id===id&&m.thread_id==null);
    ordinal.value=n;
    hit.value=undefined;
    locating.value=true;missing.value=false;
    try{
      if(!visibleItem()){
        if(!await (scope?scope.window(at,signal):model.onWindow?.(at,signal))){
          if(current())missing.value=true;
          return;
        }
        await nextTick();
      }
      if(!current())return;
      if(!visibleItem()||!viewport.jumpTo(at,false)){missing.value=true;return;}
      hit.value=at;
    }catch{if(current())missing.value=true;}
    finally{if(current())locating.value=false;}
  }
  async function search(older=false,backwards=false){
    const term=query.value.trim();
    const model=read(),sid=model.sessionId,scope=model.findScope;
    if(!term||sid==null||scope===null)return;
    if(scope){move?.abort();locating.value=false;}
    if(timer)window.clearTimeout(timer);
    timer=0;
    viewport.interruptRecall();
    controller?.abort();
    const signal=(controller=new AbortController()).signal;
    const current=()=>!signal.aborted&&sid===read().sessionId&&scope===read().findScope;
    const cursor=older?before.value??undefined:undefined;
    if(scope&&((older&&cursor==null)||!scope.accept(term)))return;
    failed.value=false;
    pending.value=true;
    try{
      if(scope||(model.onWindow&&(model.more||model.newer||older))){
        const response=await (scope?scope.search(term,signal,cursor):api.searchMessages(sid,term,undefined,signal,cursor));
        if(!current())return;
        if(!Array.isArray(response.items))throw Error();
        const ids=new Set(cursor?matches.value:[]);
        let least=Infinity;
        for(const row of response.items){
          const id=row?.id;
          if(Number.isSafeInteger(id)&&id>0&&(cursor==null||id<cursor)){ids.add(id);least=Math.min(least,id);}
        }
        const next=response.before_id;
        const nextBefore=response.has_more&&next!=null&&Number.isSafeInteger(next)&&next>0&&
          (cursor==null||next<cursor)&&(!scope||next===least)?next:null;
        // Invalid or empty older pages cannot move this reader to another previous hit.
        if(scope&&older&&(!Number.isFinite(least)||(response.has_more&&!nextBefore))){
          before.value=null;
          return;
        }
        matches.value=[...ids].sort((a,b)=>a-b);
        before.value=nextBefore;
      }else matches.value=local();
    }catch{
      if(!current())return;
      failed.value=true;
      if(!older)matches.value=local();
    }finally{if(current())pending.value=false;}
    if(!current()||!matches.value.length)return;
    if(cursor&&hit.value!=null){
      const at=matches.value.indexOf(hit.value);
      ordinal.value=at;
      if(at>0)void locate(at-1);
    }else void locate(backwards?matches.value.length-1:0);
  }
  function change(value:string){
    reset();
    query.value=value;
    const term=value.trim(),scope=read().findScope;
    if(scope===null||(scope&&!scope.accept(term))||!term)return;
    pending.value=true;
    timer=window.setTimeout(()=>void search(),170);
  }
  function step(direction:number){
    if(timer){void search(false,direction<0);return;}
    if(pending.value)return;
    const n=matches.value.length;
    if(n)void locate((Math.max(0,ordinal.value)+direction+n)%n);
  }
  function enter(e:KeyboardEvent){
    if(e.isComposing||e.keyCode===229||e.key!=="Enter")return;
    e.preventDefault();e.stopPropagation();step(e.shiftKey?-1:1);
  }
  return {open,shortcut,hit,showing,query,change,enter,pending,locating,ordinal,matches,before,step,close,failed,missing,search};
}
