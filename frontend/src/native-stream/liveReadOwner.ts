import { computed, inject, provide, ref, watch, onScopeDispose, type ComputedRef, type InjectionKey } from "vue";
import type {MessageOut} from "@chatcoder/shared";
import type {NativeTranscriptModel} from "./types";
import {formatToolPreview,tool,type Group} from "./tools";
import {isProcessThought,isStandalone} from "./processBlocks";
type Proof={last:MessageOut;byKey:Map<string,MessageOut>;pendingElsewhere:boolean};
const key:InjectionKey<ComputedRef<Proof|undefined>>=Symbol("active-ordinary-read");
const reads=new Set(["fs_read","read_file","Read","read","read_file_range","fs_grep","grep","codebase_search","search","fs_glob","glob_files","fs_list"]);
const timers=new Set<()=>void>();let timer:number|undefined;
function whenTick(f:()=>void){timers.add(f);timer??=window.setInterval(()=>{for(const next of timers)next();},1100);return ()=>{
  timers.delete(f);if(!timers.size&&timer!==undefined){clearInterval(timer);timer=undefined;}
};}
// plan-tr23-1 工作流节点可能没有 turn_id，只依据当前面板核对过的线程及尝试归属接续思考。
export function childTailOwner(m: NativeTranscriptModel) {
  const owner = m.childTrace;
  if (!m.embedded || !m.childThreadReader || !m.running || !owner || owner.session_id !== m.sessionId ||
      m.newer || m.bookmarkWindow) return;
  let identity: string | undefined;
  for (let i = m.messages.length - 1; i >= 0; i--) {
    const item = m.messages[i], current = owner.identity(item);
    if (!current || (identity && identity !== current) || (owner.id && item.turn_id !== owner.id)) return;
    identity = current;
    if (isProcessThought(item, owner)) continue;
    if (!["tool_call", "tool_result"].includes(item.msg_type) || isStandalone(item.content?.tool)) return;
    const k = item.content?.call_key;
    if (typeof k !== "string" || !k) return;
    return {last:item, byKey:new Map<string, MessageOut>(), pendingElsewhere:false};
  }
}
export function canAttachThought(m: NativeTranscriptModel) {
  if (!m.live.trim()) return true;
  const order=m.flowOrder;
  return !!m.childThreadReader && !!order && order.session===m.sessionId && order.turn===m.runId &&
    order.thinking===m.thinking.length && order.live===m.live.length && order.runs.length===2 &&
    order.runs[0].channel==="thinking" && order.runs[1].channel==="live";
}

/** Reconcile only an unambiguous tool in this session, turn and main thread.
 * A user message, ordinary response or stand-alone action is a hard grouping boundary. */
export function provideActiveReadOwner(model:()=>NativeTranscriptModel){
  const history=computed(()=>{
    // WS output chunks only invalidate the cheap live comparison below, not the full REST message index.
    const m=model(),tid=m.runId,sid=m.sessionId;
    if(m.childThreadReader)return childTailOwner(m);
    if(!m.running||m.embedded||!sid||!tid||!m.turns.some(t=>t.id===tid&&t.session_id===sid&&t.status==="running"))return;
    const byKey=new Map<string,MessageOut>(),replies=new Map<string,MessageOut>(),collisions=new Set<string>();
    let end:MessageOut|undefined;
    for(let i=m.messages.length-1;i>=0;i--){
      const msg=m.messages[i];
      if(msg.session_id!==sid||msg.turn_id!==tid||msg.thread_id!=null)continue;
      if(!end){
        if(isProcessThought(msg,{session_id:sid,id:tid}))continue;
        if(!["tool_call","tool_result"].includes(msg.msg_type)||isStandalone(msg.content?.tool))return;
        end=msg;
      }
      const k=msg.content?.call_key;
      if(typeof k!=="string"||!k||msg.sender_type!=="agent")continue;
      if(msg.msg_type==="tool_result"){
        // Reverse scan: a call already seen here would start *after* this result.
        if(replies.has(k)||byKey.has(k))collisions.add(k);
        replies.set(k,msg);continue;
      }
      if(msg.msg_type!=="tool_call")continue;
      if(byKey.has(k)||replies.has(k)&&replies.get(k)?.content?.tool!==msg.content?.tool)collisions.add(k);
      else byKey.set(k,msg);
    }
    if(!end)return;
    for(const k of collisions)byKey.delete(k);
    const last=byKey.get(String(end.content?.call_key));
    if(!last||last.content?.tool!==end.content?.tool)return;
    return {last,byKey};
  });
  const proof=computed<Proof|undefined>((previous)=>{
    const fixed=history.value;if(!fixed)return;
    const {last,byKey}=fixed,m=model();
    const pendingElsewhere=Object.entries(m.toolEvents??{}).some(([k,e])=>
      !byKey.has(k)||byKey.get(k)?.content?.tool!==e.tool)||
      Object.keys(m.toolOutput??{}).some(k=>!byKey.has(k))||
      Object.values(m.toolEvents??{}).some(e=>Number(e.thinking_end)>0||Number(e.text_end)>0);
    return previous?.byKey===byKey&&previous.pendingElsewhere===pendingElsewhere?previous:{last,byKey,pendingElsewhere};
  });provide(key,proof);
}
export function useActiveReadOwner(){return inject(key,undefined);}
export const ordinaryRead=(group:Group)=>reads.has(tool(group));
export function exactPersistedRead(view:Proof|undefined,group:Group){
  const first=view?.byKey.get(group.key);
  return !!first&&first.content?.tool===tool(group);
}

type QueuedCall = { key: string; text: string };
const MAX_STAGE = 64;

/** plan-retry-ui-23：统一主会话、普通子代理与工作流子代理的全部工具调用合并预览行节拍。
 *  · 按到达时序对每个工具调用展示一次（以 call_key 去重，绝不漏播首项或重复播放）；
 *  · 突发批量到达时按队列长度自适应缩短停留时间（450–1100ms），队列播完后轮播仍在运行中的调用；
 *  · 展开、切组、结束或卸载时立即清理定时器与待播队列。 */
export function useProcessCadence(
  rows: ComputedRef<Group[]>,
  pending: ComputedRef<Set<string>>,
  owner: ComputedRef<boolean>,
  open: ComputedRef<boolean>,
  model: () => NativeTranscriptModel,
) {
  const tick = ref(0);
  const current = ref<QueuedCall | null>(null);
  const calls = computed<QueuedCall[]>(() => {
    if (!owner.value) return [];
    const en = !!model().en;
    return rows.value.map((g, i) => ({
      key: g.key || String(g.first?.id ?? g.reply?.id ?? i),
      text: formatToolPreview(g, en),
    })).filter(c => !!c.text);
  });
  const groupId = computed(() => {
    if (!owner.value || !calls.value.length) return "";
    const m = model();
    const scope = m.childThreadReader ? `child:${m.childTrace?.thread ?? m.runId ?? 0}` : `main:${m.runId ?? 0}`;
    return `${m.sessionId}:${scope}:${calls.value[0].key}`;
  });
  let active = "";
  let seen = new Set<string>();
  let staged: QueuedCall[] = [];
  let timer: number | undefined;
  const isBrowser = typeof window !== "undefined";

  function stop() {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    staged = [];
    current.value = null;
  }
  function advance() {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    if (!staged.length) {
      current.value = null;
      return;
    }
    current.value = staged[0];
    if (!isBrowser) return;
    // 单条调用保持清晰可读（1100ms）；批量并发到达时平滑提速（450–900ms），保证每条按序露面一次。
    const wait = staged.length <= 1 ? 1100 : Math.max(450, Math.min(900, Math.round(3600 / staged.length)));
    timer = window.setTimeout(() => {
      staged.shift();
      timer = undefined;
      advance();
    }, wait);
  }
  watch([groupId, calls, pending, open], () => {
    const token = !open.value ? groupId.value : "";
    const all = calls.value;
    if (!token) {
      stop();
      active = "";
      seen.clear();
      return;
    }
    if (token !== active) {
      stop();
      active = token;
      seen = new Set<string>();
      // 首次挂载：优先播放在跑调用；浏览器端且无思考流时补播少量同批到达的新调用，避免高速子代理首步空白。
      const liveNow = all.filter(c => pending.value.has(c.key));
      const initial = liveNow.length
        ? liveNow
        : (isBrowser && !model().thinking.trim() && all.length <= 4 ? all : []);
      for (const c of all) seen.add(c.key);
      if (initial.length) {
        staged.push(...initial.slice(0, MAX_STAGE));
        advance();
      }
      return;
    }
    const added = all.filter(c => !seen.has(c.key));
    if (!added.length) return;
    for (const c of added) seen.add(c.key);
    const space = Math.max(0, MAX_STAGE - staged.length);
    if (space > 0) {
      staged.push(...added.slice(0, space));
      if (!current.value) advance();
    }
  }, { immediate: true });

  const queued = computed(() => calls.value.filter(c => pending.value.has(c.key)));
  const many = computed(() => owner.value && !open.value && !current.value && queued.value.length > 1);
  watch(many, (on, _old, clean) => {
    if (on && isBrowser) clean(whenTick(() => { tick.value++; }));
  }, { immediate: true });
  onScopeDispose(() => { stop(); seen.clear(); });

  const activeFallback = computed<QueuedCall | null>(() => {
    if (!owner.value || open.value || current.value) return null;
    if (!queued.value.length) return null;
    return queued.value[tick.value % queued.value.length];
  });
  const text = computed(() => {
    if (!owner.value || open.value) return "";
    if (current.value) return current.value.text;
    const item = activeFallback.value;
    return item ? (model().en ? "Running: " : "正在") + item.text : "";
  });
  const previewKey = computed(() => {
    if (!owner.value || open.value) return "";
    if (current.value) return `seq:${current.value.key}`;
    const item = activeFallback.value;
    return item ? `run:${item.key}` : "";
  });
  return { text, key: previewKey };
}

export function useReadCadence(
  rows: ComputedRef<Group[]>,
  pending: ComputedRef<Set<string>>,
  owner: ComputedRef<boolean>,
  open: ComputedRef<boolean>,
  model: () => NativeTranscriptModel,
) {
  return useProcessCadence(rows, pending, owner, open, model).text;
}
