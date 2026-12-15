import assert from "node:assert/strict";
import type { Job, Round } from "../src/components/collaboration/model";
import { compactGroupKey, groupRoundReplies } from "../src/components/collaboration/roundReplies";

const job = (job_id: string, state: Job["state"], extra: Partial<Job> = {}): Job =>
  ({ job_id, state, agent: "chatcoder", continued: false, stage: "", tools: [], text: "", ...extra });
const round = (jobs: Job[], extra: Partial<Round> = {}): Round =>
  ({ id: 19, prompt: "检查项目", started: 1, running: false, mode: "orchestrated", jobs, ...extra });

// 停止前没轮到的步骤可能继承了上下文，并会被后端打上结束时间；两者都不是执行证据。
const placeholder = job("stopped", "stopped", { ended: 5, continued: true, context_id: "older" });
const waiting = job("waiting", "queued");
const skipped = job("skipped", "stopped", { error: "前置依赖步骤未完成，已跳过本步骤" });
const active = job("active", "running", { started: 1 });
const written = job("written", "stopped", { thinking: "有真实思考" });
const started = job("started", "stopped", { started: 2, ended: 3 });
const failed = job("failed", "stopped", { error: "连接失败" });

const running = groupRoundReplies(round([active, waiting, skipped], { running: true }));
assert.equal(running[0]?.kind, "job");
assert.equal(running[1]?.kind, "compact");
if (running[1]?.kind === "compact") {
  assert.deepEqual(running[1].jobs.map(({ key, state }) => [key, state]),
    [["waiting", "queued"], ["skipped", "skipped"]]);
  assert.equal(compactGroupKey(19, running[1].jobs), "collab:compact-jobs:19:waiting");
}

const stopped = groupRoundReplies(round([written, placeholder, waiting, started, failed, skipped]));
assert.deepEqual(stopped.map((reply) => reply.kind), ["job", "compact", "job", "job", "compact"]);
if (stopped[1]?.kind === "compact") assert.deepEqual(stopped[1].jobs.map((row) => row.state), ["unstarted", "unstarted"]);
assert.equal(groupRoundReplies(round([waiting], { mode: "relay" }))[0]?.kind, "job");
assert.equal(groupRoundReplies(round([waiting], { mode: "parallel" }))[0]?.kind, "job");
const stopping = groupRoundReplies(round([waiting], { running: true, stopping: true }));
assert.equal(stopping[0]?.kind === "compact" && stopping[0].jobs[0]?.state, "unstarted");
