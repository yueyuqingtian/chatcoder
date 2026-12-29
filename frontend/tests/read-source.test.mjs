import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { transformSync } = createRequire(new URL("../../client/package.json",import.meta.url))("esbuild");
const source=readFileSync(new URL("../src/core/readSource.ts",import.meta.url),"utf8");
const js=transformSync(source,{loader:"ts",target:"es2022",format:"esm"}).code;
const {readSource,rowSummary,highlightBudget}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));

test("文件头、范围和 CRLF 页脚均不混入代码正文",()=>{
  const text="文件: D:\\示例\\Demo.ts (共 430 行) | 显示第 23-25 行\r\n  23: const ok = true;\r\n  24:\r\n  25: // 结束\r\n（显示第 23-25 行，共 430 行；继续读取请用 offset=26）\r\n";
  const rows=readSource(text);
  assert.deepEqual(rows,{lines:["const ok = true;","","// 结束"],start:23,end:25,total:430,partial:true});
  assert.equal(rowSummary(rows),"第 23–25 行 / 共 430 行");
  assert.equal(rowSummary(rows,true),"23–25 / 430");
  assert.equal(readSource("文件: name (共 91 行) | 显示第 21-22 行\nApple\nBanana").start,21);
});
test("非整段编号不剥前缀，末尾的空行不重复计入",()=>{
  for(const text of ["1: 普通内容\npath","24→进度\n另一行","33| 示例\n34:真实时间"]) {
    assert.deepEqual(readSource(text+"\n").lines,text.split("\n"));
  }
  assert.deepEqual(readSource("<tag>\n\n").lines,["<tag>",""]);
  assert.deepEqual(readSource("  51→abc\n  52\tdef\n  53| ").lines,["abc","def",""]);
  assert.equal(rowSummary(readSource("x\n"),true),"1 line");
  assert.deepEqual(readSource("").lines,[]);
});
test("超长高亮回退只影响色彩，不截断内容",()=>{
  const long="x".repeat(12001);
  assert.equal(highlightBudget([long]),false);
  assert.equal(highlightBudget(Array(100).fill("x".repeat(700))),false);
  assert.equal(highlightBudget(Array(128).fill("x".repeat(32))),true);
  const rows=readSource(Array(8192).fill("天").join("\n")+"\n"+long);
  assert.equal(rows.lines.length,8193);
  assert.equal(rows.lines[8192],long);
});
