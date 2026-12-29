"use strict";
// Pure case logic: only a verified host supplies the pinned-loopback request.
// No launch, listener, credentials, model calls, probes or SQLite I/O here.
const assert=require("node:assert/strict");
const path=require("node:path");

const P="/api/providers", M="/api/models", H="/api/health";
const NAME="DEC22 Synthetic Supplier";
const MODEL="dec22-metadata-model";
const CASCADE="dec22-metadata-cascade";
const BASE="https://dec22-metadata.invalid/v1";
const provider=(name=NAME)=>({name,api_format:"openai",base_url:BASE,
  is_active:false,proxy_mode:"direct",proxy_url:""});
const model=(owner,name=MODEL)=>({name,provider_id:owner,provider:"openai",
  api_format:"openai",context_window:8192,is_active:false,is_multimodal:false,
  reasoning_efforts:["low"]});

function id(value){
  assert(Number.isSafeInteger(value)&&value>0,"expected positive durable row identity");
  return value;
}
function byId(rows){
  assert(Array.isArray(rows),"expected catalog array, not partial acknowledgement");
  const map=new Map();
  for(const row of rows){
    assert(row&&typeof row==="object");
    assert(!map.has(id(row.id)),"duplicate row identity in response");
    assert(!Object.hasOwn(row,"api_key")&&!Object.hasOwn(row,"token_ref"),"private field reached public receipt");
    map.set(row.id,row);
  }
  return map;
}
function fields(row,keys){
  return Object.fromEntries(keys.map(key=>[key,row?.[key]]));
}
function checkProvider(row,wanted){
  // Catalog stores an omitted/empty proxy as NULL.
  const expected={...wanted,proxy_url:null,auth_status:null,has_api_key:false,
    credential_count:0,active_credential_count:0};
  assert.deepEqual(fields(row,Object.keys(expected)),expected);
  assert(!Object.hasOwn(row,"api_key")&&!Object.hasOwn(row,"token_ref"));
}
function checkModel(row,expected){
  const wanted={...expected,base_url:null,source_type:"byok",has_api_key:false};
  assert.deepEqual(fields(row,Object.keys(wanted)),wanted);
  assert(!Object.hasOwn(row,"api_key")&&!Object.hasOwn(row,"token_ref"));
}
const scope=p=>P+"/"+id(p)+"/models";

// withRust must launch a new owned process each phase, await its exit before
// returning and never attach this case to a real desktop profile. request
// performs GET/POST/PATCH/DELETE at 127.0.0.1 and asserts exact HTTP status.
async function run({withRust,expectedDb,expectedBuild}){
  assert(typeof withRust==="function"&&/^[a-f0-9]{64}$/.test(expectedBuild));
  assert(path.win32.isAbsolute(expectedDb)&&path.win32.basename(expectedDb)==="chatcoder.sqlite3");
  const pids=new Set(), verified=[], writes=[];
  let p,neighbor,first,cascade,other;
  const rename=NAME+" Renamed";
  const modelPatch={name:MODEL+"-renamed",context_window:32768,
    is_multimodal:true,reasoning_efforts:["low","high"]};
  const phase=async(mode,runPhase)=>withRust(mode, async ({pid,request})=>{
    assert(!pids.has(id(pid)),"restart reused the same observed process");
    pids.add(pid);
    async function send(method,route,body=null,status=200){
      assert(typeof request==="function");
      // This is not a reusable arbitrary-URL client. No scan, auth, credential,
      // external probe, turn, command, or shell route can pass.
      assert(route===H&&method==="GET"
        ||route===P&&["GET","POST"].includes(method)
        ||route===M&&["GET","POST"].includes(method)
        ||/^\/api\/providers\/[1-9][0-9]*\/models$/.test(route)&&method==="GET"
        ||/^\/api\/(?:providers|models)\/[1-9][0-9]*$/.test(route)&&["PATCH","DELETE"].includes(method),
        "metadata route not allowlisted");
      const result=await request(method,route,body,status);
      if(method!=="GET")writes.push({method,path:route,status});
      return result.json;
    }
    const h=await send("GET",H);
    assert.equal(h.engine,"rust");
    assert.equal(h.service,"chatcoder");
    assert.equal(h.status,"ok");
    assert.equal(h.pid,pid);
    assert.equal(h.build_revision,expectedBuild);
    assert.equal(h.desktop_capabilities?.profile,"isolated");
    assert.equal(h.database?.kind,"sqlite");
    assert.equal(h.database?.path,expectedDb);
    await runPhase(send);
  });
  async function snapshot(send,wantedP,wantedM){
    const providers=byId(await send("GET",P)),models=byId(await send("GET",M));
    assert.deepEqual([...providers.keys()].sort((a,b)=>a-b),wantedP.map(e=>e.id).sort((a,b)=>a-b));
    assert.deepEqual([...models.keys()].sort((a,b)=>a-b),wantedM.map(e=>e.id).sort((a,b)=>a-b));
    for(const expected of wantedP){
      const row=providers.get(expected.id);
      const owned=wantedM.filter(m=>m.provider_id===expected.id);
      checkProvider(row,expected);
      assert.equal(row.model_count,owned.length);
      const scoped=byId(await send("GET",scope(expected.id)));
      assert.deepEqual([...scoped.keys()].sort((a,b)=>a-b),owned.map(e=>e.id).sort((a,b)=>a-b));
      for(const m of owned){
        checkModel(scoped.get(m.id),m);
        checkModel(models.get(m.id),m);
        assert.equal(models.get(m.id).provider_name,expected.name);
        assert.equal(models.get(m.id).provider_active,false);
      }
    }
  }

  await phase("--init-empty",async send=>{
    await snapshot(send,[],[]); // refuse any nonempty provider/model catalog
    const firstProvider=await send("POST",P,provider());
    p=id(firstProvider?.id);
    checkProvider(firstProvider,{...provider(),id:p});
    assert.equal(firstProvider.model_count,0);
    const neighborProvider=await send("POST",P,provider());
    neighbor=id(neighborProvider?.id);
    assert.notEqual(p,neighbor);
    checkProvider(neighborProvider,{...provider(),id:neighbor});
    assert.equal(neighborProvider.model_count,0);
    async function add(owner,name){
      const payload=model(owner,name),receipt=await send("POST",M,payload);
      const got=id(receipt?.id);
      checkModel(receipt,{...payload,id:got});
      return got;
    }
    first=await add(p,MODEL);
    other=await add(neighbor,MODEL);
    cascade=await add(p,CASCADE);
    assert.equal(new Set([first,other,cascade]).size,3);
    const beforeP=[{...provider(),id:p},{...provider(),id:neighbor}];
    const beforeM=[{...model(p),id:first},{...model(neighbor),id:other},{...model(p,CASCADE),id:cascade}];
    await snapshot(send,beforeP,beforeM);
    verified.push("same-name-distinct-provider-and-model-ids");

    const {name,...noName}=provider();
    const invalidProvider=await send("POST",P,noName,422);
    assert.equal(invalidProvider?.error?.code,"validation_error");
    assert(invalidProvider.error.detail.some(item=>item.type==="missing"&&
      JSON.stringify(item.loc)==='["body","name"]'));
    const invalidCreate=await send("POST",M,{...model(p),name:"dec22-invalid",reasoning_efforts:{bad:true}},422);
    assert.equal(invalidCreate?.error?.code,"http_422");
    const invalidPatch=await send("PATCH",M+"/"+first,{context_window:99999,reasoning_efforts:[false]},422);
    assert.equal(invalidPatch?.error?.code,"http_422");
    await snapshot(send,beforeP,beforeM);
    verified.push("422-no-insert-or-partial-update");

    const pr=await send("PATCH",P+"/"+p,{name:rename});
    checkProvider(pr,{...provider(rename),id:p});
    assert.equal(pr.model_count,2);
    const mr=await send("PATCH",M+"/"+first,modelPatch);
    checkModel(mr,{...model(p),...modelPatch,id:first});
    await snapshot(send,[{...provider(rename),id:p},{...provider(),id:neighbor}],
      [{...model(p),...modelPatch,id:first},{...model(neighbor),id:other},{...model(p,CASCADE),id:cascade}]);
    verified.push("POST200-PATCH200-separate-GET-verified");
  });
  const retainedProviders=()=>[{...provider(rename),id:p},{...provider(),id:neighbor}];
  const retainedModels=()=>[{...model(p),...modelPatch,id:first},{...model(neighbor),id:other},{...model(p,CASCADE),id:cascade}];
  const survivorProviders=()=>[{...provider(),id:neighbor}];
  const survivorModels=()=>[{...model(neighbor),id:other}];
  await phase("--writable",async send=>{
    await snapshot(send,retainedProviders(),retainedModels());
    verified.push("metadata-retained-after-restart");

    assert.equal((await send("DELETE",M+"/"+first))?.ok,true);
    await snapshot(send,retainedProviders(),retainedModels().filter(m=>m.id!==first));
    assert.equal((await send("DELETE",P+"/"+p))?.ok,true);
    await snapshot(send,survivorProviders(),survivorModels());
    assert.equal((await send("GET",scope(p),null,404))?.error?.code,"http_404");
    verified.push("directional-model-delete-and-provider-cascade");
  });
  await phase("--writable",async send=>{
    await snapshot(send,survivorProviders(),survivorModels());
    assert.equal((await send("GET",scope(p),null,404))?.error?.code,"http_404");
    verified.push("deletion-and-neighbor-retained-after-restart");
  });
  assert.equal(pids.size,3);
  assert.equal(writes.length,12);
  return {data:"new-synthetic-db",rustProcesses:pids.size,verified,writes,
    ids:{provider:p,neighbor,model:first,cascade,neighborModel:other},
    realVue:false,credentialsExercised:false,modelRequestsIssued:0,
    externalProviderTested:false,installedCandidate:false,osIsolationVerifiedByFixture:false};
}
module.exports={run};
