import assert from "node:assert/strict";
import { useChatStore } from "../src/store/chat.ts";
import { outputEvents } from "../src/store/chat.outputEvents.ts";
import { turnEvents } from "../src/store/chat.turnEvents.ts";
import { chatRuntime } from "../src/store/chat.runtime.ts";
import { _clearPendingDeltas } from "../src/store/chat.stream.ts";

const state = useChatStore.getState;
const set = useChatStore.setState;
const raf: FrameRequestCallback[] = [];
globalThis.requestAnimationFrame = callback => raf.push(callback);
function flush() {
  chatRuntime._highLoadUntil = 0;
  const frame = raf.splice(0);
  assert.ok(frame.length <= 1);
  for (const run of frame) run(performance.now());
}
function emit(kind: "token.delta" | "token.done" | "thinking.delta" | "thinking.done" | "message.created",
  payload: Record<string,unknown>, isReplay = false) {
  const input = { get: state, set, payload, isReplay };
  if (kind === "message.created") turnEvents[kind](input);
  else outputEvents[kind](input);
}
const here = { session_id: 8, turn_id: 82, agent_id: 1 };
const old = { ...here, turn_id: 81 };
const other = { ...here, session_id: 9 };
const msg = { id: 10, sender_type: "agent", sender_id: 1, msg_type: "text", session_id: 8, turn_id: 81, content: { text: "上一轮" } };

set({ currentSessionId: 8, runningTurnId: 82, isRunning: true, messages: [] });
emit("token.delta", { ...here, delta: "正在输出" });
emit("thinking.delta", { ...here, delta: "推演" });
emit("message.created", { msg });
emit("message.created", { msg });
for (const frame of [old, other]) {
  for (const phase of ["thinking", "token"] as const) {
    emit(`${phase}.delta`, { ...frame, delta: "错" });
    emit(`${phase}.done`, { ...frame, full_text: "错" });
  }
}
emit("token.delta", { ...here, delta: "重放" }, true);
flush();
assert.equal(state().streamingBuffers[1], "正在输出");
assert.equal(state().thinkingBuffers[1], "推演");
assert.equal(state().messages.length, 1);
emit("token.delta", { ...here, delta: "，" });
emit("thinking.done", { ...here, full_text: "推演结束" });
emit("message.created", { msg: { ...msg, id: 11, turn_id: 82, msg_type: "thinking", content: { text: "推演结束" } } });
flush();
assert.equal(state().streamingBuffers[1], "正在输出，");
assert.equal(state().thinkingBuffers[1], undefined);
emit("token.delta", { agent_id: 1, turn_id: null, delta: "继续" });
emit("message.created", { msg: { ...msg, id: 12, turn_id: 82, sender_type: "user" } });
flush();
assert.equal(state().streamingBuffers[1], "正在输出，继续");
emit("token.done", { ...here, full_text: "完整" });
emit("message.created", { msg: { ...msg, id: 13 } });
emit("token.delta", { ...here, delta: "重复" });
flush();
assert.equal(state().streamingBuffers[1], "完整");
emit("message.created", { msg: { ...msg, id: 14, turn_id: 82, content: { text: "完整" } } });
emit("token.delta", { ...here, delta: "下一段" });
emit("message.created", { msg: { ...msg, id: 14, turn_id: 82, content: { text: "完整" } } });
flush();
assert.equal(state().streamingBuffers[1], "下一段");
emit("token.delta", { ...old, thread_id: 23, agent_id: 99, delta: "独立线程" });
flush();
assert.equal(state().subagentStreams[23], "独立线程");
assert.equal(state().streamingBuffers[1], "下一段");
_clearPendingDeltas();
set({ isRunning: false, runningTurnId: null, interruptedTurnId: 82, streamingBuffers: {} });
emit("token.delta", { ...here, delta: "停止后" });
emit("token.done", { ...here, full_text: "停止后" });
flush();
assert.equal(state().streamingBuffers[1], undefined);
emit("message.created", { msg: { ...msg, id: 15, turn_id: 82, content: { text: "已落库" } } });
assert.equal(state().messages.at(-1)?.content.text, "已落库");
console.log("stream owner: history/duplicate/late/interleaved/untagged/stop OK");

// 同一个代理发往不同线程，及不同表中同号的线程与代理，必须是三个独立的增量槽。
_clearPendingDeltas();
set({ runningTurnId: 82, isRunning: true, streamingBuffers: {}, subagentStreams: {} });
const worker = { ...here, thread_id: 1, agent_id: 44 };
emit("token.delta", { ...here, delta: "主" });
emit("token.delta", { ...here, thread_id: 23, delta: "分支" });
emit("token.delta", { ...worker, delta: "同号线程" });
emit("thinking.delta", { ...worker, delta: "线程思考" });
emit("thinking.delta", { ...here, delta: "主思考" });
flush();
assert.equal(state().streamingBuffers[1], "主");
assert.equal(state().subagentStreams[23], "分支");
assert.equal(state().subagentStreams[1], "同号线程");
emit("thinking.done", { ...worker, full_text: "线程完结" });
emit("message.created", { msg: { ...msg, id: 16, turn_id: 82, thread_id: 1, sender_id: 44,
  msg_type: "thinking", content: { text: "线程完结" } } });
assert.equal(state().subagentStreams[1], "同号线程");
assert.equal(state().thinkingBuffers[1], "主思考");
emit("token.done", { ...worker, full_text: "线程全文" });
emit("token.delta", { ...here, delta: "后续" });
flush();
assert.equal(state().streamingBuffers[1], "主后续");
emit("token.done", { ...here, full_text: "主全文" });
emit("message.created", { msg: { ...msg, id: 17, turn_id: 82, thread_id: 1, sender_id: 44,
  content: { text: "线程全文" } } });
emit("token.delta", { ...here, delta: "意外追加" });
emit("token.delta", { ...worker, delta: "同线程下一段" });
flush();
assert.equal(state().streamingBuffers[1], "主全文");
assert.equal(state().subagentStreams[1], "同线程下一段");
console.log("stream owner: independent thread namespaces OK");
