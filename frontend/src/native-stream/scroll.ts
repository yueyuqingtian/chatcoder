import { createLayoutBatcher, motion } from "../core-plugins/motion";
import { frames } from "../core-plugins/scheduler";
import { computed, markRaw, onBeforeUnmount, onMounted, ref, shallowRef, watch, nextTick, useTemplateRef } from "vue";
import type { NativeTranscriptModel } from "./types";
import { collectRows, publicMessage, type Row } from "./records";
import type { MessageOut,TurnOut } from "@chatcoder/shared";
import { forgetReading,matchesBookmark,readBookmark,readingBookmarkTurn,recallReading,rememberBookmark,rememberReading,readingTurn,sameVerifiedTurn,
  type ReadingBookmark,type ReadingPositionPort,type ReadingResume } from "./readingPosition";
import { Heights } from "./window";
import { alignScrollAnchor, applyPendingMeasures, captureScrollAnchor, type ScrollAnchor } from "./scrollAnchor";

type WindowSlice = { rows: readonly Row[]; first: number; above: number; below: number; tail: boolean };
type LayoutBatcher = ReturnType<typeof createLayoutBatcher>;
export function useReading(read: () => NativeTranscriptModel, sharedBatcher?: LayoutBatcher) {
  const flow = useTemplateRef<HTMLElement>("flow");
  const overflowing=ref(false);
  const following = ref(true), unread = ref(false), marker = ref(0);
  const rows = shallowRef<readonly Row[]>([]);
  const view = shallowRef<WindowSlice>(markRaw({ rows: markRaw([]), first: 0, above: 0, below: 0, tail: true }));
  const measured = new Map<string, number>();
  // 与 immediate watch 共用，需在 watch 声明前初始化，切会话时同步清空待写快照。
  const measures = new Map<string, { el: HTMLElement; size: number }>();
  const pendingMeasures = new Map<string, { el: HTMLElement; size: number }>();
  let viewportChanged = false, pendingRootChanged = false, pendingWidth = 0;
  let index = new Heights([], measured);
  let observer: ResizeObserver | undefined;
  const batcher = sharedBatcher ?? createLayoutBatcher({ isFrozen: () => motion.isActive() });
  const ownsBatcher = !sharedBatcher;
  const measureReadKey = Symbol("transcript-measure-read");
  const measureWriteKey = Symbol("transcript-measure-write");
  const rootResizeKey = Symbol("transcript-root-resize");
  let stopRootResize: (() => void) | undefined;
  let stopMotion: (() => void) | undefined;
  const mounted = new Map<string, HTMLElement>();
  let lastWidth = 0, revision = 0, scrollFrame = 0, pinFrame = 0, earlierFrame = 0;
  let pageVisit = 0, paging = false;
  let touchY = 0, previousTop = 0, promisedTop: number | null = null, pendingAdjustTop: number | null = null;
  let pendingAnchor: ScrollAnchor | undefined, pendingSkipKeys: Set<string> | null = null, anchorRevision = 0;
  let clickedRowKey: string | undefined;
  let disposed = false;
  // 顶端按钮消失会让原首行的相对偏移变成负数。前插期间仍要以这条实际读到的旧行作锚，
  // 而不是改以尚未测量的上一条作锚；用户自行滚动或换会话则立即释放。
  let retained: {key:string;offset:number} | undefined;
  function clearAnchor() { pendingAnchor = undefined; pendingSkipKeys = null; pendingAdjustTop = null; anchorRevision++; }
  function scheduleAnchorAlign(anchor?: ScrollAnchor, skipKeys?: Set<string>) {
    if (following.value || bookmarkVisual || recallPreview || disposed) return;
    if (!pendingAnchor && anchor) { pendingAnchor = anchor; pendingSkipKeys = skipKeys ?? null; }
    else if (!skipKeys) pendingSkipKeys = null;
    const stamp = ++anchorRevision;
    void nextTick(() => {
      if (disposed || stamp !== anchorRevision || following.value || bookmarkVisual || recallPreview) return;
      const saved = pendingAnchor, skip = pendingSkipKeys ?? undefined;
      pendingAnchor = undefined; pendingSkipKeys = null;
      const el = flow.value;
      if (!el || !el.clientHeight) return;
      previousTop = alignScrollAnchor(el, saved, mounted, index, measured, skip);
      overflowing.value = el.scrollHeight > el.clientHeight + 3;
    });
  }
  function slice(top?: number,recallPreview=false,skipAnchor=false) {
    const el = flow.value, total = rows.value.length;
    const available = el?.clientHeight || 800;
    const length = index.before(total),follow=following.value&&!recallPreview;
    const start = follow ? Math.max(0, length - available) : top ?? el?.scrollTop ?? 0;
    const extra=frames.pressure()?1:3;
    const first = Math.max(0, index.at(start) - extra);
    const end = follow ? total : Math.min(total, index.at(start + available) + 1 + extra);
    const above = index.before(first), below = length - index.before(end);
    marker.value = follow ? Math.max(0, total - 1) : index.at(start + available / 3);
    const previous=view.value;
    if(previous.first===first && previous.above===above && previous.below===below && previous.tail===(end===total)
        && previous.rows.length===end-first && previous.rows.every((row,i)=>row===rows.value[first+i])) return;
    const needAnchor = !follow && !skipAnchor && !bookmarkVisual && !recallPreview &&
      top == null && pendingAdjustTop == null && promisedTop == null &&
      (previous.first !== first || previous.above !== above);
    const anchor = needAnchor ? (pendingAnchor ?? captureScrollAnchor(flow.value, mounted, false)) : undefined;
    const skipKeys = anchor && !pendingAnchor ? new Set(mounted.keys()) : undefined;
    view.value = markRaw({ rows: markRaw(rows.value.slice(first, end)), first, above, below, tail: end === total });
    if (anchor) scheduleAnchorAlign(anchor, skipKeys);
  }
  function adjust() {
    if(recallPreview)return;
    if(bookmarkVisual)return;
    const el = flow.value;
    if (!el || !el.clientHeight) return;
    overflowing.value=el.scrollHeight>el.clientHeight+3;
    const goal = following.value ? undefined : (pendingAdjustTop ?? promisedTop);
    if (following.value) {
      el.scrollTop = el.scrollHeight;
    } else if (goal != null) {
      if (Math.abs(el.scrollTop - goal) > .5) el.scrollTop = goal;
    }
    pendingAdjustTop = null;
    promisedTop = null;
    previousTop = el.scrollTop;
  }
  function update(scrollTo?: number) {
    if(bookmarkVisual)return;
    if (scrollTo != null) promisedTop = Math.max(0, scrollTo);
    slice(promisedTop ?? undefined);
    const version = ++revision;
    void nextTick(() => { if (!disposed && version === revision) adjust(); });
  }
  function pin() {
    if (!following.value || pinFrame || disposed||bookmarkVisual) return;
    pinFrame = requestAnimationFrame(() => { pinFrame = 0; if (following.value) adjust(); });
  }
  /** 供外层 LayoutBatcher 写阶段直接对齐吸底，避免再多套一层 rAF。 */
  function flushPin() {
    const el=flow.value;
    if(el?.clientHeight&&!following.value)overflowing.value=el.scrollHeight>el.clientHeight+3;
    if (!following.value || disposed || bookmarkVisual) return;
    if (pinFrame) {
      cancelAnimationFrame(pinFrame);
      pinFrame = 0;
    }
    adjust();
  }
  // Private, one-shot restore. A scroll event emitted by layout is not a user gesture.
  let recallDone=false,recallRevision=0,holdEarlier=false,readingMounted=false,recallPreview=false;
  let userVisit:object|undefined,visibility:MutationObserver|undefined,bookmarkRequest:AbortController|undefined;
  type BookmarkVisual={ticket:AbortController;el:HTMLElement;top:number;following:boolean;unread:boolean;
    retained:typeof retained;held:boolean;receipt:ReadingResume};
  let bookmarkVisual:BookmarkVisual|undefined;
  const bookmarkBusy=ref(false),bookmarkFailed=ref(false),bookmarkHandled=shallowRef<object>(),bookmarkFloor=ref<number>();
  const bookmarkAvailable=computed(()=>{
    const port=readingPort();
    return !!port&&port.visit!==bookmarkHandled.value&&!!readBookmark(port);
  });
  function readingPort(){
    const model=read();
    return model.embedded?undefined:model.readingPosition?.();
  }
  function clearRecallPreview(){
    if(!recallPreview)return false;
    recallPreview=false;
    revision++; // Discard an already queued ordinary adjust for the temporary projection.
    cancelAnimationFrame(pinFrame);
    pinFrame=0;
    clearAnchor();
    return true;
  }
  function interruptRecall(){
    recallDone=true;
    recallRevision++;
    if(clearRecallPreview()&&!disposed)slice();
  }
  function clearBookmarkVisual(visual:BookmarkVisual|undefined){
    if(!visual||bookmarkVisual!==visual)return;
    bookmarkVisual=undefined;
    bookmarkFloor.value=undefined;
    revision++;
    cancelAnimationFrame(pinFrame);
    pinFrame=0;
  }
  function retireBookmark(){
    const visual=bookmarkVisual;
    bookmarkRequest?.abort();
    bookmarkRequest=undefined;
    bookmarkBusy.value=bookmarkFailed.value=false;
    if(visual){
      visual.receipt.undo();
      clearBookmarkVisual(visual);
      if(!disposed)slice();
    }
  }
  function interruptReading(){
    interruptRecall();
    retireBookmark();
  }
  function browseReading(){
    interruptReading();
    holdEarlier=false;
    userVisit=readingPort()?.visit;
  }
  watch(()=>readingPort()?.visit,(visit,previous)=>{
    if(previous&&visit!==previous){interruptReading();userVisit=undefined;}
  },{flush:"sync"});
  watch(()=>readingPort()?.ready,(now,previous)=>{
    if(previous&&!now){interruptRecall();userVisit=undefined;}
  },{flush:"sync"});
  watch(()=>readingPort()?.bookmarkReady,(now,previous)=>{
    if(previous&&!now){interruptReading();userVisit=undefined;}
  },{flush:"sync"});
  watch(()=>readingPort()?.bookmarkIntent,(now,previous)=>{
    if(previous&&previous!==now&&bookmarkRequest)retireBookmark();
  },{flush:"sync"});
  function readingViewport(){
    const el=flow.value,doc=el?.ownerDocument;
    if(!el||!el.isConnected||doc?.defaultView!==window||doc.visibilityState!=="visible"||
        el.closest("[hidden],[inert],[aria-hidden='true']")||!el.closest(".native-chat")||
        el.closest('main.app-main')?.closest('[data-native-shell="vue"]')?.getAttribute("data-route")!=="chat")return;
    const rect=el.getBoundingClientRect(),top=rect.top+el.clientTop,
      bottom=top+el.clientHeight,left=rect.left+el.clientLeft,right=left+el.clientWidth;
    const y0=Math.max(top,0),y1=Math.min(bottom,window.innerHeight);
    const x0=Math.max(left,0),x1=Math.min(right,window.innerWidth);
    if(y1<=y0||x1<=x0)return;
    const hit=doc.elementFromPoint((x0+x1)/2,(y0+y1)/2);
    if(!hit||!el.contains(hit))return;
    return {el,top,bottom,left,right};
  }
  function eligibleReading(row:MessageOut,turn:TurnOut|undefined,port:ReadingPositionPort){
    return port.contains(row)&&readingTurn(row,turn)&&publicMessage(row)&&!row.content?.fork_history;
  }
  function readingNode(node:HTMLElement,id:number){
    const container=node.closest<HTMLElement>("[data-row-key]"),key=container?.dataset.rowKey;
    if(key===undefined||mounted.get(key)!==container)return;
    const at=index.indices.get(key),row=at===undefined?undefined:rows.value[at];
    if(at===undefined||!row||row.items.length>256)return;
    const items=row.items.filter(item=>item.id===id);
    if(items.length===1)return {at,row,message:items[0]};
  }
  function paintMessage(node:HTMLElement,viewport:NonNullable<ReturnType<typeof readingViewport>>){
    const rect=node.getBoundingClientRect();
    const top=Math.max(viewport.top,rect.top,0),bottom=Math.min(viewport.bottom,rect.bottom,window.innerHeight);
    const left=Math.max(viewport.left,rect.left,0),right=Math.min(viewport.right,rect.right,window.innerWidth);
    if(top>=bottom||left>=right)return;
    const hit=node.ownerDocument.elementFromPoint((left+right)/2,(top+bottom)/2);
    if(hit&&node.contains(hit))return rect;
  }
  function rememberVisibleReading(){
    const port=readingPort();
    if(!port||(!port.ready&&!port.bookmarkReady)||userVisit!==port.visit||holdEarlier)return;
    if(following.value){forgetReading(port);return;}
    const viewport=readingViewport();
    if(!viewport)return;
    // Probe only a few painted points in the current viewport, not the rest of a long loaded turn.
    const left=Math.max(0,viewport.left),right=Math.min(window.innerWidth,viewport.right);
    const top=Math.max(0,viewport.top),bottom=Math.min(window.innerHeight,viewport.bottom);
    const doc=viewport.el.ownerDocument,x=(left+right)/2;
    const visited=new Set<Element>();
    for(let i=0;i<9;i++){
      const node=doc.elementFromPoint(x,top+(bottom-top)*(i+.25)/9)?.closest<HTMLElement>("[data-message-id]");
      if(!node||visited.has(node)||!viewport.el.contains(node))continue;
      visited.add(node);
      const id=Number(node.dataset.messageId),actual=readingNode(node,id);
      if(!actual)continue;
      const turn=actual.row.turn??port.bookmarkTurn?.(actual.message);
      const shallow=eligibleReading(actual.message,turn,port);
      if(!shallow&&(!port.containsBookmark?.(actual.message)||!readingBookmarkTurn(actual.message,turn)))continue;
      const rect=paintMessage(node,viewport);
      if(!rect)continue;
      const offset=rect.top-viewport.top;
      if(!rememberBookmark(port,actual.message,turn,offset)&&shallow)rememberReading(port,{id,offset});
      return;
    }
  }
  function restoreReadingPosition(){
    if(disposed||recallDone||!readingMounted)return;
    const port=readingPort();
    if(!port?.ready)return;
    // An already settled window gets exactly one chance, never deferred until a search or a later page.
    recallDone=true;
    if(visibility?.takeRecords().length)return;
    const anchor=recallReading(port),viewport=readingViewport();
    if(!anchor||!viewport)return;
    if(rows.value.length>512)return;
    const hits=rows.value.flatMap((row,at)=>row.items.filter(m=>m.id===anchor.id).map(message=>({at,row,message})));
    if(hits.length!==1||!eligibleReading(hits[0].message,hits[0].row.turn,port))return;
    const {at,message}=hits[0];
    const stamp=++recallRevision;
    const still=()=>{
      if(visibility?.takeRecords().length)interruptRecall();
      const current=readingPort();
      return !disposed&&recallRevision===stamp&&current?.visit===port.visit&&current.ready&&current.contains(message);
    };
    holdEarlier=true;
    recallPreview=true;
    // Changing the virtual projection does not enqueue a separate adjust or touch scrollTop.
    slice(index.before(at),true);
    void nextTick(()=>{
      if(!still()){if(clearRecallPreview()&&!disposed)slice();return;}
      clearRecallPreview();
      const now=readingViewport(),nodes=now?.el.querySelectorAll<HTMLElement>('[data-message-id="'+anchor.id+'"]');
      const node=nodes?.length===1?nodes[0]:undefined;
      const actual=node?readingNode(node,anchor.id):undefined,current=readingPort();
      if(!now||!node||!actual||actual.message!==message||!current?.ready||current.visit!==port.visit||
          !eligibleReading(actual.message,actual.row.turn,current)||!node.getClientRects().length){slice();return;}
      const rect=node.getBoundingClientRect(),offset=rect.top-now.top;
      if(!Number.isFinite(offset)||rect.height<=0){slice();return;}
      const before=now.el.scrollTop,priorFollowing=following.value;
      release();
      now.el.scrollTop+=offset-anchor.offset;
      if(!paintMessage(node,now)){
        // Fall back in this same guarded turn; do not schedule a late tail scroll.
        now.el.scrollTop=before;
        following.value=priorFollowing;
        previousTop=now.el.scrollTop;
        slice();
        return;
      }
      previousTop=now.el.scrollTop;
      retained={key:actual.row.key,offset:previousTop-index.before(actual.at)};
      bookmarkHandled.value=port.visit;
      update();
    });
  }
  watch(()=>readingPort()?.ready,restoreReadingPosition,{flush:"post"});

  function exactVisibleBookmark(spot:ReadingBookmark,port:ReadingPositionPort){
    if(rows.value.length>512)return;
    const hits=rows.value.flatMap((row,at)=>row.items.filter(item=>item.id===spot.id).map(message=>({row,at,message})));
    if(hits.length!==1)return;
    const result=hits[0],turn=result.row.turn??port.bookmarkTurn?.(result.message);
    if(port.containsBookmark?.(result.message)&&matchesBookmark(result.message,spot,read().sessionId??0)&&
        readingBookmarkTurn(result.message,turn))return {...result,turn};
  }
  async function alignBookmark(spot:ReadingBookmark,receipt:ReadingResume,owns:()=>boolean){
    const port=readingPort(),target=port?exactVisibleBookmark(spot,port):undefined;
    if(!owns()||target?.message!==receipt.message||!sameVerifiedTurn(receipt.message,target.turn,receipt.turn))return false;
    holdEarlier=true;
    recallPreview=true;
    slice(index.before(target.at),true);
    await nextTick();
    if(!owns()){if(clearRecallPreview()&&!disposed)slice();return false;}
    clearRecallPreview();
    const viewport=readingViewport(),current=readingPort();
    const nodes=viewport?.el.querySelectorAll<HTMLElement>('[data-message-id="'+spot.id+'"]');
    const node=nodes?.length===1?nodes[0]:undefined,found=node?readingNode(node,spot.id):undefined;
    const turn=found?.row.turn??current?.bookmarkTurn?.(receipt.message);
    if(!viewport||!node||found?.message!==receipt.message||!current?.containsBookmark?.(receipt.message)||
        !sameVerifiedTurn(receipt.message,turn,receipt.turn)||!node.getClientRects().length){return false;}
    const rect=node.getBoundingClientRect(),offset=rect.top-viewport.top;
    if(!Number.isFinite(offset)||rect.height<=0)return false;
    const before=viewport.el.scrollTop,priorFollowing=following.value;
    release();
    viewport.el.scrollTop+=offset-spot.offset;
    if(!paintMessage(node,viewport)||!receipt.confirm()){
      viewport.el.scrollTop=before;
      following.value=priorFollowing;
      previousTop=viewport.el.scrollTop;
      return false;
    }
    previousTop=viewport.el.scrollTop;
    retained={key:found.row.key,offset:previousTop-index.before(found.at)};
    return true;
  }
  async function revertBookmarkVisual(visual:BookmarkVisual,owns:()=>boolean){
    if(bookmarkVisual!==visual||!visual.receipt.undo())return;
    await nextTick();
    if(!owns()||bookmarkVisual!==visual||flow.value!==visual.el)return;
    following.value=visual.following;
    unread.value=visual.unread;
    retained=visual.retained;
    holdEarlier=visual.held;
    visual.el.scrollTop=visual.top;
    previousTop=visual.el.scrollTop;
    slice(previousTop);
  }
  async function resumeBookmark(event:MouseEvent){
    const port=readingPort(),spot=port?readBookmark(port):undefined;
    const source=event.currentTarget,viewport=readingViewport();
    if(!event.isTrusted||event.defaultPrevented||!port?.resumeBookmark||!port.bookmarkIntent||!spot||!viewport||
        bookmarkBusy.value||!viewport.el.ownerDocument.hasFocus()||
        !(source instanceof HTMLButtonElement)||source.disabled||!source.matches("button[data-resume-bookmark]")||
        !viewport.el.closest('[data-native-transcript="vue"]')?.contains(source))return;
    interruptRecall();
    const ticket=bookmarkRequest=new AbortController();
    bookmarkBusy.value=true;bookmarkFailed.value=false;
    const owns=()=>{
      if(visibility?.takeRecords().length)interruptReading();
      const now=readingPort();
      const active=readingViewport();
      return !disposed&&bookmarkRequest===ticket&&!ticket.signal.aborted&&now?.visit===port.visit&&
        now.bookmarkIntent===port.bookmarkIntent&&!!now.bookmarkReady&&!!active&&source.isConnected&&
        active.el.ownerDocument.hasFocus()&&!!active.el.closest('[data-native-transcript="vue"]')?.contains(source);
    };
    const beforeCommit=(receipt:ReadingResume)=>{
      if(!owns()||bookmarkVisual)return false;
      const active=readingViewport();
      if(!active||active.el!==viewport.el)return false;
      // Set before the synchronous slice assignment. A normal watcher cannot scroll the preview.
      bookmarkVisual={ticket,el:active.el,top:active.el.scrollTop,following:following.value,unread:unread.value,
        retained,held:holdEarlier,receipt};
      bookmarkFloor.value=active.el.scrollHeight;
      holdEarlier=true;
      clearAnchor();
      promisedTop=null;
      revision++;
      cancelAnimationFrame(pinFrame);
      cancelAnimationFrame(scrollFrame);
      pinFrame=scrollFrame=0;
      return true;
    };
    try{
      const loaded=exactVisibleBookmark(spot,port);
      const local:ReadingResume|undefined=loaded?{message:loaded.message,turn:loaded.turn,confirm:()=>true,undo:()=>true}:undefined;
      const receipt=local?(beforeCommit(local)?local:undefined):await port.resumeBookmark(spot,ticket.signal,owns,beforeCommit);
      if(!owns())return;
      if(!receipt){bookmarkFailed.value=true;return;}
      await nextTick();
      const visual=bookmarkVisual;
      if(!owns()||visual?.ticket!==ticket)return;
      const aligned=await alignBookmark(spot,receipt,()=>owns()&&bookmarkVisual===visual);
      if(!owns())return;
      if(aligned){
        bookmarkHandled.value=port.visit;
        clearBookmarkVisual(visual);
        update();
      }else{
        await revertBookmarkVisual(visual,owns);
        if(owns())bookmarkFailed.value=true;
      }
    }catch{
      const visual=bookmarkVisual;
      if(owns()&&visual?.ticket===ticket)await revertBookmarkVisual(visual,owns);
      if(owns())bookmarkFailed.value=true;
    }finally{
      const visual=bookmarkVisual;
      if(visual?.ticket===ticket){visual.receipt.undo();clearBookmarkVisual(visual);if(!disposed)slice();}
      if(bookmarkRequest===ticket){bookmarkRequest=undefined;bookmarkBusy.value=false;}
    }
  }

  function showTail() {
    clearAnchor();
    promisedTop=null;
    retained=undefined;
    following.value = true;
    unread.value = false;
    update();
    pin();
    // plan-polish23：新发用户气泡含多行/图片时首帧高度尚未测量完，补一次尾帧对齐确保贴底。
    requestAnimationFrame(() => { if (!disposed && following.value && !bookmarkVisual) adjust(); });
  }
  function bottom() {
    cancelEarlier();
    browseReading();
    const port=readingPort();
    if(port)forgetReading(port);
    read().onLatest?.();
    showTail();
  }
  watch(()=>read().tailRequest,(now,old)=>{
    if(now!=null&&now!==old&&!disposed&&!read().newer){interruptReading();showTail();}
  },{flush:"post"});
  function release() {
    retained=undefined;
    following.value = false;
    promisedTop = null;
    // 不清除 pendingAdjustTop 与 pendingAnchor，防止连续滚轮/触控把上方高度补偿吞掉导致向上跳变。
  }
  function preserve(job: () => void, headerDelta=0, widthResize=false, preferMessage=false) {
    if(bookmarkVisual){job();return;}
    const el = flow.value, top = pendingAdjustTop ?? promisedTop ?? el?.scrollTop ?? 0;
    const first = index.at(top), key = retained?.key ?? rows.value[first]?.key;
    const offset = (retained?.offset ?? top - index.before(first)) + headerDelta;
    if (headerDelta && !following.value && key!=null) retained={key,offset};
    const domAnchor = !widthResize && !following.value && !recallPreview
      ? (pendingAnchor ?? captureScrollAnchor(flow.value, mounted, preferMessage))
      : undefined;
    job();
    const next = key == null ? undefined : index.indices.get(key);
    if (following.value || next==null) retained=undefined;
    const target=following.value||next==null?undefined:index.before(next)+offset;
    const shifted = target != null && Math.abs(target - top) > .5 ? target : undefined;
    if (widthResize) {
      if (shifted != null) pendingAdjustTop = Math.max(0, shifted);
      slice(shifted ?? undefined, false, true);
      const version = ++revision;
      void nextTick(() => { if (!disposed && version === revision) adjust(); });
      return;
    }
    if (domAnchor) {
      slice(shifted ?? undefined, false, true);
      scheduleAnchorAlign(domAnchor);
      return;
    }
    // plan-flow22-1 鼠标滚动期间不回写零偏移的旧读数，仅补偿可见行上方的真实高度差。
    update(shifted);
  }
  function observeRow(key: string, el: unknown) {
    const old = mounted.get(key);
    if (el === old) return;
    if (old) observer?.unobserve(old);
    if (el instanceof HTMLElement) {
      mounted.set(key, el);
      observer?.observe(el);
    } else mounted.delete(key);
  }
  function jumpTo(id: number,focus=true) {
    browseReading();
    const at = rows.value.findIndex(r => r.items.some(m => m.id === id));
    if (at < 0) return false;
    read().onBrowse?.(true);
    clearAnchor();
    release();
    cancelEarlier();
    update(index.before(at));
    const sid = read().sessionId,visit=readingPort()?.visit;
    void nextTick(() => {
      if (disposed || read().sessionId !== sid || (visit && readingPort()?.visit !== visit)) return;
      const el = flow.value, item = el?.querySelector<HTMLElement>('[data-message-id="' + id + '"]');
      if (!item || !el || !el.isConnected || el.ownerDocument.visibilityState !== "visible" ||
          el.closest("[hidden],[inert],[aria-hidden='true']")) return;
      const delta = item.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (Math.abs(delta) > .5) el.scrollTop += delta;
      // plan-20261218-v76: 切换窗口或切走视图后的迟到对齐不再抢焦点。
      if(focus && el.ownerDocument.hasFocus())item.focus({preventScroll:true});
    });
    return true;
  }
  watch(() => [read().sessionId, read().messages, read().turns, read().more] as const, ([sid, messages, turns, more], prev) => {
    if (prev && sid === prev[0] && messages === prev[1] && turns === prev[2] && more===prev[3]) return;
    const removedHeader=prev?.[3] && !more ? flow.value?.querySelector<HTMLElement>(".ntr-history")?.offsetHeight ?? 0 : 0;
    if (!prev || sid !== prev[0]) {
      clearAnchor();
      revision++;
      retained=undefined;
      rows.value = [];
      measured.clear();
      measures.clear();
      pendingMeasures.clear();
      viewportChanged = pendingRootChanged = false;
      pendingWidth = 0;
      index = new Heights([], measured);
      following.value = true;
      unread.value = false;
      promisedTop = null;
      cancelEarlier();
    }
    const prepended = !!prev && sid === prev[0] && (removedHeader !== 0 || prev[1]?.[0]?.id !== messages[0]?.id);
    const last = rows.value.at(-1)?.items.at(-1);
    preserve(() => {
      if(prev&&sid===prev[0]&&messages===prev[1]&&turns===prev[2])return;
      const previous=rows.value, next=collectRows(read(),previous);
      rows.value=next;
      // Geometry is keyed by stable turn keys, not every incremental message/chunk.
      if(next.length!==previous.length||next.some((row,i)=>row.key!==previous[i].key))
        index=new Heights(next.map(row=>({key:row.key,turn:row.turn,items:[]})),measured);
    }, -removedHeader, false, prepended);
    const latest = rows.value.at(-1)?.items.at(-1);
    const userAppended = !!prev && sid === prev[0] && !!latest && !read().newer &&
      latest.sender_type === "user" && (!last || (latest.id !== last.id && (latest.id > last.id || latest.id < 0)));
    if (userAppended) {
      // plan-polish23：用户主动发出新消息时，即使此前略微上滚或刚点开工具行，也自动滚回最底部。
      showTail();
    } else if (!following.value && last && latest && latest.id !== last.id &&
        latest.sender_type === "agent" && latest.msg_type === "text") unread.value = true;
  }, { immediate: true });
  watch(() => read().live, (now, old) => {
    if(!overflowing.value&&!holdEarlier&&!read().newer&&view.value.tail)following.value=true;
    if (following.value) pin();
    else if (now && now !== old) unread.value = true;
  }, { flush: "post" });
  function cancelEarlier() {
    pageVisit++;
    paging=false;
    cancelAnimationFrame(earlierFrame);
    earlierFrame=0;
  }
  // plan-tr23-1 已到顶时滚轮不会再产生 scroll。按浏览意图补页，由同一次请求互斥，短页继续填满视口。
  function queueEarlier() {
    if(disposed || earlierFrame || paging || bookmarkVisual || recallPreview)return;
    const visit=pageVisit;
    earlierFrame=requestAnimationFrame(async()=>{
      earlierFrame=0;
      const el=flow.value,m=read();
      if(disposed||visit!==pageVisit||!el?.clientHeight||m.loadingLater||bookmarkVisual||recallPreview)return;
      if (!holdEarlier && !following.value && m.more && !m.loading && !m.loadingEarlier &&
          !m.bookmarkWindow && !bookmarkBusy.value &&
          el.scrollTop <= Math.max(320,Math.min(960,el.clientHeight))) {
        const sid=m.sessionId, first=m.messages[0]?.id;
        // 前插与同轮前插的位置保持统一由 watch(messages) -> preserve() 的当帧 DOM 锚点完成，
        // 避免使用请求发起前的旧偏移把请求期间继续滚动的用户拽回原位。
        paging=true;
        try {
          await m.onEarlier();
          await nextTick();
        } finally {
          if(visit===pageVisit)paging=false;
        }
        if(!disposed&&visit===pageVisit&&sid===read().sessionId&&el===flow.value&&
            first!==read().messages[0]?.id&&el.scrollHeight<=el.clientHeight+3)queueEarlier();
      }
    });
  }
  function onScroll() {
    if(bookmarkVisual)return;
    const el = flow.value;
    if (!el || !el.clientHeight) return;
    const top = el.scrollTop;
    overflowing.value=el.scrollHeight>el.clientHeight+3;
    if (retained && promisedTop==null && Math.abs(previousTop-top)>1) retained=undefined;
    if (Math.abs(previousTop - top) > 1) clickedRowKey = undefined;
    const nearEnd = el.scrollHeight - el.clientHeight - top <= 3;
    const settling = promisedTop != null || pendingAdjustTop != null;
    if (!holdEarlier && nearEnd && !read().newer && view.value.tail && top >= previousTop && !settling) {
      following.value = true;
      unread.value = false;
    } else if (!nearEnd && previousTop - top > 1 && !settling) release();
    if(top<previousTop&&!settling)queueEarlier();
    previousTop = top;
    // Save from this still-current viewport before a synchronous session selection revokes it.
    rememberVisibleReading();
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (disposed) return;
      slice();
      rememberVisibleReading();
    });
  }
  const events = {
    onScroll,
    onClickCapture(e:MouseEvent){
      // plan-flow22-1 展开详情时保留点击处。后续高度变化不能让吸底任务重定位读者。
      const hit = e.target instanceof Element ? e.target.closest(".ntr-window-row :is([aria-expanded],summary,.tc-row,.wf-card-head)") : null;
      if(hit){
        clickedRowKey = hit.closest<HTMLElement>(".ntr-window-row")?.dataset.rowKey;
        browseReading();
        release();
      }
    },
    onWheelPassive(e: WheelEvent) {
      if(e.isTrusted&&e.deltaY)browseReading();
      if(e.deltaY)read().onBrowse?.(e.isTrusted);
      if (e.deltaY < 0 || (e.deltaY && !following.value)) release();
      if(e.deltaY<0)queueEarlier();
    },
    onTouchstartPassive(e: TouchEvent) { touchY = e.touches[0]?.clientY ?? 0; },
    onTouchmovePassive(e: TouchEvent) {
      const y = e.touches[0]?.clientY ?? 0;
      if(e.isTrusted&&y!==touchY)browseReading();
      if(y!==touchY)read().onBrowse?.(e.isTrusted);
      if (y > touchY) {release();queueEarlier();}
      touchY = y;
    },
    onPointerdownPassive(e:PointerEvent){
      const el=flow.value;
      if(e.isTrusted&&e.button===0&&el&&e.target===el){
        const rect=el.getBoundingClientRect();
        const contentLeft=rect.left+el.clientLeft,contentRight=contentLeft+el.clientWidth;
        const contentBottom=rect.top+el.clientTop+el.clientHeight;
        if(e.clientX>=contentRight||e.clientX<contentLeft||e.clientY>=contentBottom){
          browseReading();
          read().onBrowse?.(true);
        }
      }
    },
    onKeydown(e: KeyboardEvent) {
      if (e.isComposing || e.defaultPrevented) return;
      const nav=["PageUp","PageDown","Home","End","ArrowUp","ArrowDown"," "].includes(e.key);
      if(e.isTrusted&&nav)browseReading();
      if (e.target !== flow.value) {
        if (["PageUp","PageDown","Home","End"].includes(e.key)) {
          const editable=e.target instanceof HTMLElement&&!!e.target.closest("input,textarea,select,[contenteditable]");
          read().onBrowse?.(e.isTrusted&&!editable);
        }
        return;
      }
      if (nav) read().onBrowse?.(e.isTrusted);
      if (["PageUp", "Home", "ArrowUp"].includes(e.key)) {release();queueEarlier();}
      if (e.key === "End") { e.preventDefault(); bottom(); }
    },
  };
  // ResizeObserver 只采样，不在通知回调内改动自身或父容器的尺寸。
  // 统一经 LayoutBatcher 严格先读后写并响应拖拽/窗口运动冻结，避免循环布局和跳行。
  function requestMeasure(){
    if(disposed) return;
    batcher.read(measureReadKey, () => {
      if(disposed) return;
      const width = flow.value?.clientWidth;
      if(!width){
        measures.clear();
        pendingMeasures.clear();
        viewportChanged = pendingRootChanged = false;
        return;
      }
      if(!viewportChanged && !measures.size) return;
      // 读阶段先合并汇总待应用宽度与行高，即使冻结期间叠加多轮 read 也不丢失前批行高。
      pendingWidth = width;
      if(viewportChanged) pendingRootChanged = true;
      for(const [k, v] of measures) pendingMeasures.set(k, v);
      measures.clear();
      viewportChanged = false;
      batcher.write(measureWriteKey, () => {
        if(disposed || (!pendingRootChanged && !pendingMeasures.size)) return;
        const nextWidth = pendingWidth;
        const widthChanged = lastWidth !== nextWidth;
        pendingRootChanged = false;
        if(!widthChanged){
          const el = flow.value;
          if(!following.value && !bookmarkVisual && !recallPreview && el && el.clientHeight){
            // 宽度未变时按变更前 index（避免异步撑高的行挤占视口导致 DOM 错选）即时叠加视口上方行高差。
            let anchorIdx = index.at(el.scrollTop + Math.min(48, el.clientHeight * .2));
            const cIdx = clickedRowKey ? index.indices.get(clickedRowKey) : undefined;
            if(cIdx != null && cIdx < anchorIdx && index.before(cIdx + 1) > el.scrollTop) anchorIdx = cIdx;
            const aboveDelta = applyPendingMeasures(pendingMeasures, mounted, index, measured, anchorIdx);
            if(Math.abs(aboveDelta) > .5){ el.scrollTop += aboveDelta; previousTop = el.scrollTop; }
            overflowing.value = el.scrollHeight > el.clientHeight + 3;
            slice();
            return;
          }
          applyPendingMeasures(pendingMeasures, mounted, index, measured);
          update();
          return;
        }
        preserve(() => {
          lastWidth = nextWidth;
          for(const key of measured.keys()) if(!mounted.has(key)) measured.delete(key);
          index = new Heights(rows.value, measured);
          applyPendingMeasures(pendingMeasures, mounted, index, measured);
        }, 0, true);
      });
    });
  }
  // plan-20261217-stream：跨栏位断点时，宽度会在浏览器重排和工作台松开侧栏两步变化。
  // 在窗口事件就维持已吸底视口；行高仍由观察器采样合批，离底读者完全不受这次对齐影响。
  // plan-mid1-1 外观调整时可见行会重测，离屏缓存也要作废，否则向上翻页仍按旧字号跳转。
  function invalidateMetrics(){
    lastWidth=0;
    viewportChanged=true;
    requestMeasure();
  }
  let metrics:MutationObserver|undefined;
  function keepWindowTail() {
    if (!disposed && following.value && !read().embedded) adjust();
  }
  onMounted(() => {
    window.addEventListener("resize", keepWindowTail);
    let prev="";
    const signature=()=>["--content-max-w","--chat-line-height","--flow-gap","--font-sans","--ui-font-size"].map(k=>document.documentElement.style.getPropertyValue(k)).join("|")+document.documentElement.dataset.codeWrap;
    prev=signature();
    metrics=new MutationObserver(()=>{
      const next=signature();
      if(prev!==next){prev=next;invalidateMetrics();}
    });
    metrics.observe(document.documentElement,{attributes:true,attributeFilter:["style","data-code-wrap"]});
    if (ownsBatcher) stopMotion = motion.subscribe(active => { if (!active) batcher.flushPending(); });
    observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const el=entry.target as HTMLElement;
        const key=el.dataset.rowKey;
        if (key==null || mounted.get(key)!==el) continue;
        const size=entry.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight;
        if (!size) continue;
        if (Math.abs((measured.get(key)??0)-size)<.25) measures.delete(key);
        else measures.set(key,{el,size});
      }
      if (measures.size) requestMeasure();
    });
    mounted.forEach(el=>observer?.observe(el));
    if (flow.value) {
      stopRootResize = batcher.observeResize(flow.value, () => {
        viewportChanged = true;
        requestMeasure();
      }, rootResizeKey);
    }
    update();
    readingMounted=true;
    if(!read().embedded&&read().readingPosition&&flow.value){
      visibility=new MutationObserver(records=>{if(records.length)interruptReading();});
      for(let node:HTMLElement|null=flow.value;node;node=node.parentElement){
        visibility.observe(node,{attributes:true,attributeFilter:["hidden","inert","aria-hidden","data-route"]});
      }
      document.addEventListener("visibilitychange",interruptReading);
      window.addEventListener("blur",retireBookmark);
      void nextTick(restoreReadingPosition);
    }
  });
  onBeforeUnmount(() => {
    disposed = true;
    clearAnchor();
    cancelEarlier();
    interruptReading();
    metrics?.disconnect();
    visibility?.disconnect();
    document.removeEventListener("visibilitychange",interruptReading);
    window.removeEventListener("blur",retireBookmark);
    window.removeEventListener("resize", keepWindowTail);
    observer?.disconnect();
    stopRootResize?.();
    stopRootResize = undefined;
    stopMotion?.();
    stopMotion = undefined;
    if (ownsBatcher) batcher.dispose();
    cancelAnimationFrame(scrollFrame);
    cancelAnimationFrame(pinFrame);
    measures.clear();
    pendingMeasures.clear();
    viewportChanged = pendingRootChanged = false;
    mounted.clear();
  });
  return {flow,events,following,overflowing,unread,rows,marker,view,bottom,release,pin,flushPin,jumpTo,observeRow,
    interruptRecall:interruptReading,browseReading,bookmarkAvailable,bookmarkBusy,bookmarkFailed,bookmarkFloor,resumeBookmark};
}
