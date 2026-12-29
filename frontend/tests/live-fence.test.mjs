import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json",import.meta.url));
const raw = readFileSync(new URL("../src/core/liveFence.ts",import.meta.url),"utf8");
const {code}=require("esbuild").transformSync(raw,{loader:"ts",format:"esm",target:"es2022"});
const {liveFence,coloredRows}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
const plugin=name=>import(pathToFileURL(require.resolve(name)).href);
const {unified}=await plugin("unified");
const parser=unified().use((await plugin("remark-parse")).default)
  .use((await plugin("remark-gfm")).default).use((await plugin("remark-rehype")).default).freeze();

test("活动代码尾部必须与既有解析器的代码文字、换行一致",()=>{
  for(const fence of ["~~~","```"]) for(const language of ["ts","python","json","css","js","cpp","go","rust"]){
    for(const text of ["const x = '\"<&>';","  indent\n\tindent\n","\n","x\n\n","\n\n","\n内容\n"," ","1","🎍"]){
      const value=fence+language+"\n"+text;
      const plan=liveFence(value);
      if(!plan)continue;
      const expected=parser.runSync(parser.parse(value)).children[0].children[0].children[0]?.value??"";
      assert.equal(plan.source,expected,JSON.stringify(value));
      assert.equal(plan.language,language);
    }
  }
});

test("预览、图表、复杂元数据、混合正文、闭栏与超限不接管",()=>{
  const body="~~~ts\n";
  for(const v of ["~~~html preview\nX","~~~html\nX","~~~mermaid\nX","~~~svg\nX","~~~markdown\nX",
    "~~~ts title=x\nX","缩进\n"+body+"A"," "+body+"A",body+"A\r\n",body+"A\n~~~",
    body+"A\n~~~  \n",body+"A\n  ```",body+"\u0000",body+"a".repeat(12000),body,"~~~\nX"]){
    assert.equal(liveFence(v),null,v.slice(0,30));
  }
  assert.equal(liveFence(body+"真实内容")?.source,"真实内容\n");
});

test("原生单围栏长代码可独立开启，旧阈值、闭合栏、混合正文与未知语种不变",()=>{
  const content=Array.from({length:420},(_,i)=>"const v"+i+" = "+i+"; // "+("预览".repeat(50))).join("\n");
  for(const prefix of ["~~~","\x60\x60\x60"]){
    const header=prefix+"ts\n", value=header+content;
    assert(value.length>48_000&&value.length<120_000);
    assert.equal(liveFence(value),null);
    for(const partial of [value.slice(0,12032),value.slice(0,31111),value,value+"\n",value+"\n\n"]){
      const plan=liveFence(partial,120_000);
      const tree=parser.runSync(parser.parse(partial));
      const expected=tree.children[0].children[0].children[0]?.value??"";
      assert.equal(plan?.source,expected);
    }
    for(const invalid of [value+"\n  "+prefix+"\n后续段落",value+"\n"+prefix+"\n\n## 标题",
      "前言\n"+value,value+"\r",header+"z".repeat(120_000),prefix+"mermaid\n"+content,
      prefix+"ts meta\n"+content])assert.equal(liveFence(invalid,120_000),null);
  }
});

test("工作线程只贡献配色；未知节点、文本不符、不平衡全部显示原文字，未变行复用",()=>{
  const first='<span class="hljs-keyword">let</span> x';
  const literal='\' < & > "';
  const markup='<span class="hljs-string">&#x27; &lt; &amp; &gt; &quot;</span>';
  const rows=coloredRows('let x\n'+literal,[first,markup],[]);
  assert.equal(rows[0].tokens[0].name,"hljs-keyword");
  assert.deepEqual(rows[1].tokens,[{name:"hljs-string",children:[literal]}]);
  const next=coloredRows("let x\nend",[first,"end"],rows);
  assert.equal(next[0],rows[0]);assert.notEqual(next[1],rows[1]);
  for(const input of ["<b>A</b>",'<span class="unrecognized">A</span>',"<span>A",first,"A</span>"]){
    assert.deepEqual(coloredRows("A",[input],[])[0].tokens,["A"]);
  }
  assert.deepEqual(coloredRows("a\nb",["a"],[]),[]);
});
