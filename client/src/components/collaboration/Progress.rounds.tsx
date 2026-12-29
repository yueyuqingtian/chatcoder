import { CollabSentResources } from "./ComposerResources";
import { memo, useMemo, useState } from "react";
import { writeFlowExpand } from "../../store/flowExpand";
import { ReplyFlow } from "./ProcessRail";
import { PromptBubble } from "../chat/UserBubble";
import { Badge, Button, Checkbox, Input, Menu, Tooltip } from "../ui";
import { action, Avatar, icon } from "./Common";
import { compactGroupKey, groupRoundReplies } from "./roundReplies";
import {
    effortLabel, jobKeyOf, liveStageText, names, statusLabel, type AccountProvider, type Member, type Pending,
    type Round,
  } from "./model";
import { RoleBadge } from "./RoleManagerPanel";
import { botApi } from "./store";
import {
    ChangedFiles, CompactRoundJobs, Elapsed, OrchestratedPlanCard, ReviewArguments, RoundPipelineBar, Usage,
    type Actions,
  } from "./Progress.shared";
import { ToolDetail } from "./Progress.detail";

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
  const compactStates = useMemo(() => new Map(replies.flatMap((reply) =>
    reply.kind === "compact" ? reply.jobs.map((entry) => [entry.key, entry.state] as const) : [],
  )), [replies]);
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
        compactStates={compactStates}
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
            const previous = (row.mode ?? "relay") === "relay" && index > 0 ? row.jobs[index - 1] : undefined;
            const waitingFor = previous?.state === "running" || previous?.state === "queued" ? names[previous.agent] : "";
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
                  {!row.running ? "未开始" : row.stopping ? "正在停止" : waitingFor ? `等待 ${waitingFor} 交接` : "排队中"}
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
                    <span className="co-failure-copy">
                      <strong>{job.quota_exceeded ? "当前账号额度不足" : job.resume_rejected ? "原会话无法续接" :
                        job.state === "failed" ? names[job.agent] + " 未完成" : names[job.agent] + " 的执行说明"}</strong>
                      {job.error}
                      {job.resume_rejected && "（跨账号无法继续原会话，可改用「新对话注入摘要续接」）"}
                    </span>
                    {runningRoom && <small>本轮结束后可重试</small>}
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
                            <Button size="xs" variant="ghost" aria-label="转交：选择成员，填入输入框后再发送" icon={icon("arrowRight", 13)}>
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
    <div className="co-approval" role="group" aria-label={pending.label || "需要确认"}>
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
                  aria-label={q.question || "填写回答"}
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
