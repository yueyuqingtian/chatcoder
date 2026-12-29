"use strict";
// plan-20261219-native-master：L5-BE-CONTRACT 实测 HTTP 路由契约覆盖采集器。
// 在完全隔离的合成数据库上启动官方 4-crate Workspace Rust 后端，逐域发送真实 HTTP 请求，
// 断言零 500 panic、退役调试路由保持 404，并生成 docs/native-master/V2-ROUTE-EVIDENCE.csv。
// 用法：node --experimental-sqlite tools/bench-v2-contracts.cjs <chatcoder-server-rs.exe>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { DatabaseSync } = require("node:sqlite");

function reqHttp(port, method, route, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const hdrs = { ...headers };
    if (payload) {
      hdrs["content-type"] = "application/json";
      hdrs["content-length"] = payload.length;
    }
    const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: hdrs, agent: false }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const raw = Buffer.concat(parts).toString("utf8");
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(payload);
  });
}

async function startServer(exe, env, cwd) {
  const child = spawn(exe, ["--init-empty"], { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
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

function csvCell(v) {
  const s = String(v ?? "");
  return /[,"\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

async function main() {
  const exe = path.resolve(process.argv[2] || "");
  assert(fs.existsSync(exe), "缺少 Rust exe：" + exe);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-contracts-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);
  const token = randomBytes(32).toString("hex");
  const origin = "chatcoder-ui://workspace";
  const headers = { Origin: origin, "x-chatcoder-desktop": token };

  const env = {
    ...process.env,
    CHATCODER_SQLITE: path.join(profileDir, "chatcoder.sqlite3"),
    CHATCODER_DESKTOP_ORIGIN: origin,
    CHATCODER_DESKTOP_PROFILE: profileDir,
    CHATCODER_DESKTOP_TOKEN: token,
    CHATCODER_USER_CONFIG: path.join(profileDir, "settings.json"),
    WORKSPACE_ROOT: path.join(profileDir, "workspace"),
    SERVER_PORT: "0",
  };

  try {
    const srv = await startServer(exe, env, root);
    try {
      // 准备最小合成夹具（全部通过真实 HTTP API 创建）
      const prov = (await reqHttp(srv.port, "POST", "/api/providers", {
        name: "ContractMock", base_url: "https://example.invalid/v1", api_format: "openai",
      }, headers)).json;
      assert(prov?.id, "create provider failed");
      const model = (await reqHttp(srv.port, "POST", "/api/models", {
        name: "contract-model", provider_id: prov.id, context_window: 16000,
      }, headers)).json;
      assert(model?.id, "create model failed");
      const proj = (await reqHttp(srv.port, "POST", "/api/projects", {
        name: "ContractProj", path: projDir,
      }, headers)).json;
      assert(proj?.id, "create project failed");
      const sess = (await reqHttp(srv.port, "POST", "/api/sessions", {
        project_id: proj.id, title: "契约测试会话", model_id: model.id,
      }, headers)).json;
      assert(sess?.id, "create session failed");
      const room = (await reqHttp(srv.port, "POST", "/api/collaboration/rooms", {
        project: proj.id, title: "契约测试房间", members: [{ agent: "chatcoder", model: String(model.id) }],
      }, headers)).json;
      assert(room?.id, "create room failed");
      const hook = (await reqHttp(srv.port, "POST", "/api/hooks", {
        name: "contract-hook", event: "pre_tool", command: "echo ok",
      }, headers)).json;
      const sub = (await reqHttp(srv.port, "POST", "/api/subagents", {
        name: "contract_agent", description: "契约验证", system_prompt: "test",
      }, headers)).json;
      const recipe = (await reqHttp(srv.port, "POST", "/api/desktop/recipes", {
        name: "契约配方", description: "demo", steps: [],
      }, headers)).json;

      // 通过 --routes 读取全部注册路由（含 4 扩展），只对安全的无副作用 GET / 特定 POST 采样
      const { spawnSync } = require("node:child_process");
      const routesJson = JSON.parse(spawnSync(exe, ["--routes"], { encoding: "utf8", windowsHide: true }).stdout);
      const replacements = {
        "{project_id}": String(proj.id),
        "{worktree_project_id}": String(proj.id),
        "{session_id}": String(sess.id),
        "{room_id}": String(room.id),
        "{provider_id}": String(prov.id),
        "{model_id}": String(model.id),
        "{hook_id}": String(hook?.id || 999999),
        "{profile_id}": String(sub?.id || 999999),
        "{recipe_id}": String(recipe?.id || 999999),
        "{turn_id}": "999999",
        "{task_id}": "999999",
        "{rule_id}": "999999",
        "{program_id}": "999999",
        "{flow_key}": "main",
        "{node_key}": "start",
        "{key}": "missing-key",
        "{scope}": "global",
        "{name}": "missing-plugin",
        "{appId}": "missing-app",
        "{microappId}": "missing-app",
        "{role_key}": "missing-role",
        "{agent}": "chatcoder",
        "{conn_id}": "999999",
        "{repo_id}": "999999",
        "{bookmark_id}": "999999",
        "{entry_id}": "999999",
        "{memory_id}": "999999",
        "{account_id}": "999999",
        "{file_id}": "missing",
        "{filename}": "missing.txt",
        "{shell_id}": "missing",
        "{item_id}": "999999",
        "{agent_id}": "999999",
        "{folder_id}": "999999",
        "{draft_id}": "999999",
        "{snapshot_id}": "999999",
        "{credential_id}": "999999",
        "{scheduled_id}": "999999",
        "{template_key}": "missing-tpl",
        "{id}": "999999",
      };

      const rows = [];
      let serverErrors = 0;
      let passed = 0;
      for (const r of routesJson.routes) {
        if (r.method === "WS") continue;
        if (r.method !== "GET") continue;
        let concrete = r.path;
        for (const [k, v] of Object.entries(replacements)) concrete = concrete.replaceAll(k, v);
        if (concrete.includes("{")) {
          rows.push([r.method, r.path, "SKIP_UNBOUND_PARAM", "", "", ""]);
          continue;
        }
        // 为特定必填查询参数补齐安全值
        if (r.path.startsWith("/api/git/")) concrete += (concrete.includes("?") ? "&" : "?") + "workspace=" + encodeURIComponent(projDir);
        if (r.path === "/api/db/policy") concrete += "?project_id=" + proj.id;
        if (r.path === "/api/db/connections") concrete += "?project_id=" + proj.id;
        if (r.path === "/api/symbol-index/search") concrete += "?workspace=" + encodeURIComponent(projDir) + "&query=demo";
        if (r.path === "/api/utils/browse-dirs" || r.path === "/api/utils/resolve-dir") concrete += "?path=" + encodeURIComponent(projDir);
        if (r.path === "/api/utils/scan-rules-docs") concrete += "?workspace=" + encodeURIComponent(projDir);

        const t0 = performance.now();
        const res = await reqHttp(srv.port, "GET", concrete, null, headers);
        const ms = (performance.now() - t0).toFixed(2);
        const isJson = res.json !== null;
        const isExpectedUnavailable503 = res.status === 503 && (
          r.path.startsWith("/api/git/")
          || r.path === "/api/projects/{project_id}/worktrees"
          || r.path === "/api/projects/worktrees/{worktree_project_id}/repos"
          || r.path === "/api/community/detail"
        );
        if (res.status >= 500 && !isExpectedUnavailable503) serverErrors++;
        else passed++;
        rows.push([
          r.method,
          r.path,
          isExpectedUnavailable503 ? "TESTED_UNAVAILABLE_503" : "TESTED",
          res.status,
          ms,
          isJson ? "json" : "non-json",
        ]);
      }

      // 额外验证 POST /api/batch 扩展路由 & 退役调试路由保持 404
      const bt0 = performance.now();
      const batch = await reqHttp(srv.port, "POST", "/api/batch", {
        requests: [{ id: "h", method: "GET", path: "/api/health" }, { id: "s", method: "GET", path: "/api/sessions" }],
      }, headers);
      const bms = (performance.now() - bt0).toFixed(2);
      if (batch.status >= 500) serverErrors++; else passed++;
      rows.push(["POST", "/api/batch", "TESTED_EXT", batch.status, bms, batch.json ? "json" : "non-json"]);

      for (const retired of ["/api/debug/settings", "/api/debug/status", "/api/debug/attach"]) {
        const res = await reqHttp(srv.port, "GET", retired, null, headers);
        assert.equal(res.status, 404, `retired route ${retired} returned ${res.status}`);
        rows.push(["GET", retired, "RETIRED_404_OK", res.status, "0", "json"]);
      }

      const outCsv = path.resolve(__dirname, "../docs/native-master/V2-ROUTE-EVIDENCE.csv");
      const lines = ["method,path,outcome,http_status,latency_ms,body_kind", ...rows.map((r) => r.map(csvCell).join(","))];
      fs.writeFileSync(outCsv, lines.join("\n") + "\n", "utf8");

      const statusDist = {};
      for (const r of rows) if (r[2].startsWith("TESTED")) statusDist[r[3]] = (statusDist[r[3]] || 0) + 1;
      console.log(JSON.stringify({ ok: serverErrors === 0, tested: passed, serverErrors, statusDist, csv: outCsv }, null, 2));
      assert.equal(serverErrors, 0, `发现 ${serverErrors} 个 5xx 错误，详见 ${outCsv}`);
    } finally {
      await srv.stop();
    }
  } finally {
    if (path.basename(root).startsWith("chatcoder-contracts-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); }
      catch (e) { console.error("cleanup warning:", e.message); }
    }
  }
}

main().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
