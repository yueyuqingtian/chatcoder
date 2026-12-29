/** Dedicated V67 fixtures. All HTTP and restore records are synthetic. */
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const root=fileURLToPath(new URL("../..",import.meta.url));
const {outputFiles}=await build({
  stdin:{contents:'export * from "./frontend/src/core/archive.ts"; export * from "./frontend/src/core/archiveRestoreTransport.ts";',
    resolveDir:root,sourcefile:"v67-archive-restore.ts",loader:"ts"},
  bundle:true,write:false,format:"esm",platform:"node",target:"es2022",
});
const compiled="data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64");
const {archiveRows,verifyArchiveRestores,canOpenRestoredSession}=await import(compiled);

const birth="2026-12-19 04:00:01";
const project=(id,parent_project_id=null)=>({id,name:"Pro "+id,path:"D:/synthetic/"+id,archived:true,created_at:birth,parent_project_id});
const session=(id,project_id=null)=>({id,title:"Chan "+id,status:"archived",created_at:birth,project_id,side_parent_id:null});
const active=s=>({...s,status:"active"});
const unarchive=p=>({...p,archived:false});
const simplify=x=>x;
const current=(controller=new AbortController())=>({current:()=>!controller.signal.aborted,signal:controller.signal});

test("archive restore requires exact successful PATCH and affirmative fresh rows",async()=>{
  const original={projects:[project(7)],sessions:[session(7,7),session(8),session(9),session(10),session(11),session(12)]};
  let sent=[], reads=0;
  const fresh={projects:[unarchive(original.projects[0])],
    sessions:[active(original.sessions[0]),active(original.sessions[1]),active(original.sessions[2]),
      {...active(original.sessions[4]),created_at:"replacement"},
      active(original.sessions[5]),active(original.sessions[5])]};
  const receipt=await verifyArchiveRestores(original,archiveRows(original,simplify),{
    async restore(item){
      sent.push(item.key);
      if (item.id===8) return {ok:true}; // not a ProjectOut/SessionOut
      if (item.id===9) throw Error("unknown transport");
      return item.project?unarchive(original.projects[0]):active(original.sessions.find(s=>s.id===item.id));
    },
    async readRestore(){++reads;return fresh;},
  },current());
  assert.deepEqual([...receipt.confirmed.keys()].sort(),["p7","s7"]);
  assert.deepEqual([...receipt.unknown].sort(),["s10","s11","s12","s8","s9"]);
  assert.equal(receipt.display,undefined); // duplicate rows cannot be reused as a display snapshot.
  assert.equal(new Set(sent).size,sent.length);
  assert.equal(reads,1);
  assert.equal(receipt.openable.has("s7"),true);
  const restored=receipt.confirmed.get("s7");
  assert.equal(canOpenRestoredSession(restored,fresh.projects,[fresh.sessions[0]]),true);
  assert.equal(canOpenRestoredSession(restored,[{...fresh.projects[0],path:"D:/replacement"}],[fresh.sessions[0]]),false);
  assert.equal(canOpenRestoredSession(restored,fresh.projects,[{...fresh.sessions[0],created_at:"new"}]),false);
});

test("a genuinely unbound main-session remains unbound; wrong project/birth and missing source never send",async()=>{
  const original={projects:[],sessions:[session(1),{...session(2),side_parent_id:1},{...session(3),created_at:null}]};
  const sent=[];
  const out=await verifyArchiveRestores(original,archiveRows(original,simplify),{
    async restore(item){sent.push(item.key);return active(original.sessions[0]);},
    async readRestore(){return {projects:[],sessions:[active(original.sessions[0])]};},
  },current());
  assert.deepEqual(sent,["s1"]);
  assert.deepEqual([...out.unknown],["s2","s3"]);
  assert.equal(out.openable.has("s1"),true);
  assert.equal(canOpenRestoredSession(out.confirmed.get("s1"),[],[{...active(original.sessions[0]),project_id:7}]),false);
});

test("stale or ABA page stops new dispatch and ignores responses already in flight",async()=>{
  const original={projects:[],sessions:Array.from({length:11},(_,at)=>session(at+1))};
  const owner=new AbortController(), started=[];
  let release;
  const latch=new Promise(r=>{release=r;});
  let reads=0;
  const pending=verifyArchiveRestores(original,archiveRows(original,simplify),{
    async restore(item){started.push(item.id);await latch;return active(original.sessions[item.id-1]);},
    async readRestore(){++reads;return original;},
  },current(owner));
  assert.deepEqual(started,[1,2,3]); // original concurrency ceiling.
  owner.abort(); // identity returns numerically to A later, its old lease stays revoked.
  let replacementCalls=0;
  const replacement={projects:[],sessions:[session(27)]};
  const next=verifyArchiveRestores(replacement,archiveRows(replacement,simplify),{
    async restore(){++replacementCalls;return active(replacement.sessions[0]);},
    async readRestore(){return {...replacement,sessions:[active(replacement.sessions[0])]};},
  },current());
  assert.equal(replacementCalls,0);
  release();
  assert.equal(await pending,undefined);
  assert.deepEqual(started,[1,2,3]);
  assert.equal(reads,0);
  assert.equal((await next).confirmed.has("s27"),true);
  assert.equal(replacementCalls,1);
});

test("guard is checked after transport resolves its base and independent GET is one no-store round",async()=>{
  const origWindow=globalThis.window,origFetch=globalThis.fetch;
  let resolve;
  const port=new Promise(r=>{resolve=r;});
  globalThis.window={chatcoderAPI:{getBackendPort:()=>port}};
  const calls=[];
  globalThis.fetch=async (url,init)=>{
    calls.push({url,init});
    return new Response("[]",{status:200,headers:{"content-type":"application/json"}});
  };
  try {
    const {archiveRestoreTransport}=await import(compiled+"#synthetic-e2e");
    const abort=new AbortController(), access=current(abort);
    const intent={project:false,id:9,key:"s9",title:"fixture",created:birth,projectId:null};
    const pending=archiveRestoreTransport.restore(intent,access);
    abort.abort();resolve(12973);
    await assert.rejects(pending,{name:"PatchNotSent"});
    assert.equal(calls.length,0);
    await archiveRestoreTransport.restore(intent,current());
    await archiveRestoreTransport.readRestore(current());
    assert.equal(calls.length,3);
    assert.equal(calls[0].init.method,"PATCH");
    assert.deepEqual(JSON.parse(calls[0].init.body),{status:"active"});
    assert.equal(calls[0].init.redirect,"error");
    assert.deepEqual(calls.slice(1).map(c=>c.url.split("/api/")[1]),["projects?include_archived=true","sessions?include_archived=true"]);
    assert.ok(calls.slice(1).every(c=>c.init.cache==="no-store"&&c.init.redirect==="error"));
  } finally {
    globalThis.fetch=origFetch;
    if(origWindow===undefined)delete globalThis.window;else globalThis.window=origWindow;
  }
});
