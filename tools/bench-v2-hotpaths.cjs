"use strict";
// plan-20261219-native-master：验证 v2 后端热路径（POST /api/batch、Singleflight 折叠、
// 1/4/8/16 路并发延迟基线、--upgrade-to-profile CLI 端到端拷贝升级与 --writable 重开）。
// 用法：node --experimental-sqlite tools/bench-v2-hotpaths.cjs <chatcoder-server-rs.exe>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { DatabaseSync } = require("node:sqlite");

const sha256File = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");

function httpJson(port, method, route, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const hdrs = { ...headers };
    if (payload) {
      hdrs["content-type"] = "application/json";
      hdrs["content-length"] = payload.length;
    }
    const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: hdrs, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(payload);
  });
}

async function startServer(exe, args, env, cwd) {
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c.toString(); });
  const ready = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("server ready timeout: " + stderr)), 15000);
    child.stdout.on("data", (c) => {
      buf += c.toString();
      if (buf.includes("\n")) {
        clearTimeout(timer);
        resolve(JSON.parse(buf.split("\n")[0]));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("server exited early code=" + code + " stderr=" + stderr));
    });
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

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil((sorted.length * p) / 100) - 1)].toFixed(2));
}

async function main() {
  const exe = path.resolve(process.argv[2] || "");
  assert(fs.existsSync(exe), "缺少 rust exe：" + exe);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-v2-hotpaths-")));
  const origDb = path.join(root, "legacy.sqlite3");
  const upgradedDir = path.join(root, "upgraded-profile");
  const projectDir = path.join(root, "proj");
  fs.mkdirSync(upgradedDir);
  fs.mkdirSync(projectDir);

  try {
    // 1. 生成含明文密钥、非封存凭据、已封存凭据和带引号模型名的合成老库
    const baseSql = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/tables.sql"), "utf8");
    const idxSql = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/indexes.sql"), "utf8");
    const legacy = new DatabaseSync(origDb);
    try {
      legacy.exec(baseSql);
      legacy.exec(idxSql);
      legacy.exec(`
        INSERT INTO providers(id,tenant_id,name,base_url,api_format,api_key,is_active,proxy_mode,credential_strategy,sort_order)
        VALUES(1,1,'LegacyOpenAI','https://example.invalid/v1','openai','sk-plain-legacy',1,'inherit','sticky',1);
        INSERT INTO provider_credentials(id,provider_id,label,api_key,priority,is_active,status)
        VALUES(1,1,'PlainCred','raw-token',0,1,'ok'),(2,1,'SealedCred','ccdp1:sealed-demo',1,1,'ok');
        INSERT INTO models(id,tenant_id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format)
        VALUES(1,1,1,'"quoted-model"',2,'byok',1,0,'openai'),(2,1,1,'clean-model',2,'byok',1,0,'openai');
        INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
        VALUES(1,'Demo','${projectDir.replaceAll("\\", "\\\\")}',0,0,0,0);
        INSERT INTO sessions(id,project_id,title,title_source,message_revision,model_id,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(1,1,'合成历史会话','auto',0,2,'active',0,'full','ask',1,0,'none',0);
      `);
    } finally {
      legacy.close();
    }
    const beforeHash = sha256File(origDb);

    // 2. 调用 --upgrade-to-profile CLI 验证 Copy-on-Upgrade
    const up = spawnSync(exe, ["--upgrade-to-profile"], {
      cwd: root,
      windowsHide: true,
      encoding: "utf8",
      env: { ...process.env, CHATCODER_SQLITE: origDb, CHATCODER_UPGRADE_PROFILE_DIR: upgradedDir },
    });
    assert.equal(up.status, 0, "upgrade failed: " + up.stderr);
    const receipt = JSON.parse(up.stdout);
    assert.equal(receipt.source_untouched, true);
    assert.equal(receipt.source_sha256_before, beforeHash);
    assert.equal(receipt.source_sha256_after, beforeHash);
    assert.equal(sha256File(origDb), beforeHash);
    assert.equal(receipt.legacy_plaintext_provider_keys_cleared, 1);
    assert.equal(receipt.credentials_requiring_reentry, 1);
    assert.equal(receipt.quoted_model_names_detected, 1);
    assert.equal(receipt.sessions_copied, 1);

    // 3. 用真实桌面资料库守卫重开升级后的目录，验证无缝衔接！
    const token = randomBytes(32).toString("hex");
    const origin = "chatcoder-ui://workspace";
    const headers = { Origin: origin, "x-chatcoder-desktop": token };
    const env = {
      ...process.env,
      CHATCODER_SQLITE: path.join(upgradedDir, "chatcoder.sqlite3"),
      CHATCODER_DESKTOP_ORIGIN: origin,
      CHATCODER_DESKTOP_PROFILE: upgradedDir,
      CHATCODER_DESKTOP_TOKEN: token,
      CHATCODER_USER_CONFIG: path.join(upgradedDir, "settings.json"),
      WORKSPACE_ROOT: path.join(upgradedDir, "workspace"),
      SERVER_PORT: "0",
    };
    const srv = await startServer(exe, ["--writable"], env, root);
    try {
      // 验证升级库中的会话完整可见且 WAL + singleflight + health_controller 生效
      const health = await httpJson(srv.port, "GET", "/api/health", null, headers);
      assert.equal(health.status, 200);
      assert.equal(health.json.database.wal, true);

      // 验证 POST /api/batch 正常合批 + 严格拒绝写/递归/调试/未授权作用域
      const batch = await httpJson(srv.port, "POST", "/api/batch", {
        requests: [
          { id: "h", method: "GET", path: "/api/health" },
          { id: "p", method: "GET", path: "/api/projects" },
          { id: "s", method: "GET", path: "/api/sessions" },
          { id: "m", method: "GET", path: "/api/models" },
          { id: "pr", method: "GET", path: "/api/providers" },
          { id: "deny-write", method: "POST", path: "/api/sessions" },
          { id: "deny-debug", method: "GET", path: "/api/debug/settings" },
          { id: "deny-self", method: "GET", path: "/api/batch" },
          { id: "deny-scope", method: "GET", path: "/api/profiles", query: { session_id: "1" } },
        ],
      }, headers);
      assert.equal(batch.status, 200, batch.raw);
      assert.equal(batch.json.succeeded, 5, JSON.stringify(batch.json));
      assert.equal(batch.json.rejected, 4, JSON.stringify(batch.json));
      const byId = Object.fromEntries(batch.json.results.map((r) => [r.id, r]));
      assert.equal(byId.s.body.length, 1);
      assert.equal(byId["deny-write"].status, 405);
      assert.equal(byId["deny-debug"].status, 403);
      assert.equal(byId["deny-self"].status, 403);
      assert.equal(byId["deny-scope"].status, 403);

      // 验证 1 / 4 / 8 / 16 并发读取延迟与 Singleflight 折叠命中率
      const latency = {};
      for (const conc of [1, 4, 8, 16]) {
        const samples = [];
        for (let wave = 0; wave < 4; wave++) {
          const jobs = Array.from({ length: conc }, async () => {
            const t0 = performance.now();
            const r = await httpJson(srv.port, "GET", "/api/sessions", null, headers);
            assert.equal(r.status, 200);
            samples.push(performance.now() - t0);
          });
          await Promise.all(jobs);
        }
        samples.sort((a, b) => a - b);
        latency[`c${conc}`] = { n: samples.length, p50_ms: pct(samples, 50), p95_ms: pct(samples, 95), p99_ms: pct(samples, 99) };
      }

      const diag = await httpJson(srv.port, "GET", "/api/diagnostics/performance", null, headers);
      assert.equal(diag.status, 200);
      assert(diag.json.singleflight && typeof diag.json.singleflight.requests === "number");
      assert(diag.json.health_controller && diag.json.write_epoch >= 0);

      console.log(JSON.stringify({
        ok: true,
        upgrade: {
          source_untouched: receipt.source_untouched,
          legacy_keys_cleared: receipt.legacy_plaintext_provider_keys_cleared,
          reentry_creds: receipt.credentials_requiring_reentry,
          quoted_models: receipt.quoted_model_names_detected,
          sessions_copied: receipt.sessions_copied,
        },
        batch: { succeeded: batch.json.succeeded, rejected: batch.json.rejected, total_elapsed_ms: Number(batch.json.total_elapsed_ms.toFixed(2)) },
        latency,
        singleflight: diag.json.singleflight,
        write_epoch: diag.json.write_epoch,
        health_controller_groups: Object.keys(diag.json.health_controller.lanes || diag.json.health_controller.groups || {}).length,
      }, null, 2));
    } finally {
      await srv.stop();
    }
  } finally {
    if (path.basename(root).startsWith("chatcoder-v2-hotpaths-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); }
      catch (e) { console.error("cleanup warning:", e.message); }
    }
  }
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});
