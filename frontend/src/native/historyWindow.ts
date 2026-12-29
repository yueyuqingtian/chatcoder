/** plan-tr23-1 索引与搜索定位要接回原消息流，独立书签保留可撤销的临时窗口。 */
import { computed,ref,shallowRef } from "vue";
import { api,type MessagePage,type MessageOut } from "../../../client/src/api/client";
import {get} from "../../../client/src/api/client.transport";
import type {TurnOut} from "@chatcoder/shared";
import type { NativeStreamState } from "../native-stream/types";
import {readBookmarkPage,readingBookmarkTurn,type ReadingBookmark,type ReadingResume} from "../native-stream/readingPosition";

interface Window {
  rows: readonly MessageOut[];
  before:number|null;
  after:number|null;
  more:boolean;
  newer:boolean;
  bookmark?:Readonly<{message:MessageOut;turn:TurnOut}>;
}
function union(a:readonly MessageOut[],b:readonly MessageOut[]){
  const byId=new Map(a.map(m=>[m.id,m]));
  for(const msg of b)byId.set(msg.id,msg);
  return Array.from(byId.values()).sort((x,y)=>x.id-y.id);
}
function read(page:MessagePage,id:number):Window {
  const own=(m:MessageOut)=>m.session_id===id&&m.thread_id==null;
  const rows=page.items.filter(own);
  const before=page.before_id??rows[0]?.id??null,after=page.after_id??rows.at(-1)?.id??null;
  return {rows:union((page.context??[]).filter(own),rows),before,after,
    more:!!page.has_before&&before!==null,newer:!!page.has_after&&after!==null};
}
export function useHistoryWindow(state:NativeStreamState,report:(e:unknown)=>void,
  acceptedItems?:(items:readonly MessageOut[],session:number)=>void,
  startProof?:(session:number)=>((items:readonly MessageOut[])=>void)|undefined,
  startBookmarkProof?:(session:number)=>((items:readonly MessageOut[])=>void)|undefined,
  timeline?:{head():number|null; prepend(before:number,more:boolean):void}){
  const slice=shallowRef<Window|null>(null);
  const bookmarkParked=ref(false);
  const bookmarkWindow=computed(()=>!!slice.value?.bookmark||bookmarkParked.value);
  function finishBookmarkHold(){bookmarkParked.value=false;}
  const earlier=ref(false),later=ref(false);
  let epoch=0,intent=0,bookmarkRun=0,req:AbortController|undefined;
  const tailRequest=ref(0);
  function onBrowse(trusted=false){
    intent++;
    // plan-20261218-v76: 撤销 provisional 书签后会用 bookmarkParked 暂压自动补页，避免视觉回退滚动时误触发；
    // 回到普通视图后的首次真实浏览须解除该暂压，已确认的深页书签专窗则保持阻断自动补页。
    if(trusted&&!slice.value?.bookmark)finishBookmarkHold();
  }
  const newest=computed(()=>state.messages.at(-1)?.id??0);
  const gap=computed(()=>!!slice.value&&(slice.value.newer||newest.value>(slice.value.after??0)));
  const rows=computed(()=>slice.value?.rows??state.messages);
  function cancel(){
    epoch++;req?.abort();req=undefined;
    earlier.value=later.value=false;
  }
  function latest(){cancel();slice.value=null;finishBookmarkHold();}
  async function locate(id:number,signal?:AbortSignal){
    const sid=state.sessionId;
    if(sid===null||!Number.isSafeInteger(id)||id<1||signal?.aborted)return false;
    cancel();
    const order=epoch,controller=req=new AbortController();
    const noteProof=startProof?.(sid),noteBookmark=startBookmarkProof?.(sid);
    const start=Math.min(id,slice.value?.before??id);
    // 只以之前取到的正文游标为连接点。context 可能是一条远在页外的工具调用。
    const end=Math.max(id,timeline?.head()??newest.value);
    const valid=()=>epoch===order&&!controller.signal.aborted&&sid===state.sessionId;
    later.value=true;
    const abort=()=>controller.abort();
    signal?.addEventListener("abort",abort,{once:true});
    try{
      const pages:MessagePage[]=[];
      let after:number|undefined;
      let first:Window|undefined;
      let found=false;
      // 分批读取，全部核对后只替换一次大数组，避免每页重新排版和移动阅读位置。
      do {
        const key = after==null ? {around_id:start} : {after_id:after};
        const page:MessagePage=await api.messagePage(sid,{...key,limit:200},controller.signal);
        if(!valid())return false;
        const batch=read(page,sid);
        if(!page.items.length||batch.after==null||page.items.at(-1)?.id!==batch.after||
          page.items.some((m,i)=>m.session_id!==sid||m.thread_id!=null||!Number.isSafeInteger(m.id)||
            m.id<=(i?page.items[i-1].id:after??0)))throw Error("消息游标未前进，已保留原阅读位置");
        first??=batch;
        pages.push(page);
        found||=page.items.some(m=>m.id===id);
        after=batch.after;
        if(after<end&&!batch.newer)throw Error("历史消息已变化，请重新定位");
      } while(after<end);
      if(!valid()||!found||!first.before)return false;
      const incoming=new Map<number,MessageOut>();
      for(const page of pages){
        for(const row of page.context??[]){
          if(row.session_id===sid&&row.thread_id==null&&!incoming.has(row.id))incoming.set(row.id,row);
        }
        for(const row of page.items)incoming.set(row.id,row);
        acceptedItems?.(page.items,sid);
        noteProof?.(page.items);
        noteBookmark?.(page.items);
      }
      state.messages=union([...incoming.values()],state.messages);
      timeline?.prepend(first.before,first.more);
      slice.value=null;
      finishBookmarkHold();
      return true;
    }catch(e){
      if(order===epoch&&!controller.signal.aborted)report(e);
      return false;
    }finally{
      signal?.removeEventListener("abort",abort);
      if(order===epoch){req=undefined;later.value=false;}
    }
  }
  /** A bookmark prepares off-screen. It cannot preempt ordinary history or replace the view on a partial receipt. */
  async function locateBookmark(spot:ReadingBookmark,signal:AbortSignal,owns:()=>boolean,
    resolveTurn:(message:MessageOut,current:()=>boolean)=>Promise<TurnOut|undefined>,
    confirmTurn:(message:MessageOut,turn:TurnOut)=>boolean,
    beforeCommit:(receipt:ReadingResume)=>boolean):Promise<ReadingResume|undefined>{
    const sid=state.sessionId;
    if(sid===null||!Number.isSafeInteger(sid)||sid<1||!Number.isSafeInteger(spot.id)||spot.id<1||
        signal.aborted||!owns()||req)return;
    const visit=++bookmarkRun,currentEpoch=epoch,priorIntent=++intent,prior=slice.value;
    const noteBookmark=startBookmarkProof?.(sid);
    const live=()=>!signal.aborted&&owns()&&visit===bookmarkRun&&currentEpoch===epoch&&sid===state.sessionId&&!req;
    const current=()=>live()&&prior===slice.value&&priorIntent===intent;
    try{
      const path="/turns/sessions/"+sid+"/messages/page?around_id="+spot.id+"&limit=100";
      const raw=await get<unknown>(path,signal,{verifyCurrent:current});
      if(!current())return;
      const result=readBookmarkPage(raw,spot,sid);
      if(!result)return;
      const turn=await resolveTurn(result.message,current);
      if(!current()||!readingBookmarkTurn(result.message,turn)||!confirmTurn(result.message,turn))return;
      const next:Window={...read(result.page,sid),bookmark:{message:result.message,turn}};
      let provisional=true;
      const hasSlot=()=>provisional&&visit===bookmarkRun&&currentEpoch===epoch&&sid===state.sessionId&&
        !req&&slice.value===next&&intent===priorIntent;
      const receipt:ReadingResume={message:result.message,turn,confirm(){
        if(!hasSlot()||!live())return false;
        provisional=false;
        return true;
      },undo(){
        // Even a blurred or aborted click may retract its own exact provisional slot, never a newer window.
        if(!hasSlot())return false;
        provisional=false;
        bookmarkParked.value=true;
        slice.value=prior;
        return true;
      }};
      if(!beforeCommit(receipt)||!current())return;
      noteBookmark?.(result.page.items);
      slice.value=next;
      return receipt;
    }catch{/* A bookmark is advisory; errors must not alter the ordinary window or retry. */}
  }
  async function extend(forward:boolean){
    const window=slice.value,sid=state.sessionId;
    if(sid===null||!window||req||!(forward?gap.value:window.more))return;
    const cursor=forward?window.after:window.before;
    if(cursor===null)return;
    const order=epoch,controller=req=new AbortController();
    const noteProof=startProof?.(sid),noteBookmark=startBookmarkProof?.(sid);
    const loading=forward?later:earlier;
    loading.value=true;
    try{
      const key=forward?{after_id:cursor}:{before_id:cursor};
      const page=await api.messagePage(sid,{...key,limit:100},controller.signal);
      if(order!==epoch||sid!==state.sessionId||controller.signal.aborted||window!==slice.value)return;
      const incoming=read(page,sid);
      const ordinary=window.bookmark?{...window,bookmark:undefined}:window;
      if(forward){
        if(incoming.after===null||incoming.after<=cursor){
          // 即使尾页暂时落后于 WS，也决不自动填补缺口。
          slice.value={...window,newer:false};return;
        }
        acceptedItems?.(page.items,sid);
        noteProof?.(page.items);
        noteBookmark?.(page.items);
        slice.value={...ordinary,after:incoming.after,newer:incoming.newer,
          rows:union(window.rows,incoming.rows)};
        finishBookmarkHold();
      }else{
        if(incoming.before===null||incoming.before>=cursor){
          slice.value={...window,more:false};return;
        }
        acceptedItems?.(page.items,sid);
        noteProof?.(page.items);
        noteBookmark?.(page.items);
        slice.value={...ordinary,before:incoming.before,more:incoming.more,
          rows:union(incoming.rows,window.rows)};
        finishBookmarkHold();
      }
    }catch(e){if(order===epoch&&!controller.signal.aborted)report(e);}
    finally{if(order===epoch){req=undefined;loading.value=false;}}
  }
  function patchLoadedMessage(row:MessageOut){
    const current=slice.value;
    if(current&&row.session_id===state.sessionId&&current.rows.some(m=>m.id===row.id))
      slice.value={...current,rows:current.rows.map(m=>m.id===row.id?row:m)};
  }
  function returnAfterSend(){
    // 主列表也可能已加载原题；此时 null 代表当前列表，并不代表没有阅读位置。
    const active=slice.value,stamp=epoch,browse=intent,sid=state.sessionId;
    return ()=>{
      if(sid!=null&&sid===state.sessionId&&active===slice.value&&stamp===epoch&&!req&&browse===intent){
        latest();
        tailRequest.value++;
      }
    };
  }
  return {slice,rows,earlier,later,gap,latest,locate,locateBookmark,extend,patchLoadedMessage,returnAfterSend,tailRequest,onBrowse,
    bookmarkWindow,finishBookmarkHold};
}
