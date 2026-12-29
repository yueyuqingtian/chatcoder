import { useMemo } from "react";
import { IconCpu, IconChevronDown, IconRingProgress } from "../icons";
import { describeRound } from "./Progress.shared";
import { Button, Tooltip } from "../ui";
import { ToolCardFrame, type ToolCardPanel } from "../chat/toolcard/SessionToolCard";
import { StepIcon } from "../chat/toolcard/ToolCardSections";
import type { ToolCardFit, ToolCardForm } from "../chat/toolcard/useToolCardFit";
import { Avatar, icon } from "./Common";
import { childStatus, planStepDisplayStatus, visiblePlan } from "./agentProgress";
import { jobKeyOf, names, statusLabel, type Agent, type Round } from "./model";
import { collectChanges, jobChanges, reviewContext, shouldShowJobChanges, type OpenCollabFile } from "./operations";

const sections = ["process", "plan", "subagent", "git"] as const;
const labels = { process: "本轮成员", plan: "执行计划", subagent: "子代理", git: "本轮变更" };

interface Props {
  roomId: number;
  row: Round;
  root: string;
  fit: ToolCardFit;
  onFormChange: (form: ToolCardForm, animate?: boolean) => void;
  onLocate: (row: Round, target: string) => void;
  onOpenFile: OpenCollabFile;
  onInspect: (section: "activity" | "files") => void;
}

export function RoomToolCard({ roomId, row, root, fit, onFormChange, onLocate, onOpenFile, onInspect }: Props) {
  // plan-20261213-collab-flow-overhaul：悬浮卡「本轮变更」与消息流变更卡同口径，仅纳入已完成成员的改动。
  const settledRow = useMemo(() => ({ ...row, jobs: row.jobs.filter(shouldShowJobChanges) }), [row]);
  const files = useMemo(() => collectChanges([settledRow], null, root), [settledRow, root]);
  const plans = useMemo(() => row.jobs.flatMap((job, jobIndex) =>
    visiblePlan(job).map((step, index) => ({
      ...step, agent: job.agent, index, jobKey: jobKeyOf(job, jobIndex),
      display: planStepDisplayStatus(step.status, job.state, row),
    }))), [row.jobs, row.running, row.stopping]);
  const children = row.jobs.flatMap((job) => (job.subagents ?? []).map((child) => ({ child, agent: job.agent })));
  const done = plans.filter((step) => step.status === "completed").length;
  const live = row.running && !row.stopping;
  const { doneCount: completed, caption, ratio, state } = describeRound(row);
  const calls = row.jobs.reduce((count, job) => count + job.tools.length, 0);
  const activeChildren = live ? children.filter(({ child }) => child.state === "running").length : 0;
  const awaiting = (agent: Agent) => row.pending_list?.some((p) => p.agent === agent)
    || (row.pending && (!row.pending.agent || row.pending.agent === agent));
  const panels: ToolCardPanel[] = [];
  const openReview = (path: string) => {
    const changes = settledRow.jobs.flatMap((job) => jobChanges(job, root));
    // 多成员改动同一文件时，任一成员的历史补丁都不等于合计变更。
    const evidence = new Map(changes.map((file) => [file.path, file]));
    const list = files.map(({ path, agents }) => (agents.length === 1 ? evidence.get(path) : undefined)
      ?? { path, action: "modified" as const });
    onOpenFile(path, reviewContext(list, path, "diff"));
  };
  const summary = ratio + " 完成";
  panels.push({
    key: "process", label: labels.process, meta: summary, tone: state === "running" ? "run" : state === "done" ? "done" : undefined,
    render: () => <>
      {row.jobs.map((job, idx) => {
        const jKey = jobKeyOf(job, idx);
        return (
          <Button key={jKey} className="tcard-row tcard-row-btn" variant="ghost" size="xs" onClick={() => onLocate(row, jKey)}>
            <Avatar agent={job.agent} size={16} />
            <span className="tcard-row-text">{job.role_name ? `${job.role_name} · ${names[job.agent]}` : names[job.agent]}</span>
            <span className="tcard-sec-meta">{awaiting(job.agent) ? "等待确认" : statusLabel[job.state]}</span>
          </Button>
        );
      })}
      {calls > 0 && <Button size="xs" variant="ghost" className="co-card-action" onClick={() => onInspect("activity")}>查看 {calls} 次工具调用</Button>}
    </>,
  });
  if (plans.length) panels.push({
    key: "plan", label: labels.plan, meta: done + " / " + plans.length,
    tone: done === plans.length ? "done" : plans.some((step) => step.display === "running") ? "run" : undefined,
    render: () => plans.map(({ step, display, index, agent, jobKey }) => (
      <Tooltip key={jobKey + ":" + index}
        content={names[agent] + " · " + step + (display === "interrupted" ? " · 未完成" : display === "failed" ? " · 失败" : "")}>
        <Button className="tcard-row tcard-row-btn" size="xs" variant="ghost" onClick={() => onLocate(row, jobKey)}>
          <span className="tcard-ic" data-step={display === "done" ? "completed" : display === "running" ? "in_progress" : display}>
            <StepIcon status={display} />
          </span>
          <span className="tcard-row-text">{step}</span>
          {row.jobs.length > 1 && <Avatar agent={agent} size={14} />}
        </Button>
      </Tooltip>
    )),
  });
  if (children.length) panels.push({
    key: "subagent", label: labels.subagent,
    meta: activeChildren ? activeChildren + " 执行中" : children.length + " 个",
    tone: activeChildren ? "run" : undefined,
    render: () => children.map(({ agent, child }) => (
      <Tooltip key={agent + ":" + child.id} content={names[agent] + " · " + child.title}>
        <Button className="tcard-row tcard-row-btn" size="xs" variant="ghost" onClick={() => onLocate(row, agent)}>
          <IconCpu size={15} />
          <span className="tcard-row-text">{child.title}</span>
          <span className="tcard-sec-meta">{childStatus(child)}</span>
        </Button>
      </Tooltip>
    )),
  });
  if (files.length) panels.push({
    key: "git", label: labels.git, meta: files.length + " 个文件",
    render: () => <>
      {files.slice(0, 6).map(({ path, agents }) => (
        <Tooltip key={path} content={path + " · " + agents.map((agent) => names[agent]).join("、")}>
          <Button className="tcard-row tcard-row-btn" variant="ghost" size="xs" onClick={() => openReview(path)}>
            {icon("fileText", 15)}
            <span className="tcard-row-text">{path.split("/").pop()}</span>
          </Button>
        </Tooltip>
      ))}
      <Button size="xs" variant="ghost" className="co-card-action" onClick={() => onInspect("files")}>查看全部文件</Button>
    </>,
  });
  // 胶囊概述整轮，展开后才展示各成员的计划条数。
  // 会话 id 为正整数；协作卡片使用独立的展开状态。
  return <ToolCardFrame sessionId={-roomId} fit={fit} onFormChange={onFormChange} panels={panels} sectionKeys={sections} sectionLabels={labels}
      capsuleLabel={row.jobs.length
        ? `展开会话工具，最新轮：${caption}，已完成 ${completed} 项，共 ${row.jobs.length} 项`
        : undefined}
      dismissOnBlur capsuleContent={(compact) => <>
        <span className="tcard-ic co-round-dial" data-stage={state} aria-hidden>
          {state === "failed" ? icon("warning", 16) : state === "waiting" ? icon("clockCircle", 16)
            : <IconRingProgress value={completed / Math.max(1, row.jobs.length)}
                size={16} strokeWidth={2} indicatorColor="currentColor" trackColor="var(--border)" />}
        </span>
        {!compact && <>
          <span className="tcard-cap-text co-round-caption" data-stage={state}>{caption}</span>
          <span className="tcard-cap-num co-round-ratio">{ratio}</span>
          <IconChevronDown size={12} aria-hidden />
        </>}
      </>} />;
}
