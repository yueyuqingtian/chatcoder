import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as vue from "vue";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");

let cached;
async function loadModules() {
  if (cached) return cached;
  const bundle = await esbuild.build({
    stdin: {
      contents: `
        export * from "./features/inspector/useSubagentTrace.ts";
        export * from "./features/inspector/subagentStream.ts";
        export { processBlocks } from "./native-stream/processBlocks.ts";
        export { split } from "./native-stream/tools.ts";
        export { actionLine, leafOf } from "./native-stream/processPresentation.ts";
      `,
      resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
      sourcefile: "subagent-trace-entry.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["vue"],
    plugins: [
      {
        name: "vue-stub",
        setup(build) {
          build.onLoad({ filter: /\.vue$/ }, () => ({ contents: "export default {};", loader: "js" }));
        },
      },
    ],
  });
  const scope = { exports: {} };
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(
    scope,
    scope.exports,
    (name) => (name === "vue" ? vue : require(name)),
  );
  cached = scope.exports;
  return cached;
}

const makeCall = (id, key, tool = "fs_read", args = { path: "server-rs/src/store.rs" }) => ({
  id,
  session_id: 1,
  turn_id: 10,
  thread_id: 99,
  sender_type: "agent",
  sender_id: 99,
  msg_type: "tool_call",
  content: { tool, call_key: key, agent_id: 99, state: "requested", args },
  created_at: "2026-12-23T05:00:00Z",
});

const makeResult = (id, key, tool = "fs_read", ok = true, extra = {}) => ({
  id,
  session_id: 1,
  turn_id: 10,
  thread_id: 99,
  sender_type: "agent",
  sender_id: 99,
  msg_type: "tool_result",
  content: { tool, call_key: key, agent_id: 99, state: ok ? "succeeded" : "failed", ok, output: "ok", ...extra },
  created_at: "2026-12-23T05:00:01Z",
});

const makeThinking = (id, text = "先核对存储层实现") => ({
  id,
  session_id: 1,
  turn_id: 10,
  thread_id: 99,
  sender_type: "agent",
  sender_id: 99,
  msg_type: "thinking",
  content: { text, agent_id: 99 },
  created_at: "2026-12-23T05:00:00Z",
});

test("cancelInFlight 与 markDisconnected 不推进 traceVisit，工具调用与思考保持配对分组", async () => {
  const m = await loadModules();
  const trace = m.createSubagentTrace();
  const raw = [makeThinking(1), makeCall(2, "k1"), makeResult(3, "k1"), makeCall(4, "k2")];
  const shown = trace.mergeInto([], raw, new Set(raw), false);

  const owner = {
    session_id: 1,
    id: 10,
    identity: (row) => {
      const proof = trace.proofOf(row);
      return proof && proof.visit === trace.traceVisit.value ? `99:${row.turn_id}` : undefined;
    },
  };
  const blocksBefore = m.processBlocks(shown, owner, (span) => m.split(span, { en: false }), true);
  assert.equal(blocksBefore.length, 1);
  assert.equal(blocksBefore[0].kind, "mixed");

  const ticket = trace.captureRequest();
  trace.cancelInFlight();
  assert.equal(trace.isRequestCurrent(ticket), false, "在途请求应作废");
  trace.markDisconnected();

  const blocksAfter = m.processBlocks(shown, owner, (span) => m.split(span, { en: false }), true);
  assert.equal(blocksAfter.length, 1, "已展示快照不能因断连/切标签炸裂");
  assert.equal(blocksAfter[0].kind, "mixed");
  assert.equal(blocksAfter[0].parts.filter((p) => p.kind === "tools")[0].groups.length, 2);
});

test("lag 原子重基回填多页并保留在途新抵达的实时消息", async () => {
  const m = await loadModules();
  const trace = m.createSubagentTrace();
  const initial = [makeCall(10, "k10"), makeResult(11, "k10")];
  const displayed = trace.mergeInto([], initial, new Set(initial), false);

  // 模拟重基期间新抵达一条 id=200 的实时调用。
  const liveMsg = makeCall(200, "k200");
  const withLive = [...displayed, trace.project(liveMsg, false)];

  trace.requestRebase("lag");
  const pages = [
    { items: [makeCall(100, "k100"), makeResult(101, "k100")], before_id: 100, has_before: true },
    { items: [makeCall(10, "k10"), makeResult(11, "k10")], before_id: 10, has_before: false },
  ];
  let idx = 0;
  const fetched = await m.fetchSubagentRebasePages({
    mode: "lag",
    targetOldest: 10,
    fetchPage: async () => pages[idx++],
    isCurrent: () => true,
    filterRow: (r) => r.session_id === 1 && r.thread_id === 99,
  });
  assert.equal(idx, 2, "必须回填到原最旧消息 id=10");

  const committed = trace.commitRebase("lag", fetched.allIncoming, fetched.directSet, withLive);
  assert.equal(committed.hadNewerLive, true);
  assert.deepEqual(committed.rows.map((r) => r.id), [10, 11, 100, 101, 200]);
  for (const row of committed.rows) {
    assert.equal(trace.proofOf(row)?.visit, trace.traceVisit.value, "所有行必须共享最新 visit");
  }
});

test("rollback 原子重基丢弃被回滚旧消息", async () => {
  const m = await loadModules();
  const trace = m.createSubagentTrace();
  const old = [makeCall(1, "k1"), makeResult(2, "k1"), makeCall(9, "rolled")];
  const displayed = trace.mergeInto([], old, new Set(old), false);

  trace.requestRebase("rollback");
  const committed = trace.commitRebase("rollback", [makeCall(1, "k1"), makeResult(2, "k1")], new Set(), displayed);
  assert.deepEqual(committed.rows.map((r) => r.id), [1, 2]);
  assert.equal(committed.hadNewerLive, false);
});

test("threadToolResult 保留白名单参数（含 filepath）与配对回退，绝不出现裸「读取」", async () => {
  const m = await loadModules();
  const callNoResultArgs = makeCall(5, "k5", "fs_read", { filepath: "server-rs/src/store.rs" });
  const wsRow = {
    is_subagent: true,
    session_id: 1,
    thread_id: 99,
    agent_id: 99,
    turn_id: 10,
    msg: makeResult(6, "k5", "fs_read", true),
  };
  const liveReply = m.threadToolResult(wsRow, 1, 99, 10, [callNoResultArgs], () => "99:10");
  assert.ok(liveReply, "应生成实时预览结果");
  assert.equal(liveReply.content.args.filepath, "server-rs/src/store.rs");

  const [group] = m.split([liveReply], { en: false });
  const line = m.actionLine(m.leafOf(group), false, () => {});
  assert.equal(line.verb, "读取");
  assert.equal(line.name, "store.rs", "独立渲染实时回执也必须保留文件名");
});

test("dedupeSubagentRows 对 tasks 多行扇出按 agent_id 唯一收敛并优先 running", async () => {
  const m = await loadModules();
  const rows = [
    { agent_id: 7, task_id: 1, status: "done" },
    { agent_id: 7, task_id: 2, status: "running" },
    { agent_id: 8, task_id: 3, status: "done" },
    { agent_id: 8, task_id: 5, status: "done" },
  ];
  const deduped = m.dedupeSubagentRows(rows);
  assert.equal(deduped.length, 2);
  assert.equal(deduped.find((r) => r.agent_id === 7).task_id, 2);
  assert.equal(deduped.find((r) => r.agent_id === 8).task_id, 5);
});
