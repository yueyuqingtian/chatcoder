/** 从 client 运行 node --experimental-transform-types --import ./scripts/ts-resolve.mjs ../frontend/tests/room-feed.bench.ts。
 * 只测协作数据投影，不把这里的耗时当作 DOM 帧率或端到端延迟；不进入默认快速回归。 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { earlierRounds, mergeRoundFeed } from "../src/core/roomFeed";
import { orderedActivity, withCurrentActivity } from "../../client/src/components/collaboration/workbenchData";
import { collectChanges } from "../../client/src/components/collaboration/operations";
import type { Round } from "../../client/src/components/collaboration/model";

const count = 10000, repeats = 32;
const root = "D:/sample";
function round(id: number, rev: number): Round {
  return { id, rev, prompt: "核对第 " + id + " 章", started: id, running: id === count, jobs: [{
    job_id: "reply-" + id, agent: "codex", state: id === count ? "running" : "done", stage: "",
    text: "读到第 " + rev + " 段", continued: false,
    tools: [{ name: "read", key: "read", kind: "read", args: "{}", output: "已读取", state: "done", started: id }],
    files: ["notes/part-" + (id % 60) + ".md"],
  }] };
}
const initial = Array.from({ length: count }, (_, i) => round(i + 1, 0));
const prefix = earlierRounds(initial);
const previousTools = orderedActivity(prefix);
const previousFiles = collectChanges(prefix, null, root);
const times = { full: [] as number[], incremental: [] as number[] };
let old = initial, current = initial;
for (let i = 1; i <= repeats + 3; i++) {
  const latest = round(count, i);
  const start = performance.now();
  const table = new Map(old.map(item => [item.id, item]));
  table.set(latest.id, latest);
  old = [...table.values()].sort((a,b) => a.id - b.id);
  const tools = orderedActivity(old);
  const files = collectChanges(old, null, root);
  const middle = performance.now();
  current = mergeRoundFeed(current, [latest]);
  const fastTools = withCurrentActivity(previousTools, latest);
  const fastFiles = collectChanges([latest], null, root, previousFiles);
  const end = performance.now();
  assert.equal(earlierRounds(current), prefix);
  assert.equal(tools.items.length, fastTools.items.length);
  assert.equal(tools.items[0].round, fastTools.items[0].round);
  if (i === 1 || i === repeats + 3) {
    assert.deepEqual(old, current);
    assert.deepEqual(tools, fastTools);
    assert.deepEqual(files, fastFiles);
  }
  if (i > 3) { times.full.push(middle - start); times.incremental.push(end - middle); }
}
function result(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (q: number) => Number(values[Math.ceil(values.length * q) - 1].toFixed(3));
  return { p50_ms: at(.50), p95_ms: at(.95) };
}
console.log(JSON.stringify({ count, repeats, full: result(times.full), incremental: result(times.incremental) }));
