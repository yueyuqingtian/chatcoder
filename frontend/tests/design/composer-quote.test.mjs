import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
const require = createRequire(new URL("../../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../../src/core/composerQuote.ts", import.meta.url), "utf8");
const js = transformSync(source, { loader: "ts", format: "esm", target: "es2022" }).code;
const { appendComposerQuote: append } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

test("侧聊与工作流引用不改原稿、空白、换行或已有内容中的相同短语", () => {
  const text = "关于工作流「阅读检查 · 段落」：";
  for (const [draft, expected] of [["", text], ["  ", "  \n"+text], ["旧稿", "旧稿\n"+text],
    ["旧稿\n", "旧稿\n"+text], ["旧稿\n\n", "旧稿\n\n"+text], ["旧稿"+text, "旧稿"+text+"\n"+text]]) {
    assert.equal(append(draft, text), expected);
    assert.equal(append(draft, ""), draft);
  }
  assert.equal(append("好用", "好"), "好用\n好");
});

test("连续点击同一行或多行引用不会再追加一次", () => {
  for (const text of ["答复", "答复\n第二行", "待定\n\n检查", "🙂"]) {
    for (const draft of ["", "我还有草稿。", "有换行\n"]) {
      const first = append(draft, text);
      assert.equal(append(first, text), first);
    }
  }
});
