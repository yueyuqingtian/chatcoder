import { retryStatus } from "./retryStatus";
import { frames } from "../core-plugins/scheduler";
import type { MessageOut, TurnOut } from "@chatcoder/shared";
import { createPending } from "./approvalState";
import { failedReply } from "../core/failedReply";
import { captureStopped } from "../core/stoppedReply";
import type { NativeStreamEvent, NativeStreamHost, NativeStreamState } from "./types";
import { getDesktopOverlayPort } from "../ports/hostPort";
import { speakReply, ttsEnabled } from "../core/voiceTts";

type Patch = Partial<NativeStreamState>;
type Wire = Record<string, unknown>;
type Channel = "live" | "thinking";
const ended = new Set(["completed", "failed", "cancelled", "interrupted", "blocked", "rolled_back"]);
const idOf = (n: unknown) => (typeof n === "number" || typeof n === "string") &&
  Number.isSafeInteger(Number(n)) && Number(n) > 0 ? Number(n) : null;
const str = (s: unknown) => typeof s === "string" ? s : "";
const object = (v: unknown): v is Wire => !!v && typeof v === "object" && !Array.isArray(v);

/** WS 终态之后的滞后 REST 刷新不能复活旧运行态。计划从「等确认」到「已确认」属于同轮合法重启。 */
export function mergeHistoryTurns(current: readonly TurnOut[], incoming: readonly TurnOut[]): TurnOut[] {
  // Rust 返回最近 50 轮，顺序为新到旧；WS 插入、最新轮判定与持续排队统一按升序。
  const ordered=incoming.slice().sort((a,b)=>a.id-b.id);
  if (!current.length) return ordered;
  const prior = new Map(current.map(t => [t.id,t]));
  return ordered.map(row => {
    const old = prior.get(row.id);
    if (!old || row.session_id!==old.session_id || ended.has(row.status)) return row;
    if (ended.has(old.status)) return old;
    if (old.status==="awaiting_confirmation" && row.status!=="awaiting_confirmation" &&
        row.plan_status!=="confirmed") return old;
    if (old.status==="running" && old.plan_status==="confirmed" && row.status==="awaiting_confirmation") return old;
    return row;
  });
}

function indexById<T extends {id:number}>(list: readonly T[], id: number) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].id < id) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 按服务器 id 保留原始顺序，重复归档不再次接管活动缓冲。 */
export function appendMessage(list: readonly MessageOut[], message: MessageOut): readonly MessageOut[] {
  const last = list.at(-1);
  if (!last || last.id < message.id) return [...list, message];
  const at = indexById(list, message.id);
  if (list[at]?.id === message.id) return list;
  return [...list.slice(0, at), message, ...list.slice(at)];
}

function asMessage(raw: Wire, sid: number): MessageOut | null {
  const id = idOf(raw.id);
  if (!id || raw.session_id != null && idOf(raw.session_id) !== sid) return null;
  if (!str(raw.sender_type) || !str(raw.msg_type)) return null;
  return {
    id, session_id: sid, thread_id: idOf(raw.thread_id), turn_id: idOf(raw.turn_id),
    sender_type: str(raw.sender_type), sender_id: idOf(raw.sender_id), msg_type: str(raw.msg_type),
    content: object(raw.content) ? raw.content : {}, created_at: str(raw.created_at) || null,
    token_usage: Number(raw.token_usage) || 0,
  };
}

function turnPatch(state: NativeStreamState, p: Wire, id: number, status: string) {
  const index = state.turns.findIndex(t => t.id === id);
  const old = state.turns[index];
  const turn: TurnOut = {
    ...old, id, session_id: state.sessionId!, status,
    user_message_id: idOf(p.user_message_id) ?? old?.user_message_id ?? null,
    started_at: str(p.started_at) || old?.started_at || null,
    completed_at: str(p.completed_at) || old?.completed_at || null,
    token_usage: typeof p.token_usage === "number" ? p.token_usage : old?.token_usage ?? 0,
    summary: str(p.summary) || old?.summary || null,
    inherited: p.inherited === true || old?.inherited,
    plan_status: status==="awaiting_confirmation" ? str(p.plan_status) || old?.plan_status :
      (status==="running" && old?.status==="awaiting_confirmation" ? "confirmed" : str(p.plan_status) || old?.plan_status),
  };
  const next = state.turns.slice();
  if (index < 0) next.splice(indexById(next, id), 0, turn);
  else next[index] = turn;
  return next;
}

/** 每个宿主单独创建；无 DOM 时也能回放协议。宿主切换会话/丢弃旧 socket 时须 reset。 */
export function createStreamReducer(host: NativeStreamHost) {
  let current = host.read().sessionId;
  let disposed = false;
  const key=Symbol("stream");
  let stopFrame: (()=>void)|undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Patch = {};
  let pendingTurn: number | null = null;
  let newest = 0, sealed = 0,arrival=0;
  // plan-1223-rootfix-1 运行中快照水位：<= snapshotRev 的展示增量已在快照内，丢弃避免重复。
  let snapshotRev = 0;
  // Integer-like call keys in a JS object are enumerated numerically regardless of insertion order.
  function orderedTable(events:Readonly<Record<string,Wire>>,key:string,item:Wire){
    const entry=Object.hasOwn(events,key)?events[key]:undefined;
    const table:Record<string,Wire>={...events,[key]:{...item,call_key:key,_arrival:entry?._arrival??++arrival}};
    const keys=Object.keys(table).sort((a,b)=>Number(table[a]._arrival??0)-Number(table[b]._arrival??0));
    // plan-flow22-1 只限制实时预览占用，保留最近 48 个完整预览及较早的调用位置和结果。
    for(let i=0;i<keys.length-48;i++){
      const k=keys[i],v=table[k];if(v._brief===true&&k!==key)continue;
      const compact:Wire={call_key:k,tool:v.tool,_arrival:v._arrival,_brief:true};
      for(const f of ["ok","returncode","duration_ms","thinking_end","text_end","change_recorded","record_status"])if(v[f]!=null)compact[f]=v[f];
      for(const f of ["args_preview","output_preview","exit_note"])if(typeof v[f]==="string")
        compact[f]=(v[f] as string).slice(0,256);
      table[k]=compact;
    }
    if(keys.length>384){delete table[keys[0]];pending.toolTrimmed=true;}
    return table;
  }
  const done = new Set<Channel>();
  const decisions = createPending(host);
  const seen = new Set<number>();
  function trace(s:NativeStreamState){return pending.flowOrder===undefined?s.flowOrder:pending.flowOrder;}
  function extend(s:NativeStreamState,ch:Channel,after:number){
    const before=pending[ch]??s[ch],other=ch==="live"?"thinking":"live";
    const opposite=(pending[other]??s[other]).length,t=trace(s);
    if(after===before.length)return;
    if(!current||!s.runId||t===null||(!t&&(before.length||opposite))||
      (t&&(t.session!==current||t.turn!==s.runId||t[ch]!==before.length||t[other]!==opposite))){
      pending.flowOrder=null;return;
    }
    const prev=t?.runs??[],same=prev.at(-1)?.channel===ch;
    if(!same&&prev.length>=1024){pending.flowOrder=null;return;}
    const runs=same?prev.slice(0,-1):prev.slice();runs.push({channel:ch,end:after});
    pending.flowOrder={session:current,turn:s.runId,live:ch==="live"?after:opposite,thinking:ch==="thinking"?after:opposite,runs};
  }

  function cancel() {
    stopFrame?.();
    if (timer != null) clearTimeout(timer);
    stopFrame = timer = undefined;
  }
  function reset() {
    cancel();
    pending = {};
    pendingTurn = null;
    current = host.read().sessionId;
    // plan-flow-1229 切回缓存会话后，后续调用仍须排在已缓存的工具之后。
    newest = sealed = 0;
    snapshotRev = 0;
    done.clear();
    seen.clear();
    decisions.reset();
  }
  function flush() {
    cancel();
    const state = host.read();
    const data = pending, owner = pendingTurn;
    pending = {};
    pendingTurn = null;
    if (disposed || current !== state.sessionId || !Object.keys(data).length) return;
    if (owner != null && state.runId != null && owner !== state.runId) return;
    host.write(data);
  }
  function schedule(owner: number | null) {
    pendingTurn = owner;
    if (stopFrame || timer != null) return;
    if (typeof requestAnimationFrame !== "undefined") stopFrame = frames.enqueue(key,1,flush)??undefined;
    // 后台页 rAF 可能长时间暂停；同一个时间片仍至多一次合并写。
    if(Object.keys(pending).length)timer = setTimeout(flush, stopFrame ? 120 : 16);
  }

  function archive(raw: Wire, sid: number, replacesId?: number | null) {
    const msg = asMessage(raw, sid);
    if (!msg) return;
    const s = host.read();
    // plan-r0108-8：轮中注入消息落库重排到单调 ID 后，原子移除旧临时 ID 再插入新位置，彻底消除跳回顶部或重复气泡。
    const baseList = replacesId != null && replacesId !== msg.id
      ? s.messages.filter(m => m.id !== replacesId)
      : s.messages;
    const messages = appendMessage(baseList, msg);
    if (messages === s.messages && msg.sender_type !== "user") return;
    const patch: Patch = { messages };
    if (replacesId != null && replacesId !== msg.id && s.liveMarks?.length) {
      patch.liveMarks = s.liveMarks.filter(mk => mk.id !== replacesId);
    }
    // plan-r0108-3：记录轮中直接注入用户消息到达时的流式偏移，使该消息按真实时序展示在 AI 最新输出下方而非轮次顶部。
    if (msg.sender_type === "user" && msg.msg_type === "text" && msg.thread_id == null && s.running && s.runId != null && msg.turn_id === s.runId) {
      const turnRow = s.turns.find(t => t.id === s.runId);
      const isInitial = turnRow?.user_message_id != null
        ? msg.id === turnRow.user_message_id
        : !s.messages.some(m => m.turn_id === msg.turn_id && m.sender_type === "user" && m.msg_type === "text" && m.thread_id == null && m.id !== msg.id);
      if (!isInitial) {
        const curMarks = patch.liveMarks ?? s.liveMarks ?? [];
        const prior = s.liveMarks?.find(mk => mk.id === replacesId);
        if (!curMarks.some(mk => mk.id === msg.id)) {
          patch.liveMarks = [
            ...curMarks,
            prior ? {...prior,id:msg.id,originalId:prior.originalId??prior.id} :
              { id: msg.id, textEnd: (pending.live ?? s.live).length, thinkingEnd: (pending.thinking ?? s.thinking).length, toolArrival:arrival },
          ];
        }
      }
    }
    if (msg.sender_type === "agent" && (s.runId == null || s.runId === msg.turn_id)) {
      const thinking = msg.msg_type === "thinking" || msg.content.thinking === true;
      const channel = thinking ? "thinking" : "live";
      if (thinking || msg.msg_type === "text") {
        const saved = str(msg.content.text);
        const text = pending[channel] ?? s[channel];
        // 前缀先落库，后续增量在途时只保留尚未落地的尾部。
        const consumed=saved&&text.startsWith(saved)?saved.length:saved.startsWith(text)?text.length:0;
        // An older, unrelated archive may arrive after a newer delta. Never erase that tail
        // unless the confirmed saved paragraph actually covers it (or is its exact prefix).
        patch[channel] = consumed ? text.slice(consumed) : saved.startsWith(text) ? "" : text;
        const order=trace(s);
        if(order&&consumed){
          if(order.session===sid&&order.turn===msg.turn_id&&order[channel]===text.length){
            const runs=order.runs.flatMap(r=>r.channel!==channel?[r]:r.end>consumed?[{...r,end:r.end-consumed}]:[]);
            patch.flowOrder={...order,[channel]:text.length-consumed,runs};
          }else patch.flowOrder=null;
          delete pending.flowOrder;
        }
        // plan-mid1-1 归档前缀后同步平移工具边界与轮中用户消息锚点，防止尾段倒挂到上一批工具或补充提问前。
        const events=pending.toolEvents??s.toolEvents;
        if(events&&consumed){
          const field=thinking?"thinking_end":"text_end";
          patch.toolEvents=Object.fromEntries(Object.entries(events).map(([key,item])=>[key,
            typeof item[field]==="number"?{...item,[field]:Math.max(0,item[field]-consumed)}:item]));
          delete pending.toolEvents;
        }
        const marks=s.liveMarks;
        if(marks?.length&&consumed){
          const field=thinking?"thinkingEnd":"textEnd";
          patch.liveMarks=marks.map(mk=>({...mk,[field]:Math.max(0,mk[field]-consumed)}));
        }
        delete pending[channel];
        done.delete(channel);
      }
      if (msg.msg_type === "tool_result") {
        const key = str(msg.content.call_key);
        const events = pending.toolEvents ?? s.toolEvents;
        // plan-flow22-1 旧回执可能仅带调用键，仅限本轮主线程且键无歧义时移除临时预览。
        const match=events&&!!key&&Object.hasOwn(events,key)&&msg.thread_id==null&&(
          msg.content.tool===events[key].tool||(
            msg.content.tool==null&&events[key].call_key===key&&
            !s.messages.some(m=>m.turn_id===msg.turn_id&&m.content?.call_key===key&&
              (m.thread_id!=null||m.msg_type==="tool_result"||m.content.tool!==events[key].tool))));
        if (match && events) {
          const copy = { ...events };
          delete copy[key];
          delete pending.toolEvents;
          patch.toolEvents = copy;
        }
        const output = pending.toolOutput ?? s.toolOutput;
        if ((!events||!Object.hasOwn(events,key)||match)&&output && Object.hasOwn(output, key)) {
          const copy = { ...output };
          delete copy[key];
          delete pending.toolOutput;
          patch.toolOutput = copy;
        }
      }
    }
    if(messages===s.messages&&!patch.liveMarks)return;
    host.write(patch);
  }

  function turn(event: string, payload: Wire) {
    const p = object(payload.turn) ? { ...payload, ...payload.turn } : payload;
    const state = host.read(), id = idOf(p.turn_id ?? p.id);
    if (!id || p.session_id != null && idOf(p.session_id) !== current) return;
    const status = event === "turn.updated" ? str(p.status)
      : event === "turn.started" ? "running" : event.slice(5);
    if (!ended.has(status) && status !== "running" && status !== "awaiting_confirmation") return;
    const existing = state.turns.find(t => t.id === id);
    if (id < Math.max(state.runId ?? 0, newest, sealed)) return;
    if (status === "awaiting_confirmation") {
      if (id===sealed || ended.has(existing?.status??"") || existing?.status===status || existing?.plan_status==="confirmed") return;
      flush();
      const s=host.read();
      newest=id;
      snapshotRev=0;
      done.clear();
      host.write({
        turns:turnPatch(s,p,id,status), running:false,runId:null,
        preview:captureStopped(s.messages,{session:current!,turn:id},s.live),
        live:"",thinking:"",flowOrder:undefined,liveMarks:[],toolTrimmed:false,toolOutput:{},toolEvents:{},status:"",compacting:null,
      });
      host.refresh();
      return;
    }
    if (status === "running") {
      if (id === sealed || ended.has(existing?.status ?? "")) return;
      const same = state.running && (state.runId == null || state.runId === id);
      if (!same) {
        cancel();
        done.clear();
        snapshotRev = 0;
        pending = {};
        pendingTurn = null;
      }
      newest = id;
      host.write({
        turns: turnPatch(state, p, id, status), runId: id, running: true,
        status: "", error: "", errorTurnId: null, errorOwner: null, preview: null,
        ...(!same ? { live: "", thinking: "", flowOrder:undefined,liveMarks:[],toolTrimmed:false, toolOutput: {}, toolEvents: {}, compacting: null, compactFailure:"" } : {}),
      });
      return;
    }
    if (state.runId != null && id !== state.runId) return;
    if (sealed === id) {
      if (event === "turn.failed" && str(p.error) && state.errorTurnId === id) host.write({error: str(p.error)});
      return;
    }
    if (existing && ended.has(existing.status) && !state.running) {
      // 旧失败通知只能展示已有详情，不能把已成功轮次倒改成失败并开放重发。
      if (event==="turn.failed" && str(p.error) && !state.error && !state.errorTurnId) {
        host.write({error:str(p.error),errorTurnId:id,
          errorOwner:existing.status==="failed" ? failedReply(state.messages,current!,id,existing.user_message_id) : null});
      }
      return;
    }
    flush();
    const s = host.read();
    sealed = id;
    done.clear();
    snapshotRev = 0;
    const failed = status === "failed" || status === "blocked";
    const preview = captureStopped(s.messages, { session: current!, turn: id }, s.live);
    host.write({
      turns: turnPatch(s, p, id, status), running: false, runId: null,
      preview, live: "", thinking: "", status: "", compacting: null, toolOutput: {},
      error: failed ? str(p.error) || str(p.reason) || "任务执行失败" : "",
      errorTurnId: failed ? id : null, flowOrder:undefined,liveMarks:[],toolTrimmed:false,toolEvents: {},
      errorOwner: failed ? failedReply(s.messages,current!,id,idOf(p.user_message_id) ?? existing?.user_message_id) : null,
    });
    host.refresh();
  }

  // 临时工具视图以落库消息为准；仅保留最近 48 组输出。大块正文不重复展开。
  function tool(event: string, p: Wire, state: NativeStreamState) {
    const key = str(p.call_key);
    if (!key) return false;
    if (event === "tool.output") {
      const chunk = str(p.chunk);
      if (!chunk) return false;
      const events=pending.toolEvents??state.toolEvents??{};
      // plan-1223-rootfix-1 没有对应 tool.call 的输出不再单独造无名工具行；等 tool.result（带工具名）合并。
      if(!Object.hasOwn(events,key))return false;
      const tools = pending.toolOutput ?? state.toolOutput ?? {};
      const previous = Object.hasOwn(tools, key) ? tools[key] : "";
      const output = { ...tools, [key]: (previous + chunk).slice(-65536) };
      const ordered=pending.toolEvents??events;
      const keys=Object.keys(output).sort((a,b)=>Number(ordered[a]?._arrival??0)-Number(ordered[b]?._arrival??0));
      if(keys.length>48)delete output[keys[0]];
      pending.toolOutput = output;
    } else if (event === "tool.call" || event === "tool.result") {
      const events = pending.toolEvents ?? state.toolEvents ?? {};
      const item = Object.hasOwn(events,key) ? events[key] : {};
      const payload: Wire = { ...item, call_key:key };
      for (const name of ["tool","args_preview","output_preview","exit_note"]) {
        const value=p[name];
        if (typeof value === "string") payload[name]=value.slice(0,65536);
      }
      // plan-mid1-1 完整的实时参数可以参与文件聚合，截断的预览仍按原文展示。
      if(object(p.args)){
        payload.args=p.args;
      }else if(event==="tool.call"&&object(p.args_preview)&&payload.tool==="ask_user_question"){
        // plan-flow22-1 独立提问通道直接发送结构化参数，和主循环的 JSON 预览共用工具行。
        payload.args=p.args_preview;
      }else if (typeof p.args_preview==="string") {
        if(!object(payload.args)){
          try {
            const args:unknown=JSON.parse(str(payload.args_preview));
            if(object(args))payload.args=args;
          } catch { /* 长参数会被后端截断。 */ }
        }
      }
      for (const name of ["duration_ms","returncode","text_end","thinking_end"]) {
        if (typeof p[name] === "number") payload[name]=p[name];
      }
      if (typeof p.ok === "boolean") payload.ok=p.ok;
      if (object(p.change_stat)) payload.change_stat=p.change_stat;
      // This receipt concerns durable local tracking, not whether the tool executed.
      if(p.change_recorded===false||p.record_status==="unconfirmed"){
        payload.change_recorded=false;payload.record_status="unconfirmed";
      }else if(p.change_recorded===true&&p.record_status==="recorded"){
        payload.change_recorded=true;payload.record_status="recorded";
      }
      pending.toolEvents=orderedTable(events,key,payload);
    } else return false;
    return true;
  }

  // plan-1223-rootfix-1 会话运行中快照（session.live）：切回会话/重连时恢复正文、思考与工具行（含命令名）。
  function liveSnapshot(p: Wire) {
    const turnId = idOf(p.turn_id);
    if (!turnId) return;
    const rev = typeof p.rev === "number" && Number.isFinite(p.rev) ? p.rev : 0;
    const cur = host.read();
    if (cur.running && cur.runId === turnId && rev < snapshotRev) return;
    flush();
    const tools: Record<string, Wire> = {};
    const base = arrival;
    if (object(p.tool_events)) {
      // plan-flow-1229 数字调用键经 JSON 解析会重排，快照以服务端调用顺序为准。
      const keys = new Set<string>(Array.isArray(p.tool_order) ? p.tool_order.filter(k=>typeof k==="string") : []);
      for(const key of Object.keys(p.tool_events))keys.add(key);
      for (const key of keys) {
        if(!Object.hasOwn(p.tool_events,key))continue;
        const raw = p.tool_events[key];
        if (!object(raw)) continue;
        const item: Wire = { ...raw, call_key: key, _arrival: ++arrival };
        if (object(raw.args)) item.args = raw.args;
        else if (object(item.args_preview)) item.args = item.args_preview;
        else if (typeof item.args_preview === "string" && item.args_preview) {
          try {
            const args: unknown = JSON.parse(item.args_preview);
            if (object(args)) item.args = args;
          } catch { /* 参数预览可能被截断，保留原文展示。 */ }
        }
        tools[key] = item;
      }
    }
    const restoredOutput: Record<string, string> = {};
    if (object(p.tool_output)) {
      for (const [k, v] of Object.entries(p.tool_output)) {
        if (typeof v === "string" && v) restoredOutput[k] = v.slice(-65536);
      }
    }
    snapshotRev = rev;
    const liveMarks = Array.isArray(p.user_marks) ? p.user_marks.flatMap(mark=>{
      if(!object(mark))return [];
      const id=idOf(mark.id), textEnd=mark.text_end, thinkingEnd=mark.thinking_end, count=mark.tool_count;
      if(!id||typeof textEnd!=="number"||typeof thinkingEnd!=="number")return [];
      return [{id,textEnd,thinkingEnd,toolArrival:typeof count==="number"?base+count:undefined}];
    }) : cur.runId===turnId ? cur.liveMarks : [];
    done.clear();
    newest = Math.max(newest, turnId);
    host.write({
      running: true, runId: turnId,
      live: str(p.live), thinking: str(p.thinking),
      toolEvents: tools, toolOutput: restoredOutput, flowOrder: undefined, liveMarks,
      toolTrimmed: Object.keys(tools).length > 48,
      status: "", compacting: null, error: "", errorTurnId: null, errorOwner: null, preview: null,
    });
  }

  function receive(frame: NativeStreamEvent) {
    if (disposed || !object(frame?.payload)) return;
    const s = host.read();
    if (current !== s.sessionId) reset();
    if (!current) return;
    const p = frame.payload, event = frame.event;
    if (p.session_id != null && idOf(p.session_id) !== current) return;
    if (event==="ack" || event==="approval.request" || event==="approval.response" || event==="approval.explain" || event==="approval.explain.delta" || event==="approval.explain.done") {
      decisions.consume(frame);
      return;
    }
    const raw = event === "message.created" && object(p.msg) ? p.msg : p;
    if (raw.session_id != null && idOf(raw.session_id) !== current) return;
    if (raw.thread_id != null || p.thread_id != null || p.is_subagent === true) {
      host.thread?.(frame);
      return;
    }
    if (event === "session.live") {
      liveSnapshot(p);
      return;
    }
    if (typeof p.live_rev === "number" && p.live_rev <= snapshotRev) return;
    if (event === "message.created") {
      archive(raw, current, idOf(p.replaces_id));
      return;
    }
    if (event.startsWith("turn.")) {
      turn(event, p);
      return;
    }
    if (event.startsWith("compact.") && (frame.replay || p.replay || (s.runId!=null && p.turn_id!=null && idOf(p.turn_id)!==s.runId))) return;
    if (event === "compact.completed" || event === "compact.failed") {
      delete pending.compacting;
      host.write({ compacting: null, compactFailure:event==="compact.failed"?(str(p.error)||"压缩未完成，已保留原文").slice(0,240):"" });
      if(event==="compact.completed"&&p.trigger==="manual")host.refresh();
      return;
    }
    if (event === "compact.started") {
      if (frame.replay || p.replay) return;
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
      host.write({
        compactFailure:"",
        compacting: {
          usedTokens: num(p.used_tokens),
          contextWindow: num(p.context_window),
          ratio: num(p.ratio),
        },
      });
      return;
    }
    if (event === "session.completed" && s.running && (p.turn_id==null || idOf(p.turn_id)===s.runId)) {
      host.refresh();
      return;
    }
    const id = idOf(p.turn_id);
    if (!s.running) {
      // plan-1223-parity-fixes-1：切入运行中会话且 REST 尚未落定时，如果已收到本轮有效 tool.*/delta 帧，
      // 不应静默丢弃工具调用；校验非已终结轮次后直接恢复运行态接收。
      const existingTurn = id ? s.turns.find(t => t.id === id) : undefined;
      if (
        id && id > sealed && !ended.has(existingTurn?.status ?? "") &&
        !(frame.replay || p.replay) &&
        (event === "tool.call" || event === "tool.result")
      ) {
        newest = Math.max(newest, id);
        host.write({ running: true, runId: id });
      } else {
        return;
      }
    }
    if (p.turn_id != null && (!id || s.runId != null && s.runId !== id || id <= sealed)) return;
    if ((frame.replay || p.replay) && (event.endsWith(".delta") || event === "tool.output")) return;
    if (frame.seq != null && frame.seq > 0) {
      if (seen.has(frame.seq)) return;
      seen.add(frame.seq);
      if (seen.size > 4096) seen.delete(seen.values().next().value!);
    }
    const retry=retryStatus(event,p);
    if(retry!==undefined){
      if(frame.replay||p.replay)return;
      pending.status=retry;
      schedule(id??s.runId??null);
      return;
    }
    if (event === "desktop.overlay" && !(frame.replay || p.replay)) {
      getDesktopOverlayPort().update(p);
      return;
    }
    if (event.startsWith("tool.")) {
      if (!tool(event,p,s)) return;
    } else {
      const channel = event.startsWith("thinking.") ? "thinking" : "live";
      if (event === "token.done" || event === "thinking.done") {
        if (!str(p.full_text).trim()) return;
        const before=pending[channel]??s[channel],after=str(p.full_text);
        if(after.startsWith(before))extend(s,channel,after.length);else pending.flowOrder=null;
        pending[channel] = after;
        done.add(channel);
        if (event === "token.done" && !(frame.replay || p.replay) && ttsEnabled.value) {
          speakReply(after);
        }
      } else if (event === "token.delta" || event === "thinking.delta") {
        if (!str(p.delta) || done.has(channel)) return;
        const before=pending[channel]??s[channel],delta=str(p.delta);
        extend(s,channel,before.length+delta.length);
        pending[channel]=before+delta;
      } else return;
    }
    if (pending.status||s.status) pending.status="";
    schedule(id ?? s.runId ?? null);
  }

  function dispose() {
    disposed = true;
    reset();
  }
  return { receive, flush, reset, dispose, clearReplaySequence:()=>seen.clear(), replaceApprovals:decisions.replaceApprovals };
}
