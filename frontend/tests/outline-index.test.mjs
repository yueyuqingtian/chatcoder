import {test} from "node:test";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
async function load(name){
  const file=new URL("../src/core/"+name+".ts",import.meta.url);
  const {code}=transformSync(readFileSync(file,"utf8"),{loader:"ts",format:"esm",target:"es2022"});
  return import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
}

const {createOutlineIndex} = await load("outlineIndex");
function reference(items,focus) {
  if (focus == null) return -1;
  let active = -1;
  for (let i = 0; i < items.length; i++) {
    const value = items[i].entryIndex;
    if (value >= 0 && value <= focus) active = i;
  }
  return active;
}

test("乱序、大纲未加载页、同轮多条消息：右端最后命中与旧版逐项一致",()=>{
  let seed = 7109;
  function next(n) {
    seed = (Math.imul(1664525,seed) + 1013904223) >>> 0;
    return seed % n;
  }
  for (let n=0; n<1000; n++) {
    const rows=Array.from({length:n===0?0:next(500)},(_,i)=>({
      entryIndex:next(3)===0 ? -1 : n%2===0 ? Math.floor(i/3) : next(123),
    }));
    const query=createOutlineIndex(rows);
    for(const focus of [undefined,null,NaN,-1,0,0.5,1,12,15,22,39,100,next(200),Infinity]){
      assert.equal(query(focus),reference(rows,focus),"case "+n+" @ "+focus);
    }
  }
});

test("五万项大纲、1000 次查找：建索引后零重复读取，换快照不继承旧下标",()=>{
  let reads=0;
  const rows=Array.from({length:50000},(_,i)=>({get entryIndex(){ reads++; return i; }}));
  const query=createOutlineIndex(rows);
  assert.equal(reads,50000);
  for(let i=0;i<1000;i++) assert.equal(query(i*41),i*41);
  assert.equal(reads,50000);
  const other=createOutlineIndex([{entryIndex:-1}]);
  assert.equal(other(50),-1);
  assert.equal(query(50),50);
});
