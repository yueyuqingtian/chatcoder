import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const {outputFiles}=await build({
  stdin:{contents:'export * from "./worktreeApplyIntent";',
    resolveDir:fileURLToPath(new URL("../src/core/",import.meta.url))},
  bundle:true,format:"esm",platform:"node",target:"es2022",write:false,
});
const {prepareWorktreeApply,worktreeApplyLeaseCurrent,classifyWorktreeApplyReceipt,worktreeApplyDrafts,
  withWorktreeApplyDraft,worktreeApplyDraftText,worktreeApplySurfaceCurrent}=
  await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

const preview_id="A".repeat(43);
const normal=(path,status="modified")=>({path,status,conflict:false,binary:false,needs_manual:false,
  merged:status==="deleted"?null:"automatic"});
const paths=["src/z.js","src/old.js","lib/a.js"];
const initial=[normal(paths[0]),normal(paths[1],"deleted"),normal(paths[2],"added")];
const lease=(files=initial,fields={},scope={})=>({
  id:12,direction:"to_main",repo:"",requestedAt:25,
  preview:{ok:true,has_conflict:false,direction:"to_main",files,preview_id,...fields},...scope,
});
const all=()=>new Set(paths);
const prepare=({owner=lease(),selected=all(),drafts={},now=31,current=true}={})=>
  prepareWorktreeApply(owner,selected,drafts,now,current);

test("an explicitly complete batch stays in out-of-order preview order and preserves the raw repo",()=>{
  const drafts={[paths[0]]:"actual\nmanual edit",[paths[1]]:"do not submit any deletion content"};
  const chosen=new Set([...paths].reverse());
  const result=prepare({selected:chosen,drafts});
  assert.equal(result.kind,"ready");
  assert.deepEqual(result.body,{preview_id,repo:"",direction:"to_main",files:[
    {path:paths[0],content:"actual\nmanual edit"},{path:paths[1],deleted:true},{path:paths[2],content:"automatic"},
  ]});
  assert.deepEqual([...chosen],[...paths].reverse());  // no latent check box changes
  drafts[paths[0]]="changed after confirmation";
  assert.equal(result.body.files[0].content,"actual\nmanual edit");
  assert.ok(Object.isFrozen(result.body.files[1]));
  assert.equal(prepare({owner:lease(initial,{}, {repo:"."})}).body.repo,".");
  assert.equal(prepare({owner:lease(initial,{}, {repo:"nested/member"})}).body.repo,"nested/member");
});

test("reserved JS property names are ordinary file names; draft edits neither disappear nor borrow inherited values",()=>{
  const names=["__proto__","constructor","toString","__v_raw"];
  const empty=worktreeApplyDrafts();
  const start={...lease(names.map(name=>normal(name)))};
  assert.equal(Object.getPrototypeOf(empty),null);
  assert.equal(worktreeApplyDraftText({}, "constructor", "automatic"),"automatic");
  let drafts=empty;
  for(const name of names)drafts=withWorktreeApplyDraft(drafts,name,"edited: "+name);
  assert.equal(Object.getPrototypeOf(drafts),null);
  assert.deepEqual(Object.keys(empty),[]);
  assert.equal(worktreeApplyDraftText(drafts,"__proto__","automatic"),"edited: __proto__");
  assert.deepEqual(prepare({owner:start,selected:new Set(names),drafts}).body.files,
    names.map(path=>({path,content:"edited: "+path})));
});

test("use the confirmation-opening epoch even if a modal overlay went away again",()=>{
  const beforeConfirm=3;
  assert.equal(worktreeApplySurfaceCurrent(beforeConfirm,3,true),true);
  assert.equal(worktreeApplySurfaceCurrent(beforeConfirm,3,false),false);
  assert.equal(worktreeApplySurfaceCurrent(beforeConfirm,4,false),false);
  assert.equal(worktreeApplySurfaceCurrent(beforeConfirm,5,true),false);
});

test("partial or foreign selection and invalid current preview cannot produce a body",()=>{
  for(const selected of [new Set(),new Set(paths.slice(0,2)),new Set([...paths,"neighbor"]),new Set([paths[0],paths[1],"foreign"])])
    assert.deepEqual(prepare({selected}),{kind:"selection"});
  for(const options of [
    {current:false},{now:24},{now:900025},{owner:lease(initial,{}, {id:0})},
    {owner:lease(initial,{}, {repo:"../neighbor"})},
  ]) assert.deepEqual(prepare(options),{kind:"stale"});
  assert.equal(worktreeApplyLeaseCurrent(lease(),900024,true),true);
  assert.equal(worktreeApplyLeaseCurrent(lease(),900025,true),false);
  for(const fields of [{preview_id:"fake"},{preview_id:"!".repeat(43)},{direction:"from_main"},{ok:false},
    {apply_disabled:"server veto"}]) assert.deepEqual(prepare({owner:lease(initial,fields)}),{kind:"no-ticket"});
});

test("reject malformed, ambiguous and unsupported paths/files without dropping only the offending rows",()=>{
  const malformed=[
    {...initial[0],binary:true},{...initial[0],needs_manual:true},{...initial[0],conflict:true},
    {...initial[0],binary:"false"},{...initial[0],needs_manual:undefined},
    {...initial[0],status:"renamed"},{...initial[0],status:"copied"},null,
    ...["src/old.js","SRC/OLD.JS","lib","../escaped","dir//file","dir/./file","/absolute","C:/absolute",
      "dir\\alias","dir/aux.txt","dir/com¹.ts","dir/.env.local","dir/.GIT/config","dir/.chatcoder/a","dir/LIKELY~1",
      "dir/trailing. ","dir/x\u000a.js"].map(path=>normal(path)),
  ];
  for(const row of malformed){
    const owner=lease([row,initial[1],initial[2]]);
    assert.equal(prepare({owner,selected:new Set(owner.preview.files.map(f=>f?.path))}).kind,"unsupported");
  }
  assert.equal(prepare({owner:lease([normal("lib/é"),normal("lib/e\u0301")]),
    selected:new Set(["lib/é","lib/e\u0301"])}).kind,"unsupported");
  assert.equal(prepare({owner:lease(initial,{has_conflict:true})}).kind,"unsupported");
  assert.equal(prepare({drafts:{unknown:"old scope"}}).kind,"unsupported");
});

test("editing stays local: empty, incompatible text and oversized edits cannot consume the preview",()=>{
  for(const text of ["",null,3,"a\0b","good\r======= marker","good\n\ufeff<<<<<<< branch","\ud800"])
    assert.deepEqual(prepare({drafts:{[paths[0]]:text}}),{kind:"content"});
  assert.deepEqual(prepare({drafts:{[paths[0]]:"汉".repeat(700000)}}),{kind:"too-large"});
  assert.equal(prepare({drafts:{[paths[0]]:"  \n"}}).body.files[0].content,"  \n");
});

test("verify only known committed names; do not claim malformed or no-op responses wrote anything",()=>{
  const intent=prepare();
  const read=value=>classifyWorktreeApplyReceipt(value,intent);
  assert.deepEqual(read({ok:true,committed:false,written:[]}),{kind:"no-commit"});
  assert.deepEqual(read({ok:true,committed:true,written:[paths[2]]}),{kind:"committed",written:[paths[2]]});
  assert.deepEqual(read({ok:true,committed:true,written:[paths[2],paths[0],paths[1]]}),
    {kind:"committed",written:[paths[2],paths[0],paths[1]]});
  for(const value of [null,{}, {ok:true,written:paths},{ok:false,committed:false,written:[]},
    {ok:true,committed:true,written:[]},{ok:true,committed:false,written:[paths[0]]},
    {ok:true,committed:true,written:[paths[0],paths[0]]},{ok:true,committed:true,written:["outside"]},
    {ok:true,committed:true,written:["SRC/Z.JS"]},{ok:true,committed:true,written:[{path:paths[0]}]},
    {ok:true,committed:"true",written:paths},{ok:true,committed:true,written:paths,unknown:"new receipt"},
  ]) assert.deepEqual(read(value),{kind:"unknown"});
});
