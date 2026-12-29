/**
 * plan-pet-realtime-1：新版桌宠实时通信、活动流与多任务状态机单元测试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { buildSync } = createRequire(new URL("../../client/package.json", import.meta.url))("esbuild");
const result = buildSync({
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  stdin: {
    resolveDir: fileURLToPath(new URL("../src/native", import.meta.url)),
    contents: [
      'export * from "./petWs";',
      'export * from "./petLive";',
      'export * from "./petCards";',
    ].join("\n"),
  },
});
const mod = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
const {
  PetGlobalWs,
  PetSessionWs,
  CONNECTED_EVENT,
  RECONNECTED_EVENT,
  LiveActivityTracker,
  liveToLine,
  toolDisplay,
  parseArgsPreview,
  PetCardStore,
  cardStopTarget,
  cardStopKey,
  fallbackCardLine,
  SNAPSHOT_GUARD_MS,
  CARD_IDLE_TIMEOUT_MS,
} = mod;

function makeFakeSockets() {
  const created = [];
  const factory = (url) => {
    const sock = {
      url,
      readyState: 0,
      sent: [],
      closed: false,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) { this.sent.push(JSON.parse(data)); },
      close() { this.closed = true; this.readyState = 3; },
      open() { this.readyState = 1; this.onopen?.({}); },
      receive(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); },
      drop() { this.readyState = 3; this.onclose?.({}); },
    };
    created.push(sock);
    return sock;
  };
  return { created, factory };
}

test("PetSessionWs 建连即发送 sync.request 触发 session.live，切换会话防僵尸连接并忽略 pong", () => {
  const { created, factory } = makeFakeSockets();
  const ws = new PetSessionWs(factory);
  const events = [];
  ws.on((e) => events.push(e));

  ws.watch(11, 12973);
  assert.equal(created.length, 1);
  assert.equal(created[0].url, "ws://127.0.0.1:12973/ws/sessions/11");
  created[0].open();
  assert.deepEqual(created[0].sent, [
    { event: "sync.request", payload: { last_seq: 0, cursor_generation: null } },
  ]);

  // 幂等 watch 不重建连接
  ws.watch(11, 12973);
  assert.equal(created.length, 1);

  created[0].receive({ event: "pong", payload: {} });
  created[0].receive({ event: "token.delta", payload: { delta: "你好" } });
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "token.delta");

  // 切换会话：旧连接的迟到 onclose/onmessage 必须被忽略
  const stale = created[0];
  ws.watch(22, 12973);
  assert.equal(created.length, 2);
  assert.equal(stale.closed, true);
  stale.receive({ event: "token.delta", payload: { delta: "过期" } });
  stale.drop();
  assert.equal(events.length, 1);

  created[1].open();
  created[1].receive({ event: "session.live", payload: { session_id: 22, live: "恢复中" } });
  assert.equal(events.length, 2);
  assert.equal(events[1].event, "session.live");

  ws.disconnect();
  assert.equal(created[1].closed, true);
});

test("PetGlobalWs 建连发 CONNECTED_EVENT 并过滤 pong 帧", () => {
  const { created, factory } = makeFakeSockets();
  const ws = new PetGlobalWs(factory);
  const events = [];
  ws.on((e) => events.push(e));

  ws.connect(12973);
  assert.equal(created[0].url, "ws://127.0.0.1:12973/ws/global");
  created[0].open();
  created[0].receive({ event: "pong", payload: {} });
  created[0].receive({ event: "turn.started", payload: { session_id: 5, turn_id: 9 } });
  assert.deepEqual(events.map((e) => e.event), [CONNECTED_EVENT, "turn.started"]);
  ws.close();
});

test("toolDisplay 覆盖新版桌面/浏览器/工作流工具并支持截断 JSON 与结构化 args 优先", () => {
  assert.deepEqual(toolDisplay("fs_read", { path: "d:\\repo\\frontend\\src\\native\\usePet.ts" }), {
    kind: "read", verb: "读取文件", doneVerb: "已读取", target: "native/usePet.ts",
  });
  assert.deepEqual(toolDisplay("desktop_click", { label: "发送按钮" }), {
    kind: "run", verb: "点击屏幕", doneVerb: "已操控", target: "发送按钮",
  });
  assert.deepEqual(toolDisplay("desktop_observe", {}), {
    kind: "run", verb: "观察屏幕", doneVerb: "已操控", target: "",
  });
  assert.deepEqual(toolDisplay("browser_navigate", { url: "https://example.com/docs" }), {
    kind: "web", verb: "打开网页", doneVerb: "已操作", target: "example.com/docs",
  });
  assert.deepEqual(toolDisplay("plan_workflow", { goal: "重构桌宠实时流" }), {
    kind: "tree", verb: "规划工作流", doneVerb: "已规划", target: "重构桌宠实时流",
  });
  const parsed = parseArgsPreview('{"path":"a/b/c.ts","content":"very long truncated...');
  assert.equal(parsed?.path, "a/b/c.ts");
  assert.equal(toolDisplay("fs_write", undefined, '{"path":"src/main.ts","content":"...').target, "src/main.ts");
});

test("LiveActivityTracker 实时聚合思考/回复/工具流并过滤子代理与过期 live_rev", () => {
  const tracker = new LiveActivityTracker();
  tracker.handle({ event: "turn.started", payload: { turn_id: 10, agent_id: 1 } });
  tracker.handle({ event: "thinking.delta", payload: { agent_id: 1, delta: "先分析\n", live_rev: 1 } });
  tracker.handle({ event: "thinking.delta", payload: { agent_id: 1, delta: "原因", live_rev: 2 } });
  // 过期 rev 与子代理增量必须被丢弃
  assert.equal(tracker.handle({ event: "token.delta", payload: { agent_id: 1, delta: "乱序", live_rev: 2 } }), false);
  assert.equal(tracker.handle({ event: "token.delta", payload: { agent_id: 99, delta: "子代理发言", live_rev: 3 } }), false);
  assert.equal(tracker.handle({ event: "tool.call", payload: { agent_id: 1, call_key: "subag:subagent_done:9:1", tool: "subagent_done" } }), false);

  let line = liveToLine(tracker.consume()[0]);
  assert.equal(line.verb, "思考中");
  assert.equal(line.target, "先分析\n原因");

  tracker.handle({ event: "tool.call", payload: { agent_id: 1, turn_id: 10, tool: "terminal_exec", args: { command: "npm test" }, live_rev: 4 } });
  line = liveToLine(tracker.consume()[0]);
  assert.deepEqual(line, { kind: "run", verb: "执行命令", target: "npm test" });

  // tool.result 继承上一条同工具的目标并保留失败态
  tracker.handle({ event: "tool.result", payload: { agent_id: 1, turn_id: 10, tool: "terminal_exec", ok: false, live_rev: 5 } });
  line = liveToLine(tracker.consume()[0]);
  assert.deepEqual(line, { kind: "fail", verb: "已执行", target: "npm test" });

  tracker.handle({ event: "token.delta", payload: { agent_id: 1, turn_id: 10, delta: "已定位问题", live_rev: 6 } });
  line = liveToLine(tracker.consume()[0]);
  assert.deepEqual(line, { kind: "message", verb: "回复中", target: "已定位问题" });
});

test("LiveActivityTracker 支持 session.live 快照零等待恢复（含超长文本原始长度比较）", () => {
  const tracker = new LiveActivityTracker();
  const longText = `${"a".repeat(70000)}\n正在输出最后一行`;
  tracker.handle({
    event: "session.live",
    payload: {
      turn_id: 21,
      rev: 8,
      live: longText,
      thinking: "分析中",
      tool_events: {
        k1: { tool: "fs_read", args: { path: "src/app.ts" }, ok: true, text_end: 69990, thinking_end: 3 },
      },
    },
  });
  const line = liveToLine(tracker.consume()[0]);
  assert.equal(line.verb, "回复中");
  assert.equal(line.target.endsWith("正在输出最后一行"), true);

  // 工具仍在执行且无新文本时应展示当前工具
  tracker.handle({
    event: "session.live",
    payload: {
      turn_id: 22,
      rev: 2,
      live: "前半句",
      thinking: "",
      tool_events: {
        k2: { tool: "browser_click", args: { label: "提交" }, text_end: 3, thinking_end: 0 },
      },
    },
  });
  assert.deepEqual(liveToLine(tracker.consume()[0]), { kind: "web", verb: "点击页面", target: "提交" });
});

test("PetCardStore 完整维护标题补拉、审批匹配、精确 turn_id 停止目标、失败恢复与最近完成", () => {
  let clock = 10000;
  let syncCalls = 0;
  const missingTitles = [];
  const store = new PetCardStore({ "7": "历史标题" }, {
    now: () => clock,
    requestSnapshot: () => { syncCalls++; },
    requestMissingTitle: (sid) => missingTitles.push(sid),
  });

  // 缺失标题触发补拉，缓存命中不触发
  store.handleEvent({ event: "turn.started", payload: { session_id: 7, turn_id: 101 } });
  store.handleEvent({ event: "turn.started", payload: { session_id: 8, turn_id: 202 } });
  assert.deepEqual(missingTitles, [8]);
  assert.equal(store.map.get(7).title, "历史标题");

  // 错失 turn.started 的 tool.call 触发快照补救
  store.handleEvent({ event: "tool.call", payload: { session_id: 9, tool: "fs_read", args: { path: "a/b.ts" } } });
  assert.equal(syncCalls, 1);

  // 审批请求与旧响应隔离
  store.handleEvent({ event: "approval.request", payload: { session_id: 7, approval_id: "ap-new", detail: { tool: "terminal_exec", args_preview: '{"command":"rm -rf tmp"}' } } });
  assert.equal(store.map.get(7).status, "waiting");
  store.handleEvent({ event: "approval.response", payload: { session_id: 7, approval_id: "ap-old" } });
  assert.equal(store.map.get(7).status, "waiting");
  store.handleEvent({ event: "approval.response", payload: { session_id: 7, approval_id: "ap-new" } });
  assert.equal(store.map.get(7).status, "running");

  // 旧轮工具事件不得覆盖当前轮
  store.handleEvent({ event: "tool.call", payload: { session_id: 7, turn_id: 99, tool: "fs_write" } });
  assert.equal(store.map.get(7).currentTool, null);

  // 精确 turn_id 校验
  assert.equal(cardStopTarget(store.map.get(7)), 101);
  assert.equal(cardStopKey(store.map.get(7)), "7:101");

  // 失败态清运行轮次，快照恢复运行态则清除失败
  store.handleEvent({ event: "turn.failed", payload: { session_id: 8, error: "网络断开" } });
  assert.equal(store.map.get(8).status, "failed");
  assert.equal(cardStopTarget(store.map.get(8)), undefined);
  assert.equal(fallbackCardLine(store.map.get(8)).target, "网络断开");

  store.applySnapshot([
    { id: 7, title: "历史标题", project_id: 1, has_running: true, running_turn_id: 101, running_started_at: null, last_activity_at: null, goal_text: null, goal_status: null, goal_turns_used: 0 },
    { id: 8, title: "新标题8", project_id: 1, has_running: true, running_turn_id: 205, running_started_at: null, last_activity_at: null, goal_text: null, goal_status: null, goal_turns_used: 0 },
  ]);
  assert.equal(store.map.get(8).status, "running");
  assert.equal(store.map.get(8).title, "新标题8");
  assert.equal(cardStopTarget(store.map.get(8)), 205);

  // 子代理仍运行时 session.completed 不移除卡片；清零后进入 recent
  store.handleEvent({ event: "session.completed", payload: { session_id: 7, subagent_pending: 2 } });
  assert.equal(store.map.has(7), true);
  assert.equal(store.map.get(7).subagentCount, 2);
  store.handleEvent({ event: "session.completed", payload: { session_id: 7, subagent_pending: 0 } });
  assert.equal(store.map.has(7), false);
  assert.equal(store.recent[0].sessionId, 7);

  // 快照防误杀保护：WS 刚启动的卡受 5s 保护；快照建卡被新快照报停止则立即移出
  store.handleEvent({ event: "turn.started", payload: { session_id: 12, turn_id: 301 } });
  store.applySnapshot([{ id: 12, title: "刚启动", project_id: 1, has_running: false, running_turn_id: null, running_started_at: null, last_activity_at: null, goal_text: null, goal_status: null, goal_turns_used: 0 }]);
  assert.equal(store.map.has(12), true);
  clock += SNAPSHOT_GUARD_MS + 10;
  store.applySnapshot([{ id: 12, title: "刚启动", project_id: 1, has_running: false, running_turn_id: null, running_started_at: null, last_activity_at: null, goal_text: null, goal_status: null, goal_turns_used: 0 }]);
  assert.equal(store.map.has(12), false);

  store.applySnapshot([{ id: 15, title: "快照卡", project_id: 1, has_running: true, running_turn_id: 601, running_started_at: null, last_activity_at: null, goal_text: null, goal_status: null, goal_turns_used: 0 }]);
  assert.equal(store.map.has(15), true);
  store.applySnapshot([{ id: 15, title: "快照卡", project_id: 1, has_running: false, running_turn_id: null, running_started_at: null, last_activity_at: null, goal_text: null, goal_status: null, goal_turns_used: 0 }]);
  assert.equal(store.map.has(15), false);

  store.handleEvent({ event: "turn.started", payload: { session_id: 13, turn_id: 401 } });
  clock += CARD_IDLE_TIMEOUT_MS + 10;
  assert.equal(store.sweepIdle(), true);
  assert.equal(store.map.has(13), false);

  // AI todo 优先级高于 engine 步骤
  store.handleEvent({ event: "turn.started", payload: { session_id: 14, turn_id: 501 } });
  store.handleEvent({ event: "todo.updated", payload: { session_id: 14, turn_id: 501, todos: [{ content: "修实时流", status: "in_progress" }] } });
  store.applyEngineSteps(14, [{ id: 1, turn_id: 501, parent_task_id: null, kind: "step", title: "旧引擎步骤", note: null, status: "pending", agent_id: null, is_hidden: false }]);
  assert.equal(store.map.get(14).steps[0].content, "修实时流");

  // 显式重连事件触发快照同步
  const before = syncCalls;
  store.handleEvent({ event: RECONNECTED_EVENT, payload: {} });
  assert.equal(syncCalls, before + 1);
});

test("PetCardStore 支持用户拖拽顺序优先并按状态优先级追加新任务", () => {
  const store = new PetCardStore({}, { requestSnapshot: () => {}, requestMissingTitle: () => {} });
  store.handleEvent({ event: "turn.started", payload: { session_id: 1, turn_id: 1 } });
  store.handleEvent({ event: "turn.started", payload: { session_id: 2, turn_id: 2 } });
  store.handleEvent({ event: "turn.started", payload: { session_id: 3, turn_id: 3 } });
  store.handleEvent({ event: "approval.request", payload: { session_id: 3, approval_id: "w1", detail: { tool: "fs_write" } } });
  assert.deepEqual(store.view([2, 1]).map((c) => c.sessionId), [2, 1, 3]);
});
