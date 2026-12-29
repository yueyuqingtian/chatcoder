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

const {createMessageLocations,containsRunningTurn} = await load("messageLocations");

test("未查找不读行；先中首条后扫尾，连续定位不再重读前缀",()=>{
  let reads=0;
  const rows=Array.from({length:10000},(_,i)=>({
    kind:"turn", turnId:i, get items(){reads++;return [{kind:"user",msg:{id:i+1}}];},
  }));
  const lookup=createMessageLocations(rows);
  assert.equal(reads,0);
  assert.equal(lookup.find(1,null),0);
  assert.equal(reads,1);
  assert.equal(lookup.user(10000),9999);
  for(let i=0;i<1000;i++){
    assert.equal(lookup.user(9*i+1),9*i);
    assert.equal(lookup.find(null,9*i),9*i);
    assert.equal(lookup.find(999999,9*i),9*i);
  }
  assert.equal(reads,10000);
  assert.equal(createMessageLocations([]).find(1,0),-1);
});

test("保留最早命中、合并轮别名、独立条目、无消息的工具、用户定位和重复 id 的原有顺序",()=>{
  let seed=1234;
  const next=n=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n);
  for(let i=0;i<400;i++) {
    const rows=Array.from({length:next(140)},()=>next(7)===0 ?
      {kind:"standalone",msg:{id:next(400)}} : {
        kind:"turn",turnId:next(3)===0 ? null : next(400),
        turnIds:next(3)===0 ? [next(400),next(400)] : undefined,
        items:Array.from({length:next(6)},()=>next(3)===0 ? {kind:"tools"} :
          {kind:next(2)===0?"user":"text",msg:{id:next(400)}}),
      });
    const lookup=createMessageLocations(rows);
    for(let k=0;k<40;k++){
      const id=next(480),turn=next(2)===0 ? null : next(480);
      assert.equal(containsRunningTurn(rows,turn),turn!=null&&rows.some(e=>e.kind==="turn"&&(e.turnIds??[e.turnId]).includes(turn)));
      assert.equal(lookup.find(id,turn),rows.findIndex(entry=>entry.kind==="turn"?
        (turn!=null&&(entry.turnId===turn||entry.turnIds?.includes(turn)))||
          entry.items.some(item=>item.msg?.id===id):entry.msg.id===id));
      assert.equal(lookup.user(id),rows.findIndex(entry=>entry.kind==="turn"&&
        entry.items.some(item=>item.kind==="user"&&Number(item.msg.id)===id)));
    }
  }
});

test("正在输入的轮次通常在最末：五万轮只读末项，允许较早轮次与合并别名",()=>{
  let reads=0;
  const rows=Array.from({length:50000},(_,i)=>({
    get kind(){reads++;return "turn";},turnId:i,items:[],
  }));
  assert.equal(containsRunningTurn(rows,null),false);
  assert.equal(reads,0);
  assert.equal(containsRunningTurn(rows,49999),true);
  assert.equal(reads,1);
  rows.push({kind:"standalone",msg:{id:101}});
  assert.equal(containsRunningTurn(rows,49998),true);
  assert.equal(reads,3);
  rows.push({kind:"turn",turnId:90001,turnIds:[90111,90222],items:[]});
  assert.equal(containsRunningTurn(rows,90111),true);
  assert.equal(containsRunningTurn(rows,90001),false);
  assert.equal(containsRunningTurn([{kind:"turn",turnId:NaN,items:[]}],NaN),true);
});
