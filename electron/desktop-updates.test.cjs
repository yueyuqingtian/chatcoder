"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const source=fs.readFileSync(path.join(__dirname,"desktop-updates.cjs"),"utf8");
function setup(version="0.10.8",lastSeenVersion="") {
  const handlers=new Map(), mod={exports:{}};
  let meta={lastSeenVersion};
  const app={getVersion:()=>version,getPath:()=>"mock"};
  const deps={path,fs:{readFileSync:()=>JSON.stringify(meta),writeFileSync:(_p,data)=>{meta=JSON.parse(data);}},
    electron:{app,ipcMain:{handle:(name,cb)=>handlers.set(name,cb)},net:{}},
    "./update-manager.cjs":{createUpdateManager:()=>({}),normalizeReleaseNotes:n=>n}};
  vm.runInNewContext(source,{module:mod,require:name=>deps[name]}, {filename:"desktop-updates.cjs"});
  mod.exports({log(){},logErr(){}});
  return {api:mod.exports.releaseOrdering, consume:()=>handlers.get("app:consumeWhatsNew")(), lastSeen:()=>meta.lastSeenVersion};
}
test("rollback does not reopen Whats New or lower the version watermark",()=>{
  const h=setup("0.10.7","0.10.8");
  assert.equal(h.consume().show,false);assert.equal(h.lastSeen(),"0.10.8");
  const first=setup("0.10.8","");
  assert.equal(first.consume().show,false);assert.equal(first.lastSeen(),"0.10.8");
  const up=setup("0.10.8","0.10.8-rc.2");
  assert.equal(up.consume().show,true);assert.equal(up.consume().show,false);
});
test("version comparisons respect prerelease precedence and ignore build metadata",()=>{
  const {releaseVersion:v,compareRelease:c,notesInRange}=setup().api;
  assert.equal(c(v("0.10.8-rc.10"),v("0.10.8-rc.2")),1);
  assert.equal(c(v("0.10.8"),v("0.10.8-rc.10")),1);
  assert.equal(c(v("0.10.8+build.4"),v("0.10.8+build.9")),0);
  assert.equal(v("0.10.8-rc.02"),null);
  const rows=["0.10.8-rc.2","0.10.8-rc.10","0.10.8","invalid","0.10.7"].map(version=>({version}));
  assert.deepEqual(Array.from(notesInRange(rows,"0.10.8-rc.2","0.10.8"),x=>x.version),["0.10.8"]);
  assert.deepEqual(Array.from(notesInRange(rows,"0.10.8-rc.2","0.10.8-rc.10"),x=>x.version),["0.10.8-rc.10"]);
});
