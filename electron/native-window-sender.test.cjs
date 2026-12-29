"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { nativeSenders, nativeRequestHeaders } = require("./native-assets.cjs");

const ui={};
const root="chatcoder-ui://workspace/";
function fake(entry,id=7){
  let closed=false,gone=false;
  const win=new EventEmitter(),wc=new EventEmitter();
  const frame={url:root+entry,detached:false,isDestroyed:()=>false};
  Object.assign(wc,{id,session:ui,getType:()=>"window",isDestroyed:()=>gone,getURL:()=>frame.url,
    mainFrame:frame,setWindowOpenHandler:fn=>wc.popups=fn});
  Object.assign(win,{webContents:wc,isDestroyed:()=>closed});
  return {win,wc,frame,event:()=>({sender:wc,senderFrame:wc.mainFrame}),
    destroy(){closed=gone=true;win.emit("closed");wc.emit("destroyed");}};
}

test("registered wrapper is an exact instance and exact entry; no guest or child IPC",()=>{
  const gates=nativeSenders(ui),main=fake("index.html"),pet=fake("pet.html");
  gates.trust(main.win,"index.html");gates.trust(pet.win,"pet.html");
  assert.equal(gates.allowedSender(main.event()),false); // register before real document commit
  main.wc.emit("did-navigate",{url:main.frame.url});pet.wc.emit("did-navigate",{url:pet.frame.url});
  assert.equal(gates.allowedSender(main.event(),"index.html"),true);
  assert.equal(gates.allowedSender(pet.event(),"pet.html"),true);
  assert.equal(gates.allowedSender(pet.event(),"index.html"),false);
  assert.equal(gates.allowedSender(fake("index.html").event()),false);
  assert.equal(gates.allowedSender({sender:main.wc,senderFrame:{...main.frame}}),false);
  assert.equal(gates.allowedSender({sender:main.wc,senderFrame:null}),false);
  assert.equal(gates.allowRequest(main.wc,null),true);
  assert.equal(gates.allowRequest(main.wc,{...main.frame}),false);
  assert.equal(gates.allowRequest(fake("index.html").wc,null),false);
  assert.throws(()=>gates.trust(main.win,"pet.html"));
  pet.frame.url=root+"microapp.html";
  assert.equal(gates.allowedSender(pet.event()),false);
  pet.frame.url=root+"pet.html?example=5#same-document";
  assert.equal(gates.allowedSender(pet.event(),"pet.html"),true);
  assert.deepEqual(main.wc.popups(),{action:"deny"});
});

test("navigation guard and document lease reject late work even after same-entry reload",()=>{
  const gates=nativeSenders(ui),main=fake("index.html");gates.trust(main.win);
  main.wc.emit("did-navigate",{url:main.frame.url});
  let blocked=0;
  const noStart=gates.captureSender(main.event(),"index.html");
  main.wc.emit("will-navigate",{url:root+"microapp.html",preventDefault:()=>blocked++});
  main.wc.emit("will-redirect",{url:root+"assets/example.html",isMainFrame:true,preventDefault:()=>blocked++});
  main.wc.emit("will-navigate",{url:root+"index.html?a=1",preventDefault:()=>blocked++});
  assert.equal(blocked,2);
  assert.equal(noStart(),false);
  const blockedUrl=root+"pet.html";
  const previous=gates.captureSender(main.event(),"index.html");
  main.wc.emit("did-start-navigation",{url:blockedUrl,isMainFrame:true,isSameDocument:false});
  assert.equal(gates.captureSender(main.event(),"index.html"),undefined);
  main.wc.emit("will-navigate",{url:blockedUrl,isMainFrame:true,preventDefault:()=>blocked++});
  assert.equal(blocked,3);
  assert.equal(previous(),false);
  const before=gates.captureSender(main.event(),"index.html");
  assert.equal(before(),true);
  main.wc.emit("did-start-navigation",{isMainFrame:true,isSameDocument:true});
  assert.equal(before(),true);
  main.wc.emit("did-start-navigation",{url:main.frame.url,isMainFrame:true,isSameDocument:false});
  assert.equal(before(),false);
  assert.equal(gates.captureSender(main.event(),"index.html"),undefined);
  main.wc.emit("did-navigate",{url:main.frame.url}); // Mock keeps the same frame identity across reload.
  const after=gates.captureSender(main.event(),"index.html");
  assert.equal(after(),true);
  main.frame.detached=true;
  assert.equal(after(),false);
});

test("only app token can be injected into the renderer request lane",()=>{
  const incoming={"Accept":"application/json","X-ChatCoder-Desktop":"untrusted",
    "X-ChatCoder-Profile-Capability":"not-for-renderer","x-chatcoder-profile-capability":"also-not-for-renderer"};
  assert.deepEqual(nativeRequestHeaders(incoming,"app-scope"),{"Accept":"application/json",
    "x-chatcoder-desktop":"app-scope"});
  assert.deepEqual(nativeRequestHeaders(incoming,undefined),{"Accept":"application/json"});
  assert.equal(incoming["X-ChatCoder-Desktop"],"untrusted");
});

test("revocation affects only the exact destroyed instance even when a new one has the same number",()=>{
  const gates=nativeSenders(ui),old=fake("microapp.html"),newer=fake("microapp.html");
  gates.trust(old.win,"microapp.html");
  gates.trust(newer.win,"microapp.html");
  old.wc.emit("did-navigate",{url:old.frame.url});newer.wc.emit("did-navigate",{url:newer.frame.url});
  const lease=gates.captureSender(old.event(),"microapp.html");
  old.destroy();
  assert.equal(lease(),false);
  assert.equal(gates.allowedSender(old.event(),"microapp.html"),false);
  assert.equal(gates.allowedSender(newer.event(),"microapp.html"),true);
  newer.wc.emit("render-process-gone");
  assert.equal(gates.allowedSender(newer.event(),"microapp.html"),false);
});
