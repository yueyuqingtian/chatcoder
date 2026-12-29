/** plan-20261213-panel-detail：npm test -- workbench */
import assert from "node:assert/strict";
import { orderedActivity, groupActivity, historyTarget, runningActivities, withCurrentActivity, memberUsage, pathParts, usageInfo, roundSummary } from "../src/components/collaboration/workbenchData";
import type { Job, Round, Tool } from "../src/components/collaboration/model";

const tool = (key: string, state: Tool["state"], started = 0): Tool => ({
  key, name: "read", args: "", output: "", state, started,
});
const job = (extra: Partial<Job> = {}): Job => ({
  agent: "codex", state: "done", text: "", stage: "", tools: [], continued: false, ...extra,
});
const round = (id: number, jobs: Job[]): Round => ({
  id, jobs, started: id * 100, prompt: "review", running: false,
});

assert.deepEqual(pathParts("src\\components/a.ts"), { directory: "src/components", name: "a.ts" });
assert.deepEqual(pathParts("README"), { directory: "", name: "README" });
assert.equal(usageInfo().percent, null);
assert.equal(usageInfo(job({ total_input: 800 }), 1200).summary, "当前占用未报告");
assert.equal(usageInfo(job({ input: 0 }), 1200).percent, 0);
assert.equal(usageInfo(job({ input: 1200, window: 800 }), 1500).percent, 100);
const info = usageInfo(job({ input: 120, estimated: true, cached_input: 0, total_cached_input: 10000 }), 1200);
assert.equal(info.percent, 10);
assert.equal(info.summary, "约 120 / 1.2k");
assert.deepEqual(info.rows.map((r) => r.value), ["约 120", "0", "10,000"]);
const first = round(1, [job({ tools: [tool("run", "running", 103), tool("old", "done")] })]);
const second = round(2, [job({ agent: "antigravity", tools: [tool("A", "done"), tool("B", "done")] })]);
const result = orderedActivity([first, second]);
const cached = orderedActivity([first]);
assert.deepEqual(withCurrentActivity(cached, second), result);
assert.equal(runningActivities([first, second]), 1);
assert.equal(withCurrentActivity(cached, round(3, [])), cached);
const sameTime = round(3, [job({ tools: [tool("late", "done", 100)] })]);
assert.deepEqual(withCurrentActivity(cached, sameTime), orderedActivity([first, sameTime]));
assert.deepEqual(result.items.map((item) => item.tool.key), ["run", "B", "A", "old"]);
assert.deepEqual([...result.byAgent].sort(), ["antigravity", "codex"]);
assert.deepEqual(second.jobs[0].tools.map((t) => t.key), ["A", "B"]);
const repeated = round(12, [
  job({ job_id: "first", tools: [tool("read", "done")] }),
  job({ job_id: "check", text: "复核了书签", tools: [tool("read", "failed")] }),
]);
assert.equal(historyTarget(repeated, "书签"), "check");
assert.equal(historyTarget(repeated, "review"), "first");
assert.equal(historyTarget(first, ""), "codex-0");
assert.equal(historyTarget(round(3, []), ""), "");
const steps = orderedActivity([repeated]).items;
assert.equal(new Set(steps.map(step => step.id)).size, 2);
assert.deepEqual(groupActivity(steps).map(g => g[0].target), ["first", "check"]);
assert.equal(roundSummary(round(3, [])), "暂无回复");
assert.equal(roundSummary(second), "已完成");
assert.equal(roundSummary({ ...first, running: true }), "执行中");
assert.equal(roundSummary({ ...first, running: true, pending: { id: "p", label: "确认", detail: {} } }), "等待确认");
assert.equal(roundSummary(round(4, [job({ state: "failed" })])).includes("失败"), true);

const old = job({ context_id: "previous", input: 2000, continued: true });
assert.equal(memberUsage({}, "codex", old).job, undefined);
assert.equal(memberUsage({ codex: "next" }, "codex", old).context, "next");
assert.equal(memberUsage({ codex: "next" }, "codex", old).job, undefined);
assert.equal(memberUsage(undefined, "codex", old).context, "previous");
assert.equal(memberUsage({ codex: "previous" }, "codex", old).job, old);
assert.equal(memberUsage({}, "codex", { ...old, state: "running" }).context, "previous");
assert.deepEqual(groupActivity(result.items).map((group) => group.map((e) => e.tool.key)), [["run"], ["B", "A"], ["old"]]);
