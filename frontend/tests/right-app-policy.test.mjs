import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const source=readFileSync(new URL("../src/features/inspector/rightAppPolicy.ts",import.meta.url),"utf8");
const js=require("esbuild").transformSync(source,{loader:"ts",format:"esm"}).code;
const {activateRightApp,localAppUrl}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));
const app={appId:"fixture",name:"离线夹具",version:"1.0",external:true,valid:true};
const base={id:app.appId,name:app.name,version:app.version,valid:true,state:"running",url:"http://127.0.0.1:4321/app",port:4321};
function relay(){const calls=[];let s={...base};return {calls,change:v=>s={...s,...v},port:{isListed:()=>true,allowed:()=>true,status:async()=>{calls.push("status");return {...s};},confirm:async()=>{calls.push("confirm");return true;},start:async()=>{calls.push("start");s.state="running";return true;},open:async u=>{calls.push("open "+u);}}};}
test("清单外、无宿主或标记不可信不读状态、不启动、不打开",async()=>{for(const bad of [0,1,2]){const {calls,port}=relay();if(bad===0)port.isListed=()=>false;if(bad===1)port.allowed=()=>false;const result=await activateRightApp(bad===2?{...app,valid:false}:app,port);assert.equal(result,"unavailable");assert.deepEqual(calls,[]);}});
test("打开运行中应用只请求一次已有窗口并保持宿主批准的回环端口",async()=>{const {calls,port}=relay();assert.equal(await activateRightApp(app,port),"requested");assert.deepEqual(calls,["status","open "+base.url]);});
test("停用应用先确认且重核对；取消或切换作用域均不启动",async()=>{for(const stale of [true,false]){const {calls,port,change}=relay();change({state:"stopped"});let live=true;port.allowed=()=>live;port.confirm=async()=>{if(stale)live=false;return stale;};assert.equal(await activateRightApp(app,port),"cancelled");assert.deepEqual(calls,["status"]);}});
test("同名新版本、错误端口、非回环目标、嵌入凭据、未运行状态全部拒绝",async()=>{for(const data of [{version:"2"},{id:"other"},{url:"http://127.0.0.1:4000/"},{url:"https://example.invalid/"},{url:"http://u@127.0.0.1:4321/"},{valid:false}]){const {calls,port,change}=relay();change(data);assert.equal(await activateRightApp(app,port),"unavailable");assert.deepEqual(calls,["status"]);}assert.equal(localAppUrl({...base,state:"stopped"}),undefined);});
test("真实点击和确认各一次，先核状态再发启动、再核状态最后请求打开",async()=>{const {calls,port,change}=relay();change({state:"stopped"});assert.equal(await activateRightApp(app,port),"requested");assert.deepEqual(calls,["status","confirm","status","start","status","open "+base.url]);});

test("启动中、未知状态、被拒绝的窗口都不再启动或重试",async()=>{for(const state of ["starting","not-understood"]){const {calls,port,change}=relay();change({state});assert.equal(await activateRightApp(app,port),"unavailable");assert.deepEqual(calls,["status"]);}const {calls,port}=relay();port.open=async()=>{calls.push("open");return false;};assert.equal(await activateRightApp(app,port),"window_failed");assert.deepEqual(calls,["status","open"]);});
