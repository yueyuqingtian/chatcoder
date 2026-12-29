import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const {outputFiles}=await build({
  entryPoints:[fileURLToPath(new URL("../src/native-stream/readingPosition.ts",import.meta.url))],
  bundle:true,write:false,format:"esm",platform:"node",target:"es2022",
});
const {initialReadingMembership,readingTurn,rememberReading,recallReading,forgetReading}=
  await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

const row=(id,extra={})=>({id,session_id:15,turn_id:25,thread_id:null,msg_type:"text",sender_type:"user",...extra});
const port=(window,identity,ready=true)=>({window,identity,visit:{},ready,contains:()=>true});

test("visible positions belong to this window and exact project/session birth, with a bounded LRU",()=>{
  const win={},a=port(win,'[1,"a","p1",15,"s1"]'),b=port(win,'[1,"a","p2",15,"s1"]');
  rememberReading(a,{id:90,offset:-5});
  assert.deepEqual(recallReading({...a,visit:{}}),{id:90,offset:-5});
  assert.equal(recallReading(b),undefined);
  assert.equal(recallReading({...a,window:{}}),undefined);
  assert.equal(recallReading({...a,ready:false}),undefined);
  rememberReading({...a,ready:false},{id:3,offset:0});
  rememberReading(a,{id:0,offset:1});
  assert.equal(recallReading(a)?.id,90);
  const slots=Array.from({length:20},(_,n)=>port(win,"other"+n));
  slots.slice(0,-1).forEach((p,n)=>rememberReading(p,{id:n+1,offset:0}));
  recallReading(a);
  rememberReading(slots.at(-1),{id:100,offset:0});
  assert.equal(recallReading(slots[0]),undefined);
  assert.equal(recallReading(a)?.offset,-5);
  forgetReading(a);
  assert.equal(recallReading(a),undefined);
});

test("restores only exact positive ordinary message objects from an accepted main REST page",()=>{
  const first=row(1),reply=row(2,{sender_type:"agent"}),tool=row(3,{msg_type:"tool_result"});
  const owns=initialReadingMembership([first,reply,tool],15);
  assert.equal(owns(first),true);
  assert.equal(owns(reply),true);
  assert.equal(owns(tool),false);
  assert.equal(owns({...first}),false);
  assert.equal(owns(row(4)),false);
  assert.equal(initialReadingMembership([first,{...first}],15),undefined);
  assert.equal(initialReadingMembership([first,row(5,{thread_id:4})],15),undefined);
  assert.equal(initialReadingMembership([first,row(5,{session_id:16})],15),undefined);
  assert.equal(initialReadingMembership([first,row(0)],15),undefined);
  const orphan=row(9,{turn_id:null});
  assert.equal(initialReadingMembership([orphan],15)(orphan),false);
  const turn={id:25,session_id:15,status:"completed",inherited:false};
  assert.equal(readingTurn(first,turn),true);
  assert.equal(readingTurn(first,{...turn,session_id:16}),false);
  assert.equal(readingTurn(first,{...turn,id:26}),false);
  assert.equal(readingTurn(first,{...turn,inherited:true}),false);
  assert.equal(readingTurn(first,{...turn,inherited:undefined}),false);
  assert.equal(readingTurn(first,{...turn,status:"rolled_back"}),false);
  assert.equal(readingTurn(row(9,{turn_id:null}),turn),false);
});

test("production restoration uses its own alignment, with automatic pagination held through native scroll",async()=>{
  const source=await readFile(new URL("../src/native-stream/scroll.ts",import.meta.url),"utf8");
  const recall=source.slice(source.indexOf("function restoreReadingPosition"),source.indexOf("function showTail"));
  assert.match(recall,/holdEarlier=true/);
  assert.match(recall,/slice\(index\.before\(at\),true\);\s+void nextTick\(\(\)=>\{\s+if\(!still\(\)\)/);
  assert.match(recall,/actual\.message!==message/);
  assert.match(recall,/offset:previousTop-index\.before\(actual\.at\)/);
  assert.doesNotMatch(recall,/jumpTo\(|onBrowse|\.focus\(|onEarlier|onWindow|fetch\(/);
  assert.match(source,/function adjust\(\) \{\s+if\(recallPreview\)return;/);
  assert.match(source,/recallPreview=false;\s+revision\+\+;[^\n]*\n\s+cancelAnimationFrame\(pinFrame\)/);
  assert.match(source,/if \(!holdEarlier && !following.value && m.more/);
  assert.match(source,/e.isTrusted&&e.deltaY/);
  assert.match(source,/previousTop = top;\s+\/\/[^\n]+\n\s+rememberVisibleReading\(\);\s+if \(scrollFrame\)/);
});

test("initial negotiated Rust resync marks only its own single successful latest raw page",async()=>{
  const source=await readFile(new URL("../src/native/conversation.ts",import.meta.url),"utf8");
  const resync=source.slice(source.indexOf("async function resync()"),source.indexOf("function scheduleResync()"));
  assert.match(source,/awaitingAck\.value&&sameReadingOpen\(opening\)&&opening\.ws===wsEpoch&&\s+typeof frame\.payload\.cursor_generation==="string"/);
  assert.match(resync,/const firstBaseline=readingBaseline;\s+readingBaseline=undefined;[\s\S]*?api\.messagePage\(/);
  assert.match(resync,/ws\.confirmCursorSnapshot\(\);[\s\S]*?if\(sameReadingOpen\(firstBaseline\)&&wsEpoch===firstBaseline\.ws\+1\)acceptReadingPage\(firstBaseline,page\.items\)/);
  assert.match(source,/onDisconnect:\(\)=>\{\s*if\(!current\(\)\)return;\s*invalidateReading\(\)/);
  assert.match(source,/frame\.event==="turn\.rolled_back"[^\n]+\{\s*invalidateReading\(true\)/);
});
