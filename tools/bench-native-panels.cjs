"use strict";
// Usage: node tools/bench-native-panels.cjs <A.exe> <A.sha256> <B.exe> <B.sha256> [--messages|--usage]
// External Node runner; each lane launches only a pinned Rust binary in a new temporary profile.
const fs=require("node:fs");
const path=require("node:path");
const {spawnSync}=require("node:child_process");
const {createHash}=require("node:crypto");
const assert=require("node:assert/strict");
const [,,before,first,after,second,mode="--panels"]=process.argv;
assert(["--panels","--messages","--usage"].includes(mode));
const lane=path.join(__dirname,"bench-native-schema.cjs");
const hash=p=>createHash("sha256").update(fs.readFileSync(p)).digest("hex");
for(const [name,expected] of [[before,first],[after,second]]){
  assert.equal(path.basename(fs.realpathSync(name)),"chatcoder-server-rs.exe");
  assert.equal(hash(name),expected.toLowerCase());
}
const results=[];
for(const side of ["A","B","B","A"]){
  const binary=side==="A"?before:after;
  const expected=side==="A"?first:second;
  const child=spawnSync(process.execPath,["--experimental-sqlite",lane,binary,expected,mode],{
    windowsHide:true,encoding:"utf8",input:"",maxBuffer:512*1024,
    env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
      TEMP:process.env.TEMP,TMP:process.env.TMP,NODE_NO_WARNINGS:"1"}
  });
  if(child.status!==0 || child.error) {
    if(child.error)throw child.error;
    console.error(child.stderr.split("\n").slice(0,6).join("\n"));
    throw Error("fixture failed "+side);
  }
  const sample=JSON.parse(child.stdout);
  assert.equal(sample.sha256,expected.toLowerCase());
  assert.equal(sample.requests,335);
  assert.equal(sample.integrity,"ok");
  assert.equal(sample.foreignKeyViolations,0);
  assert.equal(Object.keys(sample.rows).length,13);
  const reference=results[0]??sample;
  assert.equal(sample.fixture,reference.fixture);
  for(const [key,value] of Object.entries(sample.rows)){
    assert.equal(value.n,20);
    assert.equal(value.sha256,reference.rows[key].sha256,key);
    assert.equal(value.bytes,reference.rows[key].bytes,key);
    if(key!=="mixed4")assert.match(value.sha256,/^[0-9a-f]{64}$/);
  }
  assert.equal(hash(binary),expected.toLowerCase());
  results.push({side,...sample});
}
console.log(JSON.stringify({mode:"ABBA",scenario:mode,inProfileSeed:"synthetic row data only",
  requests:results.reduce((n,x)=>n+x.requests,0),timedCompared:1280,results}));
