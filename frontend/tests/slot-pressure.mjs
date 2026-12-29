/** plan-20261216：只测真实 Slots 的派发与监听，不引入网络、数据库或真实用户数据。 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/slots.ts", import.meta.url), "utf8");
const js = transformSync(source, {loader:"ts",format:"esm",target:"es2022"}).code;
const { Slots } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
const sample = (count) => {
  const s = new Slots();
  s.declare("menu","keyed");
  for(let i=0;i<count;i++) s.register({slot:"menu",id:"m"+i,key:"k"+i,component:i});
  const reads = 20000;
  function run() {
    let sum = 0;
    for(let i=0;i<reads;i++) sum += s.component("menu", "k"+(i%count));
    return sum;
  }
  const expected = run();
  const times=[];
  for(let i=0;i<5;i++) {
    const start = performance.now();
    const sum = run();
    times.push(+((performance.now()-start).toFixed(3)));
    assert.equal(sum,expected);
  }
  let unrelated=0, related=0;
  s.declare("chat","list");
  const bind=(name,fn)=>s.subscribeTo?s.subscribeTo(name,fn):s.subscribe(fn);
  const off = Array.from({length:2000}, () => bind("chat", () => unrelated++));
  off.push(bind("menu", () => related++));
  for(let i=0;i<100;i++) s.register({slot:"menu",id:"temporary",key:"k0",component:-1,priority:-1})();
  off.forEach(fn=>fn());
  assert.equal(related,200);
  assert.equal(s.component("menu","k0"),0);
  return {count,reads,times,medianMs:[...times].sort((a,b)=>a-b)[2],unrelated,related};
};
console.log(JSON.stringify({node:process.version,scoped:!!Slots.prototype.subscribeTo,samples:[sample(21),sample(160)]},null,2));
