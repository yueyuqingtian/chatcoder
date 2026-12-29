import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { buildSync } = createRequire(new URL("../../client/package.json", import.meta.url))("esbuild");
const { outputFiles } = buildSync({
  bundle: true, platform: "node", format: "esm", write: false,
  entryPoints: [fileURLToPath(new URL("../src/core/policy.ts", import.meta.url))],
});
const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

test("统一前后端规则校验：Unicode 字符计数、禁换行与控制符、禁命令 (tool) 保留前缀", () => {
  const emoji200 = "😀".repeat(200);
  assert.equal(mod.unicodeLength(emoji200), 200);
  assert.equal(mod.validateRuleDraft({ type: "command", pattern: emoji200, tool: "", decision: "ask", why: "" }).ok, true);
  assert.equal(mod.validateRuleDraft({ type: "command", pattern: emoji200 + "a", tool: "", decision: "ask", why: "" }).ok, false);
  assert.equal(mod.validateRuleDraft({ type: "command", pattern: "git status\nrm -rf", tool: "", decision: "deny", why: "" }).ok, false);
  assert.equal(mod.validateRuleDraft({ type: "command", pattern: "git\0status", tool: "", decision: "deny", why: "" }).ok, false);
  assert.equal(mod.validateRuleDraft({ type: "command", pattern: "   (tool)bash", tool: "", decision: "allow", why: "" }).ok, false);
  assert.equal(mod.validateRuleDraft({ type: "command", pattern: "   ", tool: "", decision: "ask", why: "" }).ok, false);

  const okTool = mod.validateRuleDraft({ type: "tool", pattern: "", tool: "fs_read", decision: "allow", why: "只读" });
  assert.deepEqual(okTool, {
    ok: true,
    value: { command_pattern: "(tool)fs_read", tool_name: "fs_read", decision: "allow", justification: "只读" },
  });
  assert.equal(mod.validateRuleDraft({ type: "tool", pattern: "", tool: " fs_read ", decision: "allow", why: "" }).ok, false);
  assert.equal(mod.validateRuleDraft({ type: "tool", pattern: "", tool: "a".repeat(61), decision: "allow", why: "" }).ok, false);
  assert.equal(mod.validateRuleDraft({ type: "command", pattern: "git *", tool: "", decision: "ask", why: "x".repeat(301) }).ok, false);
});

test("错误信封解析：区分 400/422 可修正校验错误、404/409/405 过期冲突与未知网络故障", () => {
  const e422 = mod.policyErrorInfo({ status: 422, message: "HTTP 422: bad", detail: { detail: [{ msg: "field required" }] } });
  assert.equal(e422.fixable, true);
  assert.equal(e422.stale, false);
  assert.match(e422.text, /field required/);

  const e400 = mod.policyErrorInfo({ status: 400, message: "保留前缀非法" });
  assert.equal(e400.fixable, true);
  assert.match(e400.text, /保留前缀非法/);

  const e409 = mod.policyErrorInfo({ status: 409, message: "snapshot mismatch" });
  assert.equal(e409.stale, true);
  assert.equal(e409.fixable, false);

  const e405 = mod.policyErrorInfo({ status: 405, message: "method not allowed" });
  assert.match(e405.text, /不会删除后重建/);

  const netErr = mod.policyErrorInfo(new Error("Failed to fetch"));
  assert.equal(netErr.unknown, true);
  assert.equal(netErr.stale, true);
});

test("非原子顺序删除：首个 404 或未知网络异常即停止，精确区分已删/失败/未知/未发", async () => {
  const called = [];
  const res404 = await mod.limitedDeleteBatch([{ id: 1 }, { id: 2 }, { id: 3 }], async id => {
    called.push(id);
    if (id === 2) throw Object.assign(new Error("not found"), { status: 404 });
    return { ok: true };
  });
  assert.deepEqual(called, [1, 2]);
  assert.deepEqual(res404.deleted, [1]);
  assert.equal(res404.failedId, 2);
  assert.equal(res404.unknownId, null);
  assert.deepEqual(res404.notSent, [3]);

  const called2 = [];
  const resNet = await mod.limitedDeleteBatch([{ id: 10 }, { id: 11 }, { id: 12 }], async id => {
    called2.push(id);
    if (id === 11) throw new Error("timeout");
    return { ok: true };
  });
  assert.deepEqual(called2, [10, 11]);
  assert.deepEqual(resNet.deleted, [10]);
  assert.equal(resNet.failedId, null);
  assert.equal(resNet.unknownId, 11);
  assert.deepEqual(resNet.notSent, [12]);
});

test("createRule 与 replaceRule 核对服务端回传六字段一致性，不符或不完整则抛出 PolicyReceiptError", async () => {
  const delta = { command_pattern: "git *", decision: "allow", justification: "ok", tool_name: null };
  const created = await mod.createRule(async () => ({ id: 9, session_id: null, ...delta }), delta);
  assert.equal(created.id, 9);
  await assert.rejects(
    mod.createRule(async () => ({ id: 9 }), delta),
    err => err instanceof mod.PolicyReceiptError && mod.policyErrorInfo(err).unknown === true,
  );
  await assert.rejects(mod.createRule(async () => ({ id: 9, session_id: null, ...delta, decision: "deny" }), delta));

  const orig = { id: 9, session_id: 5, command_pattern: "git *", decision: "ask", justification: null, tool_name: null };
  await assert.rejects(mod.replaceRule(async () => ({ ...orig, session_id: null, decision: "allow" }), orig, delta));

  // 删除仅接受严格布尔 ok === true，拒绝 truthy 值如 1 或 "yes"
  const badDel = await mod.limitedDeleteBatch([{ id: 1 }, { id: 2 }], async () => ({ ok: 1 }));
  assert.deepEqual(badDel.deleted, []);
  assert.equal(badDel.failedId, 1);
  assert.deepEqual(badDel.notSent, [2]);
});

test("FE-S14-SCOPE-READBACK-001：回读核对严格校验完整六字段及 session_id 作用域一致", () => {
  const globalSaved = {
    id: 10, session_id: null, command_pattern: "git status", decision: "ask",
    justification: "检查状态", tool_name: null,
  };
  const sessionSaved = {
    id: 11, session_id: 7, command_pattern: "npm test", decision: "allow",
    justification: "允许测试", tool_name: null,
  };
  assert.equal(mod.ruleMatchesReceipt({ ...globalSaved }, globalSaved), true);
  assert.equal(mod.ruleMatchesReceipt({ ...sessionSaved }, sessionSaved), true);
  assert.equal(mod.ruleMatchesReceipt({ ...globalSaved, session_id: 1 }, globalSaved), false);
  assert.equal(mod.ruleMatchesReceipt({ ...sessionSaved, session_id: null }, sessionSaved), false);
  assert.equal(mod.ruleMatchesReceipt({ ...sessionSaved, session_id: 8 }, sessionSaved), false);
  const missing = { ...globalSaved };
  delete missing.session_id;
  assert.equal(mod.ruleMatchesReceipt(missing, globalSaved), false);
});
