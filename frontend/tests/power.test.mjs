/** 只编译本仓库受审查模块，用内存偏好/会话/IPC 验证，不触发本机电源设置。 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const source = readFileSync(new URL("../../client/src/plugins/wakePreference.ts", import.meta.url), "utf8");
const { code } = require("esbuild").transformSync(source,{loader:"ts",format:"cjs",target:"es2022"});

function subject({ child=false, prior=false, browser=false } = {}) {
  const writes = [], prefs = new Map([["chatcoder.keepAwake",prior?"1":"0"]]);
  let state = {isRunning:false,sessions:[]};
  const listeners = new Set(), lifecycle = new Map();
  const chat = {
    getState:()=>state, subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
  };
  const window = {
    chatcoderAPI: browser ? undefined : { setKeepAwake: async on=>{ writes.push(on); return on; } },
    addEventListener:(event,fn)=>lifecycle.set(event,fn), removeEventListener:event=>lifecycle.delete(event),
  };
  window.top = child ? {} : window;
  const module={exports:{}};
  runInNewContext(code,{
    module, exports:module.exports, window,
    require(id) { assert.equal(id,"../store/chat"); return {useChatStore:chat}; },
    localStorage:{ getItem:key=>prefs.get(key), setItem:(key,v)=>prefs.set(key,v) },
  });
  return {
    ...module.exports, writes, listeners, prefs,
    leave:()=>lifecycle.get("pagehide")?.(),
    update(patch) {
      const old = state;
      state={...old,...patch};
      for (const fn of listeners) fn(state,old);
    },
  };
}

test("偏好与任务共同决定防休眠，请求不随进度重复并在运行结束及销毁释放",()=>{
  const x=subject();
  const stop=x.watchMainActivity();
  x.wakePreference.set(true);
  assert.deepEqual(x.writes,[]);
  x.update({isRunning:true});
  x.update({isRunning:true,sessions:[{has_running:true}]});
  x.update({isRunning:false});
  x.update({sessions:[{workflow_running:true}]});
  assert.deepEqual(x.writes,[true]);
  x.update({sessions:[]});
  assert.deepEqual(x.writes,[true,false]);
  x.update({isRunning:true});
  x.leave();
  stop();
  assert.deepEqual(x.writes,[true,false,true,false]);
  assert.equal(x.listeners.size,0);
  assert.equal(x.prefs.get("chatcoder.keepAwake"),"1");
});

test("非主窗口与纯浏览器不持有；原有偏好作用于新窗口的已有会话",()=>{
  for(const flags of [{child:true},{browser:true},{}]){
    const x=subject({...flags,prior:true});
    x.update({isRunning:true});
    const stop=x.watchMainActivity();
    x.wakePreference.set(false);
    stop();
    assert.deepEqual(x.writes,flags.child||flags.browser?[]:[true,false]);
  }
});
