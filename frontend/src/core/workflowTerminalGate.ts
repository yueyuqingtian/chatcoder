/** plan-20261218-v89/v96：终态纯人工 Gate 的可中止回执、前置条件与原始提交结果校验。 */
import type { WorkflowNodeOut, WorkflowProgramOut } from "../../../client/src/api/client.timelineTypes";

export const TERMINAL_PRECONDITION_V1 = "terminal_gate_if_match_v1" as const;
export const TERMINAL_MAX_LAST_SEQ = Number.MAX_SAFE_INTEGER - 2;

export type TerminalGatePrecondition = {
  program_id: number;
  session_id: number;
  last_seq: number;
  plan_rev: number;
  node_id: number;
};

export type TerminalGateNodeOffer = {
  flow_key: string;
  node_key: string;
  node_id: number;
  actions: ["abort"];
  abort_precondition?: typeof TERMINAL_PRECONDITION_V1;
  precondition?: TerminalGatePrecondition;
};

export type TerminalGateActionsOffer = {
  program_id: number;
  session_id: number;
  last_seq: number;
  abort_precondition?: string;
  nodes: TerminalGateNodeOffer[];
};

export type TerminalGateOwner = {
  windowOk: boolean;
  sessionId: number | null;
  projectId?: number | null;
};

const MAX_UI_ID = Number.MAX_SAFE_INTEGER;
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_UI_ID;
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const NODE_STATUS_LABELS: Record<string, string> = {
  pending: "未开始",
  queued: "排队中",
  running: "进行中",
  recovering: "网络重试中",
  waiting_approval: "等待工具审批",
  waiting_human: "待你确认",
  awaiting_merge: "等待合并步骤完成",
  done: "已完成",
  failed: "失败",
  interrupted: "已中断，可继续",
  cancelled: "已取消",
  skipped: "已跳过",
};

function statusLabelOf(status: string): string {
  return Object.hasOwn(NODE_STATUS_LABELS, status) ? NODE_STATUS_LABELS[status] : status;
}

function ownerProjectMatches(run: unknown, projectId: number | null | undefined): boolean {
  if (projectId === undefined) return true;
  if (!positive(projectId) || !object(run)) return false;
  return !Object.hasOwn(run, "project_id") || run.project_id === projectId;
}

export function verifiedTerminalGateOffer(
  snap: (WorkflowProgramOut & { terminal_gate_actions?: unknown }) | null | undefined,
  target: { flowKey: string; node: WorkflowNodeOut } | null | undefined,
  owner: TerminalGateOwner,
): TerminalGateNodeOffer | null {
  if (!owner.windowOk || !positive(owner.sessionId) || !object(snap) || !target) return null;
  const { run, flows } = snap;
  const { flowKey, node } = target;
  if (!object(run) || !Array.isArray(flows) || !ownerProjectMatches(run, owner.projectId)) return null;
  if (run.status !== "failed" || !positive(run.id) || !positive(run.session_id) ||
      run.session_id !== owner.sessionId || !positive(run.last_seq)) return null;
  if (!nonEmpty(flowKey) || !object(node) || !nonEmpty(node.key) || !positive(node.id)) return null;
  if (node.kind !== "gate" || node.status !== "waiting_human" || (node.conflict?.kind ?? undefined) !== "gate") return null;

  const matchedFlows = flows.filter((f) => object(f) && object(f.run) && (f.run.package_key ?? "") === flowKey);
  if (matchedFlows.length !== 1 || !Array.isArray(matchedFlows[0].nodes) || !matchedFlows[0].nodes.includes(node)) {
    return null;
  }
  const sameIdNodes = matchedFlows[0].nodes.filter((n) => object(n) && (n.id === node.id || n.key === node.key));
  if (sameIdNodes.length !== 1) return null;

  const raw = snap.terminal_gate_actions;
  if (!object(raw) || raw.program_id !== run.id || raw.session_id !== run.session_id ||
      raw.session_id !== owner.sessionId || raw.last_seq !== run.last_seq ||
      !Array.isArray(raw.nodes) || raw.nodes.length === 0 || raw.nodes.length > 128) return null;

  const matched = raw.nodes.filter(
    (entry): entry is Record<string, unknown> =>
      object(entry) && entry.flow_key === flowKey && entry.node_key === node.key && entry.node_id === node.id,
  );
  if (matched.length !== 1) return null;
  const actions = matched[0].actions;
  if (!Array.isArray(actions) || actions.length !== 1 || actions[0] !== "abort") return null;

  const hasPrecondition = Object.hasOwn(raw, "abort_precondition") && raw.abort_precondition !== undefined;
  if (!hasPrecondition) {
    return { flow_key: flowKey, node_key: node.key, node_id: node.id, actions: ["abort"] };
  }
  if (raw.abort_precondition !== TERMINAL_PRECONDITION_V1) return null;
  if (!positive(run.plan_rev) || run.last_seq > TERMINAL_MAX_LAST_SEQ) return null;
  return {
    flow_key: flowKey,
    node_key: node.key,
    node_id: node.id,
    actions: ["abort"],
    abort_precondition: TERMINAL_PRECONDITION_V1,
    precondition: {
      program_id: run.id,
      session_id: run.session_id,
      last_seq: run.last_seq,
      plan_rev: run.plan_rev,
      node_id: node.id,
    },
  };
}

export function terminalGateAbortBody(
  offer: TerminalGateNodeOffer,
): { decision: "abort"; terminal_gate_if_match?: TerminalGatePrecondition } {
  if (offer.abort_precondition === TERMINAL_PRECONDITION_V1 && offer.precondition) {
    return {
      decision: "abort",
      terminal_gate_if_match: {
        program_id: offer.precondition.program_id,
        session_id: offer.precondition.session_id,
        last_seq: offer.precondition.last_seq,
        plan_rev: offer.precondition.plan_rev,
        node_id: offer.precondition.node_id,
      },
    };
  }
  return { decision: "abort" };
}

export function sameTerminalGateTarget(
  current: WorkflowProgramOut | null | undefined,
  expected: {
    runId: number;
    sessionId: number;
    status: string;
    lastSeq: number;
    planRev: number;
    flowKey: string;
    nodeId: number;
    nodeKey: string;
    attemptNo: number;
    reworkRound: number;
    nodeKind?: string;
    nodeStatus?: string;
  },
  target: { flowKey: string; node: WorkflowNodeOut } | null | undefined,
): boolean {
  if (!object(current) || !object(current.run) || !target || !object(target.node)) return false;
  return current.run.id === expected.runId &&
    current.run.session_id === expected.sessionId &&
    current.run.status === expected.status &&
    current.run.last_seq === expected.lastSeq &&
    current.run.plan_rev === expected.planRev &&
    target.flowKey === expected.flowKey &&
    target.node.id === expected.nodeId &&
    target.node.key === expected.nodeKey &&
    target.node.attempt_no === expected.attemptNo &&
    target.node.rework_round === expected.reworkRound &&
    (expected.nodeKind === undefined || target.node.kind === expected.nodeKind) &&
    (expected.nodeStatus === undefined || target.node.status === expected.nodeStatus);
}

export function verifiedTerminalGateAbortReceipt(
  rawSnap: unknown,
  expected: {
    runId: number;
    sessionId: number;
    lastSeq: number;
    planRev?: number;
    flowKey: string;
    nodeId: number;
    nodeKey: string;
    projectId?: number | null;
  },
): { snapshot: WorkflowProgramOut; nodeTitle: string; reason: string } | null {
  if (!object(rawSnap) || !object(rawSnap.run) || !Array.isArray(rawSnap.flows)) return null;
  const run = rawSnap.run;
  if (!ownerProjectMatches(run, expected.projectId)) return null;
  if (!positive(run.id) || run.id !== expected.runId ||
      !positive(run.session_id) || run.session_id !== expected.sessionId ||
      run.status !== "failed" ||
      !positive(run.last_seq) || run.last_seq <= expected.lastSeq) {
    return null;
  }
  if (expected.planRev !== undefined && positive(expected.planRev) && run.plan_rev !== expected.planRev) {
    return null;
  }
  const matchedFlows = rawSnap.flows.filter(
    (f) => object(f) && object(f.run) && (f.run.package_key ?? "") === expected.flowKey,
  );
  if (matchedFlows.length !== 1 || !Array.isArray(matchedFlows[0].nodes)) return null;
  const matchedNodes = matchedFlows[0].nodes.filter(
    (n: unknown): n is Record<string, unknown> => object(n) && n.id === expected.nodeId && n.key === expected.nodeKey,
  );
  if (matchedNodes.length !== 1) return null;
  const node = matchedNodes[0];
  if (node.kind !== "gate" || node.status !== "failed") return null;

  const reason = typeof node.reason === "string" ? node.reason : "";
  const errMsg = object(node.error) && typeof node.error.message === "string" ? node.error.message : "";
  const hasUserAbortReason = reason === "你中止了这一步" || reason === "用户中止" || errMsg === "用户中止";
  if (!hasUserAbortReason) return null;

  return {
    snapshot: rawSnap as unknown as WorkflowProgramOut,
    nodeTitle: typeof node.title === "string" ? node.title : "",
    reason: reason || errMsg,
  };
}

export function terminalGateAbortSuccessText(title: string, reason?: string): string {
  return `节点已中止：「${title}」${reason ? `（${reason}）` : ""}。仅影响该节点，未改变其他子工作流。`;
}

export function verifiedNonTerminalGateReceipt(
  rawSnap: unknown,
  expected: {
    runId: number;
    sessionId: number;
    lastSeq: number;
    flowKey: string;
    nodeId: number;
    nodeKey: string;
    projectId?: number | null;
  },
): WorkflowProgramOut | null {
  if (!object(rawSnap) || !object(rawSnap.run) || !Array.isArray(rawSnap.flows)) return null;
  const run = rawSnap.run;
  if (!ownerProjectMatches(run, expected.projectId)) return null;
  if (!positive(run.id) || run.id !== expected.runId ||
      !positive(run.session_id) || run.session_id !== expected.sessionId ||
      !positive(run.last_seq) || run.last_seq <= expected.lastSeq) {
    return null;
  }
  const matchedFlows = rawSnap.flows.filter(
    (f) => object(f) && object(f.run) && (f.run.package_key ?? "") === expected.flowKey,
  );
  if (matchedFlows.length !== 1 || !Array.isArray(matchedFlows[0].nodes)) return null;
  const matchedNodes = matchedFlows[0].nodes.filter(
    (n: unknown): n is Record<string, unknown> => object(n) && n.id === expected.nodeId && n.key === expected.nodeKey,
  );
  if (matchedNodes.length !== 1) return null;
  const node = matchedNodes[0];
  if (typeof node.status !== "string" || node.status === "waiting_human") return null;
  return rawSnap as unknown as WorkflowProgramOut;
}

export function reconcileTerminalGateText(
  snap: WorkflowProgramOut | null | undefined,
  expected: {
    runId: number;
    sessionId: number;
    flowKey: string;
    nodeId: number;
    nodeKey: string;
    fallbackTitle: string;
  },
  prefix: string,
): string {
  if (object(snap) && object(snap.run) && snap.run.id === expected.runId &&
      snap.run.session_id === expected.sessionId && Array.isArray(snap.flows)) {
    const flow = snap.flows.find((f) => object(f) && object(f.run) && (f.run.package_key ?? "") === expected.flowKey);
    const node = Array.isArray(flow?.nodes)
      ? flow.nodes.find((n) => object(n) && n.id === expected.nodeId && n.key === expected.nodeKey)
      : undefined;
    if (node) {
      const title = typeof node.title === "string" && node.title ? node.title : expected.fallbackTitle;
      const label = statusLabelOf(typeof node.status === "string" ? node.status : "");
      const reason = typeof node.reason === "string" && node.reason ? `（${node.reason}）` : "";
      return `${prefix}已只读核对：节点「${title}」当前状态为「${label}」${reason}，不会自动重试。`;
    }
  }
  return `${prefix}当前未能核对到匹配节点的最新状态，请手动刷新后再确认（不会自动重发）。`;
}

export function singleNodeGateOutcome(
  snap: WorkflowProgramOut | null | undefined,
  flowKey: string,
  nodeId: number,
  nodeKey: string,
  fallbackTitle: string,
): string | null {
  if (!object(snap) || !Array.isArray(snap.flows)) return null;
  const flow = snap.flows.find((f) => object(f) && object(f.run) && (f.run.package_key ?? "") === flowKey);
  const node = Array.isArray(flow?.nodes) ? flow.nodes.find((n) => object(n) && n.id === nodeId && n.key === nodeKey) : undefined;
  if (!node || node.status === "waiting_human") return null;
  const label = statusLabelOf(node.status);
  return `已更新节点「${node.title || fallbackTitle}」状态：${label}${node.reason ? `（${node.reason}）` : ""}。`;
}
