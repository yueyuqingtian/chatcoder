/** plan-20261213-agy-events：历史参数投影与子会话状态；只有收到明确的结束原因才判定成功。 */
import { inspectArguments } from "../chat/toolArguments";
import type { AgentEnvelope, Job, PlanStep, Round, Subagent, Tool } from "./model";

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const key = (value: unknown) => String(value ?? "").toLowerCase().replace(/[\s_-]/g, "");

/** 只还原独立、完整的旧版转义计划参数；不得对任意工具内容通用解码。 */
export function planDisplayInput(raw: unknown): unknown {
  if (typeof raw !== "string" || raw.length > 64000 || !raw.trimStart().startsWith("{\\")
    || !raw.includes("&#x20;")) return raw;
  const clean = raw.replace(/\\(\r?\n)/g, "$1").replace(/^(?:&#x20;)+/gm, "");
  try {
    const value: unknown = JSON.parse(clean);
    if (record(value) && Object.keys(value).length === 1 && Array.isArray(value.steps)
      && value.steps.length > 0 && value.steps.length <= 200
      && value.steps.every((s) => record(s) && Object.keys(s).length === 2
        && typeof s.title === "string" && s.title.trim() && typeof s.status === "string" && s.status.trim())) {
      return clean;
    }
  } catch { /* 半包或其他内容保留原值。 */ }
  return raw;
}

export function planFromTool(tool: Tool): PlanStep[] {
  const rows = inspectArguments(planDisplayInput(tool.args || tool.summary)).value;
  function read(input: unknown, depth: number): PlanStep[] {
    if (depth > 8 || !record(input)) return [];
    for (const [field, value] of Object.entries(input)) {
      const name = key(field);
      if (name === "steps" && Array.isArray(value)) {
        if (value.some((entry) => !record(entry) || !("status" in entry || "Status" in entry))) return [];
        const plan: PlanStep[] = [];
        for (const entry of value.slice(0, 200)) {
          const title = entry.title ?? entry.Title ?? entry.step ?? entry.content;
          if (typeof title !== "string" || !title.trim()) continue;
          const status = key(entry.status ?? entry.Status);
          plan.push({ step: title.trim().slice(0, 240),
            status: ["done", "completed"].includes(status) ? "completed"
              : ["active", "running", "inprogress"].includes(status) ? "in_progress" : "pending" });
        }
        return plan;
      }
      if (["arguments", "parameters", "args", "input", "function", "rawinput", "params", "toolinput"].includes(name)) {
        const plan = read(value, depth + 1);
        if (plan.length) return plan;
      }
    }
    return [];
  }
  return read(rows, 0);
}

export function visiblePlan(job: Job): PlanStep[] {
  if (job.agent !== "antigravity" || job.plan?.length || job.progress_version) return job.plan ?? [];
  for (let i = job.tools.length - 1; i >= 0; i--) {
    const tool = job.tools[i];
    if (tool.state !== "done") continue;
    const plan = planFromTool(tool);
    if (plan.length) return plan;
  }
  return [];
}

export function planStepDisplayStatus(
  status: PlanStep["status"], jobState: Job["state"], round: Pick<Round, "running" | "stopping">,
): "done" | "pending" | "running" | "interrupted" | "failed" {
  if (status === "completed") return "done";
  if (status === "pending" || jobState === "queued") return "pending";
  // 计划是历史快照，最后一条未完成的步骤不能凌驾于成员/轮次的终态。
  if (jobState === "failed") return "failed";
  if (jobState !== "running" || round.stopping || !round.running) return "interrupted";
  return "running";
}

/** 仅收到工具调用时，不把委派次数当子会话数，不推断任务完成。 */
export function delegationOnly(job: Job): number {
  if (job.agent !== "antigravity" || job.subagents?.length) return 0;
  return job.tools.filter((t) => t.kind === "agent" || key(t.name) === "invokesubagent").length;
}

export function childLabels(children: Subagent[]) {
  const names = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const [i, child] of children.entries()) {
    const title = child.title || "子代理 " + (i + 1);
    const index = (seen.get(title) ?? 0) + 1;
    seen.set(title, index);
    names.set(child.id, index === 1 ? title : title + " " + index);
  }
  return names;
}

export function childStatus(agent: Subagent) {
  switch (agent.state) {
    case "running": return "执行中";
    case "requires_action": return "等待操作";
    case "idle":
      switch (agent.stop_reason) {
        case "end_turn": return "已完成";
        case "cancelled": return "已取消";
        case "error": return "失败";
        case "max_tokens": return "达到长度限制";
        case "max_turn_requests": return "达到轮次限制";
        case "refusal": return "已拒绝";
        default: return "空闲";
      }
    default: return "状态未上报";
  }
}

export function messageSource(msg: AgentEnvelope, session: string | undefined, names: Map<string, string>) {
  if (session && msg.sender === session) {
    return msg.recipient && names.has(msg.recipient) ? "发给 " + names.get(msg.recipient) : "发出消息";
  }
  if (msg.sender && names.has(msg.sender)) return "来自 " + names.get(msg.sender);
  return "会话消息";
}
