"use strict";
// plan-20261216-native-qa：用桌面主进程同一个 backend-runtime 验证默认 Python 和可选 Rust。
// 仅由同目录 Python 验收脚本以隔离环境与全新合成目录调用，不启动 Electron 或安装程序。
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const { createBackendRuntime, checkHealth } = require("../../electron/backend-runtime.cjs");
const root = fs.realpathSync.native(process.cwd());
const real = p => fs.realpathSync.native(p);
const [desktop, native] = process.argv.slice(2);
assert(process.platform === "win32" && path.basename(root).startsWith("chatcoder-synthetic-host-"));
for (const key of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP"]) {
  assert(real(process.env[key]).startsWith(root + path.sep) || real(process.env[key]) === root);
}
for (const dir of [desktop, native]) {
  assert(path.isAbsolute(dir) && !fs.readdirSync(dir).some(p => /^\.env/i.test(p)));
}
const results = [];
async function verifyChildWorker(port) {
  const workspace = path.join(root,"workspace");
  assert.equal(real(workspace),workspace);
  fs.writeFileSync(path.join(workspace,"demo.py"), "def calculate_pair(a, b):\n    return a + b\n", {flag:"wx"});
  const api = async (name, post=false) => {
    const reply = await fetch("http://127.0.0.1:" + port + "/api/symbol-index/" + name, {
      redirect:"error", signal:AbortSignal.timeout(5000),
      ...(post ? {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({workspace})}:{}),
    });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  await api("enable",true);
  try {
    const deadline = performance.now() + 45000;
    while(performance.now()<deadline) {
      const rows = (await api("workspaces")).workspaces;
      const state = rows.find(r => path.resolve(r.workspace).toLowerCase() === workspace.toLowerCase());
      assert.notEqual(state?.status,"error","主服务启动的索引子进程返回错误");
      if(state?.status==="ready" && state.files===1 && state.symbols>0) {
        const q = new URLSearchParams({workspace,query:"calculate_pair"});
        const found = await api("search?"+q);
        assert(found.hits.length>0);
        return;
      }
      await delay(200);
    }
    throw Error("主服务的工作区索引在限定时间内未完成");
  } finally {
    await api("disable",true);
  }
}
async function launch(kind, turn) {
  const rust = kind === "native-test";
  const local = path.join(root, "local", "chatcoder", "chatcoder.db");
  const database = rust ? path.join(root, "synthetic-rust.db") : local;
  const dir = rust ? native : desktop;
  const logDir = path.join(root, String(turn));
  fs.mkdirSync(logDir);
  const runtime = createBackendRuntime({ log: () => {}, logErr: () => {}, logDir });
  let port, crashed = false;
  const start = performance.now();
  try {
    const health = await runtime.start({
      dir, preferred: 0, ...(rust ? {kind, extraEnv: {CHATCODER_SQLITE: database}} : {}),
      onPort(n) { port = n; }, onCrash() { crashed = true; },
    });
    const ready = performance.now() - start;
    assert(runtime.ready() && !crashed);
    assert(health.service === "chatcoder" && health.database.kind === "sqlite");
    assert.equal(real(health.database.path), real(database));
    assert.equal((await checkHealth(port)).pid, health.pid);
    if (rust) assert.equal(health.engine, "rust");
    else {
      assert.notEqual(health.engine, "rust");
      assert.equal(health.index_worker_mode, "process");
    }
    const begin = performance.now();
    const res = await fetch("http://127.0.0.1:" + port + "/api/usage/stats?days=371&view=activity",
      {redirect: "error", signal: AbortSignal.timeout(5000)});
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {daily_all: []});
    assert(runtime.ready() && !crashed);
    results.push({ kind, readyMs: +ready.toFixed(3), activityMs: +(performance.now() - begin).toFixed(3) });
    if(turn===1 && fs.existsSync(path.join(desktop,"chatcoder-index-worker.exe"))) {
      await verifyChildWorker(port);
      results[results.length - 1].indexChild = "ready+search";
    }
  } finally {
    runtime.stop();
    runtime.stop();
    assert(!runtime.ready());
    if (port) {
      for (let k = 0; k < 12 && await checkHealth(port, 250); k++) await delay(50);
      assert.equal(await checkHealth(port, 500), null);
    }
  }
}
(async () => {
  await launch("desktop", 1);
  await launch("native-test", 2);
  await launch("desktop", 3);
  console.log(JSON.stringify(results));
})().catch(e => {console.error(e.message); process.exitCode = 1;});
