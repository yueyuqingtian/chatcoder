import assert from "node:assert/strict";
import { TurnReceipt } from "../src/store/turnReceipt.ts";

const view = { runningTurnId: null, interruptedTurnId: null, turns: [] };
const active = { ...view, runningTurnId: 18 };
const receipt = new TurnReceipt(803);
assert.equal(receipt.superseded(18, view), false);
receipt.observe("turn.started", { turn_id: 18 });
assert.equal(receipt.superseded(18, active), false);
assert.equal(receipt.witnessed(), false, "只有 started 不等于本机请求成功");
receipt.paired(802, 18);
assert.equal(receipt.witnessed(), false, "不借用其他占位");
receipt.paired(803, 19);
assert.equal(receipt.witnessed(), false, "未观察到该轮次");
receipt.paired(803, 18);
assert.equal(receipt.witnessed(), true);
assert.equal(receipt.superseded(17, view), true);
assert.equal(receipt.superseded(19, view), false);
assert.equal(receipt.superseded(18, { ...view, interruptedTurnId: 18 }), true);
assert.equal(receipt.superseded(18, { ...view, runningTurnId: 19 }), true);
for (const status of ["completed", "cancelled", "failed", "interrupted", "blocked", "awaiting_confirmation"]) {
  const fresh = new TurnReceipt(910);
  fresh.observe("turn.updated", { turn_id: 18, status });
  assert.equal(fresh.superseded(18, view), true);
  assert.equal(fresh.superseded(19, view), false);
}
for (const name of ["turn.failed", "turn.completed", "turn.interrupted"]) {
  const fresh = new TurnReceipt(910);
  fresh.observe(name, { turn_id: 18 });
  fresh.observe("turn.started", { turn_id: 18 });
  assert.equal(fresh.superseded(18, view), true);
}
const ignored = new TurnReceipt(1);
ignored.observe("turn.started", { turn_id: NaN });
ignored.observe("turn.updated", { turn_id: 0, status: "failed" });
ignored.observe("turn.files_reverted", { turn_id: 18 });
assert.equal(ignored.superseded(18, view), false);
console.log("turn receipt authority tested");
