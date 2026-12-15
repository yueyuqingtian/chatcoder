/** plan-20261213-message-rails：原生多段汇报、流式增量、存档与并行工具各自保持顺序。 */
import assert from "node:assert/strict";
import { jobFlow, matchesRound } from "../src/components/collaboration/jobFlow";
import { mergeRounds, type Job, type JobEvent, type Round, type Tool } from "../src/components/collaboration/model";

const tools: Tool[] = ["list_dir", "view_file", "write_to_file", "run_command"].map((name, i) => ({
  key: "key" + i, name, args: "{}", output: "", state: "done", started: 1,
}));
const text = (value: string): JobEvent => ({ kind: "text", text: value });
const call = (index: number): JobEvent => ({ kind: "tool", index, key: tools[index].key });
const native: Job = {
  agent: "chatcoder", stage: "", state: "done", text: "先看工作区文件已写好已完成验证", tools,
  continued: false, timeline: [text("先看工作区"), call(0), call(1), text("文件已写好"), call(2), call(3), text("已完成验证")],
};
const describe = (job: Job) => jobFlow(job).flatMap((item) => item.kind === "text" ? [item.text] :
  item.steps.map((s) => s.kind === "tools" ? s.tools.map((t) => t.key).join(",") : s.kind));
const ordered = ["先看工作区", "key0,key1", "文件已写好", "key2,key3", "已完成验证"];
assert.deepEqual(describe(native), ordered);
assert.deepEqual(describe({ ...native, timeline: undefined }), ["key0,key1,key2,key3", native.text]);
assert.deepEqual(describe({ ...native, timeline: [call(0), call(0), { kind: "tool", index: -1 }, call(1)] }),
  ["key0,key1,key2,key3", native.text]);

const alternate: Job = {
  ...native, agent: "antigravity", text: "另一路", reasoning_output: 400,
  timeline: [call(1), { kind: "thinking", text: "思考一" }, call(0), text("另一路"), call(3),
    { kind: "thinking", text: "思考二" }, call(2)],
};
assert.deepEqual(describe(alternate), ["key1", "thinking", "key0", "另一路", "key3", "thinking", "key2"]);
assert.deepEqual(jobFlow(alternate).flatMap((i) => i.kind === "process"
  ? i.steps.filter((s) => s.kind === "thinking").map((s) => s.count) : []), [400, undefined]);
const first: Job = { ...native, state: "running", text: "先看", tools: [tools[0]], timeline: [text("先看工作区"), call(0)] };
const second: Job = { ...native, state: "running", text: "文件已", tools: tools.slice(0, 2),
  timeline: [text("先看工作区"), call(0), call(1), text("文件已")] };
const round = (job: Job): Round => ({ id: 100, prompt: "执行", mode: "parallel", started: 1,
  jobs: [alternate, job], running: job.state === "running" });
const now = mergeRounds([round(first)], [round(second)]);
assert.deepEqual(describe(now[0].jobs[1]), ["先看工作区", "key0,key1", "文件已"]);
const done = mergeRounds(now, [round(native)]);
assert.deepEqual(describe(done[0].jobs[1]), ordered);
const reload = mergeRounds([], JSON.parse(JSON.stringify(done)));
assert.deepEqual(describe(reload[0].jobs[0]), describe(alternate));
assert.deepEqual(describe(reload[0].jobs[1]), ordered);
assert.deepEqual(mergeRounds(reload, [round(first)]), reload);
const job = { ...native, text: "已完成验证", tools: [{ ...tools[0], args: { DirectoryPath: "D:/project" } } as unknown as Tool] };
assert.ok(matchesRound(round(job), " d:/Project "));
assert.ok(matchesRound(round(job), "文件已写好"));
assert.ok(!matchesRound(round(job), "不存在"));

const codex = { ...native, agent: "codex", state: "running", stage: "思考中", reasoning_output: 44 } as const;
const notes = (entry: Job) => jobFlow(entry).flatMap((block) =>
  block.kind === "process" ? block.steps.filter((step) => step.kind === "thinking") : []);
assert.deepEqual(notes(codex), [], "只有思考用量时不能在消息流顶部合成思考块");
assert.deepEqual(notes({ ...codex, timeline: [] }), []);
assert.deepEqual(notes({ ...codex, state: "done", timeline: [] }).map(({ active, count }) => [active, count]), [[false, 44]]);
const thought = (value: string): JobEvent => ({ kind: "thinking", text: value });
const withTail: Job = { ...codex, timeline: [thought("先看"), ...native.timeline!, thought("再核对"), text("  ")] };
assert.deepEqual(notes(withTail).map(({ active, count }) => [active, count]), [[false, undefined], [true, 44]]);
assert.deepEqual(notes({ ...withTail, timeline: [...withTail.timeline!, thought("")] }).map(({ active }) => active),
  [false, false], "新思考尚无摘要时不能重启上一段的动画");
const missingTool: Job = { ...withTail, tools: [...tools, { ...tools[3], key: "last" }] };
assert.deepEqual(notes(missingTool).map(({ active }) => active), [false, false], "补上的尾部工具不能激活历史思考");
