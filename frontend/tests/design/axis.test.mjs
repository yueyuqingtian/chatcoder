import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../../client/package.json",import.meta.url));
const { transformSync }=require("esbuild");
const input=readFileSync(new URL("../../src/design/heatAxis.ts",import.meta.url),"utf8");
const js=transformSync(input,{loader:"ts",format:"esm",target:"es2022"}).code;
const { heatAxis }=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));

const epoch=Date.UTC(2022,11,26);
const ms=86400000;
const all=Array.from({length:10700},(_,i)=>new Date(epoch+i*ms).toISOString().slice(0,10));
function monthsAt(stamp){
  const day=(stamp-epoch)/ms;
  const head=Math.floor(day/7)*7-52*7;
  const cells=all.slice(head,head+371).map((key,i)=>({key,future:head+i>day}));
  return heatAxis(cells);
}
test("12 月不会挤掉元月，页面终点仍是当月",()=>{
  const {months}=monthsAt(Date.UTC(2026,11,16));
  assert.deepEqual(months.map(x=>Number(x.number)),[1,2,3,4,5,6,7,8,9,10,11,12]);
  assert.equal(months[0].col,2);
  assert.equal(months.at(-1).col,50);
});
test("闰年边界保留第一个不足月，周末后面的未来月份不提前露出",()=>{
  const {months}=monthsAt(Date.UTC(2024,8,30));
  assert.equal(months[0].month,"2023-10");
  assert.equal(months[0].col,0);
  assert.equal(months.at(-1).month,"2024-09");
});
test("跨 28 年每天的 53 周日历：连续 12 月，至少间隔四列，锚点不越界",()=>{
  let count=0;
  for(let t=Date.UTC(2024,0,1);t<Date.UTC(2052,0,1);t+=ms){
    const {months}=monthsAt(t);
    assert.equal(months.length,12);
    assert.equal(months.at(-1).month,new Date(t).toISOString().slice(0,7));
    assert.ok(months[0].col>=0&&months.at(-1).col<=52);
    for(let i=1;i<months.length;i++){
      assert.equal(Number(months[i].number),Number(months[i-1].number)%12+1);
      assert.ok(months[i].col-months[i-1].col>=4);
    }
    count++;
  }
  assert.equal(count,10227);
});
