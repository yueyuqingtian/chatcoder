import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/roomDirectorySync.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { directoryReader, patchDirectory, reconcileDirectory } =
  await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

const row = { id:7, project:3, updated:1, members:[{agent:"codex"}], title:"开场" };
const latest = { ...row, updated:2, title:"结尾" };

test("一万次通知合并成在途和复查两次读取；新调用不误取第一次的旧结果", async () => {
  let count=0, start=0, finish;
  const read = directoryReader(() => new Promise(resolve => {
    assert.equal(++start, 1);
    count++;
    finish = result => { start--; resolve(result); };
  }));
  const first=read(), next=read();
  for (let i=0;i<10000;i++) assert.equal(next,read());
  assert.equal(count,1);
  finish(false);
  assert.equal(await first,false);
  assert.equal(count,2);
  const third=read();
  assert.notEqual(next,third);
  finish(true);
  assert.equal(await next,true);
  assert.equal(count,3);
  finish(false);
  assert.equal(await third,false);
});

test("手工核对在途时又收到焦点变更，旧查询不得确认", async () => {
  let release;
  const read=directoryReader(async superseded => {
    await new Promise(resolve=>{release=resolve;});
    return !superseded();
  });
  const first=read();
  const next=read();
  release();
  assert.equal(await first,false);
  release();
  assert.equal(await next,true);
});

test("读取失败仍能恢复，后续不积压", async () => {
  let n=0;
  const read=directoryReader(async () => {
    if (++n===1) throw new Error("offline");
    return true;
  });
  const bad=read(), next=read();
  await assert.rejects(bad,/offline/);
  assert.equal(await next,true);
  assert.equal(await read(),true);
  assert.equal(n,3);
});

test("过期单房推送不覆盖新值，不复活、不跨项目；同毫秒仍接受运行状态变化", () => {
  const current=[latest];
  for (const old of [row,{...latest,project:1},{...latest,id:10},{...latest,updated:NaN},
    {...latest,members:[null]},null]) assert.equal(patchDirectory(current,old),current);
  const changed={...latest,running:true};
  assert.deepEqual(patchDirectory(current,changed),[changed]);
  assert.equal(current[0],latest);
});

test("目录按房间独立融合：在途 GET 不能撤回推送；确切移除、后到新值仍生效", () => {
  const old=Array.from({length:10000},(_,i)=>({...row,id:i+1}));
  const now=patchDirectory(old,latest);
  assert.equal(reconcileDirectory(old,now,old)[6],latest);
  const tie={...latest,title:"旧快照"};
  assert.equal(reconcileDirectory(old,now,[tie])[0],latest);
  assert.equal(reconcileDirectory(now,now,[tie])[0],tie);
  assert.equal(reconcileDirectory(now,now,[row])[0],latest);
  assert.deepEqual(reconcileDirectory(old,now,[]),[latest]);
  assert.deepEqual(reconcileDirectory(now,now,[]),[]);
  const newer={...latest,updated:3};
  assert.deepEqual(reconcileDirectory(old,now,[newer]),[newer]);
  for (const invalid of [null,{},[row,row],[{...latest,project:12}],[null]]) {
    assert.throws(()=>reconcileDirectory(old,now,invalid));
  }
});
