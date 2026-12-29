/**
 * plan-pet-realtime-1：新版桌宠多任务状态机（纯 TS，可脱离浏览器/Vue 单测）。
 *
 * 设计要点：
 *  ① 以会话为粒度的任务卡，聚合全局 WS 增量（turn / todo / tool / approval / subagent / workflow / session）；
 *  ② 严格保存 runningTurnId 与独立 stopNote（停止按钮只绑定渲染时的精确 sessionId+turnId）；
 *  ③ 维护持久标题缓存 + 缺失标题指数退避补拉；
 *  ④ 支持最近完成记录（recent）、失败态保留展示、15 分钟静默幽灵卡清扫、用户拖拽顺序优先。
 */
import type { SessionSnapshot, TaskRow } from "../../../client/src/pet/petApi";
import { toolDisplay, type ActivityLine } from "./petLive";
import { CONNECTED_EVENT, RECONNECTED_EVENT, type PetServerEvent } from "./petWs";

export type TaskStatus = "running" | "waiting" | "failed";
export type StepStatus = "pending" | "running" | "done" | "interrupted";
export type WorkflowWaitState = "attention" | "paused";
export type PetAggregate = "failed" | "waiting" | "running" | "idle";

export interface TaskStep {
  content: string;
  activeForm: string;
  status: StepStatus;
}

export interface TaskCard {
  sessionId: number;
  title: string;
  status: TaskStatus;
  /** 会话是否在后端真正处于 running 态（与 workflow 等待/失败态正交，控制停止按钮） */
  hasRunning: boolean;
  /** 精确绑定的运行轮次 id（只接受快照 running_turn_id 或 turn.started turn_id 的合法正整数） */
  runningTurnId: number | null;
  startedAt: number | null;
  steps: TaskStep[];
  stepsSource: "todo" | "engine" | null;
  currentTool: { tool: string; args?: Record<string, unknown>; argsPreview: string } | null;
  currentAction: string;
  lastResult: { tool: string; ok: boolean; at: number } | null;
  subagentCount: number;
  waitingReason: string;
  pendingAction: { tool: string; args?: Record<string, unknown>; argsPreview: string } | null;
  pendingApprovalId: string | null;
  errorText: string;
  goalText: string;
  goalTurnsUsed: number;
  lastEventAt: number;
  /** 最近一次收到 WS 实时事件的时间；快照建卡设为 0，避免已确认停止或快照卡被 5s 保护误挡 */
  lastWsEventAt: number;
  workflowWaiting: WorkflowWaitState | null;
}

export interface RecentDone {
  sessionId: number;
  title: string;
  at: number;
}

export interface StopNote {
  text: string;
  accepted: boolean;
}

export const SNAPSHOT_GUARD_MS = 5000;
export const CARD_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const RECENT_KEEP = 5;
const STATUS_PRIORITY: Record<TaskStatus, number> = { failed: 0, waiting: 1, running: 2 };
const WORKFLOW_WAIT_LABEL: Record<WorkflowWaitState, string> = {
  attention: "工作流等待你的决定",
  paused: "工作流已暂停，可继续",
};

const validId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const num = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const parseIso = (v: unknown): number | null => { const s = str(v); if (!s) return null; const t = Date.parse(s); return Number.isFinite(t) ? t : null; };

function wfWaitState(s: { workflow_state?: string | null }): WorkflowWaitState | null {
  return s.workflow_state === "attention" || s.workflow_state === "paused" ? s.workflow_state : null;
}

export function normalizeStep(status: unknown): StepStatus {
  const s = str(status);
  if (s === "in_progress" || s === "running") return "running";
  if (s === "cancelled" || s === "failed" || s === "interrupted") return "interrupted";
  if (s === "done" || s === "completed") return "done";
  return "pending";
}

function parseTodos(raw: unknown): TaskStep[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskStep[] = [];
  for (const item of raw) {
    if (!isObj(item)) continue;
    const content = str(item.content).trim();
    if (!content) continue;
    out.push({ content, activeForm: str(item.activeForm).trim(), status: normalizeStep(item.status) });
    if (out.length >= 16) break;
  }
  return out;
}

export function withRunningFallback(steps: TaskStep[], running: boolean): TaskStep[] {
  if (!running || steps.length === 0 || steps.some((s) => s.status === "running")) return steps;
  const idx = steps.findIndex((s) => s.status === "pending");
  if (idx < 0) return steps;
  const copy = steps.slice();
  copy[idx] = { ...copy[idx], status: "running" };
  return copy;
}

export function cardStopTarget(card: Pick<TaskCard, "hasRunning" | "sessionId" | "runningTurnId">): number | undefined {
  return card.hasRunning && validId(card.sessionId) && validId(card.runningTurnId) ? card.runningTurnId : undefined;
}

export function cardStopKey(card: Pick<TaskCard, "hasRunning" | "sessionId" | "runningTurnId">): string {
  return `${card.sessionId}:${cardStopTarget(card) ?? "-"}`;
}

/** 浮窗第二行回退文案（当无 live 活动流时依次用等待/失败、清单步骤、最近工具、目标兜底）。 */
export function fallbackCardLine(card: TaskCard): ActivityLine {
  if (card.status === "waiting") {
    if (card.pendingAction?.tool) {
      const d = toolDisplay(card.pendingAction.tool, card.pendingAction.args, card.pendingAction.argsPreview);
      return { kind: "message", verb: `等待确认 · ${d.verb}`, target: d.target };
    }
    return { kind: "message", verb: "等待确认", target: card.waitingReason || "需要你的决定" };
  }
  if (card.status === "failed") {
    return { kind: "fail", verb: "执行失败", target: card.errorText || "执行异常" };
  }
  if (card.workflowWaiting === "paused" && !card.hasRunning) {
    return { kind: "other", verb: "已暂停", target: card.waitingReason || "可回到会话继续" };
  }
  if (card.steps.length > 0) {
    const done = card.steps.filter((s) => s.status === "done").length;
    const cur = card.steps.find((s) => s.status === "running");
    return {
      kind: "tree",
      verb: `第 ${Math.min(done + 1, card.steps.length)}/${card.steps.length} 步`,
      target: cur?.activeForm || cur?.content || "",
    };
  }
  if (card.currentTool?.tool) {
    const d = toolDisplay(card.currentTool.tool, card.currentTool.args, card.currentTool.argsPreview);
    return { kind: d.kind, verb: d.verb, target: d.target };
  }
  if (card.currentAction) return { kind: "thinking", verb: "正在执行", target: card.currentAction };
  if (card.hasRunning && !cardStopTarget(card)) {
    return { kind: "thinking", verb: "运行中", target: card.goalText || "正在同步轮次信息…" };
  }
  return { kind: "thinking", verb: "思考中", target: card.goalText || "等待下一步输出…" };
}

function autoSort(list: TaskCard[]): TaskCard[] {
  return list.slice().sort((a, b) => {
    const pa = STATUS_PRIORITY[a.status];
    const pb = STATUS_PRIORITY[b.status];
    if (pa !== pb) return pa - pb;
    const ta = a.startedAt ?? 0;
    const tb = b.startedAt ?? 0;
    if (tb !== ta) return tb - ta;
    return b.sessionId - a.sessionId;
  });
}

export function sortTaskCards(list: TaskCard[], order: number[]): TaskCard[] {
  if (!order.length) return autoSort(list);
  const rank = new Map(order.map((id, i) => [id, i]));
  const pinned = list.filter((c) => rank.has(c.sessionId)).sort((a, b) => (rank.get(a.sessionId) ?? 0) - (rank.get(b.sessionId) ?? 0));
  const rest = list.filter((c) => !rank.has(c.sessionId));
  return [...pinned, ...autoSort(rest)];
}

export function computeAggregate(cards: TaskCard[]): { status: PetAggregate; total: number; waiting: number; failed: number } {
  let waiting = 0, failed = 0;
  for (const c of cards) {
    if (c.status === "failed") failed++;
    if (c.status === "waiting") waiting++;
  }
  const status: PetAggregate = failed > 0 ? "failed" : waiting > 0 ? "waiting" : cards.length > 0 ? "running" : "idle";
  return { status, total: cards.length, waiting, failed };
}

function makeCard(sessionId: number, now: number, patch?: Partial<TaskCard>): TaskCard {
  return {
    sessionId,
    title: `会话 ${sessionId}`,
    status: "running",
    hasRunning: true,
    runningTurnId: null,
    startedAt: now,
    steps: [],
    stepsSource: null,
    currentTool: null,
    currentAction: "",
    lastResult: null,
    subagentCount: 0,
    waitingReason: "",
    pendingAction: null,
    pendingApprovalId: null,
    errorText: "",
    goalText: "",
    goalTurnsUsed: 0,
    lastEventAt: now,
    lastWsEventAt: 0,
    workflowWaiting: null,
    ...patch,
  };
}

export interface PetCardCallbacks {
  requestSnapshot: () => void;
  requestMissingTitle: (sessionId: number) => void;
  now?: () => number;
}

export type SnapshotSession = SessionSnapshot & { running_turn_id?: number | null };

export class PetCardStore {
  readonly map = new Map<number, TaskCard>();
  readonly titles = new Map<number, string>();
  readonly stopNotes = new Map<string, StopNote>();
  recent: RecentDone[] = [];
  allSessions: SnapshotSession[] = [];
  private dirty = false;
  private readonly clock: () => number;

  constructor(bootTitles: Record<string, string> = {}, private readonly cb: PetCardCallbacks) {
    this.clock = cb.now ?? (() => Date.now());
    for (const [k, v] of Object.entries(bootTitles || {})) {
      const id = num(k);
      if (id != null && id > 0 && typeof v === "string" && v) this.titles.set(id, v);
    }
  }

  private pushRecent(sessionId: number, title: string, at: number) {
    this.recent = [{ sessionId, title, at }, ...this.recent.filter((r) => r.sessionId !== sessionId)].slice(0, RECENT_KEEP);
  }

  applySnapshot(list: SnapshotSession[]) {
    const now = this.clock();
    this.allSessions = list;
    const byId = new Map<number, SnapshotSession>();
    for (const s of list) {
      byId.set(s.id, s);
      if (s.title) this.titles.set(s.id, s.title);
    }

    for (const [sid, card] of [...this.map.entries()]) {
      const snap = byId.get(sid);
      if (!snap) {
        if (now - card.lastWsEventAt > SNAPSHOT_GUARD_MS) {
          this.map.delete(sid);
          this.pushRecent(sid, card.title, now);
        }
        continue;
      }
      if (snap.title) card.title = snap.title;
      if (snap.goal_text != null) card.goalText = snap.goal_text || "";
      if (snap.goal_turns_used != null) card.goalTurnsUsed = Number(snap.goal_turns_used) || 0;
      const started = parseIso(snap.running_started_at);
      if (started != null) card.startedAt = started;

      if (snap.has_running) {
        card.hasRunning = true;
        card.runningTurnId = validId(snap.running_turn_id) ? snap.running_turn_id : null;
        if (card.status === "failed") {
          card.status = "running";
          card.errorText = "";
        }
      } else if (now - card.lastWsEventAt > SNAPSHOT_GUARD_MS) {
        card.hasRunning = false;
        card.runningTurnId = null;
      }

      const wf = wfWaitState(snap);
      if (wf) {
        card.workflowWaiting = wf;
        if (card.status !== "failed" && !card.pendingApprovalId) {
          card.status = "waiting";
          card.waitingReason = WORKFLOW_WAIT_LABEL[wf];
        }
      } else if (card.workflowWaiting) {
        card.workflowWaiting = null;
        if (card.waitingReason === WORKFLOW_WAIT_LABEL.attention || card.waitingReason === WORKFLOW_WAIT_LABEL.paused) {
          card.waitingReason = "";
        }
        if (card.status === "waiting" && !card.pendingApprovalId) card.status = "running";
      }

      if (!card.hasRunning && !card.workflowWaiting && card.status !== "failed" && now - card.lastWsEventAt > SNAPSHOT_GUARD_MS) {
        this.map.delete(sid);
        this.pushRecent(sid, card.title, now);
      }
    }

    for (const s of list) {
      const wf = wfWaitState(s);
      if (this.map.has(s.id) || (!s.has_running && !wf)) continue;
      this.map.set(s.id, makeCard(s.id, now, {
        title: s.title || this.titles.get(s.id) || `会话 ${s.id}`,
        hasRunning: !!s.has_running,
        runningTurnId: s.has_running && validId(s.running_turn_id) ? s.running_turn_id : null,
        startedAt: parseIso(s.running_started_at) ?? now,
        goalText: s.goal_text || "",
        goalTurnsUsed: Number(s.goal_turns_used) || 0,
        ...(wf ? { status: "waiting" as const, waitingReason: WORKFLOW_WAIT_LABEL[wf], workflowWaiting: wf } : {}),
      }));
    }

    if (this.stopNotes.size > 0) {
      const aliveKeys = new Set([...this.map.values()].map(cardStopKey));
      for (const k of [...this.stopNotes.keys()]) {
        if (!aliveKeys.has(k)) this.stopNotes.delete(k);
      }
    }
    this.dirty = true;
  }

  handleEvent(ev: PetServerEvent) {
    if (ev.event === CONNECTED_EVENT || ev.event === RECONNECTED_EVENT) {
      this.cb.requestSnapshot();
      return;
    }
    const p = isObj(ev.payload) ? ev.payload : {};
    const sid = num(p.session_id);
    if (!sid || sid <= 0) return;
    const now = this.clock();

    switch (ev.event) {
      case "turn.started": {
        const turnId = validId(p.turn_id) ? p.turn_id : null;
        const card = this.map.get(sid);
        if (card) {
          card.status = "running";
          card.hasRunning = true;
          card.runningTurnId = turnId;
          card.steps = [];
          card.stepsSource = null;
          card.currentTool = null;
          card.currentAction = "";
          card.waitingReason = "";
          card.pendingAction = null;
          card.pendingApprovalId = null;
          card.errorText = "";
          card.subagentCount = 0;
          card.startedAt = now;
        } else {
          const cached = this.titles.get(sid);
          this.map.set(sid, makeCard(sid, now, { runningTurnId: turnId, title: cached || `会话 ${sid}` }));
          if (!cached) this.cb.requestMissingTitle(sid);
        }
        break;
      }
      case "turn.updated": {
        const card = this.map.get(sid);
        if (!card) break;
        if (str(p.status) === "running") {
          card.status = "running";
          card.hasRunning = true;
          if (validId(p.turn_id)) card.runningTurnId = p.turn_id;
        }
        break;
      }
      case "todo.updated": {
        const card = this.map.get(sid);
        if (!card) { this.cb.requestSnapshot(); return; }
        const tid = num(p.turn_id);
        if (p.is_subagent === true) break;
        if (card.runningTurnId != null && tid != null && tid !== card.runningTurnId) break;
        card.steps = parseTodos(p.todos);
        card.stepsSource = "todo";
        if (card.status !== "waiting" && card.status !== "failed") card.status = "running";
        break;
      }
      case "tool.call": {
        const card = this.map.get(sid);
        if (!card) { this.cb.requestSnapshot(); return; }
        const tid = num(p.turn_id);
        if (p.is_subagent === true || str(p.call_key).startsWith("subag:")) break;
        if (card.runningTurnId != null && tid != null && tid !== card.runningTurnId) break;
        const tool = str(p.tool);
        const args = isObj(p.args) ? p.args : undefined;
        const argsPreview = str(p.args_preview);
        if (tool) {
          card.currentTool = { tool, args, argsPreview };
          card.pendingAction = { tool, args, argsPreview };
          const d = toolDisplay(tool, args, argsPreview);
          card.currentAction = d.target ? `${d.verb} · ${d.target}` : d.verb;
        }
        if (card.status !== "waiting" && card.status !== "failed") card.status = "running";
        break;
      }
      case "tool.result": {
        const card = this.map.get(sid);
        if (!card) break;
        const tool = str(p.tool) || card.currentTool?.tool || "工具";
        card.lastResult = { tool, ok: p.ok !== false, at: now };
        break;
      }
      case "approval.request": {
        let card = this.map.get(sid);
        if (!card) {
          const cached = this.titles.get(sid);
          card = makeCard(sid, now, { title: cached || `会话 ${sid}` });
          this.map.set(sid, card);
          if (!cached) this.cb.requestMissingTitle(sid);
        }
        const detail = isObj(p.detail) ? p.detail : {};
        card.status = "waiting";
        card.pendingApprovalId = str(p.approval_id) || null;
        card.waitingReason = str(detail.tool) || str(detail.title) || "等待确认";
        const tool = str(detail.tool) || card.pendingAction?.tool || "";
        const args = isObj(detail.args) ? detail.args : card.pendingAction?.args;
        const argsPreview = str(detail.args_preview) || card.pendingAction?.argsPreview || "";
        if (tool) card.pendingAction = { tool, args, argsPreview };
        break;
      }
      case "approval.response": {
        const card = this.map.get(sid);
        if (!card) break;
        const aid = str(p.approval_id);
        if (card.pendingApprovalId && aid && aid !== card.pendingApprovalId) break;
        card.pendingApprovalId = null;
        card.waitingReason = "";
        card.pendingAction = null;
        if (card.status === "waiting") card.status = card.workflowWaiting ? "waiting" : "running";
        break;
      }
      case "turn.failed":
      case "session.failed": {
        const card = this.map.get(sid);
        if (!card) break;
        card.status = "failed";
        card.hasRunning = false;
        card.runningTurnId = null;
        card.errorText = (str(p.error) || str(p.summary) || "执行失败").slice(0, 140);
        break;
      }
      case "subagent.pending": {
        const card = this.map.get(sid);
        if (!card) break;
        card.subagentCount = Math.max(0, num(p.pending) ?? 0);
        if (card.subagentCount > 0 && card.status === "running" && !card.currentAction) {
          card.currentAction = "子代理执行中";
        }
        break;
      }
      case "subagent.wakeup": {
        const card = this.map.get(sid);
        if (!card) break;
        if (card.status !== "failed") card.status = "running";
        break;
      }
      case "workflow.run.updated": {
        this.cb.requestSnapshot();
        break;
      }
      case "session.updated": {
        const title = str(p.title);
        if (title) this.titles.set(sid, title);
        const card = this.map.get(sid);
        if (card && title) card.title = title;
        break;
      }
      case "turn.cancelled":
      case "turn.interrupted":
      case "turn.completed": {
        const card = this.map.get(sid);
        if (!card) break;
        const tid = num(p.turn_id);
        if (card.runningTurnId != null && tid != null && tid !== card.runningTurnId) break;
        card.hasRunning = false;
        card.runningTurnId = null;
        this.cb.requestSnapshot();
        break;
      }
      case "session.completed": {
        const subPending = Math.max(0, num(p.subagent_pending) ?? 0);
        const card = this.map.get(sid);
        if (!card) break;
        if (subPending > 0) {
          card.subagentCount = subPending;
          card.lastEventAt = now;
          break;
        }
        this.map.delete(sid);
        this.pushRecent(sid, card.title, now);
        break;
      }
      default:
        return;
    }

    const touched = this.map.get(sid);
    if (touched) {
      touched.lastEventAt = now;
      touched.lastWsEventAt = now;
    }
    this.dirty = true;
  }

  /** 收到精确 cancelTurn 成功回执后解除 5s 快照保护，让后续快照可立即移除已停止卡片。 */
  releaseSnapshotGuard(sessionId: number, turnId: number) {
    const card = this.map.get(sessionId);
    if (card && cardStopTarget(card) === turnId) card.lastWsEventAt = 0;
  }

  applyEngineSteps(sessionId: number, rows: TaskRow[]) {
    const card = this.map.get(sessionId);
    if (!card || card.stepsSource === "todo") return;
    card.steps = rows
      .filter((t) => !t.is_hidden && (t.kind === "step" || (t.parent_task_id != null && t.kind !== "group")))
      .map<TaskStep>((t) => ({ content: t.title, activeForm: t.note || "", status: normalizeStep(t.status) }));
    card.stepsSource = "engine";
    this.dirty = true;
  }

  sweepIdle(): boolean {
    const now = this.clock();
    let changed = false;
    for (const [sid, card] of [...this.map.entries()]) {
      if (now - card.lastEventAt > CARD_IDLE_TIMEOUT_MS) {
        this.map.delete(sid);
        changed = true;
      }
    }
    if (changed) this.dirty = true;
    return changed;
  }

  markDirty() { this.dirty = true; }

  consumeDirty(): boolean {
    if (!this.dirty) return false;
    this.dirty = false;
    return true;
  }

  view(order: number[]) {
    const raw = sortTaskCards([...this.map.values()], order);
    return raw.map((c) => ({ ...c, steps: withRunningFallback(c.steps, c.status === "running") }));
  }
}
