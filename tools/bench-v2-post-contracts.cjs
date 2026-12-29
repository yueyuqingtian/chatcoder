"use strict";
// plan-20261219-native-master：L5-BE-CONTRACT 补齐非 OAuth / 非 Git 的安全 POST 动作边界与校验扫描（隔离库、零外网）。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");

const exePath = process.env.CHATCODER_NATIVE_EXE
  || "C:\\Users\\yueyuqingtian\\AppData\\Local\\Temp\\chatcoder_rust_1216\\backend-resources-1219-rust-ws2\\dist\\chatcoder-native\\chatcoder-server-rs.exe";
const outCsv = path.resolve(__dirname, "../docs/native-master/V2-CONTRACT-POST.csv");

function req(port, token, method, route, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "x-chatcoder-desktop": token };
    if (data !== null) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(data);
    }
    const t0 = performance.now();
    const r = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, text, ms: +(performance.now() - t0).toFixed(2) });
      });
    });
    r.on("error", reject);
    if (data !== null) r.write(data);
    r.end();
  });
}

function seed(root, profileDir, projDir) {
  const { DatabaseSync } = require("node:sqlite");
  const rawDb = path.join(root, "seed.sqlite3");
  const tables = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/tables.sql"), "utf8");
  const indexes = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/indexes.sql"), "utf8");
  const db = new DatabaseSync(rawDb);
  try {
    db.exec(tables);
    db.exec(indexes);
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'PostProj','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    db.exec(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'Post会话','auto',0,'active',0,'full','ask',1,0,'none',0);`);
    db.exec(`INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config) VALUES(1,1,'PostRoom','[{"agent":"chatcoder","model":"1","name":"m"}]','{}',1760000000,0,0,'relay','{}');`);
  } finally {
    db.close();
  }
  const up = spawnSync(exePath, ["--upgrade-to-profile"], {
    cwd: root, windowsHide: true, encoding: "utf8",
    env: { ...process.env, CHATCODER_SQLITE: rawDb, CHATCODER_UPGRADE_PROFILE_DIR: profileDir },
  });
  assert.equal(up.status, 0, "seed upgrade failed: " + up.stderr);
}

async function main() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-post-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);
  seed(root, profileDir, projDir);

  const token = randomBytes(32).toString("hex");
  const child = spawn(exePath, ["--writable"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
      CHATCODER_SQLITE: path.join(profileDir, "chatcoder.sqlite3"),
      CHATCODER_DESKTOP_ORIGIN: "chatcoder-ui://workspace",
      CHATCODER_DESKTOP_PROFILE: profileDir,
      CHATCODER_DESKTOP_TOKEN: token,
      CHATCODER_USER_CONFIG: path.join(profileDir, "settings.json"),
      WORKSPACE_ROOT: path.join(profileDir, "workspace"),
      SERVER_PORT: "0",
    },
  });

  const ready = await new Promise((resolve, reject) => {
    let buf = "", errBuf = "";
    child.stderr.on("data", (c) => { errBuf += c.toString(); });
    const t = setTimeout(() => reject(new Error("ready timeout: " + errBuf)), 15000);
    child.stdout.on("data", (c) => { buf += c.toString(); if (buf.includes("\n")) { clearTimeout(t); resolve(JSON.parse(buf.split("\n")[0])); } });
    child.once("exit", (code) => { clearTimeout(t); reject(new Error("exit " + code + ": " + errBuf)); });
  });

  const rows = [];
  const probes = [
    ["browser", "/api/browser/bookmarks/import", "/api/browser/bookmarks/import", { bookmarks: [] }],
    ["collaboration", "/api/collaboration/accounts/login/{login_id}/cancel", "/api/collaboration/accounts/login/nope/cancel", {}],
    ["collaboration", "/api/collaboration/accounts/login/{login_id}/complete", "/api/collaboration/accounts/login/nope/complete", {}],
    ["collaboration", "/api/collaboration/accounts/{account_id}/activate", "/api/collaboration/accounts/999999/activate", {}],
    ["collaboration", "/api/collaboration/accounts/{account_id}/refresh", "/api/collaboration/accounts/999999/refresh", {}],
    ["collaboration", "/api/collaboration/rooms/{room_id}/answer", "/api/collaboration/rooms/1/answer", {}],
    ["collaboration", "/api/collaboration/rooms/{room_id}/queue", "/api/collaboration/rooms/1/queue", {}],
    ["collaboration", "/api/collaboration/rooms/{room_id}/queue/{item_id}/flush", "/api/collaboration/rooms/1/queue/999999/flush", {}],
    ["collaboration", "/api/collaboration/rooms/{room_id}/switch-resume", "/api/collaboration/rooms/1/switch-resume", {}],
    ["community", "/api/community/install", "/api/community/install", {}],
    ["desktop", "/api/desktop/probe", "/api/desktop/probe", {}],
    ["desktop", "/api/desktop/recipes/delete", "/api/desktop/recipes/delete", { ids: [] }],
    ["desktop", "/api/desktop/recipes/import", "/api/desktop/recipes/import", { recipes: [] }],
    ["diagnostics", "/api/diagnostics/symbol-index/rebuild", "/api/diagnostics/symbol-index/rebuild", {}],
    ["market", "/api/market/install", "/api/market/install", {}],
    ["skills-mcp", "/api/mcp-servers/scan", "/api/mcp-servers/scan", {}],
    ["memories", "/api/memories/consolidate", "/api/memories/consolidate", {}],
    ["memories", "/api/memories/{memory_id}/promote", "/api/memories/999999/promote", {}],
    ["microapps-ext", "/api/microapps-ext/{microappId}/validate", "/api/microapps-ext/nonexistent/validate", {}],
    ["microapps", "/api/microapps/import", "/api/microapps/import", {}],
    ["microapps", "/api/microapps/{appId}/validate", "/api/microapps/nonexistent/validate", {}],
    ["plugins", "/api/plugins/install-dir", "/api/plugins/install-dir", {}],
    ["plugins", "/api/plugins/install-git", "/api/plugins/install-git", {}],
    ["projects", "/api/projects/worktrees/cleanup-stale", "/api/projects/worktrees/cleanup-stale", {}],
    ["projects", "/api/projects/{project_id}/worktrees", "/api/projects/1/worktrees", {}],
    ["providers", "/api/providers/{provider_id}/credentials", "/api/providers/999999/credentials", {}],
    ["providers", "/api/providers/{provider_id}/models", "/api/providers/999999/models", {}],
    ["providers", "/api/providers/{provider_id}/models/batch-delete", "/api/providers/999999/models/batch-delete", { model_ids: [] }],
    ["providers", "/api/providers/{provider_id}/scan", "/api/providers/999999/scan", {}],
    ["scheduled", "/api/scheduled-tasks/{task_id}/run", "/api/scheduled-tasks/999999/run", {}],
    ["sessions", "/api/sessions/{session_id}/bg-processes/{shell_id}/stop", "/api/sessions/1/bg-processes/nope/stop", {}],
    ["sessions", "/api/sessions/{session_id}/compactions/{compaction_id}/restore", "/api/sessions/1/compactions/999999/restore", {}],
    ["workflows", "/api/sessions/{session_id}/workflows/draft", "/api/sessions/1/workflows/draft", {}],
    ["sessions", "/api/sessions/{session_id}/worktree", "/api/sessions/1/worktree", {}],
    ["skills-mcp", "/api/skills", "/api/skills", {}],
    ["skills-mcp", "/api/skills/import-local", "/api/skills/import-local", {}],
    ["skills-mcp", "/api/skills/repos", "/api/skills/repos", {}],
    ["skills-mcp", "/api/skills/repos/import", "/api/skills/repos/import", {}],
    ["skills-mcp", "/api/skills/repos/{repo_id}/sync", "/api/skills/repos/999999/sync", {}],
    ["skills-mcp", "/api/skills/scan", "/api/skills/scan", {}],
    ["suggestions", "/api/suggestions/{suggestion_id}/accept", "/api/suggestions/999999/accept", {}],
    ["suggestions", "/api/suggestions/{suggestion_id}/dismiss", "/api/suggestions/999999/dismiss", {}],
    ["symbol-index", "/api/symbol-index/rebuild", "/api/symbol-index/rebuild", {}],
    ["turns", "/api/turns", "/api/turns", {}],
    ["turns", "/api/turns/sessions/{session_id}/subagents/{agent_id}/cancel", "/api/turns/sessions/1/subagents/nope/cancel", {}],
    ["turns", "/api/turns/{turn_id}/inputs", "/api/turns/999999/inputs", {}],
    ["turns", "/api/turns/{turn_id}/plan/confirm", "/api/turns/999999/plan/confirm", {}],
    ["turns", "/api/turns/{turn_id}/resume", "/api/turns/999999/resume", {}],
    ["turns", "/api/turns/{turn_id}/revert_files", "/api/turns/999999/revert_files", {}],
    ["turns", "/api/turns/{turn_id}/tasks/{task_id}/retry", "/api/turns/999999/tasks/999999/retry", {}],
    ["upload", "/api/upload", "/api/upload", {}],
    ["utils", "/api/utils/open-path", "/api/utils/open-path", {}],
    ["utils", "/api/utils/pick-directory", "/api/utils/pick-directory", {}],
    ["workflows", "/api/workflows/templates/{key}/copy", "/api/workflows/templates/nope/copy", {}],
    ["workflows", "/api/workflows/{program_id}/flows/{flow_key}/template", "/api/workflows/999999/flows/f1/template", {}],
    ["workflows", "/api/workflows/{program_id}/gates/{flow_key}/{node_key}", "/api/workflows/999999/gates/f1/n1", {}],
    ["workflows", "/api/workflows/{program_id}/nodes/{flow_key}/{node_key}/note", "/api/workflows/999999/nodes/f1/n1/note", {}],
    ["workflows", "/api/workflows/{program_id}/nodes/{flow_key}/{node_key}/retry", "/api/workflows/999999/nodes/f1/n1/retry", {}],
    ["workflows", "/api/workflows/{program_id}/start", "/api/workflows/999999/start", {}],
    ["workflows", "/api/workflows/{program_id}/template", "/api/workflows/999999/template", {}],
  ];

  try {
    const serverErrors = [];
    for (const [domain, template, route, body] of probes) {
      const res = await req(ready.port, token, "POST", route, body);
      rows.push({ domain, method: "POST", template, http_status: res.status, latency_ms: res.ms });
      if ([500, 502, 504].includes(res.status)) {
        serverErrors.push({ route, status: res.status, body: res.text.slice(0, 200) });
      }
    }
    const csv = ["domain,method,template,http_status,latency_ms"]
      .concat(rows.map((r) => `${r.domain},${r.method},${r.template},${r.http_status},${r.latency_ms}`))
      .join("\n") + "\n";
    fs.writeFileSync(outCsv, csv, "utf8");
    const counts = {};
    for (const r of rows) counts[r.http_status] = (counts[r.http_status] || 0) + 1;
    console.log(JSON.stringify({ total: rows.length, counts, serverErrors, csv: outCsv }, null, 2));
    assert.equal(serverErrors.length, 0, "Unexpected 500/502/504 errors!");
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    if (path.basename(root).startsWith("chatcoder-post-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
  }
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
