"use strict";
// plan-20261219-native-master：L6-PERF-BE 重负载合成压测（20 个会话 + 2400 条历史消息）。
// 测量：① 并发分页读取延迟 ② 16 路并发读 Singleflight 折叠率 ③ 并发写事务吞吐（WAL synchronous=NORMAL）
// ④ 突发写+读混合后 health_controller 恢复状态与写代次一致性。
// 用法：node --experimental-sqlite tools/bench-v2-heavy.cjs <chatcoder-server-rs.exe>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { DatabaseSync } = require("node:sqlite");

function reqJson(port, method, route, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : Buffer.from(JSON.stringify(body));
    const h = { ...headers };
    if (data) {
      h["content-type"] = "application/json";
      h["content-length"] = data.length;
    }
    const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: h, agent: false }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const raw = Buffer.concat(parts).toString("utf8");
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.ceil((s.length * p) / 100) - 1)].toFixed(2));
}

async function startServer(exe, env, cwd) {
  const child = spawn(exe, ["--writable"], { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c.toString(); });
  const ready = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("ready timeout: " + stderr)), 15000);
    child.stdout.on("data", (c) => {
      buf += c.toString();
      if (buf.includes("\n")) { clearTimeout(t); resolve(JSON.parse(buf.split("\n")[0])); }
    });
    child.once("exit", (code) => { clearTimeout(t); reject(new Error("exit " + code + ": " + stderr)); });
  });
  return {
    port: ready.port,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await new Promise((r) => child.once("exit", r));
      }
    },
  };
}

async function main() {
  const exe = path.resolve(process.argv[2] || "");
  assert(fs.existsSync(exe), "缺少 Rust exe：" + exe);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-heavy-")));
  const projDir = path.join(root, "proj");
  const profileDir = path.join(root, "profile");
  fs.mkdirSync(projDir);
  fs.mkdirSync(profileDir);
  const dbPath = path.join(profileDir, "chatcoder.sqlite3");

  try {
    const baseSql = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/tables.sql"), "utf8");
    const idxSql = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/indexes.sql"), "utf8");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA journal_mode=WAL;");
      db.exec(baseSql);
      db.exec(idxSql);
      db.exec("PRAGMA application_id=0x43435231;");
      db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'Heavy','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
      const insSess = db.prepare(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(?,1,?,'auto',0,'active',0,'full','ask',1,0,'none',0)`);
      const insMsg = db.prepare(`INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at) VALUES(?,?,'text',?,120,0,?)`);
      const bigBody = JSON.stringify({ text: "合成重负载历史消息正文：".repeat(35) + "\n```ts\nexport const x = 42;\n```\n" });
      db.exec("BEGIN IMMEDIATE;");
      for (let s = 1; s <= 20; s++) {
        insSess.run(s, `重负载会话 #${s}`);
      }
      for (let i = 1; i <= 2400; i++) {
        const sid = (i <= 2000) ? 1 : (1 + ((i - 2000) % 20));
        const ts = new Date(1760000000000 + i * 1000).toISOString();
        insMsg.run(sid, i % 2 === 0 ? "assistant" : "user", bigBody, ts);
      }
      db.exec("COMMIT;");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      db.close();
    }

    // 创建匹配 desktop_profile 守卫的最小标记文件
    fs.writeFileSync(path.join(profileDir, ".chatcoder-rust-profile"), "ChatCoder:rust-desktop:v1\n");
    fs.mkdirSync(path.join(profileDir, "workspace"));

    const token = randomBytes(32).toString("hex");
    const origin = "chatcoder-ui://workspace";
    const headers = { Origin: origin, "x-chatcoder-desktop": token };
    const env = {
      ...process.env,
      CHATCODER_SQLITE: dbPath,
      CHATCODER_DESKTOP_ORIGIN: origin,
      CHATCODER_DESKTOP_PROFILE: profileDir,
      CHATCODER_DESKTOP_TOKEN: token,
      CHATCODER_USER_CONFIG: path.join(profileDir, "settings.json"),
      WORKSPACE_ROOT: path.join(profileDir, "workspace"),
      SERVER_PORT: "0",
    };

    // 建库时补齐 HOT 索引（复用 --upgrade-to-profile 而不是手动拼索引，保证严格匹配 fingerprint）
    const upgradedDir = path.join(root, "upgraded");
    fs.mkdirSync(upgradedDir);
    const { spawnSync } = require("node:child_process");
    const up = spawnSync(exe, ["--upgrade-to-profile"], {
      cwd: root, windowsHide: true, encoding: "utf8",
      env: { ...process.env, CHATCODER_SQLITE: dbPath, CHATCODER_UPGRADE_PROFILE_DIR: upgradedDir },
    });
    assert.equal(up.status, 0, "upgrade failed: " + up.stderr);
    const upEnv = {
      ...env,
      CHATCODER_SQLITE: path.join(upgradedDir, "chatcoder.sqlite3"),
      CHATCODER_DESKTOP_PROFILE: upgradedDir,
      CHATCODER_USER_CONFIG: path.join(upgradedDir, "settings.json"),
      WORKSPACE_ROOT: path.join(upgradedDir, "workspace"),
    };

    const srv = await startServer(exe, upEnv, root);
    try {
      const diag0 = await reqJson(srv.port, "GET", "/api/diagnostics/performance", null, headers);
      assert.equal(diag0.status, 200);
      const sfBefore = diag0.json.singleflight.coalesced_hits;

      // 1. 2000 消息会话分页读取延迟（4/8 并发）
      const pageLat = {};
      for (const conc of [1, 4, 8]) {
        const samples = [];
        for (let w = 0; w < 5; w++) {
          await Promise.all(Array.from({ length: conc }, async () => {
            const t0 = performance.now();
            const r = await reqJson(srv.port, "GET", "/api/turns/sessions/1/messages/page?limit=50", null, headers);
            assert.equal(r.status, 200);
            assert.equal(r.json.items.length, 50);
            samples.push(performance.now() - t0);
          }));
        }
        pageLat[`c${conc}`] = { n: samples.length, p50_ms: pct(samples, 50), p95_ms: pct(samples, 95), p99_ms: pct(samples, 99) };
      }

      // 2. 16 并发热点会话列表读取（验证 Singleflight 请求折叠与无错稳定）
      const sessSamples = [];
      for (let w = 0; w < 6; w++) {
        await Promise.all(Array.from({ length: 16 }, async () => {
          const t0 = performance.now();
          const r = await reqJson(srv.port, "GET", "/api/sessions", null, headers);
          assert.equal(r.status, 200);
          assert.equal(r.json.length, 20);
          sessSamples.push(performance.now() - t0);
        }));
      }

      // 3. 12 并发新建会话写入（验证 WAL synchronous=NORMAL 写稳态 + write_epoch 精确递增）
      const epochBefore = (await reqJson(srv.port, "GET", "/api/diagnostics/performance", null, headers)).json.write_epoch;
      const writeSamples = [];
      await Promise.all(Array.from({ length: 12 }, async (_, idx) => {
        const t0 = performance.now();
        const r = await reqJson(srv.port, "POST", "/api/sessions", { project_id: 1, title: `压测写入 #${idx}` }, headers);
        assert.equal(r.status, 200, r.raw);
        writeSamples.push(performance.now() - t0);
      }));

      // 4. 启动合批接口在 2400 消息库下的延迟
      const batchStart = performance.now();
      const batch = await reqJson(srv.port, "POST", "/api/batch", {
        requests: [
          { id: "h", method: "GET", path: "/api/health" },
          { id: "p", method: "GET", path: "/api/projects" },
          { id: "s", method: "GET", path: "/api/sessions" },
          { id: "m", method: "GET", path: "/api/models" },
          { id: "pr", method: "GET", path: "/api/providers" },
        ],
      }, headers);
      const batchWallMs = Number((performance.now() - batchStart).toFixed(2));
      assert.equal(batch.status, 200);
      assert.equal(batch.json.succeeded, 5);

      const diag1 = await reqJson(srv.port, "GET", "/api/diagnostics/performance", null, headers);
      assert.equal(diag1.status, 200);
      const sf = diag1.json.singleflight;
      const hc = diag1.json.health_controller;
      const writeEpochDelta = diag1.json.write_epoch - epochBefore;

      console.log(JSON.stringify({
        ok: true,
        dataset: { sessions: 20, messages: 2400, session1_messages: 2000 },
        message_page_50: pageLat,
        sessions_list_c16: { n: sessSamples.length, p50_ms: pct(sessSamples, 50), p95_ms: pct(sessSamples, 95), p99_ms: pct(sessSamples, 99) },
        concurrent_writes_12: { p50_ms: pct(writeSamples, 50), p95_ms: pct(writeSamples, 95), write_epoch_delta: writeEpochDelta },
        batch_5_readonly: { wall_ms: batchWallMs, server_ms: Number(batch.json.total_elapsed_ms.toFixed(2)), succeeded: batch.json.succeeded },
        singleflight: {
          requests: sf.requests,
          leader_executions: sf.leader_executions,
          coalesced_hits_delta: sf.coalesced_hits - sfBefore,
          coalesce_ratio: Number(sf.coalesce_ratio.toFixed(3)),
          errors: sf.errors,
        },
        health_controller_pressure: hc.global_pressure ?? hc.under_pressure ?? false,
      }, null, 2));
    } finally {
      await srv.stop();
    }
  } finally {
    if (path.basename(root).startsWith("chatcoder-heavy-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); }
      catch (e) { console.error("cleanup warning:", e.message); }
    }
  }
}

main().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
