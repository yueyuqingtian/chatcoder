import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {outputFiles}=require("esbuild").buildSync({
  entryPoints:[fileURLToPath(new URL("../../client/src/plugins/articlePlans.ts",import.meta.url))],
  bundle:true,platform:"node",format:"esm",target:"es2022",write:false,
});
const {makeProjector,prefixPlans}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

test("逐块追加超过 20 段和 32 条共享缓存容量后，前缀不重建，旧快照不被改写",()=>{
  const render=makeProjector();
  let text="## 项目\n\n";
  const initial=render(text);
  assert.equal(initial.sealed.length,1);
  for(let i=0;i<90;i++){
    const before=render(text+="**进度 "+i+"**");
    assert.equal(before.sealed.length,i+1);
    const now=render(text+="\n\n");
    assert.equal(now.sealed.length,i+2);
    assert.strictEqual(now.sealed[0],initial.sealed[0]);
    assert.strictEqual(now.sealed.at(-1),before.tail);
    assert.equal(before.sealed.length,i+1);
  }
  const first=render(text);
  const more=render(text+"新尾段");
  assert.strictEqual(more.sealed,first.sealed);
  assert.equal(initial.sealed.length,1);
  assert.equal(prefixPlans(Array(21).fill("段落")),null,"旧兼容入口不改变");
});

test("非追加改写、跨会话、复杂格式回退后不残留正文",()=>{
  const a=makeProjector(),b=makeProjector();
  const first=a("## 原文\n\n**内容**");
  const second=b("## 另一个\n\n**内容**");
  assert.notDeepEqual(first.sealed,second.sealed);
  assert.equal(a("## 原文\n\n**内容**\n\n[链接](https://example.invalid)\n\n"),null);
  assert.equal(a("## 原文\n\n**内容**\n\n[链接](https://example.invalid)\n\n后续"),null);
  assert.equal(a(""),null);
  assert.deepEqual(a("## 修订\n\n新版本"),makeProjector()("## 修订\n\n新版本"));
  assert.strictEqual(b("## 另一个\n\n**内容**追加").sealed,second.sealed);
});

test("限制活动段和累计节点数，封闭块超限后由专用管线接管",()=>{
  const render=makeProjector();
  assert.equal(render("段落\n\n".repeat(256)).sealed.length,256);
  assert.equal(render("段落\n\n".repeat(257)),null);
  const rich="*词* ".repeat(20)+"\n\n";
  assert.ok(render(rich.repeat(30)));
  assert.equal(render(rich.repeat(40)),null);
  assert.equal(render("## 普通标题\n\n").sealed.length,1);
});

test("完整回答可长于单次解析上限，但任一长段都必须回退且重写可恢复",()=>{
  const render=makeProjector();
  const value=("**段落**"+"文".repeat(200)+"\n\n").repeat(90);
  const article=render(value);
  assert.equal(article.sealed.length,90);
  assert.equal(render(value+"文".repeat(12001)),null);
  assert.equal(render("文".repeat(12001)+"\n\n尾"),null);
  assert.equal(render(value+"尾").sealed.length,90);
});
