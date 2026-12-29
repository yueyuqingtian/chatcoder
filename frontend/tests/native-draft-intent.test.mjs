import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const {outputFiles}=await build({
  stdin:{contents:'export * from "./landing"; export {nextTick,shallowReactive} from "vue";',
    resolveDir:fileURLToPath(new URL("../src/native-desk/",import.meta.url))},
  bundle:true,write:false,format:"esm",platform:"node",target:"es2022",
});
const {insertHomeDraft,insertCommandDraft,canInsertCommandDraft,draftCommandChoice,bindDraftComposer,nextTick,shallowReactive}=
  await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

function harness(t,route="home",sessionId=null){
  const original=[globalThis.HTMLElement,globalThis.MutationObserver];
  const observers=new Set();
  class Observer {
    records=[];nodes=new Set();
    constructor(){observers.add(this);}
    observe(node){this.nodes.add(node);}
    takeRecords(){return this.records.splice(0);}
    disconnect(){observers.delete(this);}
  }
  class Element extends EventTarget{
    attrs=new Map(); disabled=false;readOnly=false;isConnected=true;
    constructor(doc,selectors,parentElement=null){
      super();this.ownerDocument=doc;this.selectors=new Set(selectors);this.parentElement=parentElement;
    }
    matches(value){return value.split(",").some(key=>this.selectors.has(key));}
    closest(value){for(let node=this;node;node=node.parentElement)if(node.matches(value))return node;return null;}
    contains(node){for(let parent=node;parent;parent=parent.parentElement)if(parent===this)return true;return false;}
    getAttribute(name){return this.attrs.get(name)??null;}
    getBoundingClientRect(){return {left:10,top:10,right:200,bottom:150};}
    getClientRects(){return [this.getBoundingClientRect()];}
    focus(){this.ownerDocument.focused.push(this);this.ownerDocument.activeElement=this;}
  }
  globalThis.HTMLElement=Element;globalThis.MutationObserver=Observer;
  const doc=Object.assign(new EventTarget(),{
    visibilityState:"visible",hit:null,focused:[],activeElement:null,elementFromPoint(){return this.hit;},
    defaultView:Object.assign(new EventTarget(),{innerWidth:550,innerHeight:500,
      getComputedStyle(){return {display:"block",visibility:"visible",pointerEvents:"auto"};}}),
  });
  const el=(selectors,parent)=>new Element(doc,selectors,parent);
  const scope=shallowReactive({route,sessionId,projectId:1,settingsTab:"general",commands:false,full:false,profile:undefined,
    projects:[{id:1,path:"D:/project",archived:false},{id:2,path:"D:/neighbor",archived:false}],
    sessions:sessionId===null?[]:[{id:sessionId,project_id:1,status:"active",side_parent_id:null,side_kind:null}],
  });
  const shell=el(['[data-native-shell="vue"]']);shell.attrs.set("data-route",route);
  const center=el([],shell),main=el(["main.app-main"],center);
  const home=el([".wb-home"],main),chat=el([".native-chat"],main);
  const examples=el(['[data-plugin="task-starters"]'],home),sample=el(["button"],examples);
  const modal=el([".n-modal-container"]),command=el([".desk-command"],modal),option=el(["[role='option']"],command);
  const keyboard=el(["input.cmd-center-input"],command);
  const registered=[];
  const draft={text:"original",files:["notes.txt"],references:["x"]};
  const write=[];
  function bind(want=scope.sessionId,root=want===null?home:chat){
    const group=el([".native-composer"],root),field=el([],group);
    const unbind=bindDraftComposer(scope,{field,session:()=>want,read:()=>draft.text,
      write:text=>{draft.text=text;write.push(text);}});
    doc.hit=field;registered.push(unbind);
    return {field,unbind};
  }
  const event=(node,extra={})=>({type:"click",isTrusted:true,currentTarget:node,...extra});
  const flag=(node,name,value)=>{
    if(value)node.selectors.add("["+name+"]");
    else node.selectors.delete("["+name+"]");
    for(const ob of observers)if(ob.nodes.has(node))ob.records.push({type:"attributes",attributeName:name});
  };
  const go=()=>{
    scope.commands=false;scope.full=false;scope.route=scope.sessionId===null?"home":"chat";
    shell.attrs.set("data-route",scope.route);
  };
  t.after(()=>{
    registered.forEach(close=>close());
    [globalThis.HTMLElement,globalThis.MutationObserver]=original;
  });
  return {doc,scope,center,home,chat,sample,modal,command,option,keyboard,bind,draft,write,event,flag,go,el};
}
const settled=async()=>{await nextTick();await nextTick();await nextTick();};

test("the Home example appends only to the main home draft and keeps attachments/references",async t=>{
  const h=harness(t),entry=h.bind();
  insertHomeDraft(h.scope,h.home,h.event(h.sample,{isTrusted:false}),"no");
  assert.deepEqual(h.write,[]);
  insertHomeDraft(h.scope,h.home,h.event(h.sample),"sample");
  await settled();
  assert.deepEqual(h.draft,{text:"original\nsample",files:["notes.txt"],references:["x"]});
  assert.deepEqual(h.doc.focused,[entry.field]);
  const duplicate=h.bind();
  insertHomeDraft(h.scope,h.home,h.event(h.sample),"ambiguous");
  assert.deepEqual(h.write,["original\nsample"]);
  duplicate.unbind();
});

test("Home append can finish, but its deferred focus cannot follow a changed project",async t=>{
  const h=harness(t);h.bind();
  insertHomeDraft(h.scope,h.home,h.event(h.sample),"sample");
  h.scope.projectId=2;h.scope.projectId=1;
  await settled();
  assert.deepEqual(h.write,["original\nsample"]);
  assert.deepEqual(h.doc.focused,[]);
});

test("Home appends without taking focus from an unrelated target seen before or after the click",async t=>{
  const h=harness(t),entry=h.bind();
  const other=h.el(["unrelated-input"]);
  h.doc.activeElement=other;
  insertHomeDraft(h.scope,h.home,h.event(h.sample),"first");
  await settled();
  assert.deepEqual(h.doc.focused,[]);
  h.doc.activeElement=entry.field;
  insertHomeDraft(h.scope,h.home,h.event(h.sample),"second");
  h.doc.activeElement=other;
  await settled();
  assert.deepEqual(h.write,["original\nfirst","original\nfirst\nsecond"]);
  assert.deepEqual(h.doc.focused,[]);
});

test("a stale rendered draft row never runs an unrelated ordinary action",()=>{
  const slash={draftText:"/plan "};
  const ordinary={draftText:undefined};
  assert.deepEqual(draftCommandChoice(slash,ordinary),{kind:"stale"});
  assert.deepEqual(draftCommandChoice(slash,undefined),{kind:"stale"});
  assert.deepEqual(draftCommandChoice(ordinary,slash),{kind:"stale"});
  assert.deepEqual(draftCommandChoice(slash,{...slash}),{kind:"stale"});
  assert.deepEqual(draftCommandChoice(slash,slash),{kind:"draft",text:"/plan "});
  assert.deepEqual(draftCommandChoice(ordinary,{...ordinary}),{kind:"ordinary"});
});

test("a trusted command applies once to the already mounted workspace with no navigation",async t=>{
  const h=harness(t,"chat",7),entry=h.bind();h.scope.commands=true;
  assert.equal(canInsertCommandDraft(h.scope),true);
  let closures=0;
  insertCommandDraft(h.scope,h.command,h.event(h.option),"/plan ",()=>{
    closures++;h.scope.commands=false;h.doc.hit=h.el([],h.modal);
  });
  await settled();
  assert.equal(closures,1);
  assert.equal(h.scope.route,"chat");
  assert.deepEqual(h.write,["original\n/plan "]);
  assert.deepEqual(h.doc.focused,[]); // Command work does not override normal modal focus restoration.
  assert.ok(entry.field);
  assert.deepEqual(h.draft.files,["notes.txt"]);
});

test("settings and an unmounted workspace cannot navigate, queue, or invoke even the dismiss callback",async t=>{
  const h=harness(t,"settings",7);h.scope.commands=true;
  let closures=0;
  const attempt=()=>insertCommandDraft(h.scope,h.command,h.event(h.option),"/plan ",()=>{closures++;h.go();h.bind();});
  assert.equal(canInsertCommandDraft(h.scope),false);
  assert.equal(attempt(),undefined);
  await settled();
  assert.equal(h.scope.route,"settings");
  h.scope.route="chat";
  assert.equal(canInsertCommandDraft(h.scope),false);
  assert.equal(attempt(),undefined);
  h.bind(7);
  await settled();
  assert.equal(closures,0);
  assert.deepEqual(h.write,[]);
  assert.deepEqual(h.doc.focused,[]);
});

test("keyboard source remains real and an existing composer cannot be replaced within the ticket",async t=>{
  const h=harness(t,"chat",7),entry=h.bind();h.scope.commands=true;h.doc.activeElement=h.keyboard;
  const key=h.event(h.keyboard,{type:"keydown",key:"Enter",repeat:false});
  insertCommandDraft(h.scope,h.command,key,"/plan ",()=>{
    h.go();entry.unbind();h.bind(7);
  });
  await settled();
  assert.deepEqual(h.write,[]);
  assert.deepEqual(h.doc.focused,[]);
});

test("same-stack scope, overlay, or physical composer concealment cannot renew a source ticket",async t=>{
  const h=harness(t,"chat",7);h.bind();
  for(const change of [
    ()=>{h.scope.projectId=2;h.scope.projectId=1;},
    ()=>{h.scope.route="market";h.scope.route="chat";},
    ()=>{h.scope.commands=true;h.scope.commands=false;},
    ()=>{h.flag(h.center,"inert",true);h.flag(h.center,"inert",false);},
    ()=>{h.doc.hit=h.el(["other-modal"]);},
  ]){
    h.scope.commands=true;
    insertCommandDraft(h.scope,h.command,h.event(h.option),"/plan ",()=>{h.go();change();});
    await settled();
    assert.deepEqual(h.write,[]);
    assert.deepEqual(h.doc.focused,[]);
  }
});
