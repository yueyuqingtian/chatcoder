import assert from "node:assert/strict";
import {
  buildPromptWithRefs,
  buildRoomMarkdownExport,
  choiceFor,
  contextPercent,
  contextTone,
  formatTokens,
  liveStageText,
  matchSlashCommands,
  mergeRounds,
  recipients,
  type Member,
  type Room,
  type Round,
} from "../src/components/collaboration/model";

const model = { id: "a", name: "A", efforts: ["low", "medium"], default: "medium" };
const team: Member[] = [
  { ...choiceFor("codex", model, "high"), name: "A" },
  { ...choiceFor("antigravity", model, "low"), name: "B" },
];
assert.equal(team[0].effort, "medium");
assert.equal(team[1].effort, "low");
assert.deepEqual(recipients("@Codex，@Antigravity @codex 请检查", team), {
  targets: ["codex", "antigravity"],
  prompt: "请检查",
  unknown: [],
});
assert.deepEqual(recipients("@Codex请核对", team).targets, ["codex"]);
assert.deepEqual(recipients("给 foo@domain.com 看 @types/node", team).targets, []);
assert.deepEqual(recipients("@ChatCoder 你好", team).unknown, ["ChatCoder"]);
assert.ok(recipients("@", team).unknown.length);
assert.equal(recipients("@codex ", team).prompt, "");
const first = { id: 1, prompt: "旧", started: 1, jobs: [], running: false } as Round;
const live = { ...first, id: 2, running: true };
const done = { ...live, running: false };
assert.deepEqual(mergeRounds([live], [first, done]), [first, done]);
assert.deepEqual(mergeRounds([done], [live]), [done]);

// plan-20261213-collab-overhaul：新增工具函数校验（上下文占比、文件引用、斜杠命令与导出）
assert.equal(formatTokens(950), "950");
assert.equal(formatTokens(1250), "1.3k");
assert.equal(formatTokens(128000), "128k");
assert.equal(formatTokens(1500000), "1.5M");
assert.equal(contextPercent(50000, 200000), 25);
assert.equal(contextPercent(200000, 200000), 100);
assert.equal(contextPercent(1000, undefined), null);
assert.equal(contextTone(50), "ok");
assert.equal(contextTone(75), "warn");
assert.equal(contextTone(92), "danger");
assert.equal(
  buildPromptWithRefs("请审查", [{ path: "src/a.ts", name: "a.ts" }]),
  "请审查\n\n引用文件：@src/a.ts",
);
assert.equal(matchSlashCommands("/pa")?.[0]?.cmd, "parallel");
assert.equal(matchSlashCommands("普通消息"), null);
const sampleRoom: Room = {
  id: 1,
  title: "联调",
  project: 1,
  members: team,
  updated: 1,
  running: false,
  waiting: false,
  archived: false,
  default_mode: "parallel",
};
const exported = buildRoomMarkdownExport(sampleRoom, "Demo", [
  {
    id: 10,
    prompt: "对比方案",
    started: Date.now(),
    running: false,
    mode: "parallel",
    jobs: [
      { agent: "codex", state: "done", text: "方案 A", stage: "", tools: [], continued: false, model_name: "GPT-5" },
    ],
  },
]);
assert.ok(exported.includes("# 联调") && exported.includes("并行对照") && exported.includes("方案 A"));
assert.equal(liveStageText("思考中"), "思考中");
assert.equal(liveStageText("回复中"), "回复中");
assert.equal(liveStageText("整理结果"), "处理中");
assert.equal(liveStageText("正在连接"), "正在连接");
assert.equal(liveStageText("压缩上下文"), "压缩中");
assert.equal(liveStageText("run_command"), "工作中");
assert.equal(liveStageText('git diff --summary; echo "secret"'), "工作中");
assert.equal(liveStageText("", true), "等待确认");
assert.equal(liveStageText("", false), "处理中");
console.log("协作收件人、模型档位、历史合并、上下文与导出测试通过");
