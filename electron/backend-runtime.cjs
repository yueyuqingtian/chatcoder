// plan-20261216-rust：按子进程句柄管理生命周期，不通过端口或可执行名清理其他实例。
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");
const { performance } = require("node:perf_hooks");

function available(port) {
  return new Promise((resolve) => {
    const listener = net.createServer();
    listener.once("error", () => resolve(null));
    listener.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const assigned = listener.address().port;
      listener.close(() => resolve(assigned));
    });
  });
}

async function choosePort(preferred) {
  const first = Number(preferred);
  if (!Number.isSafeInteger(first) || first < 0 || first > 65535) throw Error("后端端口配置无效");
  for (let p = first; p <= Math.min(65535, first + 7); p++) {
    const port = await available(p);
    if (port) return port;
  }
  const random = await available(0);
  if (!random) throw Error("没有可用的本地端口");
  return random;
}

function checkHealth(port, timeout = 1200) {
  return new Promise(resolve => {
    let done = false;
    const finish = (reply = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(reply);
    };
    const req = http.get({ host: "127.0.0.1", port, path: "/api/health", agent: false }, res => {
      let size = 0;
      const chunks = [];
      res.on("error", () => finish());
      res.on("data", chunk => {
        size += chunk.length;
        if (size > 131072) { finish(); req.destroy(); return; }
        chunks.push(chunk);
      });
      res.once("end", () => {
        if (res.statusCode !== 200) return finish();
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (data.status === "ok" && data.service === "chatcoder" && Number.isSafeInteger(data.pid)) {
            return finish(data);
          }
        } catch { /* 非本应用的服务 */ }
        finish();
      });
    });
    const timer = setTimeout(() => { finish(); req.destroy(); }, timeout);
    req.once("error", () => finish());
  });
}

function running(child) {
  return child && child.pid && child.exitCode == null && child.signalCode == null && !child.killed;
}

// Rust 子进程直接使用 0 端口绑定，绑定后由本机管道汇报实际端口。
// 只信当前一代子进程的第一条就绪事件，随后仍须核对 HTTP 健康、进程归属和数据库。
function nativePort(child, deadlineMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!running(child) || !child.stdout) return reject(Error("后端进程未启动"));
    const out=child.stdout;
    const buffer=Buffer.alloc(4096);
    let used=0;
    const timer=setTimeout(()=>fail("后端管道就绪超时"),deadlineMs);
    function release() {
      clearTimeout(timer);
      child.off("exit",quit);
      child.off("error",quit);
      out.off("error",quit);
      out.off("end",quit);
      out.off("data",feed);
    }
    function fail(message) {
      release();
      reject(Error(message));
    }
    function quit() { fail("后端进程已退出或就绪管道关闭"); }
    function feed(data) {
      const chunk=Buffer.isBuffer(data) ? data : Buffer.from(data);
      const stop=chunk.indexOf(10);
      const count=stop<0 ? chunk.length : stop;
      if (used+count > buffer.length) return fail("后端就绪信息超长");
      chunk.copy(buffer,used,0,count);
      used+=count;
      if(stop<0)return;
      let message;
      try {message=JSON.parse(buffer.toString("utf8",0,used));}
      catch {return fail("后端就绪信息无效");}
      if(!running(child) || message?.event!=="ready" || message.engine!=="rust" ||
          message.pid!==child.pid || message.writable!==true ||
          !Number.isSafeInteger(message.port) || message.port<1 || message.port>65535) {
        return fail("后端端口或进程归属无效");
      }
      release();
      resolve(message.port);
    }
    child.once("error",quit);
    child.once("exit",quit);
    out.once("error",quit);
    out.once("end",quit);
    out.on("data",feed);
  });
}

async function waitForOwned(child, port, deadlineMs = 60000) {
  const deadline = performance.now() + deadlineMs;
  let interval = 40;
  while (performance.now() < deadline) {
    if (!running(child)) throw Error("后端进程已退出");
    const reply = await checkHealth(port, Math.max(1, Math.min(1200, deadline - performance.now())));
    if (reply) {
      if (!running(child) || reply.pid !== child.pid) throw Error("本地端口归属已变化，请重新启动");
      return reply;
    }
    await sleep(interval);
    interval = Math.min(400, interval * 1.4);
  }
  throw Error("后端就绪超时");
}

function stopOwned(child) {
  if (!running(child)) return;
  // Windows 上父进程退出不会自动回收索引 worker。仅终止仍在运行的本次子进程树。
  if (process.platform === "win32" && Number.isSafeInteger(child.pid) && child.pid > 0) {
    try {
      execFileSync("taskkill.exe", ["/F", "/PID", String(child.pid), "/T"], {
        windowsHide: true, stdio: "ignore", timeout: 2500,
      });
      return;
    } catch { /* 子进程可能已经退出，后续仅通过本进程持有的句柄关闭 */ }
  }
  try { child.kill("SIGKILL"); } catch {}
}

function createBackendRuntime({ log, logErr, logDir }) {
  let current = null;
  let ready = false;
  let closed = false;
  const onError = error => logErr("[chatcoder] 后端输出流异常:", error.message);
  async function start({ dir, preferred, kind = "desktop", extraEnv = {}, onPort, onCrash }) {
    if (closed || current) throw Error("后端正在退出或已启动");
    const fixture = kind === "native-test";
    if (fixture && !extraEnv.CHATCODER_SQLITE) throw Error("请指定独立测试库");
    const exe = path.join(dir, fixture ? "chatcoder-server-rs.exe" : "chatcoder-server.exe");
    if (!fs.existsSync(exe)) throw Error("未找到桌面后端，请先构建后端");
    let port = fixture ? 0 : await choosePort(preferred);
    if (closed || current) throw Error("后端启动已取消");
    if (!fixture) onPort(port);
    const file = fs.createWriteStream(path.join(logDir, "backend.log"), { flags: "w" });
    file.on("error", onError);
    const env = fixture ? Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(key))) : process.env;
    const profile = fixture ? path.dirname(extraEnv.CHATCODER_SQLITE) : null;
    if (fixture) Object.assign(env, { HOME:profile, USERPROFILE:profile, APPDATA:profile,
       LOCALAPPDATA:profile, TMP:profile, TEMP:profile, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:require("node:os").devNull });
    const child = spawn(exe, fixture ? ["--init-empty"] : [], {
      cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, ...extraEnv, SERVER_HOST: "127.0.0.1", SERVER_PORT: String(port),
        CHATCODER_PORT: String(port), ...(fixture?{}:{ CORS_ALLOW_ALL: "true", PYTHONUNBUFFERED: "1" }) },
    });
    current = child;
    if (!fixture) log("[chatcoder] 启动自有后端，端口:", port, "pid:", child.pid);
    const bound=fixture ? nativePort(child) : null;
    // 两路输出均按有界流写入，避免日志密集时主进程积压解码后的长字符串。
    child.stdout.pipe(file, { end: false });
    child.stderr.pipe(file, { end: false });
    child.once("error", error => {
      logErr("[chatcoder] 后端启动失败:", error.message);
      if (current === child) { current = null; ready = false; }
    });
    child.once("exit", (code, signal) => {
      log("[chatcoder] 后端退出:", code, signal);
      if (current !== child) return;
      current = null;
      const unexpected = ready && !closed;
      ready = false;
      if (code !== 0 && code != null) {
        fs.writeFile(path.join(logDir, "crash-detect.log"), "Backend exited " + code + " at " + new Date().toISOString(), () => {});
      }
      if (unexpected) onCrash?.();
    });
    child.once("close", (code, signal) => file.end("\n[EXIT] code=" + code + " signal=" + signal + "\n"));
    try {
      if (bound) {
        port=await bound;
        if (closed || current!==child) throw Error("后端启动已取消");
      }
      const health = await waitForOwned(child, port);
      if (closed || current !== child) throw Error("后端启动已取消");
      if (fixture && (health.engine !== "rust" || health.database?.kind !== "sqlite" ||
          fs.realpathSync.native(health.database.path) !== fs.realpathSync.native(extraEnv.CHATCODER_SQLITE))) {
        throw Error("后端引擎或数据库与请求不一致");
      }
      if (fixture) {
        log("[chatcoder] 启动自有后端，端口:", port, "pid:", child.pid);
        onPort(port);
      }
      ready = true;
      return health;
    } catch (err) {
      if (current === child) { current = null; stopOwned(child); }
      throw err;
    }
  }
  return {
    start,
    ready: () => ready && Boolean(running(current)),
    stop() {
      closed = true;
      const owned = current;
      current = null;
      ready = false;
      stopOwned(owned);
    },
  };
}

module.exports = { nativePort, choosePort, checkHealth, waitForOwned, stopOwned, createBackendRuntime };
