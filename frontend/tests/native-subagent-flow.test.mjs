/** plan-subagent-flow-1：验证子代理详情消息流的时序分组、跨轮/无 turn_id 工具配对及实时缓冲衔接。 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync, buildSync } = require("esbuild");

function loadTs(relPath) {
  const full = new URL(relPath, import.meta.url);
  const { outputFiles } = buildSync({
    entryPoints: [full.pathname.replace(/^\/([A-Za-z]:)/, "$1")],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    platform: "browser",
  });
  const code = outputFiles[0].text;
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const rawBlocks = readFileSync(new URL("../src/native-stream/processBlocks.ts", import.meta.url), "utf8");
const { code: blocksCode } = transformSync(rawBlocks, { loader: "ts", format: "esm", target: "es2022" });
const { processBlocks } = await import(
  "data:text/javascript;base64," + Buffer.from(blocksCode).toString("base64")
);
const { collectRows } = await loadTs("../src/native-stream/records.ts");
const {
  consumeLivePrefix,
  createThreadLiveBuffer,
  extractThreadLiveMessage,
  extractThreadToolRequest,
} = await loadTs("../src/features/inspector/subagentStream.ts");

function pairTools(span) {
  const byKey = new Map();
  const out = [];
  for (const m of span) {
    const key = String(m.content?.call_key ?? m.id);
    if (m.msg_type === "tool_call") {
      const g = { key, first: m };
      byKey.set(key, g);
      out.push(g);
    } else if (m.msg_type === "tool_result") {
      const hit = byKey.get(key);
      if (hit && !hit.reply) hit.reply = m;
      else out.push({ key, reply: m });
    }
  }
  return out;
}

const childOwner = (sessionId, activeTurnId, threadId) => ({
  session_id: sessionId,
  id: activeTurnId,
  identity: (m) =>
    m.session_id === sessionId && m.sender_type === "agent" && m.sender_id === threadId
      ? String(threadId)
      : undefined,
});

const mk = (id, sender_type, msg_type, content, extra = {}) => ({
  id,
  session_id: 7,
  turn_id: 10,
  thread_id: null,
  sender_type,
  sender_id: sender_type === "agent" ? 42 : null,
  msg_type,
  content,
  created_at: "2026-12-23T01:00:00Z",
  ...extra,
});

test("子代理详情按普通会话时序先后展示任务输入、思考、中间文字、工具调用组与最终汇报", () => {
  const items = [
    mk(1, "user", "text", { text: "排查右侧子代理详情不显示正文的问题" }),
    mk(2, "agent", "thinking", { text: "先定位后端落库和前端面板", agent_id: 42 }),
    mk(3, "agent", "text", { text: "我先搜索子代理后端与面板源码。", agent_id: 42 }),
    mk(4, "agent", "tool_call", { tool: "fs_list", call_key: "k1", agent_id: 42, state: "requested" }),
    mk(5, "agent", "tool_result", { tool: "fs_list", call_key: "k1", agent_id: 42, ok: true, output: "src/" }),
    mk(6, "agent", "tool_call", { tool: "fs_read", call_key: "k2", agent_id: 42, state: "requested" }),
    mk(7, "agent", "tool_result", { tool: "fs_read", call_key: "k2", agent_id: 42, ok: true, output: "code" }),
    mk(8, "agent", "text", { text: "已找到两处缺失，继续搜索引用位置。", agent_id: 42 }),
    mk(9, "agent", "thinking", { text: "再核对收尾广播顺序", agent_id: 42 }),
    mk(10, "agent", "tool_call", { tool: "grep", call_key: "k3", agent_id: 42, state: "requested" }),
    mk(11, "agent", "tool_result", { tool: "grep", call_key: "k3", agent_id: 42, ok: true, output: "hits" }),
    mk(12, "agent", "thinking", { text: "整理最终排查结论", agent_id: 42 }),
    mk(13, "agent", "text", { text: "## 最终汇报\n已定位根因并验证完成。", agent_id: 42 }),
  ];

  const rows = collectRows({ sessionId: 7, turns: [], messages: items, childThreadReader: true }, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, "t:10");

  const blocks = processBlocks(rows[0].items, childOwner(7, 10, 42), pairTools, true);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["item", "item", "item", "tools", "item", "mixed", "item"],
  );
  assert.equal(blocks[0].item.id, 1);
  assert.equal(blocks[1].item.id, 2);
  assert.equal(blocks[2].item.id, 3);
  assert.equal(blocks[3].flat, undefined);
  assert.equal(blocks[3].groups.length, 2);
  assert.equal(blocks[3].groups[0].first.id, 4);
  assert.equal(blocks[3].groups[0].reply.id, 5);
  assert.equal(blocks[3].groups[1].first.id, 6);
  assert.equal(blocks[3].groups[1].reply.id, 7);
  assert.equal(blocks[4].item.id, 8);
  assert.deepEqual(
    blocks[5].parts.map((p) => p.kind),
    ["thought", "tools", "thought"],
  );
  assert.equal(blocks[5].parts[0].item.id, 9);
  assert.equal(blocks[5].parts[1].groups[0].first.id, 10);
  assert.equal(blocks[5].parts[1].groups[0].reply.id, 11);
  assert.equal(blocks[5].parts[2].item.id, 12);
  assert.equal(blocks[6].item.id, 13);
});

test("子代理续跑跨 turn_id 与工作流 turn_id 为 null 时仍能完整配对工具并按序展示正文", () => {
  const resumedItems = [
    mk(1, "user", "text", { text: "首轮任务" }, { turn_id: 10 }),
    mk(2, "agent", "tool_call", { tool: "fs_read", call_key: "r1", agent_id: 42 }, { turn_id: 10 }),
    mk(3, "agent", "tool_result", { tool: "fs_read", call_key: "r1", agent_id: 42, ok: true }, { turn_id: 10 }),
    mk(4, "agent", "text", { text: "首轮汇报", agent_id: 42 }, { turn_id: 10 }),
    mk(5, "user", "text", { text: "补充检查测试文件" }, { turn_id: 15 }),
    mk(6, "agent", "tool_call", { tool: "grep", call_key: "r2", agent_id: 42 }, { turn_id: 15 }),
    mk(7, "agent", "tool_result", { tool: "grep", call_key: "r2", agent_id: 42, ok: true }, { turn_id: 15 }),
    mk(8, "agent", "text", { text: "续跑最终汇报", agent_id: 42 }, { turn_id: 15 }),
  ];

  const rows = collectRows({ sessionId: 7, turns: [], messages: resumedItems, childThreadReader: true }, []);
  assert.deepEqual(rows.map((r) => r.key), ["t:10", "t:15"]);
  const owner = childOwner(7, 15, 42);
  const firstTurnBlocks = processBlocks(rows[0].items, owner, pairTools, true);
  assert.deepEqual(firstTurnBlocks.map((b) => b.kind), ["item", "tools", "item"]);
  assert.equal(firstTurnBlocks[1].flat, undefined);
  assert.equal(firstTurnBlocks[1].groups[0].first.id, 2);
  assert.equal(firstTurnBlocks[1].groups[0].reply.id, 3);

  const nullTurnItems = [
    mk(21, "user", "text", { text: "工作流节点任务" }, { turn_id: null }),
    mk(22, "agent", "text", { text: "先读取配置", agent_id: 42 }, { turn_id: null }),
    mk(23, "agent", "tool_call", { tool: "fs_read", call_key: "w1", agent_id: 42 }, { turn_id: null }),
    mk(24, "agent", "tool_result", { tool: "fs_read", call_key: "w1", agent_id: 42, ok: true }, { turn_id: null }),
    mk(25, "agent", "text", { text: "工作流最终结论", agent_id: 42 }, { turn_id: null }),
  ];
  const wfRows = collectRows({ sessionId: 7, turns: [], messages: nullTurnItems, childThreadReader: true }, []);
  assert.equal(wfRows.length, 1);
  assert.equal(wfRows[0].key, "t:thread");
  const wfBlocks = processBlocks(wfRows[0].items, childOwner(7, 0, 42), pairTools, true);
  assert.deepEqual(wfBlocks.map((b) => b.kind), ["item", "item", "tools", "item"]);
  assert.equal(wfBlocks[2].flat, undefined);
  assert.equal(wfBlocks[2].groups[0].first.id, 23);
  assert.equal(wfBlocks[2].groups[0].reply.id, 24);

  // 主会话（非 childThreadReader）仍保持 turn_id == null 按单条消息独立成行。
  const mainRows = collectRows({ sessionId: 7, turns: [], messages: nullTurnItems, childThreadReader: false }, []);
  assert.equal(mainRows.length, 5);
});

test("子代理实时缓冲前缀剥离、flowOrder 顺序与线程消息归属校验", () => {
  assert.equal(consumeLivePrefix("先列目录", "先列目录"), "");
  assert.equal(consumeLivePrefix("  第一步说明\n下一步继续", "第一步说明"), "下一步继续");
  assert.equal(consumeLivePrefix("…中间片段结尾", "完整长文包含中间片段结尾"), "");

  const buf = createThreadLiveBuffer();
  buf.appendThinking("分析需求");
  buf.appendLive("我先查看相关代码。");
  const snap1 = buf.snapshot(7, 10);
  assert.equal(snap1.thinking, "分析需求");
  assert.equal(snap1.live, "我先查看相关代码。");
  assert.deepEqual(snap1.flowOrder, {
    session: 7,
    turn: 10,
    thinking: 4,
    live: 9,
    runs: [
      { channel: "thinking", end: 4 },
      { channel: "live", end: 9 },
    ],
  });
  buf.consumeThinking("分析需求");
  const snap2 = buf.snapshot(7, 10);
  assert.equal(snap2.thinking, "");
  assert.equal(snap2.live, "我先查看相关代码。");
  assert.equal(snap2.flowOrder, null);

  const okText = extractThreadLiveMessage(
    {
      session_id: 7,
      turn_id: 10,
      thread_id: 42,
      agent_id: 42,
      is_subagent: true,
      msg: {
        id: 101,
        session_id: 7,
        turn_id: 10,
        thread_id: 42,
        sender_type: "agent",
        sender_id: 42,
        msg_type: "text",
        content: { text: "中间说明", agent_id: 42, workflow_node_id: 9 },
        created_at: "2026-12-23T01:05:00Z",
      },
    },
    7,
    42,
  );
  assert.ok(okText);
  assert.equal(okText.id, 101);
  assert.equal(okText.content.text, "中间说明");
  assert.equal(okText.content.workflow_node_id, 9);

  const okUser = extractThreadLiveMessage(
    {
      session_id: 7,
      turn_id: 10,
      thread_id: 42,
      agent_id: 42,
      is_subagent: true,
      msg: {
        id: 100,
        session_id: 7,
        turn_id: 10,
        thread_id: 42,
        sender_type: "user",
        sender_id: null,
        msg_type: "text",
        content: { text: "请检查详情展示" },
      },
    },
    7,
    42,
  );
  assert.ok(okUser);
  assert.equal(okUser.sender_type, "user");

  // 拒绝重放帧、非子代理帧与其他线程帧。
  assert.equal(
    extractThreadLiveMessage({ session_id: 7, thread_id: 42, agent_id: 42, is_subagent: true, replay: true, msg: okText }, 7, 42),
    null,
  );
  assert.equal(
    extractThreadLiveMessage({ session_id: 7, thread_id: 99, agent_id: 99, is_subagent: true, msg: { ...okText, thread_id: 99, sender_id: 99 } }, 7, 42),
    null,
  );

  const req = extractThreadToolRequest(
    {
      session_id: 7,
      turn_id: null,
      thread_id: 42,
      agent_id: 42,
      is_subagent: true,
      msg: {
        id: 102,
        session_id: 7,
        turn_id: null,
        thread_id: 42,
        sender_type: "agent",
        sender_id: 42,
        msg_type: "tool_call",
        content: {
          tool: "fs_read",
          call_key: "wf:1",
          agent_id: 42,
          state: "requested",
          args: { path: "src/app.ts", secret_token: "drop-me" },
        },
      },
    },
    7,
    42,
    0,
  );
  assert.ok(req);
  assert.deepEqual(req.raw.content.args, { path: "src/app.ts" });
});
