/** plan-20261213-agy-events：各子代理使用独立的展开状态；委派调用返回并不等于子任务完成。 */
import { legacyRoom } from "../../plugins/RoomRolesBridge";
import { AgentPort } from "../../plugins/RoomRolesAgents";
import { useId, useState } from "react";
import { ChatCollapse } from "../chat/ChatCollapse";
import { IconChevronRight } from "../icons";
import { Button } from "../ui";
import { icon } from "./Common";
import { childLabels, childStatus, delegationOnly, messageSource } from "./agentProgress";
import type { AgentEnvelope, Job, Subagent } from "./model";
import { operationSummary } from "./operations";
import "../../styles/collaboration-agents.css";

function Exchanges({ messages, session, names }: {
  messages?: AgentEnvelope[]; session?: string; names: Map<string, string>;
}) {
  return messages?.map((msg) => msg.text.trim() ? (
    <div className="co-delegate-note" key={msg.id}>
      <strong>{messageSource(msg, session, names)}</strong>
      <div>{msg.text}</div>
    </div>
  ) : null);
}

function Child({ agent, names }: { agent: Subagent; names: Map<string, string> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const tools = agent.tools ?? [];
  const plan = agent.plan ?? [];
  const parent = agent.parent_id && names.get(agent.parent_id);
  const failed = agent.stop_reason === "error";
  const status = childStatus(agent);
  const progress = plan.find((s) => s.status === "in_progress")?.step;
  const latest = agent.text || agent.messages?.at(-1)?.text;
  const active = agent.state === "running";
  const summary = (agent.error || progress || latest || agent.description || "").slice(0, 200);
  const hasDetails = agent.description || agent.text || agent.error || agent.messages?.length || tools.length || plan.length;
  return (
    <div className="co-process-section co-delegate-row">
      <Button type="button" block aria-expanded={open} aria-controls={id}
        aria-label={names.get(agent.id) + "，" + status}
        data-tool-state={failed ? "fail" : active ? "running" : undefined}
        className="tc-row has-output co-process-toggle" onClick={() => setOpen(!open)}>
        <span className="tc-icon">{icon(parent ? "branches" : "robot", 16)}</span>
        <span className="co-delegate-title co-clip">{names.get(agent.id)}</span>
        <span className="co-process-summary co-clip">{open ? "" : summary}</span>
        <span className="co-delegate-state" data-state={failed ? "failed" : agent.state}>{status}</span>
        <IconChevronRight size={12} className={"tc-chevron" + (open ? " open" : "")} />
      </Button>
      <div id={id}>
        <ChatCollapse open={open}>
          <div className="co-delegate-detail">
            {parent && <div>上级：{parent}</div>}
            {agent.description && <div>{agent.description}</div>}
            <Exchanges messages={agent.messages} session={agent.id} names={names} />
            {plan.length > 0 && (
              <ol className="co-plan-list" aria-label="子代理执行计划">
                {plan.map((p, i) => <li key={i} data-status={p.status}>
                  <span aria-label={p.status === "completed" ? "已完成" : active && p.status === "in_progress" ? "执行中" : "待办"}>
                    {icon(p.status === "completed" ? "checkCircle" : active && p.status === "in_progress" ? "loading" : "clockCircle", 14)}
                  </span>
                  <span>{p.step}</span>
                </li>)}
              </ol>
            )}
            {tools.length > 0 && (
              <ul aria-label="子代理工具调用">{tools.map((tool) => (
                <li key={tool.key}>
                  <span>{tool.name}</span>
                  <span>{operationSummary(tool)}</span>
                  <span>{tool.state === "done" ? "已完成" : tool.state === "failed" ? "失败"
                    : tool.state === "stopped" ? "已停止" : active ? "执行中" : "未报告结果"}</span>
                </li>
              ))}</ul>
            )}
            {agent.text && <div className="co-delegate-note"><strong>子代理回复</strong><div>{agent.text}</div></div>}
            {agent.error && <div className="co-delegate-error">{agent.error}</div>}
            {!hasDetails && <div>当前软件未返回更多子代理详情。</div>}
          </div>
        </ChatCollapse>
      </div>
    </div>
  );
}

export function AgentList({ job }: { job: Job }) {
  const children = job.subagents ?? [];
  const messages = job.messages?.filter((msg) => msg.text.trim());
  const delegations = delegationOnly(job);
  if (!children.length && !messages?.length && !delegations) return null;
  const names = childLabels(children);
  if (job.context_id) names.set(job.context_id, "主代理");
  if(!legacyRoom())return <AgentPort key={job.job_id??job.context_id??job.agent}
    children={children} names={names} messages={messages} session={job.context_id} delegations={delegations}/>;
  return (
    <section className="co-process co-delegates" aria-label="子代理">
      <div className="co-delegate-caption">
        <span className="tc-icon">{icon("team", 16)}</span>
        {delegations ? <>子代理委派 <span className="tc-meta">{delegations} 次</span>
          <span className="co-delegate-info">未返回独立进度</span></>
          : <>子代理 {children.length > 0 && <span className="tc-meta">{children.length}</span>}</>}
      </div>
      {children.map((agent) => <Child key={agent.id} agent={agent} names={names} />)}
      {!!messages?.length && <ParentMessages messages={messages} session={job.context_id} names={names} />}
    </section>
  );
}

function ParentMessages({ messages, session, names }: {
  messages: AgentEnvelope[]; session?: string; names: Map<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="co-process-section">
    <Button type="button" block className="tc-row has-output co-process-toggle" onClick={() => setOpen(!open)}
      aria-controls={id} aria-expanded={open}>
      <span className="tc-icon">{icon("branches", 16)}</span>
      主代理通信 <span className="tc-meta">{messages.length}</span>
      <IconChevronRight size={12} className={"tc-chevron" + (open ? " open" : "")} />
    </Button>
    <div id={id}><ChatCollapse open={open}>
      <div className="co-delegate-detail"><Exchanges messages={messages} session={session} names={names} /></div>
    </ChatCollapse></div>
  </div>;
}
