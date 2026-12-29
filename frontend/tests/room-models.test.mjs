import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/roomModelChoices.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { indexRoomModels } =
  await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

test("供应商仅同名不能合组；同名模型按 ID 区分，重复 ID 首项保留", () => {
  const group = { key: "1", label: "青屿" };
  const rows = [
    { value: "one", label: "阅读", selectedLabel:"青屿 / 阅读 A", group },
    { value: "two", label: "阅读", selectedLabel:"青屿 / 阅读 B", group:{ ...group, key:"2" } },
    { value: "three", label: "核对", group },
    { value: "one", label: "覆盖尝试" },
    { value: "", label: "空号" },
  ];
  const { choices, byId } = indexRoomModels(rows);
  assert.equal(choices.length, 2);
  assert.equal(byId.size, 3);
  assert.equal(byId.get("one").selectedLabel, "青屿 / 阅读 A");
  assert.deepEqual(choices.map(g => g.children.map(i => i.value)), [["one", "three"], ["two"]]);
  assert.ok(byId.get("two").search.includes("阅读 b"));
  assert.ok(byId.get("three").search.includes(group.label));
});
test("一万项无组选择保留顺序和末项，搜索兼容英文 ID 与全称", () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({ value:"READER-" + i, label:"阅读 " + i }));
  const { choices, byId } = indexRoomModels(rows);
  assert.equal(choices.length, 10000);
  assert.equal(choices.at(-1), byId.get("READER-9999"));
  assert.ok(choices.at(-1).search.includes("reader-9999"));
});
