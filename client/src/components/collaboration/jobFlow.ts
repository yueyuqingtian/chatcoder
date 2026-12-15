/** plan-20261213-message-rails：消息是过程分段的硬边界。工具完成/补参不能把工具从发起位置挪到最后。 */
import { visiblePlan } from "./agentProgress";
import type { Job, JobEvent, Round, Tool } from "./model";

type Step =
  | { kind: "thinking"; text: string; active: boolean; count?: number }
  | { kind: "plan" }
  | { kind: "tools"; tools: Tool[] };

export type FlowItem =
  | { kind: "text"; text: string }
  | { kind: "process"; steps: Step[] };

/** plan-20261213-collab-flow-overhaul：与常规轮次一致，最后一条正文及后续补到的工具都留在汇报区。 */
export function splitReply(items: FlowItem[], done: boolean) {
  let start = items.length;
  if (done) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === "text") { start = i; break; }
    }
  } else if (items.at(-1)?.kind === "text") {
    // 流式回答在收起容器外增量更新，成员结束时避免正文先被折叠再出现一次。
    start--;
  }
  return { process: items.slice(0, start), report: items.slice(start), start };
}

export function jobFlow(job: Job): FlowItem[] {
  const flow: FlowItem[] = [];
  const steps = (): Step[] => {
    const tail = flow.at(-1);
    if (tail?.kind === "process") return tail.steps;
    const next: Step[] = [];
    flow.push({ kind: "process", steps: next });
    return next;
  };
  const seen = new Set<number>();
  const addTool = (index: number) => {
    if (seen.has(index) || !Number.isInteger(index) || !job.tools[index]) return;
    seen.add(index);
    const parts = steps();
    const last = parts.at(-1);
    if (last?.kind === "tools") last.tools.push(job.tools[index]);
    else parts.push({ kind: "tools", tools: [job.tools[index]] });
  };
  const timeline = Array.isArray(job.timeline) ? job.timeline : [];
  const has = (kind: JobEvent["kind"]) => timeline.some((item) =>
    item?.kind === kind && item.kind !== "tool" && typeof item.text === "string" && item.text.trim());
  const liveThinking = job.state === "running" && job.stage === "思考中";
  const hasThinking = has("thinking");
  const liveCountOnly = job.agent === "codex" && job.state === "running";
  const legacyThinking = job.thinking?.trim() || "";
  if (visiblePlan(job).length) steps().push({ kind: "plan" });
  // plan-20261213-collab-codex-thinking：旧存档只有总量，不从标点或正文猜测时间线；
  // 运行中或已有时间线但未返回思考正文时，禁止凭 reasoning_output 在顶部伪造思考块（底部状态行已展示「思考中」）。
  if (!hasThinking && legacyThinking) {
    steps().push({ kind: "thinking", text: job.thinking || "", active: false, count: liveCountOnly ? undefined : job.reasoning_output });
  } else if (!hasThinking && !timeline.length && job.state !== "running" && job.reasoning_output) {
    steps().push({ kind: "thinking", text: "", active: false, count: job.reasoning_output });
  }

  let counted = false;
  let lastThinkingHasText = true;
  for (const item of timeline) {
    if (!item) continue;
    if (item.kind === "thinking") lastThinkingHasText = Boolean(item.text?.trim());
    if (item.kind === "tool") {
      // 先按本轮索引取值；兼容只有 key 或由旧适配器重排过的快照。
      const { key, index } = item;
      addTool(key && job.tools[index]?.key !== key ? job.tools.findIndex((t) => t.key === key) : index);
    } else if (typeof item.text === "string" && item.text.trim()) {
      if (item.kind === "text") flow.push({ kind: "text", text: item.text });
      if (item.kind === "thinking") {
        steps().push({
          kind: "thinking", text: item.text, active: false,
          count: counted || liveCountOnly ? undefined : job.reasoning_output,
        });
        counted = true;
      }
    }
  }
  // 老服务及迁移中的不完整快照仍可查看遗漏工具，但绝不再追加已拆成片段的整段答复。
  job.tools.forEach((_, i) => addTool(i));
  if (!has("text") && job.text?.trim()) flow.push({ kind: "text", text: job.text });
  // plan-20261213-collab-codex-thinking：仅当整条消息流最末尾正是带正文的思考块时，才标为流式活跃态。
  // Codex 可以先声明新步骤但还没有摘要；这种情况下不能点亮上一段的思考。
  if (liveThinking && (!liveCountOnly || lastThinkingHasText)) {
    const tail = flow.at(-1);
    const lastStep = tail?.kind === "process" ? tail.steps.at(-1) : undefined;
    if (lastStep?.kind === "thinking" && lastStep.text.trim()) {
      lastStep.active = true;
      if (liveCountOnly) lastStep.count = job.reasoning_output;
    }
  }
  return flow;
}

/** 时间线中的简报可能并未写回最终答复；旧工具参数也可能是结构化对象。 */
export function matchesRound(row: Round, query: string): boolean {
  const q = query.trim().toLowerCase();
  const match = (value: unknown) => {
    if (value == null) return false;
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return text?.toLowerCase().includes(q);
  };
  const matchesTool = (t: Tool) => [t.name, t.path, t.summary, t.args, t.output, t.diff].some(match);
  return !q || match(row.prompt) || row.jobs.some((job) =>
    match(job.text) || match(job.thinking) || match(job.error) ||
    job.timeline?.some((item) => item && item.kind !== "tool" && match(item.text)) ||
    visiblePlan(job).some((p) => match(p.step)) || job.files?.some(match) || job.file_changes?.some((f) => match(f.path)) ||
    job.messages?.some((m) => match(m.text)) ||
    job.subagents?.some((a) => [a.title, a.description, a.text, a.thinking, a.error].some(match)
      || a.plan?.some((p) => match(p.step)) || a.messages?.some((m) => match(m.text))
      || a.files?.some(match) || a.tools?.some(matchesTool)) ||
    job.tools.some(matchesTool));
}
