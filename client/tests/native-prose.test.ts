/** Stable Markdown boundaries: same syntax tree as the single-document parser, including truncated input. */
import assert from "node:assert/strict";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { prosePieces } from "../../frontend/src/native-stream/prose";

const parser=unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze();
const markdown=Array.from({length:90},(_,i)=>
  "### 批次 "+i+"\n\n核对 **当前草稿**、_字体_、`item"+i+"` 与输出。\n第二行。\n\n"+
  "序号："+i+"，另见 https://example.invalid/docs 。\n\n").join("");
const ast=(parts:string[])=>JSON.stringify(parts.flatMap(part=>parser.parse(part).children),
  (key,value)=>key==="position"?undefined:value);
assert.equal(prosePieces("短句"),undefined);
assert.equal(prosePieces("A".repeat(4010)),undefined);
for(const suffix of [
  "    indented","1. list","- 列表","\t缩进","   ## heading","> 引述","---","***",
  "~~~ts\nfoo", "```\ntext","[label]: guide.md","[link](guide.md)","![tag][x]",
  "$$x$$","<div>literal</div>","|a|b|","\\","line\r\nbreak","===\n","_title_",
])assert.equal(prosePieces(markdown+suffix),undefined,suffix);
let count=0;
for(const n of [1024,1040,1261,1682,1817,2045,2400,2825,3351,4013,4085,4297,5339,markdown.length]){
  const value=markdown.slice(0,n);
  const pieces=prosePieces(value);
  assert.ok(pieces&&pieces.length>1);
  assert.equal(pieces.join(""),value);
  assert.equal(ast(pieces),ast([value]));
  count++;
}
assert.equal(prosePieces(markdown.repeat(20)),undefined);
console.log("native prose: "+count+" equivalent parse trees, 22 boundaries routed to the full parser");
