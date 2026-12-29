/** plan-20261223-changes-notice：变更清单的行数解析（老版 list_turn_changes 的口径）。
 *  只验证解析与守卫：后端给的 additions/deletions 要原样落到卡片，缺失或异常一律记 null（不臆造零行）。 */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {test} from "node:test";

const {build}=createRequire(import.meta.resolve("vite"))("esbuild");
const {outputFiles}=await build({
  entryPoints:[fileURLToPath(new URL("../src/native-stream/turnChanges.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022",
  plugins:[{name:"turn-changes-api",setup(esbuild){
    esbuild.onResolve({filter:/client\/src\/api\/client\.transport$/},()=>({path:"api",namespace:"tc-test"}));
    esbuild.onLoad({filter:/.*/,namespace:"tc-test"},()=>({
      contents:"export const get = (...a) => globalThis.__turnChanges.get(...a);",
    }));
  }}],
});
const {turnChangesReader}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

const turn={id:5,session_id:9,inherited:false,completed_at:"2026-01-01T00:00:00Z",status:"completed"};
const scope={route:"chat",full:false,sessionId:9,projectId:3,
  sessions:[{id:9,project_id:3,status:"active",side_parent_id:null,side_kind:null}],
  projects:[{id:3,archived:false,path:"D:/proj"}]};

test("change manifest keeps per-file additions and deletions from the backend",async()=>{
  globalThis.__turnChanges={get:async()=>({kind:"saved-turn-changes-v1",turn_id:5,session_id:9,project_id:3,
    complete:true,unrecorded:false,record_count:3,files:[
      {path:"a.ts",action:"modified",additions:3,deletions:1},
      {path:"b.ts",action:"added",additions:"x",deletions:-1},
      {path:"c.ts",action:"deleted"},
    ]})};
  const reader=turnChangesReader(scope,()=>[turn],()=>true,()=>1,()=>1);
  const value=await reader.read(turn,new AbortController().signal);
  assert.deepEqual(value.files.map(f=>[f.path,f.action,f.additions,f.deletions]),[
    ["a.ts","modified",3,1],
    ["b.ts","added",null,null],
    ["c.ts","deleted",null,null],
  ]);
});

test("change manifest still rejects unknown shapes",async()=>{
  globalThis.__turnChanges={get:async()=>({kind:"saved-turn-changes-v1",turn_id:5,session_id:9,project_id:3,
    complete:true,unrecorded:false,record_count:1,files:[{path:"a.ts",action:"rewritten"}]})};
  const reader=turnChangesReader(scope,()=>[turn],()=>true,()=>2,()=>1);
  assert.equal(await reader.read(turn,new AbortController().signal),null);
});
