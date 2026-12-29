import {test} from "node:test";
import {pathToFileURL} from "node:url";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const source=readFileSync(new URL("../src/core/table.ts",import.meta.url),"utf8");
const {code}=transformSync(source,{loader:"ts",format:"esm",target:"es2022"});
const {rowMetrics,tableCandidate,plainGrid,projectTable,markdownGrid,csvGrid}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

test("长表格可变高度：索引、行内锚点、深跳和末尾边界",()=>{
  const heights=Array.from({length:5000},(_,i)=>i%29===0?180.5:41.5);
  const metrics=rowMetrics(heights.length);
  for(const [index,height] of [...heights.entries()].reverse())metrics.measure(index,height);
  let sum=0;
  for(const [index,height] of heights.entries()){
    assert.equal(metrics.offset(index),sum);
    assert.equal(metrics.locate(sum),index);
    assert.equal(metrics.locate(sum+height-.01),index);
    const selected=metrics.windowOf(sum,720);
    assert.ok(selected.start<=index&&selected.end>index&&selected.end-selected.start<45);
    assert.ok(selected.before<=sum);
    sum+=height;
  }
  assert.equal(metrics.offset(5000),sum);
  assert.equal(metrics.locate(sum),4999);
  assert.equal(metrics.measure(1,NaN),0);
  assert.equal(metrics.measure(-1,180),0);
});

test("只投影单个纯文字表；不将链接或混合内容变成静态单元格",()=>{
  assert.equal(tableCandidate("| 甲 | 乙 |\n| :--- | ---: |\n| 查 | 复 |"),true);
  for(const part of ["[地址]","x@y","https://a.b","<标签>","$2"]){
    assert.equal(tableCandidate("| 甲 | 乙 |\n| :--- | ---: |\n| "+part+" | 1 |"),false);
  }
  const cell=text=>({type:"tableCell",children:[{type:"text",value:text}]});
  const row=values=>({type:"tableRow",children:values.map(cell)});
  const table={type:"table",align:["left","center","right"],children:[row(["甲","乙","丙"]),row(["管|号",'两"项,1',"结束"])]};
  const input={type:"root",children:[table]};
  const grid=projectTable(input);
  assert.ok(grid);
  assert.equal(markdownGrid(grid),'| 甲 | 乙 | 丙 |\n| :--- | :---: | ---: |\n| 管\\|号 | 两"项,1 | 结束 |');
  assert.equal(csvGrid(grid),'\uFEFF甲,乙,丙\r\n管|号,"两""项,1",结束');
  assert.equal(projectTable({...input,children:[table,table]}),null);
  table.children[1].children[0].children[0].type="link";
  assert.equal(projectTable(input),null);
});

test("纯文字表快速路径与实际 GFM 解析器逐格相同，含空值、中文、换行与居中",async()=>{
  const get=module=>import(pathToFileURL(require.resolve(module)).href);
  const [{unified},{default:markdown},{default:gfm}]=await Promise.all([
    get("unified"),get("remark-parse"),get("remark-gfm"),
  ]);
  const parser=unified().use(markdown).use(gfm).freeze();
  const fields=["", " ", "甲乙", "我的事项", "过去  24 小时", "C++", "Q1-3", "60.0%", "✅", "💡", "回答：是。", '复核 "两项",结束', "14:20", "a/b"];
  const separators=[":---","---:","---",":---:"];
  let state=47;
  function choose(items){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    return items[state%items.length];
  }
  for(let i=0;i<120;i++){
    const width=1+i%9;
    const line=parts=>"|"+Array.from({length:width},()=>" "+choose(parts)+" ").join("|")+"|";
    const join=i%2?"\n":"\r\n";
    const text=[line(fields),line(separators),...Array.from({length:i%7},()=>line(fields))].join(join)+(i%4<2?join:"");
    const actual=plainGrid(text);
    assert.ok(actual,text);
    assert.deepEqual(actual,projectTable(parser.parse(text)),text);
  }
});

test("纯表快路径明确拒绝混排、可交互格式、超额与异常行，交回原解析器",()=>{
  const base="|甲|乙|\n|:-:|--:|\n";
  const code=String.fromCharCode(96);
  for(const part of ["www.a","https://x.y","**粗体**","A&B","&amp;","[链接]","x@y","<p>","a\\|b","a\tb",code+"示例"+code,"~a~","_a_","$1","a\rb","a\u0000b"]){
    assert.equal(plainGrid(base+"|"+part+"|2|"),null,part);
  }
  for(const row of ["|1|","|1|2|3|","|1|2","正文","|A|B|\n\n|C|D|","  |A|B|","||\n|--|"]){
    assert.equal(plainGrid(base+row),null,row);
  }
  assert.equal(plainGrid(base+"|甲|乙|\n".repeat(5001)),null);
  assert.equal(plainGrid(base+"|"+"中".repeat(140000)+"|乙|"),null);
  assert.equal(plainGrid("|"+"甲|".repeat(37)+"\n|"+"---|".repeat(37)),null);
  assert.ok(plainGrid(base+"|甲|乙|\n".repeat(5000)));
});
