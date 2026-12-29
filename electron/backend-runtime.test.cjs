const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createBackendRuntime, nativePort, choosePort, checkHealth, waitForOwned, stopOwned } = require("./backend-runtime.cjs");
const path = require("node:path");

async function local() {
  const proc = spawn(process.execPath, ["-e", String.raw`
    const service = require("node:http").createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "ok", service: "chatcoder", pid: process.pid }));
    });
    service.listen(0, "127.0.0.1", () => process.stdout.write(String(service.address().port) + "\n"));
    setTimeout(() => process.exit(0), 15000).unref();
  `], { windowsHide:true, stdio:["ignore", "pipe", "pipe"] });
  const [packet] = await once(proc.stdout, "data");
  return { proc, port:Number(packet.toString().trim()) };
}
test("端口冲突不会结束旧服务或错误复用别的进程", async t => {
  const a = await local();
  t.after(() => stopOwned(a.proc));
  const b = await local();
  t.after(() => stopOwned(b.proc));
  const replacement = await choosePort(a.port);
  assert.notEqual(replacement, a.port);
  assert.equal((await waitForOwned(a.proc,a.port,3000)).pid, a.proc.pid);
  await assert.rejects(waitForOwned(b.proc,a.port,3000), /归属/);
  const stopped = once(b.proc, "exit");
  stopOwned(b.proc);
  await stopped;
  await assert.rejects(waitForOwned(b.proc,b.port,250), /退出/);
  assert.equal((await checkHealth(a.port)).pid,a.proc.pid);
});
test("错误配置和重复关停安全失败", async () => {
  await assert.rejects(choosePort(-1), /端口/);
  await assert.rejects(choosePort(65536), /端口/);
  const runtime=createBackendRuntime({log:()=>{},logErr:()=>{},logDir:"."});
  await assert.rejects(runtime.start({dir:path.join(__dirname,"__missing_native__")}), /未找到/);
  runtime.stop();
  runtime.stop();
  assert.equal(runtime.ready(),false);
});

test("原生端口只取本子进程的已绑定首条就绪记录；无效消息不调用 HTTP",async()=>{
  const {PassThrough}=require("node:stream");
  const {EventEmitter}=require("node:events");
  function child(){
    return Object.assign(new EventEmitter(),{pid:4123,stdout:new PassThrough()});
  }
  const valid={event:"ready",engine:"rust",port:12345,pid:4123,writable:true};
  const text=JSON.stringify(valid)+"\r\n";
  for(let split=0;split<=text.length;split++){
    const c=child();
    const done=nativePort(c);
    c.stdout.write(text.slice(0,split));
    c.stdout.write(text.slice(split));
    assert.equal(await done,valid.port);
    assert.equal(c.stdout.listenerCount("data"),0);
    assert.equal(c.listenerCount("exit"),0);
  }
  for(const mutation of [{pid:4124},{event:"debug"},{engine:"other"},{writable:false},{port:0},{port:"1"},{port:65536}]){
    const c=child(),done=nativePort(c);
    c.stdout.write(JSON.stringify({...valid,...mutation})+"\n");
    await assert.rejects(done,/归属/);
  }
  for(const body of ["\n","bad\n","X".repeat(4097)]){
    const c=child(),done=nativePort(c);
    c.stdout.write(body);
    await assert.rejects(done,/就绪/);
  }
  const c=child(),done=nativePort(c);
  c.emit("exit",3);
  await assert.rejects(done,/已退出/);
  await assert.rejects(nativePort(child(),20),/超时/);
});

// 与桌面入口相同的启动器，运行真实 native 测试包；不读取用户目录或接入生产库。
test("独立 Rust 产物通过桌面健康校验，可被重复安全关停", {
  skip: process.platform !== "win32" || !require("node:fs").existsSync(
    path.join(__dirname,"..","server","dist","chatcoder-native","chatcoder-server-rs.exe")),
}, async () => {
  const fs=require("node:fs");
  const dir=path.join(__dirname,"..","server","dist","chatcoder-native");
  const temp=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"chatcoder-test-runtime-"));
  const db=path.join(temp,"synthetic-only.db");
  const runtime=createBackendRuntime({log:()=>{},logErr:()=>{},logDir:temp});
  let port;
  try {
    const info=await runtime.start({
      dir,preferred:0,kind:"native-test",extraEnv:{CHATCODER_SQLITE:db},
      onPort(n){port=n;},
    });
    assert.equal(info.engine,"rust");
    assert.equal(info.service,"chatcoder");
    assert.ok(runtime.ready());
    assert.ok(fs.existsSync(db));
    assert.equal((await checkHealth(port)).pid,info.pid);
    const read=await fetch("http://127.0.0.1:"+port+"/api/projects");
    assert.deepEqual(await read.json(),[]);
  } finally {
    runtime.stop();
    runtime.stop();
  }
  assert.equal(runtime.ready(),false);
  assert.equal(await checkHealth(port,500),null);
});
