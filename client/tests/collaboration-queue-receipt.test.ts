import assert from "node:assert/strict";
import type { QueuedRound, Round } from "../src/components/collaboration/model";
import {
  acceptedFlush, acceptedQueue, acceptedRemoval, queueSnapshot, reserveRoomWrite, sentRound,
} from "../src/components/collaboration/queueReceipt";

const item: QueuedRound = {
  id: "q9", prompt: "恢复上次阅读位置", targets: ["chatcoder", "codex"], mode: "relay", created: 102,
};
const next = { ...item, id: "q10" };
const round: Round = { id: 81, prompt: item.prompt, jobs: [], started: 604, running: true };
const warning: string[] = [];
const log = (text: string) => warning.push(text);
const first = reserveRoomWrite(8, "queue", log);
assert.ok(first);
assert.equal(reserveRoomWrite(8, "queue", log), null);
assert.equal(warning.length, 0);
assert.equal(reserveRoomWrite(8, "edit:q9", log), null);
assert.equal(warning.length, 1);
const other = reserveRoomWrite(9, "queue", log);
assert.ok(other);
first();
const edit = reserveRoomWrite(8, "edit:q9", log);
assert.ok(edit);
edit();
other();

assert.ok(queueSnapshot([item, next]));
assert.ok(queueSnapshot([]));
assert.equal(queueSnapshot([item, item]), false);
assert.equal(queueSnapshot([{ ...item, id: "" }]), false);
assert.equal(queueSnapshot(undefined), false);
assert.equal(acceptedRemoval({ removed: false, queue: [] }, item.id), false);
assert.equal(acceptedRemoval({ removed: true, queue: [next, item] }, item.id), false);
assert.ok(acceptedRemoval({ removed: true, queue: [next] }, item.id));

assert.ok(sentRound(round, item.prompt));
assert.equal(sentRound({ ...round, id: 0 }, item.prompt), false);
assert.equal(sentRound(round, "另一条任务"), false);
assert.equal(sentRound(undefined, item.prompt), false);
const ack = { queued: true, item, queue: [item] };
assert.ok(acceptedQueue(ack, item.prompt, item.targets));
assert.equal(acceptedQueue(ack, "内容不符", item.targets), false);
assert.equal(acceptedQueue(ack, item.prompt, ["codex", "chatcoder"]), false);
assert.equal(acceptedQueue({ ...ack, queue: [next] }, item.prompt, item.targets), false);
assert.equal(acceptedQueue({ ...ack, item: undefined }, item.prompt, item.targets), false);
assert.equal(acceptedQueue({ queued: false, queue: [] }, item.prompt, item.targets), false);
assert.ok(acceptedQueue({ queued: false, round, queue: [] }, item.prompt, item.targets));

const flushing = { started: false, flushing: true, queue: [{ ...item, flushing: true }] };
assert.ok(acceptedFlush(flushing, item));
assert.equal(acceptedFlush(flushing, next), false);
assert.equal(acceptedFlush({ ...flushing, queue: [item] }, item), false);
assert.equal(acceptedFlush({ started: true, queue: [] }, item), false);
assert.ok(acceptedFlush({ started: true, round, queue: [] }, item));
assert.equal(acceptedFlush({ started: true, round, queue: [item] }, item), false);
console.log("协作队列：房间写门、快照去重、发送、排队转直发、编辑、插队与移除回执已验证。");
