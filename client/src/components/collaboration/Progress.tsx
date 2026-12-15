import { CollabSentResources } from "./ComposerResources";
import { memo, useEffect, useId, useMemo, useState } from "react";
import { useFlowExpand, writeFlowExpand } from "../../store/flowExpand";
import { notify } from "../../store/toast";
import { ChangeListCard } from "../chat/TurnChangesCard";
import { ClampBlock } from "../chat/ClampBlock";
import { CodeView } from "../chat/CodeView";
import { ReplyFlow } from "./ProcessRail";
import { PromptBubble } from "../chat/UserBubble";
import {
  jobChanges,
  operationArguments,
  operationKind,
  operationPaths,
  operationSummary,
  projectFile,
  reviewContext,
  shouldShowJobChanges,
  type OpenCollabFile,
} from "./operations";
import { compactArgument, inspectArguments } from "../chat/toolArguments";
import { ToolParameters } from "./ToolParameters";
import { ChatCollapse } from "../chat/ChatCollapse";
import { useRunningTicker } from "../chat/useRunningTicker";
import { IconCheck, IconChevronRight, IconCopy, IconInfo } from "../icons";
import { Badge, Button, Checkbox, Input, Menu, Tooltip } from "../ui";
import { action, Avatar, AvatarStack, icon } from "./Common";
import { compactGroupKey, groupRoundReplies, type CompactJob } from "./roundReplies";
import {
  contextPercent,
  contextTone,
  effortLabel,
  formatDuration,
  formatTokens,
  jobKeyOf,
  liveStageText,
  modeLabel,
  names,
  statusLabel,
  type AccountProvider,
  type Agent,
  type Job,
  type Member,
  type Pending,
  type ResumeStrategy,
  type Round,
  type Tool,
  type ToolKind,
} from "./model";
import { RoleBadge } from "./RoleManagerPanel";
import { botApi, useBot } from "./store";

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

/** plan-20261213-collab-flow-overhaul：全面对齐常规模式 ToolTree 展开面板——
 *  命令类走 `$ 命令头 + ClampBlock`，读文件走 `CodeView`，搜索走分组命中，写文件走编辑器式 `DiffPreview`。 */
function ToolDetail({ tool, root, onOpenFile }: { tool: Tool; root: string; onOpenFile?: (path: string) => void }) {
  const [copied, setCopied] = useState(false);
  const running = tool.state === "running";
  const kind = operationKind(tool);
  const paths = useMemo(() => operationPaths(tool, root), [tool, root]);
  const info = useMemo(() => operationArguments(tool), [tool]);
  const grepGroups = useMemo(
    () => (kind === "search" && tool.output ? parseCollabGrepGroups(tool.output, root) : []),
    [kind, tool.output, root],
  );
  const copyText = tool.diff || tool.output || info.command || info.text
    || (!info.partial && tool.args ? JSON.stringify(info.value, null, 2) : "");
  const copyOut = async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      notify.error("复制失败，请检查剪贴板权限");
    }
  };

  // 纯读文件且有代码输出：直接走常规模式同款编辑器 CodeView（自带文件头/行号/高亮/自动换行）
  if (kind === "read" && paths.length === 1 && tool.output && !tool.diff) {
    return (
      <div className="co-detail co-detail-code">
        <CodeView path={paths[0]} text={tool.output} />
        {onOpenFile && (
          <div className="co-detail-foot co-row co-between">
            <small className="co-clip">{statusLabel[tool.state]} {formatDuration(tool.started, tool.ended)}</small>
            <Button size="xs" variant="ghost" icon={icon("fileText", 12)} onClick={() => onOpenFile(paths[0])}>
              在右侧打开
            </Button>
          </div>
        )}
      </div>
    );
  }

  // 命令类工具：复用常规模式 $ 命令头 + ClampBlock 折叠输出
  const commandText = kind === "command" ? (info.command || info.argv || "").trim() : "";
  const extraRows = commandText ? info.rows.filter((r) => !/^(命令|command|cmd)$/i.test(r.label)) : info.rows;
  const hasAnyContent = Boolean(commandText || extraRows.length || tool.args || tool.diff || tool.output);

  return (
    <div className="co-detail">
      {commandText && <CollabCommandHead command={commandText} />}

      {!commandText && (
        <div className="co-row co-between co-detail-bar">
          <small className="co-clip">
            {toolLabel(tool.name)} · {statusLabel[tool.state]} {formatDuration(tool.started, tool.ended)}
            {tool.path ? ` · ${tool.path}` : ""}
          </small>
          <div className="co-row co-detail-actions">
            {onOpenFile && paths.length === 1 && (
              <Button size="xs" variant="ghost" icon={icon("fileText", 12)} onClick={() => onOpenFile(paths[0])}>预览</Button>
            )}
            <Button size="xs" variant="ghost" disabled={!copyText} icon={icon(copied ? "check" : "copy", 12)} onClick={() => void copyOut()}>
              {copied ? "已复制" : "复制"}
            </Button>
          </div>
        </div>
      )}

      {paths.length > 1 && onOpenFile && (
        <div className="co-files-strip">
          {paths.map((path) => (
            <Button size="xs" key={path} variant="outline" onClick={() => onOpenFile(path)}>
              <span className="co-clip">{path}</span>
            </Button>
          ))}
        </div>
      )}

      {!hasAnyContent && !running && (
        <div className="tc-empty" data-state={tool.state === "failed" ? "fail" : "done"}>
          <IconInfo size={14} />
          <span>{tool.state === "failed" ? "执行失败，没有返回错误信息" : `${statusLabel[tool.state]}，没有输出`}</span>
        </div>
      )}

      {!!(extraRows.length || (!commandText && tool.args)) && (
        <ToolParameters info={commandText ? { ...info, rows: extraRows } : info} running={running} />
      )}

      {tool.diff && <DiffPreview diff={tool.diff} />}

      {grepGroups.length > 0 ? (
        <div className="tc-grep-groups co-grep-box">
          {grepGroups.map((grp) => (
            <div key={grp.rel || grp.path} className="tc-grep-group">
              <div className="tc-grep-file">
                <span className="tc-grep-file-path">{grp.rel || grp.path}</span>
                <span className="tc-grep-file-count">{grp.hits.length} 处</span>
              </div>
              {grp.hits.map((hit, idx) => (
                <Button
                  key={idx}
                  type="button"
                  size="xs"
                  className="tc-grep-hit"
                  disabled={!onOpenFile || !grp.rel}
                  onClick={() => grp.rel && onOpenFile?.(grp.rel)}
                >
                  <span className="tc-grep-ln">{hit.line}</span>
                  <span className="tc-grep-text">{hit.rest}</span>
                </Button>
              ))}
            </div>
          ))}
        </div>
      ) : tool.output ? (
        <div className="co-detail-output">
          <ClampBlock text={tool.output} preClassName="tc-plain" copyText={tool.output} />
        </div>
      ) : running ? (
        <div className="tc-empty" data-state="running">
          <IconInfo size={14} />
          <span className="text-shine">{kind === "command" ? "命令执行中，暂时还没有输出…" : "正在执行，等待返回…"}</span>
        </div>
      ) : commandText ? (
        <div className="tc-empty" data-state={tool.state === "failed" ? "fail" : "done"}>
          <IconInfo size={14} />
          <span>{tool.exit_note || (tool.state === "failed" ? "命令执行失败，没有输出" : "命令已执行完成，没有输出")}</span>
        </div>
      ) : null}
    </div>
  );
}

export function ToolRow({ tool, root, onOpenFile }: {
  tool: Tool;
  root: string;
  onOpenFile: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const active = tool.state === "running";
  const kind = operationKind(tool);
  const verb = kind === "command" ? "运行" : kind === "write" ? "编辑" : kind === "read" ? "读取" : toolLabel(tool.name) || "调用";
  const summary = operationSummary(tool, root);
  const shown = kind === "write" || kind === "read" ? summary.split("/").pop() : summary;
  return (
    <div className="tc-node" data-state={tool.state}>
      <Button size="sm" block className="tc-row has-output" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="tc-icon">{icon(toolKindGlyph(kind), 15)}</span>
        <span className={"tc-verb" + (active ? " text-shine" : "")}>{verb}</span>
        {summary && <Tooltip content={summary}><span className="tc-query co-clip">{shown}</span></Tooltip>}
        {tool.state === "failed" && <span className="tc-status fail">失败</span>}
        <IconChevronRight className={"tc-chevron" + (open ? " open" : "")} size={12} />
      </Button>
      <ChatCollapse open={open}>
        <div className="tc-output co-wb-tool-out">
          <ToolDetail tool={tool} root={root} onOpenFile={onOpenFile} />
        </div>
      </ChatCollapse>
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

/** plan-20261213-collab-flow-overhaul：轮次协作路线管线栏（借鉴 Grok Bot / Open.bot 编排透视），
 *  多成员轮次展示实时进度节点、完成成员的变更计数与并行对照视图切换。 */
function RoundPipelineBar({
  row,
  root,
  isParallel,
  sideBySide,
  onToggleSideBySide,
  onLocate,
}: {
  row: Round;
  root: string;
  isParallel: boolean;
  sideBySide: boolean;
  onToggleSideBySide: () => void;
  onLocate?: (row: Round, target: string) => void;
}) {
  if (row.jobs.length < 2) return null;
  const doneCount = row.jobs.filter((j) => j.state === "done").length;
  const isOrchestrated = row.mode === "orchestrated";
  const roundModeText = modeLabel[row.mode ?? "relay"] ?? "顺序接力";
  return (
    <div className="co-round-bar" role="navigation" aria-label="本轮协作路线">
      <span className="co-round-mode">
        {icon(isOrchestrated ? "cluster" : isParallel ? "tabs" : "arrowRight", 12)}
        <span>{roundModeText}</span>
        <span className="co-round-frac">{doneCount}/{row.jobs.length}</span>
      </span>
      <div className="co-round-steps">
        {row.jobs.map((job, idx) => {
          const jKey = jobKeyOf(job, idx);
          const awaiting = Boolean(
            row.pending_list?.some((p) => p.agent === job.agent) ||
            (row.pending && (!row.pending.agent || row.pending.agent === job.agent)),
          );
          const changeCount = shouldShowJobChanges(job) ? jobChanges(job, root).length : 0;
          const stepDisplay = job.role_name ? `${job.role_name} · ${names[job.agent]}` : names[job.agent];
          const tip = [
            stepDisplay,
            job.step_title || "",
            awaiting ? "等待确认" : job.state === "running" ? liveStageText(job.stage) : statusLabel[job.state],
            changeCount > 0 ? `${changeCount} 个文件已更改` : "",
          ].filter(Boolean).join(" · ");
          return (
            <span className="co-pipe-step-wrap" key={jKey}>
              {idx > 0 && !isParallel && (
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
              {(step.acceptance || step.depends_on?.length > 0) && (
                <span className="co-orch-step-sub">
                  {step.depends_on?.length > 0 ? `依赖 ${step.depends_on.join("、")}` : ""}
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

export const RoundView = memo(function RoundView({
  row,
  root,
  members,
  assign,
  retryAgent,
  forward,
  inspect,
  onLocate,
  onSwitchResume,
  onOpenFile,
  runningRoom,
  highlight = "",
}: Actions & { row: Round; members: Member[] }) {
  const [copied, setCopied] = useState("");
  const [sideBySide, setSideBySide] = useState(
    () => localStorage.getItem("cc.collaboration.parallelLayout") === "columns",
  );
  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
    } catch {
      setCopied("failed");
    }
    window.setTimeout(() => setCopied(""), 1600);
  };

  const toggleSideBySide = () => {
    setSideBySide((prev) => {
      const next = !prev;
      localStorage.setItem("cc.collaboration.parallelLayout", next ? "columns" : "stack");
      return next;
    });
  };

  const isParallel = row.mode === "parallel" && row.jobs.length > 1;
  const replies = useMemo(() => groupRoundReplies(row), [row]);
  const locateReply = (round: Round, key: string) => {
    const group = replies.find((reply) => reply.kind === "compact" && reply.jobs.some((job) => job.key === key));
    if (group?.kind === "compact") writeFlowExpand(compactGroupKey(row.id, group.jobs), true);
    onLocate?.(round, key);
  };
  const queryMatch = Boolean(highlight.trim());
  const started = new Date(row.started);

  return (
    <section data-round-id={row.id} className={"co-round" + (queryMatch ? " is-search-hit" : "")}>
      <div className="co-mine">
        <PromptBubble text={row.prompt} identity={"collab:" + row.id} />
        <CollabSentResources row={row} />
        <div className="co-mine-meta co-row">
          <div className="co-mine-actions">
            {action("复制任务", icon(copied === "prompt" ? "check" : "copy", 14), () => void copyText("prompt", row.prompt))}
            {action("重新填入输入框", icon("edit", 14), () => assign(undefined, row.prompt, row.resources, row.jobs.map((job) => job.agent)))}
          </div>
          {Number.isFinite(started.getTime()) && (
            <time className="co-time" dateTime={started.toISOString()}>
              {started.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
            </time>
          )}
        </div>
      </div>

      <RoundPipelineBar
        row={row}
        root={root}
        isParallel={isParallel}
        sideBySide={sideBySide}
        onToggleSideBySide={toggleSideBySide}
        onLocate={locateReply}
      />

      <OrchestratedPlanCard row={row} onLocate={locateReply} />

      <div className={"co-replies" + (isParallel ? " is-parallel" : "") + (isParallel && sideBySide ? " is-side-by-side" : "")}>
        {replies.map((reply) => {
          if (reply.kind === "compact") {
            return <CompactRoundJobs key={compactGroupKey(row.id, reply.jobs)} row={row} jobs={reply.jobs}
              inspect={inspect} retryAgent={retryAgent} assign={assign} runningRoom={runningRoom} />;
          }
          const { job, index } = reply;
          const jKey = jobKeyOf(job, index);
          const member = members.find((m) => m.agent === job.agent) ?? {
            agent: job.agent,
            model: job.model || "",
            name: job.model_name || names[job.agent],
            effort: job.effort || "",
          };
          const shownModel = job.model_name || member.name;
          const shownEffort = job.effort ?? member.effort;
          const active = job.state === "running";
          const queuedCompact = job.state === "queued" && !job.text && !job.tools.length && !job.error;
          const pendingForJob =
            row.pending_list?.find((p) => p.agent === job.agent) ??
            (row.pending && (!row.pending.agent || row.pending.agent === job.agent) ? row.pending : null);

          if (queuedCompact) {
            const waitingFor = !isParallel && index > 0 ? names[row.jobs[index - 1].agent] : "";
            return (
              <article
                key={jKey}
                id={"co-" + row.id + "-" + jKey}
                data-agent={job.agent}
                data-state="queued"
                className="co-job-queued"
                aria-label={names[job.agent] + " 排队等待中"}
              >
                <Button size="sm" variant="ghost" className="co-queued-agent" onClick={() => inspect(job.agent)}>
                  <Avatar agent={job.agent} size={20} />
                  <b>{names[job.agent]}</b>
                </Button>
                {job.role_name && <RoleBadge name={job.role_name} color={job.role_color} />}
                <span className="co-model-tag co-clip">
                  {job.step_title || (shownModel + (shownEffort ? " · " + effortLabel(shownEffort) : ""))}
                </span>
                <span className="co-queued-hint co-clip">
                  {waitingFor ? `等待前置步骤完成…` : "排队等待执行…"}
                </span>
              </article>
            );
          }

          const route = job.step_title
            ? job.step_title
            : isParallel
              ? "并行 " + (index + 1) + "/" + row.jobs.length
              : index > 0 ? (row.jobs[index - 1].state === "done"
                ? "接续 " + names[row.jobs[index - 1].agent]
                : "接力 " + (index + 1) + "/" + row.jobs.length) : "";
          const stateLabel = active ? liveStageText(job.stage, Boolean(pendingForJob)) : statusLabel[job.state];
          const canSwitchAccount = job.agent === "codex" || job.agent === "antigravity";
          return (
            <article key={jKey} id={"co-" + row.id + "-" + jKey} data-agent={job.agent} data-state={job.state}
              className="co-job-card"
              aria-label={names[job.agent] + " 的回复"}>
              <div className="co-grow co-article-body">
                <header className="co-byline">
                  <div className="co-agent-line">
                    <Tooltip content={"查看 " + names[job.agent] + " 的成员信息与历史回复"}>
                      <Button size="sm" variant="ghost" aria-label={"查看成员 " + names[job.agent]} onClick={() => inspect(job.agent)}>
                        <Avatar agent={job.agent} size={22} />
                        <b>{names[job.agent]}</b>
                      </Button>
                    </Tooltip>
                    <div className="co-agent-fields">
                      {job.role_name && <RoleBadge name={job.role_name} color={job.role_color} />}
                      <Tooltip content={shownModel + " · 思考深度：" + effortLabel(shownEffort)}>
                        <span className="co-model-tag co-clip">
                          {shownModel}{shownEffort ? " · " + effortLabel(shownEffort) : ""}
                        </span>
                      </Tooltip>
                      {route && <small className="co-from co-clip">{route}</small>}
                      {job.compacted && <Badge size="xs" tone="info">上下文已压缩</Badge>}
                    </div>
                  </div>
                  <div className="co-row co-run-meta">
                    <span className="co-status co-row" data-state={pendingForJob ? "waiting" : job.state}>
                      <span className={active && !pendingForJob ? "co-spin" : ""}>
                        {icon(active && pendingForJob ? "clockCircle" : active ? "loading" : job.state === "done" ? "check"
                          : job.state === "failed" ? "warning" : "clockCircle", 13)}
                      </span>
                      <Tooltip content={stateLabel}>
                        <span className="co-clip">{active && !pendingForJob ? "执行中" : stateLabel}</span>
                      </Tooltip>
                    </span>
                    {!!job.started && !!job.ended && (
                      <Elapsed start={job.started} end={job.ended} />
                    )}
                  </div>
                </header>

                <ReplyFlow job={job} roundId={row.id} root={root} onOpenFile={onOpenFile}
                  stageLabel={stateLabel}
                  renderDetail={(tool) => <ToolDetail tool={tool} root={root} onOpenFile={onOpenFile} />} />

                {job.error && (
                  <div role="alert" className="co-error-card co-row co-between">
                    <span>
                      {job.error}
                      {job.resume_rejected && "（跨账号无法继续原会话，可改用「新对话注入摘要续接」）"}
                    </span>
                    {!runningRoom && (
                      <div className="co-acct-toolbar-ops">
                        {canSwitchAccount && onSwitchResume && (
                          <Button
                            size="xs"
                            variant={job.quota_exceeded || job.resume_rejected ? "primary" : "outline"}
                            icon={icon("user", 12)}
                            onClick={() =>
                              onSwitchResume(
                                job.agent as AccountProvider,
                                row.id,
                                job.resume_rejected ? "new_session_summary" : undefined,
                              )
                            }
                          >
                            {job.quota_exceeded
                              ? "额度不足 · 切号并续接"
                              : job.resume_rejected
                                ? "新对话摘要续接"
                                : "切换账号续接"}
                          </Button>
                        )}
                        <Button size="xs" variant="outline" icon={icon("reload", 12)} onClick={() => retryAgent(job.agent, row.prompt, row.resources)}>
                          立即重试
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                <ChangedFiles job={job} roundId={row.id} root={root} onOpenFile={onOpenFile} />

                {!active && job.state !== "queued" && (
                  <footer className="co-row co-meta">
                    <div className="co-actions co-row">
                      {copied === "failed" && <small>复制失败</small>}
                      {job.text &&
                        action("复制回复", icon(copied === job.agent ? "check" : "copy", 14), () => void copyText(job.agent, job.text))}
                      {job.state !== "done" ? (
                        <>
                          {!job.error && (
                            <Button size="xs" variant="ghost" icon={icon("reload", 13)} disabled={runningRoom} onClick={() => retryAgent(job.agent, row.prompt, row.resources)}>
                              重试
                            </Button>
                          )}
                          <Button size="xs" variant="ghost" onClick={() => assign(job.agent, row.prompt, row.resources)}>
                            重新填写
                          </Button>
                        </>
                      ) : (
                        <Button size="xs" variant="ghost" onClick={() => assign(job.agent)}>
                          追问
                        </Button>
                      )}
                      {job.text && members.length > 1 && (
                        <Menu
                          side="top"
                          trigger={
                            <Button size="xs" variant="ghost" icon={icon("arrowRight", 13)}>
                              转交
                            </Button>
                          }
                          entries={members
                            .filter((m) => m.agent !== job.agent)
                            .map((m) => ({
                              label: names[m.agent],
                              icon: <Avatar agent={m.agent} size={18} />,
                              onSelect: () => forward(job, m.agent),
                            }))}
                        />
                      )}
                    </div>
                    <Usage job={job} member={member} />
                  </footer>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
});

// plan-20261213-tool-arguments：审批不依赖摘要。非标准载荷也要能看到原文再做决定。
function ReviewArguments({ value }: { value: unknown }) {
  const info = inspectArguments(value);
  if (info.partial) return <pre>{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</pre>;
  return <ToolParameters review info={info} />;
}

export function Approval({
  pending,
  id,
  queueCount = 1,
}: {
  pending: Pending;
  id: number;
  queueCount?: number;
}) {
  const questions = pending.detail.kind === "question" ? pending.detail.questions : undefined;
  const [values, setValues] = useState<Record<string, string | string[]>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const decide = async (approved: boolean) => {
    setBusy(true);
    try {
      await botApi.answer(id, pending.id, approved, values);
    } catch (e) {
      setBusy(false);
      setError(String(e));
    }
  };

  return (
    <div className="co-approval">
      <div className="co-row co-between co-approval-head">
        <span className="co-row">
          {pending.agent && <Avatar agent={pending.agent} size={20} />}
          <b>{pending.agent ? `${names[pending.agent]} 请求确认 · ` : ""}{pending.label || "需要确认"}</b>
        </span>
        {queueCount > 1 && <Badge size="xs" tone="warning">待处理 {queueCount} 项</Badge>}
      </div>
      {questions?.length ? (
        questions.map((q, i) => {
          const value = values[i] ?? "";
          const chosen = Array.isArray(value) ? value : [value];
          return (
            <div key={i} className="co-approval-q">
              <p>{q.question}</p>
              <div className="co-row co-answers">
                {q.options?.map((opt) => (
                  <Checkbox
                    key={opt}
                    checked={chosen.includes(opt)}
                    label={opt}
                    onChange={(checked) =>
                      setValues({
                        ...values,
                        [i]: q.multiple
                          ? checked
                            ? [...chosen.filter(Boolean), opt]
                            : chosen.filter((x) => x !== opt)
                          : checked
                            ? opt
                            : "",
                      })
                    }
                  />
                ))}
              </div>
              {(!q.options?.length || q.allow_custom !== false) && (
                <Input
                  placeholder="填写回答"
                  value={typeof value === "string" ? value : ""}
                  onChange={(e) => setValues({ ...values, [i]: e.target.value })}
                />
              )}
            </div>
          );
        })
      ) : (
        <>
          {typeof pending.detail.risk_note === "string" && <p>{pending.detail.risk_note}</p>}
          {typeof pending.detail.reason === "string" && <p>{pending.detail.reason}</p>}
          {typeof pending.detail.cwd === "string" && <small>工作目录 · {pending.detail.cwd}</small>}
          {typeof pending.detail.command === "string" ? (
            <pre>{pending.detail.command}</pre>
          ) : (
            <ReviewArguments value={pending.detail.args ?? pending.detail} />
          )}
        </>
      )}
      {error && <small className="co-error">{error}</small>}
      <div className="co-row co-approval-actions">
        <Button size="sm" disabled={busy} onClick={() => void decide(false)}>
          {questions ? "跳过" : "拒绝"}
        </Button>
        <Button size="sm" disabled={busy} variant="primary" onClick={() => void decide(true)}>
          {questions ? "提交回答" : "允许本次"}
        </Button>
      </div>
    </div>
  );
}
