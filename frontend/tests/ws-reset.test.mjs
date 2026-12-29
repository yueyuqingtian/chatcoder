import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPureTS } from "./load-pure-ts.mjs";

const {
  sameResetScope,
  reconcileStreamingBuffer,
  resetGapStep,
  resetLatestTail,
  mergeResetMessages,
  mergeResetTurns,
  buildReconciledRuntimePatch,
} = await loadPureTS("core/wsReset.ts");
const { failedReply } = await loadPureTS("core/failedReply.ts");
const { captureStopped } = await loadPureTS("core/stoppedReply.ts");

const ended = new Set(["completed", "failed", "cancelled", "interrupted", "blocked", "rolled_back"]);
function mergeHistoryTurns(current, incoming) {
  const ordered = incoming.slice().sort((a, b) => a.id - b.id);
  if (!current.length) return ordered;
  const prior = new Map(current.map(t => [t.id, t]));
  return ordered.map(row => {
    const old = prior.get(row.id);
    if (!old || row.session_id !== old.session_id || ended.has(row.status)) return row;
    if (ended.has(old.status)) return old;
    if (old.status === "awaiting_confirmation" && row.status !== "awaiting_confirmation" && row.plan_status !== "confirmed") return old;
    if (old.status === "running" && old.plan_status === "confirmed" && row.status === "awaiting_confirmation") return old;
    return row;
  });
}

const msg = (id, extra = {}) => ({
  id,
  session_id: 10,
  thread_id: null,
  turn_id: 5,
  sender_type: "agent",
  sender_id: null,
  msg_type: "text",
  content: { text: `msg-${id}` },
  created_at: null,
  token_usage: 0,
  ...extra,
});

const turn = (id, status, extra = {}) => ({
  id,
  session_id: 10,
  status,
  user_message_id: id * 10,
  started_at: null,
  completed_at: null,
  token_usage: 0,
  summary: null,
  ...extra,
});

test("重连补读作用域严格校验项目、会话、代次、WS 连接代次与请求票据", () => {
  const expected = { projectId: 2, sessionId: 10, generation: 3, wsEpoch: 4, ticket: 5 };
  assert.equal(sameResetScope({ ...expected }, expected), true);
  assert.equal(sameResetScope({ ...expected, projectId: 9 }, expected), false);
  assert.equal(sameResetScope({ ...expected, sessionId: 11 }, expected), false);
  assert.equal(sameResetScope({ ...expected, generation: 4 }, expected), false);
  assert.equal(sameResetScope({ ...expected, wsEpoch: 5 }, expected), false);
  assert.equal(sameResetScope({ ...expected, ticket: 6 }, expected), false);
});

test("空历史从 after_id=0 开始，最新页须由正文的首尾 ID 证明", () => {
  const empty={items:[],before_id:null,after_id:null,has_before:false,has_after:false};
  assert.equal(resetLatestTail(empty,10),0);
  assert.equal(resetGapStep([msg(1),msg(2)],2,true,10,0,7),"more");
  assert.equal(resetGapStep([],0,false,10,0,7),"invalid");
  const latest={...empty,items:[msg(7),msg(8)],before_id:7,after_id:8,has_before:true};
  assert.equal(resetLatestTail(latest,10),8);
  assert.equal(resetLatestTail({...latest,after_id:20},10),null);
  assert.equal(resetLatestTail({...latest,before_id:2},10),null);
});

test("桥接超出 15 页仍可验证，异常没有衔接证据", () => {
  let cursor=10;
  for(let i=0;i<16;i++){
    assert.equal(resetGapStep([msg(cursor+1)],cursor+1,true,10,cursor,27),"more");
    cursor++;
  }
  assert.equal(resetGapStep([msg(27)],27,false,10,cursor,27),"complete");
  assert.equal(resetGapStep([],cursor,false,10,cursor,27),"invalid");
  assert.equal(resetGapStep([msg(28)],28,false,10,cursor,27),"invalid");
  assert.equal(resetGapStep([msg(27,{session_id:99})],27,false,10,cursor,27),"invalid");
  assert.equal(resetGapStep([msg(27)],null,false,10,cursor,27),"invalid");
});

test("补读合并保留已加载历史分页与在途实时消息，按稳定 ID 去重且过滤其他会话或子线程", () => {
  const base = [msg(10), msg(20), msg(30)];
  const fetched = [
    msg(20, { content: { text: "updated-20" } }),
    msg(25),
    msg(30),
    msg(35, { session_id: 999 }),
    msg(36, { thread_id: 7 }),
  ];
  // 请求在途期间 WS 收到新消息 40，同时更早分页加载了历史 5（均不在 base 中）
  const current = [msg(5), ...base, msg(40)];
  const merged = mergeResetMessages({
    sessionId: 10,
    base,
    fetched,
    current,
    rolledBackTurnIds: new Set([4]),
  });
  assert.deepEqual(merged.map(m => m.id), [5, 10, 20, 25, 30, 40]);
  assert.equal(merged.find(m => m.id === 20).content.text, "updated-20");

  // 确认已回滚轮次的消息不保留在主列表
  const withRollback = mergeResetMessages({
    sessionId: 10,
    base: [msg(10, { turn_id: 4 }), msg(11, { turn_id: 5 })],
    fetched: [msg(11, { turn_id: 5 })],
    current: [msg(10, { turn_id: 4 }), msg(11, { turn_id: 5 }), msg(12, { turn_id: 4 })],
    rolledBackTurnIds: new Set([4]),
  });
  assert.deepEqual(withRollback.map(m => m.id), [11]);
});

test("补读在途收到的 WS 新轮次不得被较旧 REST 快照覆盖，且终态轮次不可倒退", () => {
  const baseTurns = [turn(10, "running")];
  const inFlightNewTurn = turn(12, "running");
  const currentTurns = [turn(10, "completed"), inFlightNewTurn];
  const incomingTurns = [turn(10, "running"), turn(11, "completed")];
  const nextTurns = mergeResetTurns({
    sessionId: 10,
    baseTurns,
    currentTurns,
    incomingTurns,
    mergeHistoryTurns,
  });
  assert.deepEqual(nextTurns.map(t => [t.id, t.status]), [
    [10, "completed"],
    [11, "completed"],
    [12, "running"],
  ]);
});

test("运行态对账：断线期间结束/失败/被取消收敛状态，同轮仍在运行时保留未落库增量", () => {
  const baseState = {
    live: "前半段",
    thinking: "思考中",
    status: "working",
    toolEvents: { k1: { tool: "read" }, k2: { tool: "edit" } },
    toolOutput: { k1: "out1", k2: "out2" },
    error: undefined,
    errorTurnId: null,
    errorOwner: null,
    preview: null,
  };

  // 1) 同轮仍在运行：已落库前半段去重，只保留尚未落库尾部及未完成工具
  assert.equal(reconcileStreamingBuffer("前半段", "前半段"), "");
  assert.equal(reconcileStreamingBuffer("前半段", "前半段后续"), "后续");
  const sameRun = buildReconciledRuntimePatch({
    sessionId: 10,
    en: false,
    wasRunning: true,
    baseRunId: 5,
    liveRunId: 5,
    baseLastTurnId: 5,
    state: { ...baseState, live: "前半段后续" },
    messages: [
      msg(1, { sender_type: "user", turn_id: 5, content: { text: "问题" } }),
      msg(2, { sender_type: "agent", turn_id: 5, msg_type: "text", content: { text: "前半段" } }),
      msg(3, { sender_type: "agent", turn_id: 5, msg_type: "tool_result", content: { call_key: "k1" } }),
    ],
    turns: [turn(5, "running", { user_message_id: 1 })],
    computeFailedReply: failedReply,
    captureStoppedReply: captureStopped,
  });
  assert.equal(sameRun.running, true);
  assert.equal(sameRun.runId, 5);
  assert.equal(sameRun.live, "后续");
  assert.equal(sameRun.thinking, "思考中");
  assert.deepEqual(Object.keys(sameRun.toolEvents), ["k2"]);
  assert.deepEqual(Object.keys(sameRun.toolOutput), ["k2"]);

  const newRun = buildReconciledRuntimePatch({
    sessionId:10,en:false,wasRunning:false,baseRunId:null,baseLastTurnId:5,liveRunId:6,
    state:{...baseState,live:"新轮",thinking:"新轮思考"},
    messages:[],turns:[turn(5,"completed"),turn(6,"running")],
    computeFailedReply:failedReply,captureStoppedReply:captureStopped,
  });
  assert.equal(newRun.runId,6);
  assert.equal(newRun.live,"新轮");
  assert.equal(newRun.thinking,"新轮思考");
  assert.equal(newRun.toolOutput.k2,"out2");

  const newRunAfterFailure=buildReconciledRuntimePatch({
    sessionId:10,en:false,wasRunning:true,baseRunId:5,baseLastTurnId:5,liveRunId:6,
    state:{...baseState,live:"新轮",error:"旧错误",errorTurnId:5},
    messages:[msg(1,{msg_type:"error",content:{text:"旧错误"}})],
    turns:[turn(5,"failed"),turn(6,"running")],
    computeFailedReply:failedReply,captureStoppedReply:captureStopped,
  });
  assert.equal(newRunAfterFailure.runId,6);
  assert.equal(newRunAfterFailure.live,"新轮");
  assert.equal(newRunAfterFailure.error,undefined);
  assert.equal(newRunAfterFailure.errorTurnId,null);
  assert.equal(newRunAfterFailure.errorOwner,null);

  // 2) 断线期间轮次完成：清掉遗留流式缓冲，退出运行态
  const finished = buildReconciledRuntimePatch({
    sessionId: 10,
    en: false,
    wasRunning: true,
    baseRunId: 5,
    liveRunId: 5,
    baseLastTurnId: 5,
    state: baseState,
    messages: [msg(1, { sender_type: "user", turn_id: 5, content: { text: "问题" } })],
    turns: [turn(5, "completed", { user_message_id: 1 })],
    computeFailedReply: failedReply,
    captureStoppedReply: captureStopped,
  });
  assert.equal(finished.running, false);
  assert.equal(finished.runId, null);
  assert.equal(finished.live, "");
  assert.equal(finished.thinking, "");
  assert.deepEqual(finished.toolEvents, {});

  // 3) 断线期间轮次失败：恢复错误提示并绑定原提问位置，不自动重发
  const failed = buildReconciledRuntimePatch({
    sessionId: 10,
    en: false,
    wasRunning: true,
    baseRunId: 5,
    liveRunId: 5,
    baseLastTurnId: 5,
    state: baseState,
    messages: [
      msg(1, { sender_type: "user", turn_id: 5, content: { text: "原提问" } }),
      msg(2, { sender_type: "agent", turn_id: 5, msg_type: "error", content: { text: "上下文超限" } }),
    ],
    turns: [turn(5, "failed", { user_message_id: 1 })],
    computeFailedReply: failedReply,
    captureStoppedReply: captureStopped,
  });
  assert.equal(failed.running, false);
  assert.equal(failed.error, "上下文超限");
  assert.equal(failed.errorTurnId, 5);
  assert.equal(failed.errorOwner.message, 1);

  // 4) 断线期间轮次被取消且未落库正文：保留只读预览
  const cancelled = buildReconciledRuntimePatch({
    sessionId: 10,
    en: false,
    wasRunning: true,
    baseRunId: 5,
    liveRunId: 5,
    baseLastTurnId: 5,
    state: baseState,
    messages: [msg(1, { sender_type: "user", turn_id: 5, content: { text: "原提问" } })],
    turns: [turn(5, "cancelled", { user_message_id: 1 })],
    computeFailedReply: failedReply,
    captureStoppedReply: captureStopped,
  });
  assert.equal(cancelled.running, false);
  assert.equal(cancelled.preview?.text, "前半段");
});
