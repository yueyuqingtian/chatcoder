import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {test} from "node:test";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const {outputFiles}=await build({
  stdin:{contents:'export * from "./savedToolEdit"; export * from "./savedToolEditView";',
    resolveDir:fileURLToPath(new URL("../src/native-stream/",import.meta.url))},
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022",
});
const {savedToolProof,savedToolTurn,matchesSavedToolCall,readSavedToolDiff,observeSavedToolCard}=
  await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const result={
  id:190,session_id:9,turn_id:51,thread_id:null,sender_type:"agent",msg_type:"tool_result",
  content:{tool:"editor_apply_diff",call_key:"editor-call",ok:true,change_stat:{path:"src\\note.ts"}},
};
const complete={id:51,session_id:9,status:"completed",inherited:false,completed_at:"2026-01-01T00:00:00Z"};
const base={
  basis:"saved_tool_edit",version:1,session_id:9,turn_id:51,message_id:190,
  call_key:"editor-call",path:"src/note.ts",action:"modified",truncated:false,additions:1,deletions:1,
  lines:[{type:"ctx",text:"surrounding",old_no:1,new_no:null},
    {type:"del",text:"before",old_no:2,new_no:null},
    {type:"add",text:"after",old_no:null,new_no:2}],
};

test("only an accepted exact REST row supplies a candidate; context and matching clones cannot",()=>{
  const memory=savedToolProof();
  const row=structuredClone(result);
  memory.note([row],14);
  assert.equal(memory.target(row),undefined);
  memory.note([row,structuredClone(row)],9);
  assert.equal(memory.target(row),undefined);
  memory.note([row],9);
  assert.equal(memory.target(row).path,"src/note.ts");
  assert.equal(memory.target(structuredClone(row)),undefined);
  for(const changed of [
    {...row,thread_id:3},{...row,thread_id:undefined},{...row,sender_type:"tool"},
    {...row,content:{...row.content,tool:"apply_patch"}},{...row,content:{...row.content,ok:false}},
    {...row,content:{...row.content,change_stat:undefined,args:{path:"src/note.ts"}}},
    {...row,content:{...row.content,call_key:""}},
    {...row,content:{...row.content,fork_history:{source:99}}},
    ...["C:/repo/src/note.ts","/repo/src/note.ts","base/../src/note.ts","src/./note.ts",
      "src/note.ts:alternate","src/note.ts.","src/.GIT/config","src/.chatcoder/file","src/.env.local",
      "src/CON.txt","src/HIDDEN~1/file","\t./src/note.ts"].map(path=>({...row,content:{...row.content,change_stat:{path}}})),
  ]){
    memory.note([changed],9);
    assert.equal(memory.target(changed),undefined);
  }
  const lexical={...row,content:{...row.content,change_stat:{path:"  ././src\\//note.ts  "}}};
  memory.note([lexical],9);
  assert.equal(memory.target(lexical).path,"src/note.ts");
  row.content.call_key="other";
  assert.equal(memory.target(row),undefined);
  row.content.call_key="editor-call";
  memory.clear();
  assert.equal(memory.target(row),undefined);
});

test("a present call header is the exact agent tool; a page may contain the saved result independently",()=>{
  const holder=savedToolProof(); holder.note([result],9);
  const target=holder.target(result);
  const first={...result,id:189,msg_type:"tool_call",content:{call_key:"editor-call",tool:"editor_apply_diff"}};
  assert.equal(matchesSavedToolCall(undefined,target),true);
  assert.equal(matchesSavedToolCall(first,target),true);
  for(const other of [
    result,{...first,sender_type:"user"},{...first,thread_id:3},{...first,session_id:8},{...first,turn_id:50},
    {...first,content:{...first.content,call_key:"another"}},
    {...first,content:{...first.content,tool:"fs_read"}},
    {...first,content:{...first.content,tool:undefined}},
  ]) assert.equal(matchesSavedToolCall(other,target),false);
});

test("only a finished non-inherited matching turn can be read",()=>{
  const holder=savedToolProof();
  holder.note([result],9);
  const target=holder.target(result);
  for(const status of ["completed","failed","cancelled","interrupted"])assert.equal(savedToolTurn({...complete,status},target),true);
  for(const turn of [
    {...complete,status:"running"},{...complete,status:"rolled_back"},{...complete,completed_at:null},
    {...complete,inherited:true},{...complete,inherited:undefined},{...complete,session_id:99},
    {...complete,id:88},{...complete,has_write_records:false},
  ])assert.equal(savedToolTurn(turn,target),false);
});

test("require exact versioned historical identity, path, line semantics and real counts",()=>{
  const holder=savedToolProof(); holder.note([result],9);
  const read=input=>readSavedToolDiff(input,holder.target(result));
  assert.equal(read(base).lines[0].new_no,null);
  assert.equal(read({...base,path:"src\\note.ts"}),undefined);
  assert.equal(read({...base,truncated:true,additions:2}).truncated,true);
  for(const value of [
    {...base,basis:"live"},{...base,version:2},{...base,session_id:"9"},{...base,session_id:8},
    {...base,turn_id:52},{...base,message_id:191},{...base,call_key:"editor-call "},{...base,path:"SRC/note.ts"},
    {...base,path:"src/./note.ts"},{...base,path:"C:/project/src/note.ts"},{...base,path:"src/different.ts"},
    {...base,before:"fake",after:"fake",lines:undefined},{...base,action:"added"},{...base,truncated:"true"},
    {...base,additions:2},{...base,deletions:-1},{...base,lines:[],truncated:true},
    {...base,lines:[...base.lines,{type:"add",text:"unreliable",old_no:1,new_no:3}]},
    {...base,lines:[{...base.lines[0],new_no:2},...base.lines.slice(1)]},
    {...base,lines:[{...base.lines[0],text:"字".repeat(87382)},...base.lines.slice(1)]},
    {...base,lines:Array.from({length:1025},()=>base.lines[0])},
  ])assert.equal(read(value),undefined);
});

test("visible owner is withdrawn after same-task collapse, offscreen scroll, or inert ABA",t=>{
  const originals=Object.fromEntries(["window","HTMLDetailsElement","MutationObserver","IntersectionObserver"].map(key=>[key,globalThis[key]]));
  t.after(()=>{Object.assign(globalThis,originals);});
  let edge=20,main,flows;
  const rect=(top,bottom)=>({top,bottom,left:0,right:400});
  class Details extends EventTarget {
    open=true; isConnected=true; hidden=false; inert=false;
    getBoundingClientRect(){return rect(edge,edge+20);}
    closest(selector){return selector===".ntr-flow"?flows:null;}
    get parentElement(){return flows;}
  }
  class Flow extends EventTarget {
    hidden=false;inert=false;parentElement=null;
    getBoundingClientRect(){return rect(0,300);}
  }
  globalThis.HTMLDetailsElement=Details;
  globalThis.window=Object.assign(new EventTarget(),{innerHeight:500,innerWidth:500});
  globalThis.MutationObserver=class{
    records=[];
    constructor(){main=this;}
    observe(){}
    disconnect(){}
    takeRecords(){return this.records.splice(0);}
  };
  globalThis.IntersectionObserver=class{
    constructor(){}
    observe(){}
    disconnect(){}
    takeRecords(){return [];}
  };
  flows=new Flow();
  const card=new Details();
  let leaves=0;
  const lease=observeSavedToolCard(card,()=>leaves++);
  assert.equal(lease.current(),true);
  // It is open again by dispatch; the earlier mutation still permanently revokes this request.
  main.records.push({attributeName:"open"},{attributeName:"open"});
  assert.equal(lease.current(),false);
  assert.equal(leaves,1);
  const second=observeSavedToolCard(card,()=>leaves++);
  edge=400;flows.dispatchEvent(new Event("scroll"));edge=20;
  assert.equal(second.current(),false);
  assert.equal(leaves,2);
  const third=observeSavedToolCard(card,()=>leaves++);
  main.records.push({attributeName:"inert"},{attributeName:"inert"});
  assert.equal(third.current(),false);
  assert.equal(leaves,3);
  card.open=false;
  assert.equal(observeSavedToolCard(card,()=>leaves++),undefined);
});
