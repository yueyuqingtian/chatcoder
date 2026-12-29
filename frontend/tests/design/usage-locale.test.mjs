import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");

async function load(path) {
  const source = readFileSync(new URL("../../src/" + path + ".ts", import.meta.url), "utf8");
  const js = transformSync(source, { loader: "ts", format: "esm", target: "es2022" }).code;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}
const { usageCopy } = await load("plugins/usageCopy");
const { trend } = await load("core/usage");
const zh = usageCopy(false), en = usageCopy(true);

test("语言只更换用量操作标签，不更换持久的筛选和分组值", () => {
  for (const copy of [zh, en]) {
    assert.deepEqual(copy.presets.map(row => row.value), ["today", "7", "30", "month", "custom"]);
    assert.deepEqual(copy.tabs.map(row => row[0]), ["stats", "records"]);
    assert.deepEqual(copy.levels.map(row => row[0]), ["daily", "weekly", "cum"]);
    assert.equal(copy.headers.length, 6);
    assert.equal(copy.recordHeaders.length, 8);
  }
  assert.equal(en.calls(1), "1 call");
  assert.equal(en.days(2), "2 days");
  assert.equal(en.calls(1200), "1,200 calls");
  assert.equal(zh.calls(1200), "1,200 次");
  assert.equal(en.compact.format(10000), "10K");
  assert.equal(zh.compact.format(10000), "1万");
});

test("其他、全部模型是合法的真实名称，切换语言只翻译合并组", () => {
  const now = new Date(2026, 11, 16, 10, 0);
  const by_model = ["其他", "全部模型", "测试一", "测试二", "测试三", "测试四", "测试五"]
    .map((display_name, i) => ({ key: String(i), display_name }));
  const date = "2026-12-16";
  const stats = {
    by_model, daily: [{ date, tokens: 21, calls: 7 }],
    daily_by_model: by_model.map(({ key }) => ({ date, key, tokens: 3 })),
  };
  const original = trend(stats, now), named = trend(stats, now, en.group);
  assert.deepEqual(trend(stats, now, zh.group), original);
  assert.deepEqual(named.groups.map(g => g.label), ["其他", "全部模型", "测试一", "测试二", "测试三", "Other"]);
  assert.deepEqual(named.groups.map(g => g.values), original.groups.map(g => g.values));
  assert.deepEqual(named.groups.at(-1).values, [6]);
  const fallback = trend({ ...stats, by_model: [], daily_by_model: [] }, now, en.group);
  assert.deepEqual(fallback.groups, [{ label: "All models", values: [21] }]);
});
