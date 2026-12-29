import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { IconArrowToggle, IconChevronRight, IconClock } from "../icons";
import { Button, Markdown, MarkdownResourceContext, Tooltip } from "../ui";
import { ChatCollapse, ProcessCollapse } from "../chat/ChatCollapse";
import { ProcessGroupView } from "../chat/ProcessGroup";
import { StreamingMarkdown } from "../chat/StreamingMarkdown";
import { ThinkingBlock } from "../chat/ThinkingBlock";
import { flattenClusterNodes } from "../chat/timeline";
import { ToolSurface, ToolTree } from "../chat/ToolTree";
import { RunStatusLine } from "../chat/StreamingText";
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { dropFlowExpand, useTurnCollapse } from "../../store/flowExpand";
import { icon } from "./Common";
import { jobFlow, splitReply, type FlowItem } from "./jobFlow";
import { buildProcess } from "./buildProcess";
import { jobChanges, reviewContext, type OpenCollabFile } from "./operations";
import { formatDuration, formatTokens, liveStageText, type Job, type Tool } from "./model";
import { useBot } from "./store";
import { delegationOnly, visiblePlan } from "./agentProgress";
import { AgentList } from "./AgentList";

/** plan-20261213-shared-flow：计划可见当前步骤，完整清单按需展开，不占用执行日志的分组。 */
function Plan({ job }: { job: Job }) {
  const steps = visiblePlan(job);
  const [manual, setManual] = useState<boolean | null>(null);
  if (!steps.length) return null;
  const current = steps.find((s) => s.status === "in_progress");
  const active = Boolean(current && job.state === "running");
  const done = steps.filter((s) => s.status === "completed").length;
  const open = manual ?? active;
  return (
    <div className="tc-node co-plan-node">
      <Button type="button" block size="sm" className={"tc-row has-output co-plan-toggle" + (open ? " expanded" : "")}
        aria-expanded={open} data-tool-state={active ? "running" : "done"} onClick={() => setManual(!open)}>
        <span className="tc-icon">{icon("listChecks", 16)}</span>
        <span className={"tc-verb" + (active ? " text-shine" : "")}>执行计划</span>
        <span className="tc-meta">{done} / {steps.length}</span>
        {current && <span className="tc-query">{current.step}</span>}
        <IconChevronRight className={"tc-chevron" + (open ? " open" : "")} size={12} />
      </Button>
      <ChatCollapse open={open}>
        <ol className="co-plan-list">
          {steps.map((s, i) => (
            <li key={i} data-status={s.status}>
              <span className={active && current === s ? "co-spin" : ""}>
                {icon(s.status === "completed" ? "checkCircle" : active && current === s ? "loading" : "clockCircle", 14)}
              </span>
              <span>{s.step}</span>
            </li>
          ))}
        </ol>
      </ChatCollapse>
    </div>
  );
}

/** plan-20261213-collab-flow-overhaul → plan-20261213-collab-status-line：成员级运行底部状态行，仅显示高层阶段状态。 */
function MemberLiveTail({ job, stageLabel }: { job: Job; stageLabel?: string }) {
  return <RunStatusLine className="co-live-tail" label={`${liveStageText(stageLabel ?? job.stage)}…`}
    workStartMs={job.started} />;
}

type Props = {
  job: Job;
  roundId: number;
  root: string;
  onOpenFile: OpenCollabFile;
  renderDetail: (tool: Tool) => ReactNode;
  stageLabel?: string;
};

function Process({ steps, segment, job, roundId, root, onOpenFile, renderDetail }: Props & {
  steps: Extract<FlowItem, { kind: "process" }>["steps"]; segment: number;
}) {
  const autoTools = useBot((s) => s.prefs.autoExpandTools);
  const active = job.state === "running";
  const { items, tools, prefix, chunks } = useMemo(
    () => buildProcess(steps, job, roundId, root, segment), [steps, job, roundId, root, segment]);
  const renderItem = (index: number, grouped = false) => {
    const step = steps[index];
    const item = items[index];
    if (step.kind === "plan") return <Plan key="plan" job={job} />;
    if (step.kind === "thinking") {
      const usage = step.count ? formatTokens(step.count) + " tokens" : undefined;
      if (item.kind !== "thinking" || !("expandKey" in item)) {
        return <div key={index} className="tc-row co-process-note">
          <span className="tc-icon"><ToolGlyph tool="thinking" size={16} /></span>
          <span className="tc-verb">思考用量</span>
          <span className="tc-meta">{usage}</span>
          <span className="tc-query">未返回正文</span>
        </div>;
      }
      // plan-20261213-collab-v2：对齐常规模式默认折叠，禁止按瞬态 active 自动展开/收起造成消息流反复跳变。
      return <ThinkingBlock key={item.expandKey} text={step.text} active={step.active} msgId={0}
        expandKey={item.expandKey} usage={usage} />;
    }
    const group = tools.get(index);
    if (!group) return null;
    return <ToolSurface.Provider key={index} value={{
      openFile: (path, mode) => onOpenFile(path,
        mode === "diff" ? reviewContext(jobChanges(job, root), path, mode) : { mode }),
      detail: (leaf) => {
        const tool = group.raw.get(leaf.callKey);
        return tool ? renderDetail(tool) : null;
      },
    }}>
      <ToolTree nodes={grouped ? flattenClusterNodes(group.nodes) : group.nodes} live={active} />
    </ToolSurface.Provider>;
  };
  let groupOrdinal = 0;
  return <div className="co-process" role="group" aria-label="执行过程">
    {chunks.map((chunk) => {
      if (chunk.kind === "item") return renderItem(chunk.index);
      // plan-20261213-collab-v2：按过程组序号锚定 expandKey，避免执行计划插入导致下标偏移；
      // 默认折叠对齐常规模式，仅当用户显式开启「自动展开工具」时稳定保持展开，不再随思考/工具切换反复抖动。
      const expandKey = prefix + ":group:" + groupOrdinal++;
      const activeThink = active
        ? [...chunk.indices].reverse().map((index) => steps[index]).find((step) => step.kind === "thinking" && step.active)
        : undefined;
      const live = activeThink?.kind === "thinking" ? activeThink.text : "";
      return <ProcessGroupView thinking={live} thinkingInline key={expandKey} expandKey={expandKey} items={items}
        indices={chunk.indices} active={active} autoOpen={active && autoTools} renderItem={renderItem} />;
    })}
  </div>;
}

/** 统计最终汇报之前的工作过程摘要（思考段 / 工具次 / 子代理数），供折叠条一眼预览。 */
function summarizeWorkProcess(items: readonly FlowItem[], job: Job): string {
  let tools = 0;
  let thinking = 0;
  for (const item of items) {
    if (item.kind !== "process") continue;
    for (const step of item.steps) {
      if (step.kind === "tools") tools += step.tools.length;
      else if (step.kind === "thinking" && (step.text.trim() || step.count)) thinking++;
    }
  }
  const subagents = job.subagents?.length ?? 0;
  const parts: string[] = [];
  if (thinking > 0) parts.push(`${thinking} 段思考`);
  if (tools > 0) parts.push(`${tools} 次工具`);
  if (subagents > 0) parts.push(`${subagents} 个子代理`);
  return parts.join(" · ");
}

/** plan-20261213-shared-flow → plan-20261213-collab-flow-overhaul：
 *  正文是分组的硬边界，工具、思考在本成员的同一时序段内合并；
 *  成员完成并产出最终汇报后，将前置过程自动折入「工作过程」容器（对齐常规模式 TurnGroup）。 */
export function ReplyFlow(props: Props) {
  const { job, roundId, stageLabel } = props;
  const parentHost = useContext(MarkdownResourceContext);
  const roundHost = useMemo(
    () => (parentHost ? { ...parentHost, roundId } : null),
    [parentHost, roundId],
  );
  const items = useMemo(() => jobFlow(job), [job]);
  const running = job.state === "running";
  const done = job.state === "done";

  const { process, report, start } = useMemo(() => splitReply(items, done), [items, done]);
  const hasProcess = process.length > 0 || Boolean(
    job.subagents?.length || job.messages?.some((m) => m.text.trim()) || delegationOnly(job),
  );
  const canFoldProcess = done && report.length > 0 && hasProcess;
  const jobScope = job.job_id ? `${job.agent}:${job.job_id}` : job.agent;
  const collapseKey = `collab:work:${roundId}:${jobScope}`;
  const [storedCollapsed, setStoredCollapsed] = useTurnCollapse(collapseKey, true);
  useEffect(() => {
    if (running) dropFlowExpand(collapseKey);
  }, [running, collapseKey]);
  const collapsed = canFoldProcess ? storedCollapsed : false;

  const processSummary = useMemo(
    () => (canFoldProcess ? summarizeWorkProcess(process, job) : ""),
    [canFoldProcess, process, job],
  );
  const durationLabel = job.started && job.ended ? formatDuration(job.started, job.ended) : "";

  const renderFlowItem = (item: FlowItem, i: number) => {
    if (item.kind === "process") return <Process key={i} {...props} steps={item.steps} segment={i} />;
    const isStreamingTail = running && i === items.length - 1;
    return (
      <div key={i} className={"turn-agent-text co-text" + (items[i + 1]?.kind === "process" ? " co-report" : "")}>
        {isStreamingTail ? (
          <StreamingMarkdown>{item.text}</StreamingMarkdown>
        ) : (
          <Markdown cache={!running || i < items.length - 1}>{item.text}</Markdown>
        )}
      </div>
    );
  };

  const body = (
    <div className="turn-flow co-reply-flow">
      {canFoldProcess && (
        <div className="turn-worktime-bar">
          <Tooltip content={collapsed ? "展开工作过程" : "折叠工作过程"}>
            <div
              className="turn-worktime clickable"
              role="button"
              tabIndex={0}
              aria-expanded={!collapsed}
              aria-label={[`${collapsed ? "展开" : "收起"}工作过程`, processSummary, durationLabel].filter(Boolean).join("，")}
              onClick={() => setStoredCollapsed(!collapsed)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setStoredCollapsed(!collapsed);
                }
              }}
            >
              <IconClock size={14} />
              <span className="turn-worktime-label">工作过程</span>
              {processSummary && <span className="co-worktime-summary">· {processSummary}</span>}
              {durationLabel && <span>· {durationLabel}</span>}
              <span className="turn-worktime-arrow" aria-hidden>
                <IconArrowToggle open={!collapsed} size={12} />
              </span>
            </div>
          </Tooltip>
        </div>
      )}
      {hasProcess && (
        <ProcessCollapse collapsed={collapsed}>
          {() => (
            <>
              <AgentList job={job} />
              {process.map(renderFlowItem)}
            </>
          )}
        </ProcessCollapse>
      )}
      {report.map((item, i) => renderFlowItem(item, start + i))}
      {running && <MemberLiveTail job={job} stageLabel={stageLabel} />}
    </div>
  );
  return roundHost ? (
    <MarkdownResourceContext.Provider value={roundHost}>{body}</MarkdownResourceContext.Provider>
  ) : body;
}
