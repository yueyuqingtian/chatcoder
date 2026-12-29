/** 普通输入首查、连续改写与精准搜索。只使用内存中的合成公开字段，不保存指引。 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const source = readFileSync(new URL("../src/core/roleText.ts", import.meta.url), "utf8");
const { code } = require("esbuild").transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { createRoleFilter } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

const make = size => Array.from({ length:size }, (_, id) => ({
  role: {
    name: "档案编校 " + id, description: "文档校订 · " + id + " · " + "汇总目录和示例。".repeat(5),
    responsibilities: "核验引用格式与 " + id + " · " + "整理附录和索引。".repeat(9) + " · Status " + id,
    get system_prompt() { throw new Error("指引不参与检索"); },
  },
}));
const before = (rows, query) => {
  const term = query.trim().toLocaleLowerCase();
  return !term ? rows : rows.filter(({ role }) => [role.name, role.description, role.responsibilities]
    .some(value => value?.toLocaleLowerCase().includes(term)));
};
const terms = ["校", "校 1", "校 14", "校 149", "校 1499", "校 14999", "核验", "档案", "Status", "status 1", "STATUS 14", "status 149", "status 1499", "status 14999", " 无此角色 "];
const now = () => performance.now();
const rows = make(15000);
const filter = createRoleFilter(item => item.role);
const small = make(120);
for (const term of terms) {
  before(small, term);
  filter(small, term);
}
const expected = terms.map(q => before(rows, q));
function run(fn, term, out) {
  const t = now();
  const actual = fn(rows, term);
  const ms = now() - t;
  assert.equal(actual.length, out.length);
  for (let i = 0; i < actual.length; ++i) assert.equal(actual[i], out[i]);
  return +ms.toFixed(4);
}
const cold = { before: run(before, terms[0], expected[0]), after: run(filter, terms[0], expected[0]) };
const warm = [[], []];
const pair = [before, filter];
for (let round = 0; round < 10; ++round) {
  for (let i = 0; i < terms.length; ++i) {
    const first = (round + i) % 2;
    for (const j of [first, 1-first]) {
      const elapsed = run(pair[j], terms[i], expected[i]);
      if (round) warm[j].push(elapsed);
    }
  }
}
function describe(list) {
  const ordered = list.slice().sort((a, b) => a - b);
  return { count: list.length, p50Ms: ordered[Math.floor(ordered.length * .50)], p95Ms: ordered[Math.floor(ordered.length * .95)] };
}
console.log(JSON.stringify({
  script: createHash("sha256").update(source).digest("hex"),
  node: process.version, rows: rows.length, queries: terms.length, correctHits: expected.map(out => out.length),
  firstSampleMs: cold, before: describe(warm[0]), after: describe(warm[1]),
  note: "合成角色的纯过滤，不含 Vue 绘制、网络、用户数据或其他窗口。",
}));
