import { useEffect, useId, useMemo, useState } from "react";
import { useFlowExpand } from "../../store/flowExpand";
import { notify } from "../../store/toast";
import { ChangeListCard } from "../chat/TurnChangesCard";
import { jobChanges, projectFile, reviewContext, shouldShowJobChanges, type OpenCollabFile } from "./operations";
import { compactArgument, inspectArguments } from "../chat/toolArguments";
import { ToolParameters } from "./ToolParameters";
import { ChatCollapse } from "../chat/ChatCollapse";
import { useRunningTicker } from "../chat/useRunningTicker";
import { IconCheck, IconChevronRight, IconCopy } from "../icons";
import { Badge, Button, Tooltip } from "../ui";
import { action, Avatar, AvatarStack, icon } from "./Common";
import { compactGroupKey, type CompactJob } from "./roundReplies";
import {
    contextPercent, contextTone, formatDuration, formatTokens, jobKeyOf, liveStageText, modeLabel, names,
    statusLabel, type AccountProvider, type Agent, type Job, type Member, type ResumeStrategy, type Round,
    type ToolKind,
  } from "./model";
import { RoleBadge } from "./RoleManagerPanel";
import { useBot } from "./store";

export function Elapsed({ start, end }: { start: number; end?: number }) {
  useRunningTicker(!end);
  return <span className="co-time">{formatDuration(start, end)}</span>;
}

export function Usage({ job, member }: { job?: Job; member: Member }) {
  const showBar = useBot((s) => s.prefs.showContextBar);
  const max = job?.window ?? member.window;
  const input = job?.input;
  const pct = contextPercent(input, max);
  const tone = contextTone(pct);
  const fmt = (n: number) => n.toLocaleString("zh-CN");
  const scope = "最近调用";
  const detailParts = [
    job?.context_id ? `上下文 #${job.context_id.slice(0, 10)}` : job?.continued ? "沿用上下文" : "新上下文",
    `${scope}输入 ${input != null ? (job?.estimated ? "约 " : "") + fmt(input) : "未报告"}`,
    job?.cached_input != null ? `当前缓存 ${fmt(job.cached_input)}` : "当前缓存未报告",
    job?.total_input != null ? `累计输入 ${fmt(job.total_input)}` : "",
    job?.total_cached_input != null ? `累计缓存 ${fmt(job.total_cached_input)}` : "",
    job?.total_output != null ? `累计输出 ${fmt(job.total_output)}` : "",
    job?.transport ? `接入方式 ${job.transport}` : "",
    `输出 ${job?.output != null ? fmt(job.output) : "未报告"}`,
    job?.reasoning_output ? `思考 ${fmt(job.reasoning_output)}` : "",
    `上限 ${max ? fmt(max) : "未报告"}`,
    job?.compacted ? "已压缩上下文" : "",
  ].filter(Boolean);

  return (
    <Tooltip content={detailParts.join(" · ")}>
      <span className="co-usage-pill" data-tone={tone}
        tabIndex={0} aria-label={detailParts.join("，")}>
        {showBar && pct != null && (
          <span className="co-usage-bar" aria-hidden>
            <span className="co-usage-fill" style={{ width: `${pct}%` }} />
          </span>
        )}
        <span className="co-usage-text">
          {input != null ? (
            <>
              {"上下文 "}
              {formatTokens(input)}
              {max ? ` / ${formatTokens(max)}` : ""}
              {pct != null ? ` (${pct}%)` : ""}
            </>
          ) : job?.total_input != null ? (
            <>累计输入 {formatTokens(job.total_input)}</>
          ) : job?.continued ? (
            "已续接上下文"
          ) : (
            "独立上下文"
          )}
        </span>
      </span>
    </Tooltip>
  );
}

const toolNames: Record<string, string> = {
  ask_user_question: "向你提问",
  read_file: "读取文件",
  fs_read: "读取文件",
  read_file_range: "读取片段",
  fs_list: "浏览目录",
  fs_write: "写入文件",
  fs_grep: "搜索内容",
  grep_search: "搜索内容",
  find_by_name: "查找文件",
  editor_apply_diff: "应用更改",
  edit_file: "编辑文件",
  terminal_exec: "执行命令",
  run_command: "执行命令",
  view_file: "查看文件",
  write_to_file: "写入文件",
  list_dir: "浏览目录",
  web_fetch: "读取网页",
  web_search: "搜索网页",
  git_diff: "查看改动",
  codegraph_explore: "代码图谱检索",
};

export const toolLabel = (name: string) => {
  const key = name?.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  return Object.hasOwn(toolNames, key) ? toolNames[key] : compactArgument(name);
};

export function toolKindGlyph(kind?: ToolKind) {
  switch (kind) {
    case "read":
      return "fileText" as const;
    case "write":
      return "diff" as const;
    case "command":
      return "terminal" as const;
    case "search":
      return "fileSearch" as const;
    case "web":
      return "global" as const;
    case "mcp":
      return "api" as const;
    case "agent":
      return "robot" as const;
    default:
      return "tool" as const;
  }
}

/** plan-20261213-collab-flow-overhaul：编辑器式统一差异视图，与常规模式 ToolTree.InlineDiff 视觉完全同源。 */
export function DiffPreview({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <div className="tc-diff-wrap cv co-diff-cv">
      <pre className="tc-diff">
        {lines.map((line, i) => {
          const isAdd = line.startsWith("+") && !line.startsWith("+++");
          const isDel = line.startsWith("-") && !line.startsWith("---");
          const isHunk = line.startsWith("@@") || line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff --git ");
          const kind = isAdd ? "add" : isDel ? "del" : isHunk ? "hunk" : "ctx";
          const sign = isAdd ? "+" : isDel ? "−" : isHunk ? "·" : "";
          const content = isAdd || isDel ? line.slice(1) : line;
          return (
            <div key={i} className={`tc-diff-line ${kind}`}>
              <span className="cv-ln">{sign}</span>
              <code className="cv-code">{content || " "}</code>
            </div>
          );
        })}
      </pre>
    </div>
  );
}

/** 解析 grep 风格输出中的 `path:line: content` 命中，与常规模式 ToolTree 搜索分组同构。 */
function parseCollabGrepGroups(output: string, root: string): Array<{ path: string; rel: string; hits: Array<{ line: number; rest: string }> }> {
  const re = /^((?:[A-Za-z]:[\\/])?[^\s:][^:\n]*?):(\d+):\s?(.*)$/;
  const map = new Map<string, { path: string; rel: string; hits: Array<{ line: number; rest: string }> }>();
  let total = 0;
  for (const raw of output.split("\n")) {
    const m = raw.match(re);
    if (!m) continue;
    const rawPath = m[1];
    const rel = projectFile(rawPath, root);
    const key = rel || rawPath;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { path: rawPath, rel, hits: [] };
      map.set(key, bucket);
    }
    bucket.hits.push({ line: Number(m[2]), rest: m[3] });
    if (++total >= 40) break;
  }
  return total >= 2 ? [...map.values()] : [];
}

/** 复用常规模式命令头风格（`$ 完整命令` + 一键复制）。 */
function CollabCommandHead({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <div className="tc-cmd">
      <span className="tc-cmd-ps" aria-hidden>$</span>
      <code className="tc-cmd-text">{command}</code>
      <Tooltip content={copied ? "已复制" : "复制命令"} side="top">
        <Button
          type="button"
          size="xs"
          iconOnly
          icon={copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          className="tc-cmd-copy"
          aria-label="复制命令"
          onClick={async (e) => {
            e.stopPropagation();
            try {
              await navigator.clipboard.writeText(command);
              setCopied(true);
            } catch {
              notify.error("复制命令失败，请检查剪贴板权限");
            }
          }}
        />
      </Tooltip>
    </div>
  );
}

/** plan-20261213-collab-flow-overhaul：严格按成员完成态门控，仅当该 Agent 完成且有文件改动时才渲染其变更卡片。 */
function ChangedFiles({ job, roundId, root, onOpenFile }: {
  job: Job; roundId: number; root: string; onOpenFile: OpenCollabFile;
}) {
  const ready = shouldShowJobChanges(job);
  const files = useMemo(() => (ready ? jobChanges(job, root) : []), [ready, job, root]);
  if (!ready || !files.length) return null;
  return (
    <div className="turn-changes-stack co-changes-stack">
      <ChangeListCard
        identity={"collab:" + roundId + ":" + job.agent}
        files={files}
        root={root}
        leading={<Avatar agent={job.agent} size={17} />}
        title={`${names[job.agent]} · ${files.length} 个文件已更改`}
        reportError={(message) => notify.error(message)}
        onOpen={(path, mode) => onOpenFile(path, reviewContext(files, path, mode))}
      />
    </div>
  );
}

/** 同一口径供路线、工具胶囊和展开后的成员概况使用。成员子计划与整轮任务不混算。 */
export function describeRound(row: Round) {
  const doneCount = row.jobs.filter((job) => job.state === "done").length;
  const failed = row.jobs.filter((job) => job.state === "failed").length;
  const waiting = row.running && Boolean(row.pending || row.pending_list?.length);
  const active = row.running ? row.jobs.filter((job) => job.state === "running") : [];
  const complete = doneCount > 0 && doneCount === row.jobs.length;
  const stopping = row.running && row.stopping;
  const progress = stopping ? "正在停止" : waiting ? "等你确认"
    : active.length > 1 ? active.length + " 项进行中"
    : active.length === 1 ? (active[0].role_name || names[active[0].agent]) + " · " + liveStageText(active[0].stage)
    : row.running ? "等待执行" : complete ? "全部完成" : failed ? "" : "未全部完成";
  const state = stopping ? "stopping" : waiting ? "waiting" : failed ? "failed"
    : row.running ? "running" : complete ? "done" : "stopped";
  return {
    progress, failed, waiting, state, doneCount,
    caption: state === "failed" ? failed + " 项失败" : progress,
    ratio: doneCount + "/" + row.jobs.length,
  };
}

/** plan-20261213-collab-flow-overhaul：轮次协作路线管线栏（借鉴 Grok Bot / Open.bot 编排透视），
 *  多成员轮次展示实时进度节点、完成成员的变更计数与并行对照视图切换。 */
function RoundPipelineBar({
  row,
  root,
  isParallel,
  compactStates,
  sideBySide,
  onToggleSideBySide,
  onLocate,
}: {
  row: Round;
  root: string;
  isParallel: boolean;
  compactStates: ReadonlyMap<string, CompactJob["state"]>;
  sideBySide: boolean;
  onToggleSideBySide: () => void;
  onLocate?: (row: Round, target: string) => void;
}) {
  if (row.jobs.length < 2) return null;
  const isOrchestrated = row.mode === "orchestrated";
  const { doneCount, failed, waiting, progress } = describeRound(row);
  const roundModeText = modeLabel[row.mode ?? "relay"] ?? "顺序接力";
  return (
    <div className="co-round-bar" role="navigation" aria-label="本轮协作路线">
      <span className="co-round-mode">
        {icon(isOrchestrated ? "cluster" : isParallel ? "tabs" : "arrowRight", 12)}
        <span>{roundModeText}</span>
        <span className="co-round-frac" role="img" aria-label={`已完成 ${doneCount} 项，共 ${row.jobs.length} 项`}>{doneCount}/{row.jobs.length}</span>
      </span>
      <span className="co-round-brief" role={row.running ? "status" : undefined} aria-atomic={row.running || undefined}>
        {progress && <span data-live={row.running} data-waiting={waiting}>{progress}</span>}
        {failed > 0 && <span className="co-brief-failure">{failed} 项失败</span>}
      </span>
      <div className="co-round-steps">
        {row.jobs.map((job, idx) => {
          const jKey = jobKeyOf(job, idx);
          const compact = compactStates.get(jKey);
          const result = compact && compact !== "queued" ? compactJobLabels[compact]
            : job.state === "stopped" || job.state === "failed" ? statusLabel[job.state] : "";
          const awaiting = row.running && job.state === "running" && Boolean(
            row.pending_list?.some((p) => p.agent === job.agent) ||
            (row.pending && (!row.pending.agent || row.pending.agent === job.agent)),
          );
          const changeCount = shouldShowJobChanges(job) ? jobChanges(job, root).length : 0;
          const stepDisplay = job.role_name ? `${job.role_name} · ${names[job.agent]}` : names[job.agent];
          const tip = [
            stepDisplay,
            job.step_title || "",
            awaiting ? "等待确认" : job.state === "running" ? liveStageText(job.stage) : result || statusLabel[job.state],
            changeCount > 0 ? `${changeCount} 个文件已更改` : "",
          ].filter(Boolean).join(" · ");
          return (
            <span className="co-pipe-step-wrap" key={jKey}>
              {idx > 0 && !isParallel && !isOrchestrated && (
                <span className="co-pipe-arrow" aria-hidden>{icon("arrowRight", 11)}</span>
              )}
              <Tooltip content={tip}>
                <Button
                  type="button"
                  size="xs"
                  aria-label={"定位到 " + tip}
                  className="co-pipe-pill"
                  data-state={awaiting ? "waiting" : job.state}
                  onClick={() => onLocate?.(row, jKey)}
                >
                  <Avatar agent={job.agent} size={15} />
                  <span className="co-pipe-pill-name">{job.role_name || names[job.agent]}</span>
                  {result && <span className="co-pipe-result">{result}</span>}
                  <span className="co-pipe-pill-ic" aria-hidden>
                    {awaiting ? icon("clockCircle", 11)
                      : job.state === "running" ? <span className="co-spin">{icon("loading", 11)}</span>
                      : job.state === "done" ? icon("check", 11)
                      : job.state === "failed" ? icon("warning", 11)
                      : <span className="co-pipe-dot" />}
                  </span>
                  {changeCount > 0 && <span className="co-pipe-pill-files">{changeCount} 文件</span>}
                </Button>
              </Tooltip>
            </span>
          );
        })}
      </div>
      {isParallel && (
        <Tooltip content={sideBySide ? "切换为纵向逐条阅读" : "宽屏并排对照各位成员方案"}>
          <Button
            size="xs"
            variant={sideBySide ? "subtle" : "ghost"}
            className="co-compare-toggle"
            aria-pressed={sideBySide}
            icon={icon(sideBySide ? "stack" : "tabs", 12)}
            onClick={onToggleSideBySide}
          >
            {sideBySide ? "纵向阅读" : "并排对照"}
          </Button>
        </Tooltip>
      )}
    </div>
  );
}

type Actions = {
  assign: (agent?: Agent, text?: string, resources?: Round["resources"], original?: Agent[]) => void;
  root: string;
  retryAgent: (agent: Agent, prompt: string, resources?: Round["resources"]) => void;
  forward: (job: Job, agent: Agent) => void;
  inspect: (agent: Agent) => void;
  onLocate?: (row: Round, target: string) => void;
  onSwitchResume?: (agent: AccountProvider, roundId: number, strategy?: ResumeStrategy) => void;
  onOpenFile: OpenCollabFile;
  runningRoom: boolean;
  highlight?: string;
};

/** plan-20261213-collab-v2：规划编排模式下展示规划者拆解的角色协作执行计划板。 */
function OrchestratedPlanCard({
  row,
  onLocate,
}: {
  row: Round;
  onLocate?: (row: Round, target: string) => void;
}) {
  const plan = row.plan;
  if (!plan?.steps?.length) return null;
  const doneCount = plan.steps.filter((s) => s.status === "done").length;
  const labels = { pending: "待执行", running: "执行中", done: "已完成", failed: "失败", stopped: "已停止", skipped: "已跳过" };
  const numbers = new Map(plan.steps.map((s, i) => [s.id, String(i + 1)]));
  return (
    <div className="co-orch-plan" role="region" aria-label="规划编排执行计划">
      <div className="co-orch-plan-head">
        <span className="co-orch-plan-title">
          {icon("listChecks", 15)}
          <span>协作执行计划</span>
          <Badge size="xs" tone="info">规划者 · {names[plan.planner] ?? plan.planner}</Badge>
        </span>
        <Badge size="xs" tone={doneCount === plan.steps.length ? "success" : "neutral"}>
          {doneCount} / {plan.steps.length} 步骤完成
        </Badge>
      </div>
      {plan.summary && <p className="co-orch-plan-summary">{plan.summary}</p>}
      <div className="co-orch-steps">
        {plan.steps.map((step, i) => (
          <Button
            key={step.id}
            type="button"
            variant="ghost"
            className="co-orch-step"
            data-status={step.status}
            aria-label={`定位到第 ${i + 1} 步，${step.title}，${names[step.agent]}，${labels[step.status]}${step.acceptance ? "，" + step.acceptance : ""}`}
            onClick={() => onLocate?.(row, step.job_id || step.agent)}
          >
            <span className="co-orch-step-idx" aria-hidden>
              {step.status === "done"
                ? icon("check", 12)
                : step.status === "running"
                  ? <span className="co-spin">{icon("loading", 12)}</span>
                  : step.status === "failed"
                    ? icon("warning", 12)
                    : i + 1}
            </span>
            <RoleBadge name={step.role_name || step.role_key || "协作"} color={step.role_color} />
            <span className="co-orch-step-main">
              <span className="co-orch-step-title">{step.title}</span>
              {["failed", "stopped", "skipped"].includes(step.status) &&
                <span className="co-orch-step-result">{labels[step.status]}</span>}
              {(step.acceptance || step.depends_on?.length > 0) && (
                <span className="co-orch-step-sub">
                  {step.depends_on?.length > 0 ? `前置：${step.depends_on.map(id => numbers.has(id) ? "第 " + numbers.get(id) + " 步" : id).join("、")}` : ""}
                  {step.depends_on?.length > 0 && step.acceptance ? " · " : ""}
                  {step.acceptance || ""}
                </span>
              )}
            </span>
            <span className="co-orch-step-agent">
              <Avatar agent={step.agent} size={15} />
              <span>{names[step.agent]}</span>
            </span>
          </Button>
        ))}
      </div>
    </div>
  );
}

const compactJobLabels = { queued: "等待执行", unstarted: "未执行", skipped: "已跳过" } as const;

/** plan-20261214-collab-polish：未执行步骤不应和有输出的回复争抢一整张卡片的空间。 */
function CompactRoundJobs({
  row, jobs, inspect, retryAgent, assign, runningRoom,
}: Pick<Actions, "inspect" | "retryAgent" | "assign" | "runningRoom"> & { row: Round; jobs: CompactJob[] }) {
  const [open, setOpen] = useFlowExpand(compactGroupKey(row.id, jobs));
  const detailsId = useId();
  const counts = { queued: 0, unstarted: 0, skipped: 0 };
  for (const entry of jobs) counts[entry.state]++;
  const countText = (Object.keys(counts) as CompactJob["state"][])
    .filter((state) => counts[state] > 0)
    .map((state) => compactJobLabels[state] + " " + counts[state])
    .join(" · ");
  const heading = counts.queued ? "后续步骤" : "未执行步骤";
  const who = [...new Set(jobs.map(({ job }) => job.agent))];
  const preview = [...new Set(jobs.map(({ job }) => job.role_name || names[job.agent]))].join(" · ");

  return (
    <section className="co-compact-jobs" aria-label="未完成的协作步骤">
      {/* 折叠时为每个步骤保留定位锚点，避免右上角工具卡定位到整个轮次的顶部。 */}
      {!open && jobs.map(({ key, job }) => (
        <span key={key} id={"co-" + row.id + "-" + key} data-agent={job.agent}
          className="co-compact-job-anchor" aria-hidden="true" />
      ))}
      <Button type="button" variant="ghost" size="sm" block className="co-compact-jobs-toggle"
        aria-expanded={open} aria-controls={detailsId}
        aria-label={heading + "，" + countText + (open ? "，收起明细" : "，展开明细")}
        onClick={() => setOpen(!open)}>
        <AvatarStack members={who.map((agent) => ({ agent }))} size={17} />
        <span className="co-compact-jobs-summary">
          <strong>{heading}</strong>
          <span className="co-compact-jobs-preview co-clip" aria-hidden="true">{preview}</span>
        </span>
        <Badge size="xs" className="co-compact-jobs-count">{countText}</Badge>
        <IconChevronRight size={13} className="co-compact-jobs-chevron" />
      </Button>
      <div id={detailsId}>
        <ChatCollapse open={open}>
          <ul className="co-compact-job-list">
            {jobs.map(({ key, job, state }) => {
              const label = job.step_title || job.role_name || names[job.agent];
              const tip = [label, names[job.agent], job.model_name, job.error].filter(Boolean).join(" · ");
              return (
                <li key={key} id={open ? "co-" + row.id + "-" + key : undefined}
                  data-agent={open ? job.agent : undefined} className="co-compact-job">
                  <div className="co-compact-job-subject">
                    {action("查看 " + names[job.agent] + " 的成员信息", <Avatar agent={job.agent} size={16} />,
                      () => inspect(job.agent))}
                    {job.role_name && <RoleBadge name={job.role_name} color={job.role_color} />}
                    <Tooltip content={tip}><span className="co-compact-job-title co-clip">{label}</span></Tooltip>
                  </div>
                  <div className="co-compact-job-ops">
                    <span>{compactJobLabels[state]}</span>
                    {state !== "queued" && action(
                      "由 " + names[job.agent] + " 重试原任务", icon("reload", 13), () => retryAgent(job.agent, row.prompt, row.resources), runningRoom)}
                    {state !== "queued" && action(
                      "将原任务重新填入输入框", icon("edit", 13), () => assign(job.agent, row.prompt, row.resources))}
                  </div>
                </li>
              );
            })}
          </ul>
        </ChatCollapse>
      </div>
    </section>
  );
}

// plan-20261213-tool-arguments：审批不依赖摘要。非标准载荷也要能看到原文再做决定。
function ReviewArguments({ value }: { value: unknown }) {
  const info = inspectArguments(value);
  if (info.partial) return <pre>{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</pre>;
  return <ToolParameters review info={info} />;
}

export {
    ChangedFiles, CollabCommandHead, CompactRoundJobs, OrchestratedPlanCard, ReviewArguments, RoundPipelineBar,
    parseCollabGrepGroups,
  };
export type { Actions };
