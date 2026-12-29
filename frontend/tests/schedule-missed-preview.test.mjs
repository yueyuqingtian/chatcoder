/** Source-only: do not start UI or a scheduler. */
import test from "node:test";
import assert from "node:assert/strict";
import { loadPureTS } from "./load-pure-ts.mjs";
const { buildCron, cronToForm, describeCron, schedulePreview, schedulePreviewGate, taskInput } = await loadPureTS("core/schedule.ts");

const cron = "* * * * *", next = "2026-12-20T12:00:00+00:00";
const legacy = { cron, next_runs: [next] };
const owner = { taskId: 2, sessionId: 5 };

test("known advisory statuses only with the specified grace window", () => {
  for (const status of ["not_due", "scheduled_slot", "missed_skip", "missed_once", "disabled", "invalid"]) {
    const result = schedulePreview({ ...legacy, missed_schedule: { advisory: true, status, grace_seconds: 300 } }, cron, owner);
    assert.deepEqual(result, { runs: [next], missed: { status, graceSeconds: 300 } });
  }
});

test("legacy or unrecognized extensions retain only verified dates", () => {
  for (const missed_schedule of [
    undefined,
    null,
    { advisory: false, status: "missed_once", grace_seconds: 300 },
    { advisory: true, status: "running", grace_seconds: 300 },
    { advisory: true, status: "missed_once", grace_seconds: "300" },
    { advisory: true, status: "missed_once", grace_seconds: 301 },
  ]) {
    assert.deepEqual(schedulePreview({ ...legacy, missed_schedule }, cron, owner), { runs: [next] });
  }
  assert.throws(() => schedulePreview({ ...legacy, cron: "0 12 * * *" }, cron, owner));
  assert.throws(() => schedulePreview({ ...legacy, next_runs: [42] }, cron, owner));
});

test("superseding a click, leaving its page and reselecting never revive stale results", () => {
  const gate = schedulePreviewGate(), a = gate.begin(), b = gate.begin();
  assert.equal(a.signal.aborted, true); assert.equal(a.valid(), false); assert.equal(b.valid(), true);
  gate.cancel(); const c = gate.begin(); assert.equal(b.signal.aborted, true);
  assert.equal(b.valid(), false); assert.equal(a.valid(), false); assert.equal(c.valid(), true);
  gate.cancel(); assert.equal(c.signal.aborted, true); assert.equal(c.valid(), false);
});

test("V102 reconciliation requires both matching positive safe integer task_id & session_id; legacy missing both stays unverified and mismatched/partial rejects", () => {
  const old = {
    cron: "* * * * *",
    next_runs: ["2026-12-18T10:00:00Z"],
    missed_schedule: { advisory: true, status: "missed_once", grace_seconds: 300 },
  };
  const proof = {
    version: 1,
    advisory: true,
    due_utc: "2026-12-18T09:00:00Z",
    scenario: "one_catch_up",
    authorization: "unavailable",
    claim_evidence: "unavailable",
    action: "observe_only",
    task_id: owner.taskId,
    session_id: owner.sessionId,
  };
  assert.equal(schedulePreview(old, old.cron, owner).reconciliation, undefined);
  // 旧端仅缺 task_id/session_id 两字段时，仅保留预计时间与估算，绝不标为已核对
  const { task_id: _t, session_id: _s, ...legacyBox } = proof;
  const legacyResult = schedulePreview({ ...old, automatic_reconciliation: legacyBox }, old.cron, owner);
  assert.equal(legacyResult.reconciliation, undefined);
  assert.deepEqual(legacyResult.runs, old.next_runs);

  // 两者都匹配当前点击任务与会话才标记已核对
  assert.deepEqual(schedulePreview({ ...old, automatic_reconciliation: proof }, old.cron, owner).reconciliation, {
    dueUtc: "2026-12-18T09:00:00Z",
    scenario: "one_catch_up",
    taskId: owner.taskId,
    sessionId: owner.sessionId,
  });

  // 任一字段缺失、非法或归属他方时拒绝整次预览
  for (const badOwner of [
    { task_id: owner.taskId + 1, session_id: owner.sessionId },
    { task_id: owner.taskId, session_id: owner.sessionId + 1 },
    { task_id: owner.taskId, session_id: undefined },
    { task_id: undefined, session_id: owner.sessionId },
    { task_id: null, session_id: owner.sessionId },
    { task_id: owner.taskId, session_id: "5" },
    { task_id: 0, session_id: owner.sessionId },
    { task_id: owner.taskId, session_id: -1 },
    { task_id: 1.5, session_id: owner.sessionId },
    { task_id: Number.MAX_SAFE_INTEGER + 1, session_id: owner.sessionId },
  ]) {
    const partial = { ...proof, ...badOwner };
    if (badOwner.task_id === undefined) delete partial.task_id;
    if (badOwner.session_id === undefined) delete partial.session_id;
    assert.throws(() => schedulePreview({ ...old, automatic_reconciliation: partial }, old.cron, owner));
    assert.throws(() => schedulePreview({ cron: old.cron, next_runs: old.next_runs, automatic_reconciliation: partial }, old.cron, owner));
  }

  for (const patch of [{ scenario: "skip_slot" }, { due_utc: null }, { due_utc: "not a date" }, { authorization: "approved" }, { claim_evidence: "claimed" }, { advisory: false }]) {
    assert.equal(schedulePreview({ ...old, automatic_reconciliation: { ...proof, ...patch } }, old.cron, owner).reconciliation, undefined);
  }
});

test("ScheduleView exposes observe-only slot, ungranted dispatch, uncertain reconciliation, and session warnings", async () => {
  const { readFileSync } = await import("node:fs");
  const view = readFileSync(new URL("../src/features/settings/ScheduleView.vue", import.meta.url), "utf8");
  const form = readFileSync(new URL("../src/features/settings/ScheduleForm.vue", import.meta.url), "utf8");
  assert.match(view, /data-schedule-dispatch="manual-only"/);
  assert.match(view, /data-schedule-dispatch="unverified"/);
  assert.match(view, /data-schedule-reconciliation="observe-only"/);
  assert.match(view, /data-schedule-reconciliation="unverified"/);
  assert.match(view, /自动执行授权：未授予 · 领取凭证：不可用/);
  assert.match(view, /<time :datetime="preview\.data\.reconciliation\.dueUtc">\{\{\s*preview\.data\.reconciliation\.dueUtc\s*\}\}<\/time>/);
  assert.match(view, /schedulePreview\(wire,expectedCron,\{taskId:expectedTaskId,sessionId:expectedSessionId\}\)/);
  assert.match(view, /reconciliation\.taskId===task\.id&&preview\.data\.reconciliation\.sessionId===task\.session_id/);
  assert.match(form, /canSubmitSession = computed\(\(\) => \(props\.editing \? form\.session_id === props\.editing\.session_id : sessionAvailable\.value\)\)/);
  assert.match(form, /!data \|\| !canSubmitSession \|\| checking \|\| saving/);
});

test("V87 Unicode 十进制 Cron 表达式原样透传校验、保存与预览且不授予自动执行权", async () => {
  const unicodeCron = "０-１０/５ ９ * * mon";
  const parsed = cronToForm(unicodeCron);
  assert.deepEqual(parsed, { freq: "custom", customCron: unicodeCron });
  assert.equal(describeCron(unicodeCron), unicodeCron);
  const draftForm = {
    name: "全角排程",
    session_id: 9,
    freq: parsed.freq,
    intervalMinutes: 15,
    minute: 0,
    hour: 9,
    weekdays: [1],
    monthDay: 1,
    customCron: parsed.customCron,
    prompt: "检查状态",
    missed_policy: "skip",
  };
  assert.equal(buildCron(draftForm), unicodeCron);
  const confirmed = taskInput(draftForm, unicodeCron, { valid: true, never_fires: false, next_run_at: "2026-12-20T09:00:00Z" });
  assert.deepEqual(confirmed, { name: "全角排程", prompt: "检查状态", missed_policy: "skip", cron: unicodeCron });
  assert.deepEqual(schedulePreview({ cron: ` ${unicodeCron} `, next_runs: ["2026-12-20T09:00:00Z"] }, unicodeCron), {
    runs: ["2026-12-20T09:00:00Z"],
  });
  const { readFileSync } = await import("node:fs");
  const form = readFileSync(new URL("../src/features/settings/ScheduleForm.vue", import.meta.url), "utf8");
  assert.match(form, /不自动运行/);
  assert.match(form, /仅按表达式估算/);
});
