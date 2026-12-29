/** Source-only V62 cases. No real process, network, directory or Git is used by the fixture. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const raw=readFileSync(new URL("../src/core/worktreeDirectory.ts",import.meta.url),"utf8");
const {code}=transformSync(raw,{loader:"ts",format:"esm",target:"es2022"});
const {directoryEntries,directoryOwner,directoryRowWitness,formalWorktreeView,observeDirectoryModal,
  requestDirectory,sameDirectoryOwner,trustedDirectoryClick}=
  await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

const root="D:/isolated/Tree";
const parent={id:3,path:"D:/isolated/Main",archived:false,is_worktree:false};
const tree={id:11,path:"D:\\isolated\\Tree",parent_project_id:3,parent_path:"D:/isolated/Main"};
const row={id:11,path:root,is_worktree:true,archived:false,parent_project_id:3};
const main={id:12,project_id:11,status:"active",side_parent_id:null,side_kind:null,
  fork_parent_id:null,fork_info:null,worktree_path:null};
const origin={tree,parent,stillListed:()=>true};
const state={profile:{isolated:true,checkModels:true,git:false},route:"settings",settingsTab:"worktrees",
  projectId:11,sessionId:12,loading:false,commands:false,projects:[parent,row],sessions:[main,{...main,id:22}]};
const source=directoryOwner(state,true,origin);
const entry=(name,type="dir")=>({name,type,path:root+"/"+name,children:null});
const packet={path:root,children:[entry("docs"),entry("<markup>","file")]};

test("只认正式隔离主窗口，且只能用已经选定并加载的主会话和已登记工作树",()=>{
  const formal={protocol:"chatcoder-ui:",host:"workspace",pathname:"/index.html"};
  assert.ok(formalWorktreeView(formal,()=>{}));
  assert.ok(!formalWorktreeView({...formal,protocol:"http:"},()=>{}));
  assert.ok(!formalWorktreeView({...formal,host:"microapp"},()=>{}));
  assert.ok(!formalWorktreeView(formal,undefined));
  assert.deepEqual(source,{project:11,session:12,root,parent:3,parentPath:parent.path});
  assert.equal(directoryOwner(state,false,origin),undefined);
  assert.equal(directoryOwner(state,true,{...origin,stillListed:()=>false}),undefined);
  for(const patch of [
    {profile:{...state.profile,checkModels:false}}, {loading:true},{sessionId:null},{projectId:3},
    {settingsTab:"memory"},{commands:true},{commands:undefined},{projects:[{...parent,archived:true},row]},
    {projects:[parent,{...row,path:"D:/isolated/tree"}]},
    {projects:[parent,{...row,is_worktree:false}]},{projects:[parent,row,row]},
    {sessions:[{...main,id:22}]},{sessions:[main,main]},{sessions:[{...main,status:"archived"}]},
    {sessions:[{...main,project_id:3}]},{sessions:[{...main,side_parent_id:9}]},
    {sessions:[{...main,side_kind:"sub"}]},{sessions:[{...main,fork_parent_id:9}]},
    {sessions:[{...main,fork_info:{source_session_id:9}}]},{sessions:[{...main,worktree_path:""}]},
    {sessions:[{...main,side_kind:undefined}]},
  ]) assert.equal(directoryOwner({...state,...patch},true,origin),undefined);
  assert.ok(!sameDirectoryOwner(source,{...source,session:22}));
});

test("只保精确 canonical 父目录和直属名；空目录有效、冒充与别名都拒",()=>{
  const legitimate=[entry("docs"),entry("notes <3.txt","file")];
  assert.throws(()=>directoryEntries({path:root,children:legitimate},root)); // invalid Windows name
  assert.deepEqual(directoryEntries({path:root,children:[entry("docs"),entry("notes.txt","file")]},root),[
    {kind:"dir",name:"docs",path:root+"/docs"},{kind:"file",name:"notes.txt",path:root+"/notes.txt"},
  ]);
  assert.deepEqual(directoryEntries({path:root,children:[]},root),[]);
  for(const invalid of [
    {...packet,path:"D:/isolated/tree"}, {...packet,path:root+"/."},
    {path:root,children:[entry("docs"),entry("Docs")]},
    {path:root,children:[{...entry("docs"),path:root+"/DOCS"}]},
    {path:root,children:[{...entry("docs"),path:root+"/nested/docs"}]},
    {path:root,children:[{...entry("docs"),children:[entry("hidden")]}]},
    ...[".", "..", ".git", "d:", "child/", "CON.txt", "CoN .txt", "LPT².txt", "COM¹ .log", "trailing.", "trailing "]
      .map(name=>({path:root,children:[entry(name)]})),
  ]) assert.throws(()=>directoryEntries(invalid,root));
});

test("实际分页 A→B→A 一旦观察到离页，即使同一对象仍在全表也不复活",()=>{
  let visiblePage=[tree];
  const whole=[tree,{...tree,id:99}];
  const stillListed=directoryRowWitness(()=>whole.includes(tree)&&visiblePage.includes(tree));
  const clicked={...origin,stillListed};
  assert.ok(directoryOwner(state,true,clicked));
  visiblePage=[whole[1]];
  assert.equal(directoryOwner(state,true,clicked),undefined); // synchronous UI check
  visiblePage=[tree];
  assert.equal(directoryOwner(state,true,clicked),undefined);
  assert.ok(directoryOwner(state,true,{...origin,stillListed:directoryRowWitness(()=>visiblePage.includes(tree))}));
});

function modalFixture(){
  const doc=Object.assign(new EventTarget(),{visibilityState:"visible"});
  let changes,hit;
  class Box {
    ownerDocument=doc;
    isConnected=true;
    parentElement=null;
    blocked=false;
    disabled=false;
    constructor(parent,dialog=false){this.parentElement=parent;this.dialog=dialog;}
    matches(){return this.disabled;}
    contains(target){for(let el=target;el;el=el.parentElement)if(el===this)return true;return false;}
    closest(selector){
      for(let el=this;el;el=el.parentElement){
        if(selector.startsWith("[role")?el.dialog:el.blocked)return el;
      }
      return null;
    }
    getClientRects(){return [this.getBoundingClientRect()];}
    getBoundingClientRect(){return {left:10,right:200,top:10,bottom:200};}
  }
  doc.defaultView=Object.assign(new EventTarget(),{HTMLElement:Box,innerWidth:1000,innerHeight:800,
    getComputedStyle:()=>({display:"block",visibility:"visible",pointerEvents:"auto"}),
    MutationObserver:class{
      records=[]; observed=[];
      constructor(notify){this.notify=notify;changes=this;}
      observe(target,options){this.observed.push({target,options});}
      takeRecords(){return this.records.splice(0);}
      disconnect(){this.records=[];}
    },
  });
  const outer=new Box(null),dialog=new Box(outer,true),root=new Box(dialog),button=new Box(root),behind=new Box(outer);
  hit=button;
  doc.elementFromPoint=()=>hit;
  const click=(currentTarget=button,isTrusted=true)=>({type:"click",isTrusted,currentTarget,defaultPrevented:false});
  return {doc,root,button,behind,dialog,click,getChanges:()=>changes,cover(){hit=behind;}};
}

test("新读取只接受当前已挂载且交互的原生用户点击；不会借背景列表按钮",()=>{
  const {button,behind,root,click,cover}=modalFixture();
  assert.ok(trustedDirectoryClick(click(),root));
  assert.ok(!trustedDirectoryClick(click(button,false),root));
  assert.ok(!trustedDirectoryClick(click(behind),root));
  button.isConnected=false;
  assert.ok(!trustedDirectoryClick(click(),root));
  button.isConnected=true;button.disabled=true;
  assert.ok(!trustedDirectoryClick(click(),root));
  button.disabled=false;root.blocked=true;
  assert.ok(!trustedDirectoryClick(click(),root));
  root.blocked=false;cover();
  assert.ok(!trustedDirectoryClick(click(),root));
});

test("同任务 inert 开合、换文档可见性和遮罩都撤，仅观察当前 modal 祖先，不借原列表",()=>{
  const f=modalFixture();let closes=0;
  const tracked=observeDirectoryModal(f.root,()=>closes++);
  assert.ok(tracked.current());
  assert.ok(f.getChanges().observed.every(({target,options})=>target!==f.behind&&!options.subtree));
  f.root.blocked=true;f.root.blocked=false; // final geometry is still visible
  const rec={type:"attributes",target:f.root,attributeName:"inert"};
  f.getChanges().records.push(rec,rec);
  assert.ok(!tracked.current()); // must drain before MO microtask as well as on callback
  assert.equal(closes,1);
  const again=observeDirectoryModal(f.root,()=>closes++);
  f.doc.visibilityState="hidden";
  f.doc.dispatchEvent(new Event("visibilitychange"));
  f.doc.visibilityState="visible";
  assert.ok(!again.current());
  const covered=observeDirectoryModal(f.root,()=>closes++);
  f.cover();
  assert.ok(!covered.current());
  assert.equal(closes,3);
});

test("只有精确的单层 GET；等待解析端口时失效、后到包或超范围不得发读或显示",async()=>{
  let allow=true, release;
  let emits=0;
  const sent=[];
  const response=()=>new Response(JSON.stringify({path:root,children:[entry("docs")]}),
    {headers:{"content-type":"application/json"}});
  const send=async(url,init)=>{
    sent.push([url,init.method,init.redirect,init.cache]);return response();
  };
  const controller=new AbortController();
  const resolved=()=>new Promise(resolve=>release=resolve);
  const late=requestDirectory(source,root,controller.signal,()=>allow,resolved,send);
  allow=false;release("http://127.0.0.1:12345/api");
  assert.equal(await late,undefined);
  assert.deepEqual(sent,[]);
  allow=true;
  const base=async()=>"http://127.0.0.1:12345/api";
  assert.equal(await requestDirectory(source,"D:/isolated/Tree-sibling",controller.signal,()=>true,base,send),undefined);
  assert.equal(await requestDirectory(source,root,controller.signal,()=>true,async()=>"https://invalid.example/api",send),undefined);
  const rows=await requestDirectory(source,root,controller.signal,()=>true,base,send);
  assert.deepEqual(rows,[{kind:"dir",name:"docs",path:root+"/docs"}]);
  const [url,verb,redirect,cache]=sent[0], parsed=new URL(url);
  assert.deepEqual([redirect,cache],["error","no-store"]);
  assert.equal(parsed.pathname,"/api/preview/children");
  assert.equal(verb,"GET");
  assert.deepEqual(Object.fromEntries(parsed.searchParams),
    {source:"project",session_id:"12",project_id:"11",path:root,depth:"1",show_hidden:"false"});

  let releaseReply;
  const reply=new Promise(resolve=>releaseReply=resolve);
  const old=requestDirectory(source,root,controller.signal,()=>allow,base,()=>{
    emits++;return reply;
  });
  await Promise.resolve();
  assert.equal(emits,1);
  controller.abort();releaseReply(response());
  assert.equal(await old,undefined);

  const newController=new AbortController();
  await assert.rejects(requestDirectory(source,root,newController.signal,()=>true,base,
    async()=>new Response("x".repeat(1024*1024+1),{headers:{"content-type":"application/json"}})));
  let noFallback=0;
  await assert.rejects(requestDirectory(source,root,newController.signal,()=>true,base,async()=>{
    noFallback++;return new Response("old service",{status:404});
  }));
  assert.equal(noFallback,1);
});
