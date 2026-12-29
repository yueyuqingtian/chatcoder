import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../../src/core/usageCurve.ts", import.meta.url), "utf8");
const js = transformSync(source, { loader: "ts", format: "esm", target: "es2022" }).code;
const { averageDays, trailingMean, peakValue, linePoints } =
  await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
const dates = n => Array.from({length:n}, (_, i) => new Date(Date.UTC(2024, 0, i+1)).toISOString().slice(0,10));

test("小时和短区间沿用原值；跨闰年、夏令时、年末连续性按日历算", () => {
  for (const [n, span] of [[0,1],[24,1],[90,1],[91,7],[366,7],[730,7],[731,30],[3653,30]]) {
    assert.equal(averageDays(dates(n), false), span);
  }
  assert.equal(averageDays(dates(365), true), 1);
  for (const [i, key] of [[0, ""], [67, "2024-02-29"], [91, "2024-04-30"], [99, "bad"]]) {
    const broken = dates(100);
    broken[i] = key;
    assert.equal(averageDays(broken, false), 1);
  }
});

test("滑动均值只使用今天和此前天数，零日也计算，日值数组不写回", () => {
  const raw = Object.freeze([70,0,0,0,0,0,0,14,21]);
  assert.equal(trailingMean(raw,1),raw);
  assert.deepEqual(trailingMean(raw,7),[70,35,70/3,17.5,14,70/6,10,2,5]);
  assert.deepEqual(trailingMean([],30),[]);
  const large=Object.freeze(Array.from({length:3653},(_,i)=>i%13===0?0:(i*4367)%92451));
  for (const span of [1,7,30]) {
    const result=trailingMean(large,span);
    for (let i=0;i<large.length;i++) {
      const window=large.slice(Math.max(0,i-span+1),i+1);
      assert.equal(result[i],window.reduce((a,b)=>a+b,0)/window.length);
    }
  }
});

test("大样本几何不依赖函数形参数量，坐标压缩不改变读数", () => {
  assert.equal(peakValue(new Array(160000).fill(9999999999)),9999999999);
  assert.equal(peakValue([]),1);
  const raw=Object.freeze(Array.from({length:3653},(_,i)=>(i*193)%11231));
  const step=660/raw.length, y=v=>174-v*166/11230;
  const packed=linePoints(raw,step,y);
  const original=raw.map((v,i)=>step*(i+.5)+","+y(v)).join(" ");
  assert.ok(packed.length<original.length*.5);
  const pairs=packed.split(" ");
  assert.equal(pairs.length,raw.length);
  for(const [i,pair] of pairs.entries()){
    const [x,v]=pair.split(",").map(Number);
    assert.ok(Math.abs(x-step*(i+.5))<=.00500001);
    assert.ok(Math.abs(v-y(raw[i]))<=.00500001);
  }
});
