import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
async function load(name) {
  const raw = readFileSync(new URL("../src/core/" + name + ".ts", import.meta.url), "utf8");
  const js = transformSync(raw, { loader: "ts", format: "esm", target: "es2022" }).code;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}
const {candidate,project,articleCache}=await load("article");
const p=(tag="p",children=[{type:"text",value:"示例"}],properties={})=>({type:"element",tagName:tag,children,properties});
const root=(...children)=>({type:"root",children});

test("仅保留声明的无属性静态标记；资源、表格、公式与原样文字回到原解析器",()=>{
  for(const s of ["网站 https://sample.invalid","图 [示例]","$x+1$","<span>原样</span>","    > 引用\n> 第二行","```ts","a | b","邮箱 a@b.invalid"]){
    assert.ok(!candidate(s),s);
  }
  for(const s of ["**重点**","~~已完成~~ 和 *强调*","- 中英文.\n  - **次要**","命令 `npm test`"]){
    assert.ok(candidate(s),s);
  }
  for(const tag of ["constructor","toString","img","a","svg","math","pre","table","script","style","br:tag"]){
    assert.equal(project(root(p(tag))),null,tag);
  }
  assert.equal(project(root(p("p",[p("code",[],{className:["示例"]})]))),null);
  assert.equal(project(root(p("p",[{type:"raw",value:"普通字符串"}]))),null);
  assert.deepEqual(project(root(p("p",[p("code")]))),{blocks:[{tag:"p",children:[{tag:"code",children:["示例"]}]}],nodes:3});
});
test("控制树的深度、节点数、历史字符和条目；动态尾段不入缓存",()=>{
  let node=p("p");
  for(let i=0;i<26;i++)node=p("li",[node]);
  assert.equal(project(root(node)),null);
  assert.equal(project(root(...new Array(1001).fill(p()))),null);
  const parse=articleCache(()=>project(root(p())),2,12,6);
  assert.equal(parse("alpha").hit,false);
  assert.equal(parse("beta").hit,false);
  assert.equal(parse("alpha").hit,true);
  assert.equal(parse("gamma").count,2);
  assert.equal(parse("beta").hit,false);
  const tail=parse("tail",false);
  assert.equal(tail.hit,false);
  assert.equal(parse("tail",false).hit,false);
  assert.equal(parse("十二字测试".repeat(5000)),null);
});
