"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {coverage,verify,baseline}=require("./native-contract-gate.cjs");
const hash=require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(__filename)).digest("hex");
const row=k=>{const [method,path]=k.split(" ");return {method,path};};
function valid(){
  const b=baseline();
  return {engine:"rust",reference:406,registered:b.active.length,routes:b.active.map(row),extensions:b.extensions.map(row),
    missing:b.retired.map(k=>({...row(k),retired:true}))};
}
test("按最新旧版 369 个 HTTP 和四个 WS 校验二进制及退役集合",()=>{
  const detail=coverage(valid(),hash);
  verify(detail,__filename);
  assert.throws(()=>verify({...detail,sha256:"wrong"},__filename));
  assert.throws(()=>verify({...detail,pending:detail.pending.slice(1)},__filename));
});
test("数量相同也不能用退役路由或重复路由代替实际功能",()=>{
  for(const mutate of [
    r=>{r.routes[0]=r.missing[0];},r=>{r.routes[0]=r.routes[1];},
    r=>{r.extensions.shift();},r=>{r.missing[0].retired=false;},
    r=>{r.missing.push(r.routes.pop());r.registered--;},
  ]){
    const r=valid();mutate(r);assert.throws(()=>coverage(r,hash));
  }
});
