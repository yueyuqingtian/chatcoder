/** V66 source-only cases: no DOM, model, checkout or live network is opened. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const source=readFileSync(new URL("../src/features/collaboration/roomLoadedSearch.ts",import.meta.url),"utf8");
const {code}=transformSync(source,{loader:"ts",format:"esm",target:"es2022"});
const {allowsLoadedFindFocus,findLoadedRoomText,isLoadedRoomFindKey,loadedRoomShape,sameLoadedRoomRows,stepLoadedRoomHit}=
  await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

const first={job_id:"a",state:"done",text:"Second MATCH literal <img src=x>",thinking:"secret",tools:[{text:"secret"}]};
const second={state:"failed",text:"third match",error:"secret"};
const row={id:1,running:false,prompt:"first Match",jobs:[first,second],queue:[{prompt:"secret"}]};
const later={id:2,running:false,prompt:"not it",jobs:[]};
test("only shown prompts and reply bodies match; no fabricated ID for an old reply",()=>{
  const result=findLoadedRoomText([row,later]," match ");
  assert.equal(result.kind,"matches");
  assert.equal(result.hits.length,3);
  assert.equal(result.hits[0].round,row);
  assert.equal(result.hits[0].job,undefined);
  assert.equal(result.hits[1].job,first);
  assert.equal(result.hits[2].job,second);
  assert.equal(findLoadedRoomText([row],"secret").hits.length,0);
  assert.equal(findLoadedRoomText([row],"<img").hits[0].job,first);
  assert.equal(findLoadedRoomText([row]," \t ").kind,"empty");
  assert.equal(stepLoadedRoomHit(result.hits,undefined,1),result.hits[0]);
  assert.equal(stepLoadedRoomHit(result.hits,undefined,-1),result.hits[2]);
  assert.equal(stepLoadedRoomHit(result.hits,result.hits[2],1),result.hits[0]);
  assert.equal(stepLoadedRoomHit(result.hits,result.hits[0],-1),result.hits[2]);
});

test("a stale or recreated row does not give a viewport ticket by numeric ID",()=>{
  assert.ok(sameLoadedRoomRows([row,later],[row,later]));
  assert.ok(!sameLoadedRoomRows([row,later],[{...row},later]));
  assert.ok(!sameLoadedRoomRows([row,later],[later,row]));
  for(const suspect of [{...row,running:true},{...row,pending:{}},{...row,pending_list:[{}]},
      {...row,jobs:[first,{...first}]},{...row,jobs:[second,second]},
      {...row,jobs:[{...second,state:"queued"}]}])
    assert.equal(findLoadedRoomText([suspect],"match").kind,"invalid");
  assert.equal(findLoadedRoomText([row,row],"match").kind,"invalid");
});

test("raw preflight refuses oversized shape before entering any text or job body",()=>{
  const unread=()=>{throw Error("preflight entered body");};
  const huge=new Array(1200);
  Object.defineProperty(huge,0,{get:unread});
  const wide={get prompt(){return unread();},jobs:huge};
  assert.equal(loadedRoomShape([wide]),"too-large");
  const many=new Array(201);
  Object.defineProperty(many,0,{get:unread});
  assert.equal(loadedRoomShape(many),"too-large");
  assert.equal(loadedRoomShape([{jobs:[]}]),"ready");
  assert.equal(loadedRoomShape([{jobs:null}]),"invalid");
});

test("ambient body/app-main needs current room pointer intent, not sidebar or Composer focus",()=>{
  assert.ok(allowsLoadedFindFocus(true,false,false,false));
  assert.ok(allowsLoadedFindFocus(false,false,true,true));
  assert.ok(!allowsLoadedFindFocus(false,false,true,false));
  assert.ok(!allowsLoadedFindFocus(false,false,false,true));
  assert.ok(!allowsLoadedFindFocus(true,true,false,true));
  assert.ok(!allowsLoadedFindFocus(false,true,true,true));
});

test("limits refuse a whole scan rather than truncating or inventing a negative result",()=>{
  assert.equal(findLoadedRoomText([row,{...later,prompt:"x".repeat(1024*1024)}],"match").kind,"too-large");
  assert.equal(findLoadedRoomText(Array.from({length:201},(_,i)=>({...later,id:i+1})),"match").kind,"too-large");
  assert.equal(findLoadedRoomText([row],"x".repeat(161)).kind,"too-large");
});

test("only real unclaimed find keyboard shortcuts; IME and synthetic events are untouched",()=>{
  const key={key:"F",isTrusted:true,ctrlKey:true,metaKey:false,keyCode:70};
  assert.ok(isLoadedRoomFindKey(key));
  assert.ok(isLoadedRoomFindKey({...key,ctrlKey:false,metaKey:true}));
  for(const flags of [{isTrusted:false},{isComposing:true},{keyCode:229},{altKey:true},{shiftKey:true},
    {repeat:true},{defaultPrevented:true},{ctrlKey:false},{key:"k"}])
    assert.ok(!isLoadedRoomFindKey({...key,...flags}));
});
