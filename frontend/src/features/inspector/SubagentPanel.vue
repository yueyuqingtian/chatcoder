<script setup lang="ts">
import DadaEmpty from "../../design/DadaEmpty.vue";
/** 只在验证 sid 与 thread 后，才将子代理消息投影到独立、无写权限的阅读器。 */
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue";
import { NButton, NInput, NPagination, NSpin, NTooltip } from "naive-ui";
import { api, type MessageOut } from "../../../../client/src/api/client";
import { subagentState } from "../../../../client/src/components/chat/subagentStatus";
import type { AgentOps, AgentSummary } from "../../panels/Subagent";
import { NativeTranscript, type NativeTranscriptModel } from "../../native-stream";
import { retryStatus } from "../../native-stream/retryStatus";
import type { FlowOrder } from "../../native-stream/types";
import DadaMascot from "../../design/DadaMascot.vue";
import { workspaceFile } from "../../native/global";
import type { NativeScope } from "../../native/scope";
import type { TabKey } from "../../panels/Hub";
import type { Destination, Launch } from "../../native-inspector/link";
import Glyph from "../../design/atoms/Glyph.vue";
import SubagentHead from "./SubagentHead.vue";
import SubagentNote from "./SubagentNote.vue";
import { useSubagentPresentation } from "./subagentPresentation";
import { createThreadLiveBuffer, extractThreadLiveMessage, extractThreadToolRequest, threadToolResult } from "./subagentStream";
import { SUBAGENT_MODE_STYLES as modeStyles, SUBAGENT_STATE_LABELS as labels, buildSubagentSummary, createSubagentTrace,
  dedupeSubagentRows, fetchSubagentRebasePages, formatSubagentDate as formatDate, resolveSubagentState,
} from "./useSubagentTrace";
import { useInheritedSubagentReader } from "./useInheritedSubagentReader";
import { useSubagentHistoryLane, validHistoryId } from "./useSubagentHistoryLane";
import "../../native-inspector/agents.css";

const props = defineProps<{
  scope: NativeScope;
  kind: TabKey;
  owner: { sessionId: number | null; projectId: number | null };
  visible?: boolean;
  cwd?: string;
  request?: Destination;
  launch: Launch;
}>();

type Line = Awaited<ReturnType<typeof api.listSessionSubagents>>[number];

const PAGE_SIZE = 40;
const resolveState = (r: Line) => resolveSubagentState(r, subagentState);

const sid = props.owner.sessionId;
const rows = shallowRef<Line[]>([]);
const selected = ref<number>();
const busy = ref(false);
const reading = ref(false);
const more = ref(false);
const prior = ref<number | null>(null);
const error = ref("");
const messages = shallowRef<MessageOut[]>([]);
const pending = ref("");
const thinkingPending = ref("");
const retryLabel = ref("");
const liveFlowOrder = shallowRef<FlowOrder | null>(null);

const active = computed(() => rows.value.find((r) => r.agent_id === selected.value));
const { filter, page, needle, filtered, pagedItems } = useSubagentPresentation(
  rows, PAGE_SIZE, r => labels[resolveState(r)],
);

let version = 0;
let intent = 0;
let disposed = false;
let timer = 0;
let dirty = false;
let readController: AbortController | undefined;

function owns() {
  return (
    sid != null &&
    !disposed &&
    !!props.visible &&
    props.scope.sessionId === sid &&
    props.scope.projectId === props.owner.projectId
  );
}

function canReadHistory() {
  return owns() && props.scope.route === "chat" && props.scope.panel === "subagent";
}

// plan-1223-subagent-pop-1：分离请求代次与展示快照代次，仅在切线程或原子重基时推进 traceVisit。
const trace = createSubagentTrace();
const traceVisit = trace.traceVisit;
const liveRequests = trace.liveRequests;
const projectTrace = (row: MessageOut, direct: boolean) => trace.project(row, direct);
watch(
  [() => props.visible, () => props.scope.route, () => props.scope.panel],
  () => { trace.cancelInFlight(); },
  { flush: "sync" },
);
watch(
  [() => props.scope.sessionId, () => props.scope.projectId],
  ([curSid, curPid]) => {
    if (curSid === sid && curPid === props.owner.projectId) return;
    trace.resetThread();
    messages.value = [];
    prior.value = null;
    more.value = false;
  },
  { flush: "sync" },
);
const childTrace=computed<NativeTranscriptModel["childTrace"]>(()=>{
  const a=active.value,tid=a?.turn_id;
  // plan-subagent-flow-1：放宽对续跑跨轮与无 turn_id 工作流子代理线程的归属支持，仍严守 session/thread/sender 校验。
  if(!canReadHistory()||sid==null||!a||selected.value!==a.agent_id||!validHistoryId(a.agent_id)||
    (tid!=null&&!validHistoryId(tid))||
    rows.value.filter(v=>v.agent_id===a.agent_id).length!==1||historicalVisit.value)return;
  const thread=a.agent_id,activeTurn=tid??0;
  function identity(m:MessageOut,pending=false){
    const proof=trace.proofOf(m),r=proof?.row;
    if(!proof||!r||!pending&&!proof.direct||proof.visit!==traceVisit.value||!canReadHistory()||selected.value!==thread||
       r.session_id!==sid||r.thread_id!==thread||r.sender_id!==thread||r.sender_type!=="agent"||
       (r.turn_id!=null&&!validHistoryId(r.turn_id))||
       r.id!==m.id||!validHistoryId(r.id)||r.content!==m.content||
       r.content.agent_id!=null&&r.content.agent_id!==thread)return;
    const c=r.content,w=a!.workflow;
    if(w){
      const runId=typeof c.workflow_run_id==="number"?c.workflow_run_id:w.program_id;
      const nodeId=typeof c.workflow_node_id==="number"?c.workflow_node_id:w.node_id;
      const attemptNo=typeof c.workflow_attempt_no==="number"?c.workflow_attempt_no:w.attempt_no;
      if(c.workflow_run_id!=null&&w.program_id&&c.workflow_run_id!==w.program_id)return;
      if(c.workflow_node_id!=null&&w.node_id&&c.workflow_node_id!==w.node_id)return;
      return JSON.stringify([thread,runId,nodeId,attemptNo]);
    }
    return JSON.stringify([thread,r.turn_id??null]);
  }
  return {session_id:sid,id:activeTurn,thread,identity:(m:MessageOut)=>identity(m,true),matchesNotice:(m:MessageOut)=>!!identity(m,true),
    requested:(m:MessageOut)=>!!identity(m,true)&&!history.value&&resolveState(a)==="running"&&
      (!activeTurn||m.turn_id===activeTurn)&&
      typeof m.content.call_key==="string"&&(liveRequests.value.get(m.content.call_key)===m.id||
        trace.proofOf(m)?.direct===true&&m.msg_type==="tool_call"&&m.content.state==="requested")};
});

const inheritedListRoot = useTemplateRef<HTMLElement>("inheritedListRoot");
const inheritedReadRoot = useTemplateRef<HTMLElement>("inheritedReadRoot");
const threadTranscript = useTemplateRef<InstanceType<typeof NativeTranscript>>("threadTranscript");

const {
  legacyRoster,
  inheritedListPage,
  listedHistory,
  historicalVisit,
  historicalPage,
  historicalFailure,
  historicalBusy,
  historicalBack,
  branchOwner,
  hasHistoricalRoster,
  retireHistorical,
  refreshHistoricalRoster,
  openHistorical,
  historicalAction,
} = useInheritedSubagentReader({
  props,
  sid,
  pageSize: PAGE_SIZE,
  listRoot: inheritedListRoot,
  readRoot: inheritedReadRoot,
  isDisposed: () => disposed,
  hasActive: () => !!active.value,
  canReadHistory,
});

const {
  findScope,
  history,
  tailItems,
  historyBusy,
  historyError,
  queryTooLong,
  tailRequest,
  hasLane,
  stopHistory,
  returnLatest,
  pageHistory,
  openHistorySearch,
} = useSubagentHistoryLane({
  props,
  sid,
  project:projectTrace,
  getSelected: () => selected.value,
  getActiveId: () => active.value?.agent_id,
  canReadHistory,
  threadTranscript,
});

async function getMessages(older = false) {
  const thread = selected.value;
  if (sid == null || !thread || !active.value || !owns() || (older && (reading.value || !more.value || !prior.value))) {
    return;
  }
  readController?.abort();
  const ctl = (readController = new AbortController());
  const proofLane = findScope.value;
  const ticket = trace.captureRequest();
  const before = older ? prior.value : null;
  const isRebase = !older && ticket.rebase !== "none";
  reading.value = true;
  try {
    if (isRebase) {
      const mode = ticket.rebase === "rollback" ? "rollback" : "lag";
      const fetched = await fetchSubagentRebasePages({
        mode,
        targetOldest: mode === "lag" ? messages.value[0]?.id ?? null : null,
        fetchPage: (beforeId) => api.messagePage(sid, { thread_id: thread, before_id: beforeId, limit: 80 }, ctl.signal),
        isCurrent: () => !ctl.signal.aborted && owns() && selected.value === thread && trace.isRequestCurrent(ticket),
        filterRow: (v) => v.session_id === sid && v.thread_id === thread,
        onDirectItem: (row) => {
          if (proofLane && hasLane(proofLane, ctl.signal) && validHistoryId(row.id)) tailItems.add(row.id);
        },
      });
      if (!fetched) return;
      const committed = trace.commitRebase(mode, fetched.allIncoming, fetched.directSet, messages.value);
      messages.value = committed.rows;
      const next = fetched.lastRes.before_id ?? committed.rows[0]?.id ?? null;
      prior.value = next;
      more.value = !!fetched.lastRes.has_before && !!next;
      if (committed.hadNewerLive) dirty = true;
      return;
    }
    // plan-fix19-24：子代理消息流不分页，一次自动拉取全部历史（安全上限 50 页 × 80 条 = 4000 条）。
    const MAX_PAGES = 50;
    const allIncoming: MessageOut[] = [];
    const allDirect = new Set<MessageOut>();
    let cursor: number | undefined = before ?? undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const res = await api.messagePage(sid, { thread_id: thread, before_id: cursor, limit: 80 }, ctl.signal);
      if (ctl.signal.aborted || !owns() || selected.value !== thread || !trace.isRequestCurrent(ticket)) return;
      // 严格校验 session_id 与 thread_id，绝不混入主会话或其他子代理消息。
      const chunk = [...(res.context ?? []), ...res.items].filter((v) => v.session_id === sid && v.thread_id === thread);
      allIncoming.push(...chunk);
      for (const row of res.items) {
        allDirect.add(row);
        if (proofLane && hasLane(proofLane, ctl.signal) && row.session_id === sid && row.thread_id === thread && validHistoryId(row.id)) {
          tailItems.add(row.id);
        }
      }
      const nextCursor = res.before_id ?? chunk[0]?.id ?? null;
      if (!res.has_before || !nextCursor || (cursor !== undefined && nextCursor >= cursor)) break;
      cursor = nextCursor;
    }
    messages.value = trace.mergeInto(messages.value, allIncoming, allDirect, older);
    prior.value = null;
    more.value = false;
  } catch (e) {
    if (!ctl.signal.aborted) error.value = e instanceof Error && e.message.trim() ? `无法读取子代理消息：${e.message.trim()}` : "无法读取子代理消息。";
  } finally {
    if (readController === ctl) {
      reading.value = false;
      if (dirty) schedule();
    }
  }
}

function choose(thread?: number) {
  if (thread !== undefined && !rows.value.some((r) => r.agent_id === thread)) return;
  if (selected.value === thread) return;
  if(historicalVisit.value)retireHistorical(false);
  readController?.abort();
  more.value = false;
  reading.value = false;
  messages.value = [];
  prior.value = null;
  error.value = "";
  trace.resetThread();
  selected.value = thread;
  pending.value = "";
  thinkingPending.value = "";
  liveFlowOrder.value = null;
  if (thread) void getMessages();
}

async function load() {
  if (sid == null || !owns()) return;
  if (busy.value || reading.value) {
    dirty = true;
    return;
  }
  const ticket = ++version;
  busy.value = true;
  error.value = "";
  dirty = false;
  try {
    const items = await api.listSessionSubagents(sid);
    if (ticket !== version || !owns()) return;
    rows.value = dedupeSubagentRows(
      items.filter(
        (r) =>
          Number.isSafeInteger(r.agent_id) &&
          r.agent_id > 0 &&
          (r.message_count !== 0 || !!r.task_id || !!r.workflow || resolveState(r) === "running"),
      ),
    );
    if (selected.value && !active.value) choose();
    const req = props.request;
    if (req?.thread && req.sequence > intent) {
      if (rows.value.some((a) => a.agent_id === req.thread)) {
        intent = req.sequence;
        choose(req.thread);
      } else {
        error.value = "在这个会话中找不到指定的子代理。";
      }
    } else if (active.value) {
      await getMessages();
    }
  } catch (e) {
    if (ticket === version) error.value = e instanceof Error && e.message.trim() ? `暂时无法读取子代理：${e.message.trim()}` : "暂时无法读取子代理。";
  } finally {
    if (version === ticket) {
      busy.value = false;
      if (dirty) schedule();
    }
  }
}

function schedule() {
  if (timer || !owns()) return;
  timer = window.setTimeout(() => {
    timer = 0;
    if (reading.value || busy.value) dirty = true;
    else void load();
  }, 250);
}

watch(
  [() => props.visible, () => active.value?.agent_id, () => (active.value ? resolveState(active.value) : undefined)],
  ([show, id, status], _, cleanup) => {
    pending.value = "";
    thinkingPending.value = "";
    liveFlowOrder.value = null;
    retryLabel.value = "";
    if (sid == null || !show || !id || status !== "running") return;
    const live = createThreadLiveBuffer();
    let frame = 0;
    function syncLive() {
      if (!owns() || selected.value !== id) return;
      const snap = live.snapshot(sid!, active.value?.turn_id ?? 0);
      pending.value = snap.live;
      thinkingPending.value = snap.thinking;
      liveFlowOrder.value = snap.flowOrder;
    }
    function queuePaint() {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          syncLive();
        });
      }
    }
    function clear() {
      live.clear();
      pending.value = "";
      thinkingPending.value = "";
      liveFlowOrder.value = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }
    function upsertLive(raw: MessageOut) {
      const visit = traceVisit.value;
      const old = messages.value.find((m) => m.id === raw.id);
      const oldProof = old && trace.proofOf(old);
      if (oldProof?.visit === visit && oldProof.direct) return;
      const shown = projectTrace(raw, false);
      messages.value = old
        ? messages.value.map((m) => (m.id === raw.id ? shown : m))
        : [...messages.value, shown].sort((a, b) => a.id - b.id);
    }
    const release = props.scope.onThread?.(id, (type, row) => {
      if (
        !owns() ||
        selected.value !== id ||
        (row.session_id != null && row.session_id !== sid) ||
        (row.thread_id != null && row.thread_id !== id)
      ) {
        return;
      }
      if(!row.replay && row.agent_id===id && type.startsWith("retry.")){
        retryLabel.value=retryStatus(type,row)??"";
        return;
      }
      if(type==="token.delta"||type==="thinking.delta"||type==="message.created")retryLabel.value="";
      if (type === "thinking.delta" && typeof row.delta === "string" && !row.replay) {
        live.appendThinking(row.delta);
        queuePaint();
        return;
      }
      if (type === "thinking.done" && !row.replay) {
        const full = typeof row.full_text === "string" ? row.full_text.trim() : "";
        const tail = messages.value.at(-1);
        const alreadySaved =
          !!full &&
          tail?.sender_type === "agent" &&
          (tail.msg_type === "thinking" || tail.content?.thinking === true) &&
          String(tail.content?.text ?? "").trim() === full;
        if (typeof row.full_text === "string" && !alreadySaved && live.syncThinking(row.full_text)) queuePaint();
        return;
      }
      if (type === "token.delta" && typeof row.delta === "string" && !row.replay) {
        live.appendLive(row.delta);
        queuePaint();
        return;
      }
      if (type === "token.done" && !row.replay) {
        const full = typeof row.full_text === "string" ? row.full_text.trim() : "";
        const tail = messages.value.at(-1);
        const alreadySaved =
          !!full &&
          tail?.sender_type === "agent" &&
          tail.msg_type === "text" &&
          !tail.content?.thinking &&
          String(tail.content?.text ?? "").trim() === full;
        if (typeof row.full_text === "string" && !alreadySaved && live.syncLive(row.full_text)) queuePaint();
        schedule();
        return;
      }
      if (type === "message.created") {
        const msg = (row.msg ?? row) as Partial<MessageOut>;
        if (msg.thread_id !== id || (msg.session_id != null && msg.session_id !== sid)) return;
        const owner = childTrace.value;
        // plan-tr23-1 使用同一条已提交的结果帧替换等待态，REST 回读仍优先于临时预览。
        if (!history.value && owner) {
          const req = extractThreadToolRequest(row, sid, id, owner.id);
          if (req) {
            const shown = projectTrace(req.raw, false), old = messages.value.find((m) => m.id === req.raw.id);
            const settled = messages.value.some((m) => m.msg_type === "tool_result" && m.content.tool === req.tool && m.content.call_key === req.callKey && owner.identity(m));
            if (owner.matchesNotice(shown) && !settled && (!old || old.msg_type === "tool_call" && old.content.call_key === req.callKey && old.content.tool === req.tool && owner.matchesNotice(old))) {
              const next = new Map(liveRequests.value);
              next.set(req.callKey, req.raw.id);
              if (next.size > 32) next.delete(next.keys().next().value!);
              liveRequests.value = next;
              if (!old) messages.value = [...messages.value, shown].sort((a, b) => a.id - b.id);
            }
          } else if (msg.msg_type === "tool_result") {
            const result = threadToolResult(row, sid, id, owner.id, messages.value, owner.identity);
            if (result) {
              upsertLive(result);
              const next = new Map(liveRequests.value);
              next.delete(String(result.content.call_key));
              liveRequests.value = next;
            }
          }
        }
        // plan-subagent-flow-1：将经过归属校验的任务输入/思考/中间文字/最终汇报/错误即时并入消息流，
        // 并按已落库前缀裁剪实时缓冲，消除等待 REST 刷新时的闪烁。
        if (!history.value) {
          const liveMsg = extractThreadLiveMessage(row, sid, id);
          if (liveMsg) {
            upsertLive(liveMsg);
            const committedText = typeof liveMsg.content?.text === "string" ? liveMsg.content.text : "";
            if (liveMsg.msg_type === "thinking" || liveMsg.content?.thinking === true) {
              live.consumeThinking(committedText);
              syncLive();
            } else if (liveMsg.sender_type === "agent" && liveMsg.msg_type === "text") {
              live.consumeLive(committedText);
              syncLive();
            }
          } else if (msg.msg_type === "thinking" || msg.content?.thinking === true) {
            live.consumeThinking();
            syncLive();
          } else if (msg.sender_type === "agent" && msg.msg_type === "text" && !msg.content?.thinking) {
            live.consumeLive();
            syncLive();
          }
        }
        schedule();
      }
      if (type === "subagent.finished") schedule();
    });
    cleanup(() => {
      release?.();
      clear();
    });
  },
  { immediate: true },
);

const offSession =
  sid == null
    ? undefined
    : props.scope.onSession?.((event, payload) => {
        if (!owns() || (payload.session_id != null && payload.session_id !== sid)) return;
        if (event === "sync.local_disconnect") {
          trace.markDisconnected();
          readController?.abort();
        } else if (event === "turn.rolled_back") {
          trace.requestRebase("rollback");
          readController?.abort();
          if (canReadHistory()) schedule();
        } else if (event === "sync.response") {
          if (payload.reset_required === true) {
            if (payload.reason === "slow_subscriber_delta") {
              if (canReadHistory()) schedule();
            } else {
              trace.requestRebase("lag");
              readController?.abort();
              if (canReadHistory()) schedule();
            }
          } else if (trace.reconciling.value && canReadHistory()) {
            schedule();
          }
        }
        if(event==="sync.response"||event==="turn.rolled_back"||
           (event==="sync.local_disconnect"&&payload.session_id===sid))retireHistorical();
        if (/^(subagent|workflow|turn|task|message|tool)\./.test(event)) schedule();
      });

watch(
  () => [props.visible, props.request?.sequence],
  () => {
    if (sid == null) return;
    if (props.visible) {
      if (busy.value || reading.value) schedule();
      else void load();
    } else {
      readController?.abort();
      ++version;
      busy.value = false;
      reading.value = false;
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  disposed = true;
  ++version;
  clearTimeout(timer);
  readController?.abort();
  stopHistory();
  findScope.value = null;
  offSession?.();
});

const transcriptModel: NativeTranscriptModel = {
  embedded: true,
  childThreadReader:true,
  get childTrace(){return childTrace.value;},
  disabled: true,
  sessionId: sid ?? 0,
  get findScope() {
    return findScope.value;
  },
  get messages() {
    return history.value?.rows ?? messages.value;
  },
  get tailRequest() {
    return tailRequest.value;
  },
  turns: [],
  get flowOrder() { return history.value ? null : liveFlowOrder.value; },
  get live(){return history.value?"":pending.value;},
  get thinking(){return history.value?"":thinkingPending.value;},
  get status(){return history.value?"":retryLabel.value;},
  get running(){return !!active.value&&props.visible===true&&!history.value&&resolveState(active.value)==="running";},
  get runId(){return active.value?.turn_id??0;},
  get loading() {
    return !history.value && reading.value && !messages.value.length;
  },
  get loadingEarlier() {
    return !history.value && reading.value && !!messages.value.length;
  },
  get more() {
    return !history.value && more.value;
  },
  get newer() {
    return !!history.value;
  },
  get en() {
    return props.scope.language === "en";
  },
  onEarlier: () => { if (!history.value) return getMessages(true); },
  onLatest: returnLatest,
  async onAction(action, payload) {
    const req = payload as { sessionId?: number; href?: string };
    if (action !== "open" || req.sessionId !== sid || !owns() || !req.href) return;
    const target = workspaceFile(props.cwd ?? "", req.href);
    if (target) {
      props.launch("files", { path: target });
      return;
    }
    let raw = req.href.trim();
    try { raw = decodeURIComponent(raw); } catch { /* 保留原样 */ }
    raw = raw.replace(/#L?\d+(?:[-–]\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "").trim();
    if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("\\\\") || raw.startsWith("/")) {
      props.launch("files", { path: raw.split(/[\\/]/).filter(Boolean).pop() || raw, attachment: { source: "local_ref", session_id: sid!, path: raw } });
    } else {
      props.scope.notify("无法定位该文件路径。");
    }
  },
};

const activeSummary = computed<AgentSummary | null>(() =>
  active.value ? buildSubagentSummary(active.value, resolveState(active.value), messages.value.length, !!props.visible) : null,
);

const activeOps = computed<AgentOps | null>(() => {
  const a = active.value;
  if (!a || sid == null) return null;
  const key = a.agent_id;
  const valid = () => owns() && active.value?.agent_id === key;
  const node = a.workflow;
  return {
    tick(fn) {
      const t = window.setInterval(() => fn(Date.now()), 1000);
      return () => clearInterval(t);
    },
    async stop() {
      if (!valid() || resolveState(a) !== "running") throw new Error("子代理当前不可终止");
      const r = await api.cancelSessionSubagent(sid, key);
      if (!valid()) return;
      if (!["cancelled", "not_running"].includes(r.result)) throw new Error("终止失败");
      if (r.result === "not_running") props.scope.notify("该子代理已经结束。");
      await load();
    },
    async history() {
      if (!node?.program_id || !node.flow_key || !node.node_key || !valid()) throw new Error("缺少节点标识");
      const list = await api.workflowNodeAttempts(node.program_id, node.flow_key, node.node_key);
      return list.map((r) => ({
        no: r.attempt_no,
        state: r.status,
        heading: [`第 ${r.attempt_no} 次`, modeStyles[r.mode] ?? r.mode, labels[subagentState(r.status)]].join(" · "),
        time: formatDate(r.ended_at ?? r.started_at),
        reason: r.reason ?? null,
      }));
    },
    async send(text) {
      if (
        !valid() ||
        !node?.program_id ||
        !node.flow_key ||
        !node.node_key ||
        !["running", "recovering"].includes(node.status)
      ) {
        throw new Error("节点当前不接受补充说明");
      }
      const out = await api.addWorkflowNodeNote(node.program_id, node.flow_key, node.node_key, text);
      if (!out.ok) throw new Error("发送失败");
    },
  };
});

const canSendNote = computed(() => {
  const node = active.value?.workflow;
  return !!(node?.program_id && node.flow_key && ["running", "recovering"].includes(node.status));
});
</script>

<template>
  <p v-if="!sid" class="ni-notice">先打开一个会话。</p>

  <section v-else-if="historicalVisit" ref="inheritedReadRoot" class="ni-scroll ni-agents" aria-label="只读继承子代理历史">
    <div class="ni-top">
      <button type="button" class="ni-agent-open" @click="historicalAction($event, 'back')">{{ scope.language === "en" ? "Back to agents" : "返回子代理列表" }}</button>
      <strong>{{ historicalVisit.agent.label || (scope.language === "en" ? "Inherited subagent" : "继承子代理") }}</strong>
    </div>
    <p class="ni-notice">{{ scope.language === "en" ? "Read-only text saved in this branch. No tools or agents are running here." : "这是保存在当前分支的只读正文，不会运行工具或子代理。" }}</p>
    <p v-if="historicalBusy" role="status">{{ scope.language === "en" ? "Reading saved text…" : "正在读取已保存正文…" }}</p>
    <p v-if="historicalFailure" role="alert">{{ scope.language === "en" ? "Could not verify this page. Previously verified text is kept." : "无法核对此页，已核对的正文仍保留。" }}</p>
    <template v-if="historicalPage">
      <p v-if="!historicalPage.rows.length" role="status">{{ scope.language === "en" ? "No displayable saved text on this page." : "此页没有可显示的已保存正文。" }}</p>
      <ul v-else class="ni-rows">
        <li v-for="row in historicalPage.rows" :key="row.id">
          <strong>{{ row.sender === "user" ? (scope.language === "en" ? "Task input" : "任务输入") : (scope.language === "en" ? "Saved response" : "已存回复") }}</strong>
          <pre style="white-space: pre-wrap; overflow-wrap: anywhere" dir="auto">{{ row.text }}</pre>
        </li>
      </ul>
      <p v-if="historicalPage.clipped" role="status">{{ scope.language === "en" ? "Some saved text was shortened for display." : "部分已保存正文已缩短显示。" }}</p>
    </template>
    <div class="ni-top" role="group" :aria-label="scope.language === 'en' ? 'Saved history pages' : '已保存历史分页'">
      <button v-if="historicalFailure" type="button" class="ni-agent-open" :disabled="historicalBusy" @click="historicalAction($event, 'retry')">{{ scope.language === "en" ? "Retry this page" : "重新读取此页" }}</button>
      <button v-if="historicalPage && historicalPage.before !== null" type="button" class="ni-agent-open" :disabled="historicalBusy" @click="historicalAction($event, 'older')">{{ scope.language === "en" ? "Earlier saved text" : "读取更早的正文" }}</button>
      <button v-if="historicalBack" type="button" class="ni-agent-open" :disabled="historicalBusy" @click="historicalAction($event, 'latest')">{{ scope.language === "en" ? "Latest saved text" : "返回最新正文" }}</button>
    </div>
  </section>

  <div v-else-if="!active" ref="inheritedListRoot" class="ni-scroll ni-agents">
    <div class="ni-top">
      <strong>子代理 · {{ rows.length }}</strong>
      <NButton quaternary size="small" :loading="busy" @click="load">刷新</NButton>
    </div>

    <NInput
      v-if="rows.length > 6"
      size="small"
      :value="filter"
      clearable
      placeholder="按名称或任务筛选"
      :input-props="{ 'aria-label': '筛选子代理' }"
      @update:value="filter = $event"
    />

    <p v-if="error" role="alert" class="ni-notice">{{ error }}</p>

    <template v-if="!pagedItems.length">
      <NSpin v-if="busy" size="small" />
      <DadaEmpty v-else-if="needle || (!branchOwner && !legacyRoster.length)" size="sm" :heading="needle ? '没有匹配的子代理。' : '没有子代理任务。'" />
    </template>

    <ul v-else class="ni-rows agent-list">
      <li v-for="r in pagedItems" :key="r.agent_id">
        <button type="button" class="btn btn-ghost ni-agent-open" :data-state="resolveState(r)" @click="choose(r.agent_id)">
          <span class="agent-avatar"><DadaMascot :size="24" variant="sketch"/></span>
          <span class="agent-info">
            <strong>{{r.task_title||r.name}}</strong>
            <small>{{[r.task_title?r.name:r.subagent_role,r.message_count!=null?r.message_count+' 条消息':''].filter(Boolean).join(' · ')}}</small>
          </span>
          <span class="agent-state">{{labels[resolveState(r)]}}</span>
          <Glyph :size="14" path="m9 6 6 6-6 6"/>
        </button>
      </li>
    </ul>

    <section v-if="branchOwner" :aria-label="scope.language === 'en' ? 'Inherited subagents · read only' : '继承子代理 · 只读'">
      <strong>{{ scope.language === "en" ? "Inherited subagents · read only" : "继承子代理 · 只读" }}</strong>
      <p v-if="!hasHistoricalRoster" class="ni-notice" role="status">{{ historicalBusy
        ? (scope.language === "en" ? "Verifying the inherited agent list…" : "正在核对继承名单…")
        : (scope.language === "en" ? "The inherited agent list needs verification." : "继承子代理名单待核对。") }}</p>
      <p v-else-if="!legacyRoster.length" role="status">{{ scope.language === "en" ? "No inherited subagents with saved messages." : "没有保存消息的继承子代理。" }}</p>
      <button type="button" class="ni-agent-open" :disabled="historicalBusy" @click="refreshHistoricalRoster">
        {{ scope.language === "en" ? "Check inherited agent list" : "核对继承名单" }}
      </button>
      <ul v-if="hasHistoricalRoster && legacyRoster.length" class="ni-rows">
        <li v-for="record in listedHistory" :key="record.thread">
          <button type="button" class="ni-agent-open" @click="openHistorical($event, record)">
            {{ record.label || (scope.language === "en" ? "Inherited subagent" : "继承子代理") }}
            <small>{{ scope.language === "en" ? "Read saved text" : "阅读已保存正文" }}</small>
          </button>
        </li>
      </ul>
      <NPagination v-if="legacyRoster.length > PAGE_SIZE" simple :page="inheritedListPage" :item-count="legacyRoster.length"
        :page-size="PAGE_SIZE" @update:page="inheritedListPage = $event" />
    </section>

    <NPagination v-if="filtered.length > PAGE_SIZE" simple :page="page" :item-count="filtered.length"
      :page-size="PAGE_SIZE" @update:page="page = $event" />
  </div>

  <section v-else class="ni-agent-detail">
    <p v-if="error" role="alert" class="ni-notice">{{ error }}</p>

    <!-- plan-r0108-1：图标操作改用 NTooltip，消除原生 title 属性并保持单文件 ≤800 行 -->
    <SubagentHead v-if="activeSummary && activeOps" :key="`a${active.agent_id}`" :view="activeSummary" :ops="activeOps">
      <template #lead>
        <NTooltip :delay="250"><template #trigger>
          <button type="button" class="ni-agent-icon-btn" :aria-label="scope.language==='en'?'Back to list':'返回列表'" @click="choose()">
            <Glyph :size="14" path="m15 18-6-6 6-6"/></button>
        </template>{{ scope.language==='en'?'Back to list':'返回列表' }}</NTooltip>
      </template>
      <template #end>
        <NTooltip :delay="250"><template #trigger>
          <button type="button" class="ni-agent-icon-btn" :disabled="busy" :aria-label="scope.language==='en'?'Refresh':'刷新'" @click="load">
            <Glyph :size="13" path="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"/></button>
        </template>{{ scope.language==='en'?'Refresh':'刷新' }}</NTooltip>
        <NTooltip v-if="findScope" :delay="250"><template #trigger>
          <button type="button" class="ni-agent-icon-btn" :aria-label="scope.language==='en'?'Find in thread':'查找线程消息'" @click="openHistorySearch">
            <Glyph :size="13" path="M20 20l-5-5m2-5a7 7 0 1 1-14 0 7 7 0 0 1 14 0"/></button>
        </template>{{ scope.language==='en'?'Find in thread':'查找线程消息' }}</NTooltip>
      </template>
    </SubagentHead>

    <div v-if="history" class="ni-top ni-thread-history" role="group"
      :aria-label="scope.language === 'en' ? 'Thread history' : '线程历史'">
      <NButton v-if="history.before" size="small" quaternary :disabled="historyBusy" @click="pageHistory(true)">
        {{ scope.language === "en" ? "Earlier" : "更早的消息" }}
      </NButton>
      <NButton v-if="history.after" size="small" quaternary :disabled="historyBusy" @click="pageHistory(false)">
        {{ scope.language === "en" ? "Later" : "后续消息" }}
      </NButton>
      <NButton size="small" quaternary @click="returnLatest">
        {{ scope.language === "en" ? "Back to latest" : "返回最新" }}
      </NButton>
    </div>
    <p v-if="historyError" class="ni-notice" role="status">
      {{ scope.language === "en" ? "Unable to load this page." : "无法读取这页线程历史。" }}
    </p>
    <p v-if="queryTooLong" class="ni-notice" role="status">
      {{ scope.language === "en" ? "Shorten the search to 200 characters or fewer." : "请将关键词缩短至 200 个字符以内。" }}
    </p>
    <p v-if="!reading && !history && !messages.length && !transcriptModel.running && !pending && !thinkingPending" class="ni-notice">
      {{ scope.language === "en" ? "No output from this subagent yet." : "子代理尚未产生输出。" }}
    </p>
    <NativeTranscript :key="sid+':'+active.agent_id" ref="threadTranscript" :model="transcriptModel" />
    <SubagentNote v-if="canSendNote && active.workflow && activeOps" :key="`n${active.workflow.node_id}`" :send="activeOps.send" />
  </section>
</template>
