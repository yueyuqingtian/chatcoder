/** V101 协作历史已完成卡 timeline 校验与只读消费静态断言。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadPureTS } from "./load-pure-ts.mjs";

const { isFinishedRoomCard, verifiedJobTimeline, visibleLegacyThinking } = await loadPureTS("core/roomTimeline.ts");

const owner = { room: 11, project: 3, workspaceProjectId: 3 };
const tools = [
  { key: "tc_000000000001", name: "view_file", state: "done", args: "{\"path\":\"secret\"}", output: "secret" },
  { key: "tc_000000000002", name: "list_dir", state: "done", args: "{}", output: "secret" },
];
const finishedRound = {
  id: 90,
  running: false,
  prompt: "检查项目",
  started: 1,
  jobs: [],
};
const validJob = {
  agent: "chatcoder",
  state: "done",
  text: "第一段\n\n第二段",
  thinking: "思考一\n\n思考二",
  tools,
  timeline: [
    { kind: "thinking", text: "思考一" },
    { kind: "tool", index: 0, key: "tc_000000000001" },
    { kind: "text", text: "第一段" },
    { kind: "thinking", text: "思考二" },
    { kind: "tool", index: 1, key: "tc_000000000002" },
    { kind: "text", text: "第二段" },
  ],
};

test("V101 accepts exact finished current-project/room timeline without exposing args or output", () => {
  const steps = verifiedJobTimeline(finishedRound, validJob, owner);
  assert.deepEqual(steps, [
    { kind: "thinking", text: "思考一" },
    { kind: "tool", index: 0, key: "tc_000000000001", name: "view_file", state: "done" },
    { kind: "text", text: "第一段" },
    { kind: "thinking", text: "思考二" },
    { kind: "tool", index: 1, key: "tc_000000000002", name: "list_dir", state: "done" },
    { kind: "text", text: "第二段" },
  ]);
  for (const step of steps) {
    assert.equal("args" in step, false);
    assert.equal("output" in step, false);
  }
});

test("V101 refuses cross-project, cross-room, running cards, or mismatched tools/text/thinking", () => {
  assert.equal(verifiedJobTimeline(finishedRound, validJob, { ...owner, workspaceProjectId: 4 }), null);
  assert.equal(verifiedJobTimeline({ ...finishedRound, room_id: 12 }, validJob, owner), null);
  assert.equal(verifiedJobTimeline({ ...finishedRound, running: true }, validJob, owner), null);
  assert.equal(isFinishedRoomCard({ ...finishedRound, running: true }, validJob), false);
  assert.equal(visibleLegacyThinking({ ...finishedRound, running: true }, validJob), "");
  assert.equal(visibleLegacyThinking(finishedRound, validJob), validJob.thinking);
  assert.equal(verifiedJobTimeline(finishedRound, { ...validJob, state: "running" }, owner), null);
  assert.equal(
    verifiedJobTimeline(finishedRound, {
      ...validJob,
      timeline: validJob.timeline.map((s) => (s.kind === "tool" && s.index === 0 ? { kind: "tool", index: 0, key: "tc_000000000002" } : s)),
    }, owner),
    null,
  );
  assert.equal(
    verifiedJobTimeline(finishedRound, { ...validJob, text: "篡改后正文" }, owner),
    null,
  );
  assert.equal(
    verifiedJobTimeline(finishedRound, { ...validJob, thinking: "篡改后思考" }, owner),
    null,
  );
});

test("旧房间继续通过活跃的 CollabWorkspace 使用已核实时间线和兼容回退", () => {
  const roomsTs = readFileSync(new URL("../src/native-desk/rooms.ts", import.meta.url), "utf8");
  const roomsVue = readFileSync(new URL("../src/features/collaboration/CollabWorkspace.vue", import.meta.url), "utf8");
  assert.match(roomsTs, /verifiedJobTimeline/);
  assert.match(roomsTs, /room\.project!==s\.projectId/);
  assert.match(roomsVue, /:steps="timelineOf\(round,\s*job\)\s*\?\?\s*\[\]"/);
  assert.match(roomsVue, /legacyThinkingOf\(round,\s*job\)/);
  assert.match(roomsVue, /<LegacyRoomProcess v-if="hasLegacyTools\(round,job\)"/);
  assert.doesNotMatch(roomsTs, /as NativeRooms\b/);
});
