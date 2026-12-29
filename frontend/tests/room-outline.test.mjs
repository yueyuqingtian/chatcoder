import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {test} from "node:test";

const {buildSync}=createRequire(import.meta.resolve("vite"))("esbuild");
const {outputFiles}=buildSync({
  entryPoints:[fileURLToPath(new URL("../src/features/collaboration/roomHistory.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022",
});
const {readRoomOutline,readRoomRound,roomHistoryQuery}=await import(
  "data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const owner={room:61,project:3};
const stem="\u{1f315}".repeat(499)+"尾";
const source={id:102,started:1_791_000_000_000,prompt:stem+"延伸正文",resources:{text:"outline secret"}};
const target=readRoomOutline([source],owner)[0];
const valid={...source,running:false,jobs:[{agent:"chatcoder",text:"历史回答",tools:[{args:"do not display"}]}],
  pending_list:[{id:7,label:"do not display pending"}]};
const detail=rounds=>({rounds,more:false,queue:[{id:7,prompt:"do not display queue"}]});

test("outline and exact locate accept legacy ownerless payloads for the scoped request",()=>{
  assert.deepEqual(target,{id:102,started:source.started,prompt:stem});
  assert.deepEqual(readRoomOutline([],owner),[]);
  assert.equal(roomHistoryQuery(target.id),"?limit=1&after=102&before=103");
  assert.deepEqual(readRoomRound(detail([valid]),owner,target),{
    id:102,prompt:source.prompt,replies:[{agent:"chatcoder",text:"历史回答",error:""}],
  });
  for(const id of [0,-1,Infinity,1.5,"102",Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1]){
    assert.equal(roomHistoryQuery(id),undefined);
  }
  assert.equal(roomHistoryQuery(Number.MAX_SAFE_INTEGER-1),
    "?limit=1&after=9007199254740990&before=9007199254740991");
});
test("wrong explicit owner, duplicate or unordered IDs, and invalid clocks cannot seed the outline",()=>{
  for(const rows of [
    [{...source,room_id:62}],[{...source,project_id:4}],[{...source,started:source.started+0.5}],
    [source,source],[source,{...source,id:101}],[{...source,id:Number.MAX_SAFE_INTEGER}],
    [{...source,prompt:null}],{items:[source]},
  ]) assert.equal(readRoomOutline(rows,owner),undefined);
});
test("a neighbor, second row, changed anchor, or explicitly different owner is not a hit",()=>{
  for(const value of [
    detail([]),detail([{...valid,id:103}]),detail([valid,valid]),{...detail([valid]),more:true},
    detail([{...valid,room_id:62}]),{...detail([valid]),project_id:4},
    detail([{...valid,started:valid.started+1}]),detail([{...valid,prompt:"同 ID 不是同历史"}]),
    detail([{...valid,running:undefined}]),detail([{...valid,jobs:null}]),
  ]) assert.equal(readRoomRound(value,owner,target),undefined);
  assert.equal(readRoomRound(detail([{...valid,running:true}]),owner,target),"running");
});
