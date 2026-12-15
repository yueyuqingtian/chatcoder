import assert from "node:assert/strict";
import { childLabels, childStatus, delegationOnly, messageSource, planDisplayInput, planFromTool, planStepDisplayStatus, visiblePlan } from "../src/components/collaboration/agentProgress";
import type { Job, Subagent, Tool } from "../src/components/collaboration/model";

assert.equal(planStepDisplayStatus("in_progress", "running", { running: true }), "running");
assert.equal(planStepDisplayStatus("in_progress", "running", { running: true, stopping: true }), "interrupted");
assert.equal(planStepDisplayStatus("in_progress", "running", { running: false }), "interrupted");
assert.equal(planStepDisplayStatus("in_progress", "stopped", { running: true }), "interrupted");
assert.equal(planStepDisplayStatus("in_progress", "failed", { running: false }), "failed");
assert.equal(planStepDisplayStatus("completed", "stopped", { running: false }), "done");
assert.equal(planStepDisplayStatus("pending", "stopped", { running: false }), "pending");
assert.equal(planStepDisplayStatus("in_progress", "queued", { running: true }), "pending");

const steps = [
  "Create SVG scenery and character rigs",
  "Build 5-act animation and VFX engine",
  "Add interactive controls and procedural audio",
  "Render and inspect keyframes in browser",
  "Polish visuals and motion smoothness",
].map((title) => ({ title, status: "done" }));
const tool = { args: JSON.stringify({ parameters: JSON.stringify({ steps }) }), state: "done" } as Tool;
const job = { agent: "antigravity", tools: [tool] } as Job;
assert.deepEqual(visiblePlan(job), steps.map((item) => ({ step: item.title, status: "completed" })));
const copied = (obj: unknown) => JSON.stringify(obj, null, 2).replace(/\n/g, "\\\r\n").replace(/\n /g, "\n&#x20;");
const pasted = copied({ steps });
assert.deepEqual(visiblePlan({ ...job, tools: [{ ...tool, args: pasted }] }), visiblePlan(job));
for (const original of [pasted.slice(0, -1), copied({ steps, command: "echo" }), copied({ content: pasted })]) {
  assert.equal(planDisplayInput(original), original);
}
assert.deepEqual(visiblePlan({ ...job, plan: [], progress_version: 1 }), []);
assert.deepEqual(visiblePlan({ ...job, agent: "codex" }), []);
assert.deepEqual(visiblePlan({ ...job, tools: [{ ...tool, state: "failed" }] }), []);
assert.deepEqual(planFromTool({ ...tool, args: JSON.stringify({ content: JSON.stringify({ steps }) }) }), []);
const child: Subagent = { id: "c", title: "检查", state: "idle" };
assert.equal(childStatus(child), "空闲");
const delegated = { ...job, tools: [{ ...tool, name: "invoke_subagent" }, { ...tool, kind: "agent" as const }] };
assert.equal(delegationOnly(delegated), 2);
assert.equal(delegationOnly({ ...delegated, agent: "codex" }), 0);
assert.equal(delegationOnly({ ...delegated, subagents: [child] }), 0);
assert.deepEqual([...childLabels([child, { ...child, id: "d" }])], [["c", "检查"], ["d", "检查 2"]]);
assert.equal(childStatus({ ...child, stop_reason: "error" }), "失败");
assert.equal(childStatus({ ...child, stop_reason: "end_turn" }), "已完成");
assert.equal(childStatus({ ...child, state: "unknown" }), "状态未上报");
const names = new Map([["a", "代理 A"], ["c", "代理 C"]]);
assert.equal(messageSource({ id: "x", text: "", sender: "c", recipient: "a" }, "c", names), "发给 代理 A");
assert.equal(messageSource({ id: "x", text: "", sender: "c" }, "a", names), "来自 代理 C");
assert.equal(messageSource({ id: "x", text: "" }, "a", names), "会话消息");
