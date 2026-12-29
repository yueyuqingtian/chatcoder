import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPureTS } from "./load-pure-ts.mjs";

const {
  isCheckpointSummary,
  isTargetCheckpoint,
  extractCheckpointText,
  readCompactMeta,
  compactTriggerText,
  formatRestoredCompactLine,
} = await loadPureTS("core/compactCard.ts");

test("上下文压缩检查点识别与标签提取保持原文干净", () => {
  assert.equal(isCheckpointSummary({ msg_type: "summary", content: { checkpoint: true } }), true);
  assert.equal(isCheckpointSummary({ msg_type: "summary", content: {} }), false);
  assert.equal(isCheckpointSummary({ msg_type: "text", content: { checkpoint: true } }), false);

  assert.equal(
    extractCheckpointText("前缀\n<compacted-summary>\n## 摘要\n保留要点\n</compacted-summary>\n后缀"),
    "## 摘要\n保留要点",
  );
  assert.equal(extractCheckpointText("  普通摘要文本  "), "普通摘要文本");

  const meta = readCompactMeta({
    content: {
      checkpoint: true,
      compaction_id: "cmp-3",
      index: 3,
      shadowed_ids: [11, 12, 13],
      shadowed_tokens: 4200,
      saved_tokens: 3100,
      session_memory_count: 2,
      trigger: "context-overflow",
      restored: false,
      text: "<compacted-summary>核心上下文</compacted-summary>",
    },
  });
  assert.equal(meta.compactionId, "cmp-3");
  assert.equal(meta.index, 3);
  assert.equal(meta.shadowedCount, 3);
  assert.equal(meta.firstId, 11);
  assert.equal(meta.lastId, 13);
  assert.equal(meta.shadowedTokens, 4200);
  assert.equal(meta.savedTokens, 3100);
  assert.equal(meta.sessionMemoryCount, 2);
  assert.equal(meta.summaryText, "核心上下文");
  assert.equal(compactTriggerText(meta.trigger, meta.restored, false), "溢出恢复");
  assert.equal(compactTriggerText(meta.trigger, true, false), "已还原");
  assert.equal(compactTriggerText("pressure", false, true), "Context pressure");
});

test("主线程同一条压缩检查点才能作为还原回读候选", () => {
  const row={id:17,session_id:2,thread_id:null,msg_type:"summary",
    content:{checkpoint:true,compaction_id:"cmp-old",restored:true}};
  assert.equal(isTargetCheckpoint(row,2,17,"cmp-old"),true);
  assert.equal(isTargetCheckpoint(row,2,18,"cmp-old"),false);
  assert.equal(isTargetCheckpoint(row,3,17,"cmp-old"),false);
  assert.equal(isTargetCheckpoint(row,2,17,"cmp-other"),false);
  assert.equal(isTargetCheckpoint({...row,thread_id:4},2,17,"cmp-old"),false);
});

test("被压缩原文格式化区分用户、工具调用、工具结果、思考与助手文本", () => {
  const base = { id: 1, session_id: 2, thread_id: null, turn_id: 3, sender_id: null, created_at: null, token_usage: 0 };
  assert.deepEqual(
    formatRestoredCompactLine({ ...base, sender_type: "user", msg_type: "text", content: { text: "提问" } }, false),
    { role: "用户", text: "提问" },
  );
  assert.deepEqual(
    formatRestoredCompactLine({ ...base, sender_type: "agent", msg_type: "tool_call", content: { tool: "read_file", args: { path: "a.ts" } } }, false),
    { role: "工具调用", text: 'read_file({"path":"a.ts"})' },
  );
  assert.deepEqual(
    formatRestoredCompactLine({ ...base, sender_type: "agent", msg_type: "tool_result", content: { output: "ok" } }, false),
    { role: "工具结果", text: "ok" },
  );
  assert.deepEqual(
    formatRestoredCompactLine({ ...base, sender_type: "agent", msg_type: "thinking", content: { text: "推理" } }, true),
    { role: "Thinking", text: "推理" },
  );
});
