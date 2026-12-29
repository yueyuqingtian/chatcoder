import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/roleWrites.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { roleWriter, roleDraft, matchingRoleValues, ReviewRoleError, ROLE_COLORS } =
  await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

const row = Object.freeze({
  id: 9, key: "copy", is_builtin: false, name: "校对", color: "purple", can_plan: false,
  description: "查验书名", responsibilities: "章节编号", system_prompt: "只返回建议",
});
const builtin = Object.freeze({ ...row, id: 3, key: "planner", name: "规划", is_builtin: true });

function setup(options = {}) {
  const rows = Object.hasOwn(options, "rows") ? options.rows : [row, builtin];
  const writes = [], changes = [];
  const host = {
    create: async values => ({ id: 25, key: "new", is_builtin: false, ...values }),
    update: async (key, values) => ({ ...rows.find(r => r.key === key), ...values }),
    remove: async () => true,
    ...options,
    rows: () => rows,
  };
  return {
    writes, changes,
    gate: roleWriter({
      rows: host.rows,
      create: v => { writes.push(["create", v]); return host.create(v); },
      update: (key, v) => { writes.push(["update", key, v]); return host.update(key, v); },
      remove: key => { writes.push(["remove", key]); return host.remove(key); },
      changed: value => { changes.push(value); },
    }),
  };
}

test("目录和房间编辑共享有界字段；60 个补充平面字符、六种颜色与内置编辑可往返", async () => {
  const { gate, changes, writes } = setup();
  const draft = roleDraft(row);
  assert.deepEqual(Object.keys(draft).sort(), ["can_plan", "color", "description", "name", "responsibilities", "system_prompt"]);
  assert.ok(matchingRoleValues(row, draft));
  for (const { value } of ROLE_COLORS) {
    const body = { ...draft, name: "  " + "🌙".repeat(60) + " ", color: value, system_prompt: "  第一行\n第二行\n" };
    const saved = await gate.save(null, body);
    assert.equal(saved.color, value);
    assert.equal(saved.name, "🌙".repeat(60));
    assert.equal(saved.system_prompt, "第一行\n第二行");
    assert.equal(changes.at(-1).saved, saved);
  }
  const updated = await gate.save(builtin, { ...draft, name: "统筹" });
  assert.equal(updated.is_builtin, true);
  assert.equal(updated.id, builtin.id);
  assert.deepEqual(writes.at(-1).slice(0, 2), ["update", builtin.key]);
  await gate.remove({ ...row });
  assert.deepEqual(changes.at(-1), { removed: row });
  assert.equal(writes.length, ROLE_COLORS.length + 2);
});

test("无效草稿、原角色过期、标识碰撞、内置删除都在写前阻止", async () => {
  const { gate, writes } = setup();
  for (const invalid of [
    { name: " " }, { name: "🌙".repeat(61) }, { description: "a".repeat(241) },
    { responsibilities: "b".repeat(1201) }, { system_prompt: "c".repeat(4001) },
    { color: "blue" }, { can_plan: 0 },
  ]) await assert.rejects(gate.save(null, { ...roleDraft(row), ...invalid }));
  await assert.rejects(gate.remove(builtin), /不可删除/);
  assert.equal(writes.length, 0);
  for (const rows of [
    [], [row, row], [row, { ...row, id: 8 }], [row, { ...row, key: "new" }],
    ...[{ id: 99 }, { key: "gone" }, { name: "已改名" }, { system_prompt: "更新提示" },
       { can_plan: true }, { color: "info" }, { is_builtin: true }].map(p => [{ ...row, ...p }]),
  ]) {
    const sample = setup({ rows });
    await assert.rejects(sample.gate.remove(row), ReviewRoleError);
    await assert.rejects(sample.gate.save(row, roleDraft(row)), ReviewRoleError);
    assert.deepEqual(sample.writes, []);
    assert.deepEqual(sample.changes, []);
  }
});

test("错角色、缺权限、提示词未更新、删除回执非 true 时只触发一次复核，不广播假成功", async () => {
  const draft = { ...roleDraft(row), system_prompt: "改过的执行指引" };
  for (const reply of [
    null, false, {}, row, ...[{ id: 10 }, { key: "other" }, { id: 0 }, { is_builtin: true },
      { color: "info" }, { can_plan: undefined }, { description: "旧简介" }, { name: "旧名" },
      { responsibilities: "旧职责" }].map(p => ({ ...row, ...draft, ...p })),
  ]) {
    const { gate, writes, changes } = setup({ update: async () => reply });
    await assert.rejects(gate.save(row, draft), ReviewRoleError);
    assert.equal(writes.length, 1);
    assert.deepEqual(changes, [undefined]);
    assert.equal(gate.busy(), false);
  }
  for (const reply of [row, { ...row, id: 26 }, { ...row, key: "new" }, { ...row, key: "new", id: 26, is_builtin: true }]) {
    const { gate, changes } = setup({ create: async () => reply });
    await assert.rejects(gate.save(null, roleDraft(row)), ReviewRoleError);
    assert.deepEqual(changes, [undefined]);
  }
  for (const reply of [null, 1, "true", false, { ok: true }]) {
    const { gate, changes } = setup({ remove: async () => reply });
    await assert.rejects(gate.remove(row), ReviewRoleError);
    assert.deepEqual(changes, [undefined]);
  }
});

test("持续写入期间换页与重复操作互斥，旧页清理后不收通知；明确失败保留重试", async () => {
  let settle, seen = [], later = [];
  const { gate, changes, writes } = setup({
    update: () => new Promise((ok, fail) => { settle = { ok, fail }; }),
  });
  const stop = gate.subscribe(() => seen.push(gate.busy()));
  const first = gate.save(row, roleDraft(row));
  assert.equal(gate.busy(), true);
  stop();
  const next = gate.subscribe(() => later.push(gate.busy()));
  await Promise.all(Array.from({ length: 200 }, (_, i) => assert.rejects(
    i % 2 ? gate.save(null, roleDraft(row)) : gate.remove(row), /正在提交/)));
  assert.deepEqual(changes, []);
  assert.equal(writes.length, 1);
  settle.fail(Object.assign(new Error("冲突"), { status: 409 }));
  await assert.rejects(first, /冲突/);
  assert.equal(gate.busy(), false);
  const second = gate.save(row, roleDraft(row));
  settle.ok(row);
  assert.equal(await second, row);
  next();
  assert.deepEqual(seen, [true]);
  assert.deepEqual(later, [false, true, false]);
  assert.deepEqual(changes, [{ saved: row }]);
  assert.equal(writes.length, 2);
});

const textSource = readFileSync(new URL("../src/core/roleText.ts", import.meta.url), "utf8");
const textCode = transformSync(textSource, { loader: "ts", format: "esm", target: "es2022" }).code;
const { createRoleFilter, rolePageSize } =
  await import("data:text/javascript;base64," + Buffer.from(textCode).toString("base64"));

test("1.5 万角色筛选不会读取私有指引；支持就地修订及重排，清空后归还原顺序", () => {
  const filter = createRoleFilter(item => item);
  const rows = Array.from({ length: 15000 }, (_, id) => ({
    id, name: "校对" + id, description: "文本", responsibilities: "QA-" + id,
    get system_prompt() { throw new Error("不允许搜索指引"); },
  }));
  assert.equal(rolePageSize, 24);
  assert.equal(filter(rows, "  "), rows);
  assert.deepEqual(filter(rows, " qa-14999 "), [rows.at(-1)]);
  assert.deepEqual(filter(rows, "校对14998"), [rows.at(-2)]);
  assert.equal(filter(rows, "不可索引").length, 0);
  rows.at(-1).responsibilities = "编校印次";
  assert.equal(filter(rows, "QA-14999").length, 0);
  assert.deepEqual(filter(rows.reverse(), "编校印次"), [rows[0]]);
  assert.equal(filter(rows, " 文本 ").length, rows.length);
  assert.equal(filter(rows, ""), rows);
});

test("回执在途时同名角色已重建，不得覆盖新行；提前读到完全一致的版本可确认", async () => {
  for (const mode of ["edit", "remove", "same"]) {
    let settle;
    const rows = [row];
    const result = { ...row, name: "复核" };
    const finish = () => new Promise(ok => { settle = ok; });
    const { gate, changes } = setup({ rows, update: finish, remove: finish });
    const pending = mode === "remove" ? gate.remove(row) : gate.save(row, roleDraft(result));
    rows[0] = mode === "same" ? result : { ...row, id: 29 };
    settle(mode === "remove" ? true : result);
    if (mode === "same") {
      assert.deepEqual(await pending, result);
      assert.deepEqual(changes, [{ saved: result }]);
    } else {
      await assert.rejects(pending, ReviewRoleError);
      assert.deepEqual(changes, [undefined]);
    }
  }
});

test("断线、超时、未知回执不引导重发，明确拒绝才允许用户修正", async () => {
  for (const status of [undefined, 404, 408, 500, 503, 409, 422, 429]) {
    const failure = Object.assign(new Error("合成响应"), { status });
    const { gate, writes, changes } = setup({ create: async () => { throw failure; } });
    const denied = [409, 422, 429].includes(status);
    await assert.rejects(gate.save(null, roleDraft(row)), error => denied ? error === failure : error instanceof ReviewRoleError);
    assert.deepEqual(changes, denied ? [] : [undefined]);
    assert.equal(writes.length, 1);
    assert.equal(gate.busy(), false);
  }
});
