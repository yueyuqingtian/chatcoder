"use strict";
const {app, BrowserWindow, protocol, session, WebContentsView} = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = __dirname;
app.setPath("userData", path.join(root,"data"));
app.setPath("sessionData", path.join(root,"data"));
app.disableHardwareAcceleration();
const {createOwnedDebug, registerOwnedDebugScheme} = require("./native-owned-debug.cjs");
registerOwnedDebugScheme(protocol);
const finish = error => {
  fs.writeFileSync(path.join(root,"result.txt"),error?.stack || "已验证拒绝、真实断点与递增值、关闭和撤销");
  app.exit(error ? 1 : 0);
};
setTimeout(() => finish(Error("隔离检查超时")), 20000);
app.whenReady().then(async () => {
  const owner = new BrowserWindow({show:false, webPreferences:{sandbox:true, contextIsolation:true}});
  let grant = false, id = 0, epoch = "a".repeat(32), handle;
  const closed = [];
  let revokeAt = 0;
  const scope = {profile:"b".repeat(32),actor:"c".repeat(32),project:7,session:11,generation:1};
  const host = createOwnedDebug({
    electron:{protocol, session, WebContentsView, dialog:{showMessageBox:async()=>({response:Number(grant)})}},
    getWindow:()=>owner, verifyScope:async (s,w,e)=>{
      if (revokeAt && --revokeAt === 0) {
        epoch = "f".repeat(32);
        host.invalidate();
      }
      return w===owner && e===epoch ? scope : null;
    },
    emitClosed:event=>closed.push(event)
  });
  const request = (op, extra={})=>({op,id:++id,scope:{...scope},viewEpoch:epoch,...(op==="open"?{}:{handle}),...extra});
  const call = (op, extra)=>host.invoke(request(op,extra));
  await assert.rejects(call("open"),{ownedCode:"denied"});
  grant = true;
  handle = (await call("open")).handle;
  for (const key of ["expression","url","pid","wcId","port","command"])
    await assert.rejects(call("status",{[key]:"x"}),{ownedCode:"denied"});
  for (const extra of [{scope:{...scope,session:12}},{scope:{...scope,project:8}},
    {scope:{...scope,generation:2}},{handle:"d".repeat(32)},{viewEpoch:"e".repeat(32)}])
    await assert.rejects(call("status",extra),{ownedCode:"missing"});
  const wait = ()=>call("wait",{timeoutMs:3500});
  assert.equal((await wait()).report.paused,true);
  const sent = request("status");
  const reply = {id:sent.id,scope:sent.scope,ok:true,...await host.invoke(sent)};
  assert.ok(reply.report.breakpoints.some(b=>b.line===4 && b.enabled));
  assert.equal(reply.sample?.line,4);
  const value = reply.sample.sequence;
  assert.ok(Number.isSafeInteger(value));
  fs.writeFileSync(path.join(root,"receipt.json"),JSON.stringify({sent,reply,value}));
  await call("resume");
  await wait();
  const next = (await call("status")).sample;
  assert.equal(next.sequence,value+1);
  assert.ok(next.pause>reply.sample.pause);
  await call("step",{action:"over"});
  const stepped = (await call("status")).sample;
  assert.equal(stepped.line,5);
  assert.equal(stepped.sequence,next.sequence+1);
  const stop = await call("close");
  assert.equal(stop.report.connected,false);
  assert.equal(closed[0].handle,handle);
  assert.equal((await call("status")).sample,undefined);
  scope.generation++;
  handle = (await call("open")).handle;
  await wait();
  const stale = request("status");
  // plan-ownedpause-01 调用入口、读取前、读取后第三次核权时撤销，覆盖迟到回执。
  revokeAt = 3;
  await assert.rejects(host.invoke(stale));
  assert.equal(revokeAt,0);
  await assert.rejects(host.invoke(stale));
  host.shutdown();
  owner.destroy();
}).then(()=>finish(),finish);
