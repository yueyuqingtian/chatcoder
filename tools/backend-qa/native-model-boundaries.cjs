"use strict";
// Only constant synthetic markers in a disposable, credential-free profile. No provider calls.
const assert = require("node:assert/strict");
module.exports=async ({db,local,withRust,checkpoint})=>{
  let denied=0;
  const sentinel="synthetic-marker-not-a-key";
  let reorder;
  const checkEmpty=items=>{
    assert.equal(items.length,2);
    for(const item of items){
      assert(!item.has_api_key);
      assert(!("api_key" in item));
      assert(!JSON.stringify(item).includes(sentinel));
    }
  };
  await withRust("--init-empty",async api=>{
    const a=await api("POST","models",{name:"without",api_key:null});
    await api("POST","models",{name:"clear",api_key:""});
    const path="models/"+a.id;
    await api("PATCH",path,{api_key:null});
    await api("PATCH",path,{api_key:""});
    const before=await api("GET","models");
    checkEmpty(before);
    for(const [method,route] of [["POST","models"],["PATCH",path]]){
      for(const value of [sentinel,"  ",false,0,{nested:sentinel},[sentinel]]){
        const doc=await api(method,route,{name:"must-not-be-saved",api_key:value},409);
        assert(!JSON.stringify(doc).includes(sentinel));
        denied++;
      }
    }
    assert.deepEqual(await api("GET","models"),before);
    reorder=await measure(api);
  });
  local(db,c=>{
    checkpoint(c);
    // Check only the count; do not select a credential value, even from a fixture.
    assert.equal(c.prepare("SELECT count(*) AS n FROM models WHERE length(coalesce(api_key,''))>0").get().n,0);
    assert.equal(c.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(c.prepare("PRAGMA foreign_key_check").all(),[]);
  });
  await withRust("--writable",async api=>checkEmpty(await api("GET","models")));
  return {models:{denied,noPersistence:true,reopened:true},reorder};
};

async function measure(api){
  const samples=[];
  const marks=[];
  // Independent Node HTTP timings; alternate actual writes, not repeated reads or no-ops.
  const p=await api("POST","providers",{name:"first"});
  const q=await api("POST","providers",{name:"second",is_active:false,api_format:"anthropic"});
  await api("POST","providers/reorder",{},422);
  for(let n=0;n<25;n++){
    const ids=n%2?[p.id,q.id]:[q.id,p.id];
    const t=performance.now();
    const raw=await api("POST","providers/reorder",{ids:[ids[0],959,ids[1]]},200,true);
    const value=Math.round((performance.now()-t)*1000);
    const receipt=JSON.parse(raw);
    assert(receipt.ok && receipt.updated===(n?2:1));
    samples.push(value);
    marks.push(Buffer.byteLength(raw));
    assert.deepEqual((await api("GET","providers")).map(v=>v.id),ids);
  }
  const hot=samples.slice(1).sort((a,b)=>a-b);
  return {firstUs:samples[0],hot,p50Us:(hot[11]+hot[12])/2,p95Us:hot[22],sizes:[...new Set(marks)]};
}
module.exports.clock=async withRust=>{
  let reorder;
  await withRust("--init-empty",async api=>{reorder=await measure(api)});
  return {reorder};
};
