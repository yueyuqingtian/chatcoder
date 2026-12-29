import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/roomDirectory.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { directoryKey, directoryWindow, resultLimit, windowBuckets } =
  await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

test("1 万个会话按当前项定位，依次翻页覆盖全量，末页缩减后夹紧", () => {
  const items = Array.from({ length: 10000 }, (_, index) => ({ id: 10000 - index }));
  const current = directoryWindow(items, resultLimit, 1);
  assert.equal(current.page, 417);
  assert.equal(current.items.at(-1), items.at(-1));
  const seen = [];
  for (let i = 1; i <= current.pages; i++) {
    const page = directoryWindow(items, resultLimit, 1, i);
    assert.ok(page.items.length <= resultLimit && page.items.length > 0);
    assert.equal(page.start, seen.length);
    for (const item of page.items) seen.push(item);
  }
  assert.deepEqual(seen, items);
  const reduced = directoryWindow(items.slice(0, 25), resultLimit, null, 417);
  assert.equal(reduced.page, 2);
  assert.deepEqual(reduced.items, [items[24]]);
  assert.equal(directoryWindow([], resultLimit, null, 417).page, 1);
  assert.equal(directoryWindow(items, resultLimit, 10001).page, 1);
});

test("键盘跨页、首尾循环及空列表；不抢字母或左右方向键", () => {
  const count = 161;
  const jump = (key, active) => directoryKey(key, active, count);
  assert.equal(jump("End", 0), 160);
  assert.equal(jump("Home", 160), 0);
  assert.equal(jump("ArrowDown", 160), 0);
  assert.equal(jump("ArrowUp", 0), 160);
  assert.equal(jump("PageDown", 23), 47);
  assert.equal(jump("PageDown", 155), 160);
  assert.equal(jump("PageUp", 3), 0);
  assert.equal(jump("PageUp", 24), 0);
  assert.equal(jump("ArrowRight", 24), null);
  assert.equal(jump("a", 24), null);
  assert.equal(directoryKey("ArrowDown", 0, 0), null);
});

test("时间分组跨页保留标题、原始顺序，无遗漏或空标题", () => {
  const buckets = [0, 2, 12, 1, 0, 8].map((n, i) => ({
    key: String(i), label: "第 " + i + " 组",
    items: Array.from({ length: n }, (_, j) => [i, j]),
  }));
  const rows = buckets.flatMap(bucket => bucket.items);
  for (const size of [1, 3, 7, 13, 36]) {
    for (let start = 0; start <= rows.length; start++) {
      const page = windowBuckets(buckets, start, size);
      for (const bucket of page) {
        assert.ok(bucket.items.length);
        assert.equal(bucket.label, buckets[bucket.items[0][0]].label);
      }
      assert.deepEqual(page.flatMap(bucket => bucket.items), rows.slice(start, start + size));
    }
  }
});
