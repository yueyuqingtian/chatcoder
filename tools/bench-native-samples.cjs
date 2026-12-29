"use strict";
// Repeated fresh captures from the isolated, pinned Rust service. No benchmark tool enters the app.
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const assert=require("node:assert/strict");
const {spawnSync}=require("node:child_process");
const {createHash}=require("node:crypto");
const [, , mode,...args]=process.argv;
const paired=mode==="--turn-selection";
assert.equal(process.platform,"win32");
assert(paired || mode==="--provider-clock");
assert.equal(args.length,paired?4:2);
const base=fs.realpathSync.native(os.tmpdir());
const env={TEMP:base,TMP:base,SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot};
const driver=path.join(__dirname,"bench-native-schema.cjs");
const fixture=path.join(__dirname,"backend-qa",paired?"native-turn-selection.cjs":"native-model-boundaries.cjs");
const sha=file=>createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const script=[driver,fixture,__filename].map(sha);
const grouped=[];
const order=paired?"ABBAABBA":"A".repeat(20);
for(const lane of order){
  const [file,expected]=lane==="A"?args:args.slice(2);
  assert.equal(sha(file),expected);
  const result=spawnSync(process.execPath,["--no-warnings","--experimental-sqlite",driver,file,expected,mode],
     {env,encoding:"utf8",timeout:75000,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  assert.equal(result.status,0,"gate "+mode+" "+lane+" at "+grouped.length);
  const data=JSON.parse(result.stdout);
  assert.equal(data.sha256,expected);
  assert.deepEqual([driver,fixture,__filename].map(sha),script);
  grouped.push(data);
}
function stats(values){
  const list=values.slice().sort((a,b)=>a-b);
  const n=list.length;
  assert(n>=20 && list.every(v=>Number.isSafeInteger(v)&&v>=0));
  return {n,p50Us:(list[Math.floor((n-1)/2)]+list[Math.floor(n/2)])/2,
          p95Us:list[Math.ceil(.95*n)-1],maxUs:list[n-1]};
}
const summary={};
if(paired){
  for(const name of ["default","plain","foreign","single","full"]){
    const cases=grouped.map(r=>r.turnSelection.timing[name]);
    assert(cases.every(c=>c.samples.length===24 && c.bytes===cases[0].bytes && c.sha256===cases[0].sha256));
    summary[name]={bytes:cases[0].bytes,sha256:cases[0].sha256};
    for(const lane of ["A","B"]){
      summary[name][lane]=stats(cases.flatMap((c,i)=>order[i]===lane?c.samples:[]));
    }
  }
}else{
  assert(grouped.every(r=>r.reorder.hot.length===24&&r.reorder.sizes.join(",")==="23"));
  summary.first=stats(grouped.map(r=>r.reorder.firstUs));
  summary.hot=stats(grouped.flatMap(r=>r.reorder.hot));
}
console.log(JSON.stringify({mode,order,driver:script[0],fixture:script[1],verifier:script[2],summary,
    requests:grouped.reduce((n,v)=>n+v.requests,0),grouped}));
