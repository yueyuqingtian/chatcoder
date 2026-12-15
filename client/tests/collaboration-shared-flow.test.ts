/** plan-20261213-shared-flow：使用真实常规分组与汇总，检验正文边界和已验证补丁的投影。 */
import assert from "node:assert/strict";
import { chunkProcessIndices, flattenClusterNodes } from "../src/components/chat/timeline";
import { processGroupState } from "../src/components/chat/processGroupState";
import { buildProcess } from "../src/components/collaboration/buildProcess";
import { jobFlow, matchesRound, splitReply } from "../src/components/collaboration/jobFlow";
import { changedByJob, jobChanges, operationArguments, operationTree, projectFile, reviewContext, shouldShowJobChanges } from "../src/components/collaboration/operations";
import { matchSlashCommands, mergeRounds, stripInputToken, type Job, type Round, type Tool } from "../src/components/collaboration/model";
import { resourcePayload } from "../src/components/collaboration/inputResources";

const root = "D:/Demo";
const tool = (name: string, key: string, path?: string): Tool => ({
  name, key, path, args: "", output: "ok", state: "done", started: 10, ended: 12,
});
const patch = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+verified";
const edit = { ...tool("replace_file_content", "edit", root + "/src/a.ts"), diff: patch };
const call = (index: number) => ({ kind: "tool" as const, index });
const job: Job = {
  agent: "antigravity", state: "done", continued: false, stage: "", text: "完成",
  tools: [tool("view_file", "read", "src/b.ts"), tool("list_dir", "list"),
    edit, { ...edit, key: "again" }, tool("run_command", "cmd")],
  timeline: [{ kind: "text", text: "先看文件" }, call(0), call(1),
    { kind: "text", text: "准备修改" }, call(2), call(3), call(3), call(4),
    { kind: "text", text: "完成" }],
};
const flow = jobFlow(job);
const lateTools = flow.slice(0, -1);
const split = splitReply(lateTools, true);
assert.deepEqual(split.report.map((part) => part.kind), ["text", "process"]);
assert.deepEqual([...split.process, ...split.report], lateTools);
assert.deepEqual(splitReply(flow, false), splitReply(flow, true));
assert.deepEqual(splitReply([flow[1]], true).report, []);
assert.equal(projectFile("/D:/Demo/src/a.ts", root), "src/a.ts");
assert.equal(projectFile("/D:/Demo2/src/a.ts", root), "");
const undone = { ...job, files: ["src/a.ts"], file_changes: [] };
assert.deepEqual(jobChanges(undone, root), []);
assert.deepEqual(changedByJob(undone, root), []);
const truncated = {
  ...edit, diff: patch + "\n…（已截断）",
  diff_stats: [{ path: "src/a.ts", additions: 1000, deletions: 26 }],
};
const longEdit = operationTree({ ...job, tools: [truncated] }, 3, root).nodes[0];
assert.ok(longEdit.kind === "leaf");
assert.deepEqual(longEdit.leaf.changeStat, truncated.diff_stats[0]);
const legacyEdit = operationTree({ ...job, tools: [{ ...truncated, diff_stats: undefined }] }, 3, root).nodes[0];
assert.ok(legacyEdit.kind === "leaf" && legacyEdit.leaf.changeStat === null);
assert.deepEqual(flow.map((entry) => entry.kind), ["text", "process", "text", "process", "text"]);
const segments = flow.flatMap((part, index) => part.kind === "process"
  ? [buildProcess(part.steps, job, 3, root, index)] : []);
for (const [i, segment] of segments.entries()) {
  const tools = i ? job.tools.slice(2) : job.tools.slice(0, 2);
  const nodes = operationTree({ ...job, tools }, 3, root).nodes;
  const regular = [{ kind: "tools" as const, nodes }];
  assert.deepEqual(segment.chunks, chunkProcessIndices(regular, [0]));
  assert.deepEqual(segment.chunks, [{ kind: "group", indices: [0] }]);
  assert.deepEqual(processGroupState(segment.items, [0], false), processGroupState(regular, [0], false));
  assert.deepEqual(flattenClusterNodes(segment.tools.get(0)!.nodes).map((n) => n.kind),
    i ? ["write-merged", "leaf"] : ["leaf", "leaf"]);
}
assert.notEqual(segments[0].prefix, segments[1].prefix);
assert.notEqual(segments[0].prefix, buildProcess([], { ...job, agent: "codex" }, 3, root, 1).prefix);
const solo = { kind: "tools" as const, tools: [job.tools[0]] };
assert.deepEqual(buildProcess([solo], job, 3, root, 2).chunks, [{ kind: "item", index: 0 }]);
const thinking = { kind: "thinking" as const, text: "核实", active: false };
assert.deepEqual(buildProcess([{ kind: "plan" }, thinking, solo], job, 3, root, 2).chunks,
  [{ kind: "item", index: 0 }, { kind: "group", indices: [1, 2] }]);
assert.deepEqual(buildProcess([{ ...thinking, text: "", count: 20 }, solo], job, 3, root, 2).chunks,
  [{ kind: "item", index: 0 }, { kind: "item", index: 1 }]);
const changes = (tools: Tool[]) => jobChanges({ ...job, tools }, root);
assert.deepEqual(changes([edit]), [{ path: "src/a.ts", additions: 2, deletions: 1, action: "modified", patch }]);
assert.deepEqual(changes([edit, { ...edit, key: "again" }]), [{ path: "src/a.ts", action: "modified" }]);
assert.equal(changes([{ ...edit, diff: patch.slice(0, -10) }])[0].patch, undefined);
assert.equal(changes([{ ...edit, diff: patch.replace("+++ b/src/a.ts", "+++ b/../outside.ts") }])[0].patch, undefined);
assert.equal(changes([{ ...edit, diff: "--- a/src/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old" }])[0].action, "deleted");
const delegated: Job = { ...job, tools: [], subagents: [{
  id: "c", title: "浏览器验证", state: "unknown", files: ["relative.ts", "../invalid.ts", "D:/Demo2/elsewhere.ts"],
  tools: [edit, tool("write_to_file", "uncertain", "relative.ts")],
  messages: [{ id: "msg", text: "确认侧栏布局" }],
}] };
assert.deepEqual(jobChanges(delegated, root), changes([edit]));
const round = { id: 3, prompt: "", jobs: [delegated], running: false, started: 0 };
assert.ok(matchesRound(round, "浏览器验证") && matchesRound(round, "侧栏布局"));

const copied = '{\\\n&#x20; "steps": [\\\n&#x20; {"status":"done","title":"核对动画"}\\\n&#x20; ]\\\n}';
const planTool = { ...tool("update_plan", "plan"), args: copied };
const parsed = operationArguments(planTool);
assert.deepEqual(parsed.rows, [{ label: "已完成", value: "核对动画" }]);
const asTree = operationTree({ ...job, tools: [planTool] }, 3, root);
const leaf = asTree.nodes[0];
assert.ok(leaf.kind === "leaf" && leaf.leaf.tool === "todo_write");
assert.deepEqual(leaf.leaf.args?.todos, [{ content: "核对动画", status: "completed" }]);
const all = jobChanges({ ...job, tools: [edit], files: ["src/b.ts"] }, root);
assert.deepEqual(reviewContext(all, "src/a.ts", "diff"), {
  mode: "diff", paths: ["src/a.ts", "src/b.ts"], patch, patches: { "src/a.ts": patch },
});
assert.equal(reviewContext(all, "src/b.ts", "diff").patch, undefined);

// plan-20261213-collab-flow-overhaul：变更卡按成员完成态门控、后端权威 file_changes 优先、rev 防回退与步骤预览数据。
assert.equal(shouldShowJobChanges({ ...job, state: "running" }), false);
assert.equal(shouldShowJobChanges({ ...job, state: "queued" }), false);
assert.equal(shouldShowJobChanges({ ...job, state: "failed" }), false);
assert.equal(shouldShowJobChanges({ ...job, state: "stopped" }), false);
assert.equal(shouldShowJobChanges({ ...job, state: "done" }), true);

const settledChanges = jobChanges({
  ...job,
  tools: [],
  file_changes: [
    { path: "src/a.ts", action: "modified", additions: 5, deletions: 2, patch },
    { path: "../escape.ts", action: "added", additions: 1, deletions: 0 },
  ],
}, root);
assert.deepEqual(settledChanges, [{ path: "src/a.ts", action: "modified", additions: 5, deletions: 2, patch }]);

const runningBase: Round = { id: 9, rev: 5, prompt: "执行", jobs: [{ ...job, state: "running", text: "新进度" }], running: true, started: 1 };
const stalePoll: Round = { id: 9, rev: 3, prompt: "执行", jobs: [{ ...job, state: "running", text: "旧进度" }], running: true, started: 1 };
assert.equal(mergeRounds([runningBase], [stalePoll])[0].jobs[0].text, "新进度");
assert.equal(mergeRounds([runningBase], [{ ...stalePoll, rev: 6 }])[0].jobs[0].text, "旧进度");

const previewState = processGroupState(segments[0].items, [0], false);
assert.equal(previewState.calls.length, 2);
assert.equal(previewState.calls[0].text, "读取 b.ts");
assert.deepEqual(previewState.previews, []);

// plan-20261213-collab-v2：执行计划插入不影响思考锚点键；多步编排同软件按 job_id 隔离；会话引用正确序列化。
const withoutPlan = buildProcess([thinking, solo], job, 3, root, 2);
const withPlan = buildProcess([{ kind: "plan" }, thinking, solo], job, 3, root, 2);
const thinkKeyA = withoutPlan.items[0].kind === "thinking" && "expandKey" in withoutPlan.items[0] ? withoutPlan.items[0].expandKey : "";
const thinkKeyB = withPlan.items[1].kind === "thinking" && "expandKey" in withPlan.items[1] ? withPlan.items[1].expandKey : "";
assert.ok(thinkKeyA && thinkKeyA === thinkKeyB, "插入执行计划后思考锚点键必须保持不变");
const stepJobA = buildProcess([solo], { ...job, job_id: "step-1:antigravity" }, 3, root, 0);
const stepJobB = buildProcess([solo], { ...job, job_id: "step-2:antigravity" }, 3, root, 0);
assert.notEqual(stepJobA.prefix, stepJobB.prefix, "同成员不同编排步骤必须隔离折叠键前缀");
const payloadWithSession = resourcePayload({
  attachments: [],
  extensions: [],
  project_refs: [],
  session_refs: [{ kind: "chat", id: 42, title: "历史讨论" }],
});
assert.deepEqual(payloadWithSession, { session_refs: [{ kind: "chat", id: 42, title: "历史讨论" }] });

// plan-20261213-collab-v2：正文中「空格 + /」可唤起命令菜单，选中后仅移除命令片段并保留原有正文。
assert.ok((matchSlashCommands("请检查代码 /")?.length ?? 0) >= 5, "正文后输入空格+/应触发完整命令列表");
assert.deepEqual(matchSlashCommands("请检查代码 /para")?.map((x) => x.cmd), ["parallel"]);
assert.deepEqual(matchSlashCommands("请检查代码 /par")?.map((x) => x.cmd), ["parallel", "compare"]);
assert.deepEqual(matchSlashCommands("前缀 /rel 后缀", 7)?.map((x) => x.cmd), ["relay"]);
assert.equal(matchSlashCommands("http://a/b"), null, "URL 中的斜杠不应误触发命令菜单");
assert.deepEqual(stripInputToken("请检查代码 /parallel", /(^|\s)\/[^\s]*$/), { text: "请检查代码 ", caret: 6 });
assert.deepEqual(stripInputToken("请结合 @", /(^|\s)@[^\s]*$/), { text: "请结合 ", caret: 4 });

console.log("PASS shared process, chronological reports, child context, file review");
