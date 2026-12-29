"use strict";
// plan-20261219-native-master：L5-BE-CONTRACT 补充写路由/生命周期/边界契约扫描（隔离库、零外网）。
// 覆盖此前 V2-ROUTE-EVIDENCE / V2-CRUD-EVIDENCE 尚未实测的 PUT / PATCH / DELETE / POST 安全闭环。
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
const outCsv = path.resolve(__dirname, "../docs/native-master/V2-CONTRACT-EXTRA.csv");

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
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, text, json, ms: +(performance.now() - t0).toFixed(2) });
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
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'ExtraProj','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    db.exec(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'Extra会话','auto',0,'active',0,'full','ask',1,0,'none',0);`);
    db.exec(`INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config) VALUES(1,1,'ExtraRoom','[{"agent":"chatcoder","model":"1","name":"m"}]','{}',1760000000,0,0,'relay','{}');`);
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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-extra-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);
  fs.writeFileSync(path.join(projDir, "hello.txt"), "hi\n");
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
  const check = async (domain, method, template, route, body, allowed) => {
    const res = await req(ready.port, token, method, route, body);
    const ok = allowed.includes(res.status);
    rows.push({ domain, method, template, http_status: res.status, expected: allowed.join("|"), ok, latency_ms: res.ms });
    assert.ok(![500, 502, 504].includes(res.status), `${method} ${route} -> ${res.status}: ${res.text.slice(0, 200)}`);
    return res;
  };

  try {
    // 1. Browser bookmarks & history full lifecycle
    const bm = await check("browser", "POST", "/api/browser/bookmarks", "/api/browser/bookmarks", { title: "Demo", url: "https://example.invalid" }, [200, 201]);
    const bmId = bm.json?.id ?? 999999;
    await check("browser", "PATCH", "/api/browser/bookmarks/{bookmark_id}", `/api/browser/bookmarks/${bmId}`, { title: "Demo2" }, [200, 404, 422]);
    await check("browser", "DELETE", "/api/browser/bookmarks/{bookmark_id}", `/api/browser/bookmarks/${bmId}`, undefined, [200, 404]);
    const bh = await check("browser", "POST", "/api/browser/history", "/api/browser/history", { title: "Demo", url: "https://example.invalid" }, [200, 201, 422]);
    const bhId = bh.json?.id ?? 999999;
    await check("browser", "DELETE", "/api/browser/history/{history_id}", `/api/browser/history/${bhId}`, undefined, [200, 404]);
    await check("browser", "DELETE", "/api/browser/history", "/api/browser/history", undefined, [200, 422]);

    // 2. Settings rules & community blocklist
    await check("community", "PUT", "/api/community/blocklist", "/api/community/blocklist", { blocked: [] }, [200, 400, 403, 422]);
    await check("settings", "PUT", "/api/settings/rules/workdir", "/api/settings/rules/workdir", { path: projDir }, [200, 400, 422]);
    await check("settings", "PUT", "/api/settings/rules/{scope}/{key}", "/api/settings/rules/global/AGENTS.md", { content: "# test\n" }, [200, 400, 403, 404, 422]);

    // 3. DB connections validation / lifecycle
    const dc = await check("db", "POST", "/api/db/connections", "/api/db/connections", { name: "x", kind: "sqlite", path: path.join(root, "nope.db") }, [200, 201, 400, 422]);
    const dcId = dc.json?.id ?? 999999;
    await check("db", "PATCH", "/api/db/connections/{conn_id}", `/api/db/connections/${dcId}`, { name: "x2" }, [200, 404, 422]);
    await check("db", "POST", "/api/db/connections/{conn_id}/test", `/api/db/connections/${dcId}/test`, {}, [200, 400, 404, 422]);
    await check("db", "DELETE", "/api/db/connections/{conn_id}", `/api/db/connections/${dcId}`, undefined, [200, 404]);

    // 4. Skills / MCP / Permission profiles / Plugins
    const mcp = await check("skills-mcp", "POST", "/api/mcp-servers", "/api/mcp-servers", { name: "demo-mcp", command: "node", args: [], transport: "stdio" }, [200, 201, 400, 422]);
    const mcpId = mcp.json?.id ?? 999999;
    await check("skills-mcp", "PATCH", "/api/mcp-servers/{server_id}", `/api/mcp-servers/${mcpId}`, { is_active: false }, [200, 404, 422]);
    await check("skills-mcp", "POST", "/api/mcp-servers/{server_id}/refresh-tools", `/api/mcp-servers/${mcpId}/refresh-tools`, {}, [200, 400, 403, 404, 409, 422, 503]);
    await check("skills-mcp", "DELETE", "/api/mcp-servers/{server_id}", `/api/mcp-servers/${mcpId}`, undefined, [200, 404]);
    await check("skills-mcp", "PATCH", "/api/skills/{skill_id}", "/api/skills/999999", { is_active: false }, [404, 422]);
    await check("skills-mcp", "DELETE", "/api/skills/{skill_id}", "/api/skills/999999", undefined, [404]);
    await check("skills-mcp", "DELETE", "/api/skills/repos/{repo_id}", "/api/skills/repos/999999", undefined, [200, 404]);
    await check("skills-mcp", "POST", "/api/permission-profiles", "/api/permission-profiles", { name: "demo-perm" }, [200, 201, 400, 422]);
    await check("skills-mcp", "DELETE", "/api/permission-profiles/{name}", "/api/permission-profiles/demo-perm", undefined, [200, 404]);
    await check("plugins", "PATCH", "/api/plugins/{name}/enabled", "/api/plugins/nonexistent-plugin/enabled", { enabled: false }, [400, 403, 404, 422]);
    await check("plugins", "DELETE", "/api/plugins/{name}", "/api/plugins/nonexistent-plugin", undefined, [400, 403, 404]);

    // 5. Projects files CRUD in isolated temp directory
    await check("projects", "POST", "/api/projects/{project_id}/files/create", "/api/projects/1/files/create", { path: "note.txt", kind: "file", content: "v1" }, [200, 201, 400, 422]);
    await check("projects", "POST", "/api/projects/{project_id}/files/duplicate", "/api/projects/1/files/duplicate", { path: "hello.txt" }, [200, 201, 400, 422]);
    await check("projects", "POST", "/api/projects/{project_id}/files/rename", "/api/projects/1/files/rename", { from: "note.txt", to: "note2.txt" }, [200, 400, 404, 422]);
    await check("projects", "POST", "/api/projects/{project_id}/files/delete", "/api/projects/1/files/delete", { path: "note2.txt" }, [200, 400, 404, 422]);

    // 6. Sessions actions (rename / fork / side / stop / worktree delete)
    await check("sessions", "POST", "/api/sessions/{session_id}/rename", "/api/sessions/1/rename", { title: "Renamed" }, [200, 400, 422]);
    const fk = await check("sessions", "POST", "/api/sessions/{session_id}/fork", "/api/sessions/1/fork", { request_id: "fork-extra-1" }, [200, 201, 400, 422]);
    await check("sessions", "POST", "/api/sessions/{session_id}/side-sessions", "/api/sessions/1/side-sessions", { title: "Side" }, [200, 201, 400, 422]);
    await check("sessions", "POST", "/api/sessions/{session_id}/stop", "/api/sessions/1/stop", {}, [200, 404, 409, 422]);
    await check("sessions", "DELETE", "/api/sessions/{session_id}/worktree", "/api/sessions/1/worktree", undefined, [200, 400, 403, 404, 409, 503]);
    if (fk.json?.id) await req(ready.port, token, "DELETE", `/api/sessions/${fk.json.id}`);

    // 7. Providers / Credentials / Turns / Collaboration / Workflows / Memories / Symbol index / Archive / Microapps negative & safe checks
    await check("providers", "POST", "/api/providers/reorder", "/api/providers/reorder", { ids: [] }, [200, 400, 422]);
    await check("providers", "PATCH", "/api/providers/{provider_id}/models/batch", "/api/providers/999999/models/batch", { model_ids: [], is_active: true }, [400, 404, 422]);
    await check("providers", "PATCH", "/api/credentials/{credential_id}", "/api/credentials/999999", { label: "x" }, [404, 422]);
    await check("providers", "DELETE", "/api/credentials/{credential_id}", "/api/credentials/999999", undefined, [404]);
    await check("providers", "POST", "/api/credentials/{credential_id}/reset", "/api/credentials/999999/reset", {}, [404, 422]);
    await check("turns", "PUT", "/api/turns/{turn_id}/reviews", "/api/turns/999999/reviews", { reviews: [] }, [400, 404, 422]);
    await check("turns", "POST", "/api/turns/{turn_id}/cancel", "/api/turns/999999/cancel", {}, [200, 404, 409]);
    await check("turns", "POST", "/api/turns/{turn_id}/rollback", "/api/turns/999999/rollback", {}, [400, 404, 409, 422]);
    await check("collaboration", "POST", "/api/collaboration/rooms/{room_id}/stop", "/api/collaboration/rooms/1/stop", {}, [200, 404, 409]);
    await check("collaboration", "PATCH", "/api/collaboration/accounts/{account_id}", "/api/collaboration/accounts/999999", { label: "x" }, [404, 422]);
    await check("collaboration", "DELETE", "/api/collaboration/accounts/{account_id}", "/api/collaboration/accounts/999999", undefined, [404]);
    await check("collaboration", "DELETE", "/api/collaboration/rooms/{room_id}/queue/{item_id}", "/api/collaboration/rooms/1/queue/999999", undefined, [200, 404]);
    await check("memories", "PATCH", "/api/memories/{memory_id}", "/api/memories/999999", { content: "x" }, [404, 405, 422]);
    await check("memories", "DELETE", "/api/memories/{memory_id}", "/api/memories/999999", undefined, [404, 405]);
    await check("workflows", "POST", "/api/workflows/{program_id}/cancel", "/api/workflows/999999/cancel", {}, [404, 409, 422]);
    await check("workflows", "POST", "/api/workflows/{program_id}/pause", "/api/workflows/999999/pause", {}, [404, 409, 422]);
    await check("workflows", "POST", "/api/workflows/{program_id}/resume", "/api/workflows/999999/resume", {}, [404, 409, 422]);
    await check("symbol-index", "POST", "/api/symbol-index/disable", "/api/symbol-index/disable", { project_id: 1 }, [200, 400, 422]);
    await check("symbol-index", "POST", "/api/symbol-index/enable", "/api/symbol-index/enable", { project_id: 1 }, [200, 400, 422]);
    await check("diagnostics", "POST", "/api/diagnostics/checkpoints/cleanup", "/api/diagnostics/checkpoints/cleanup", {}, [200, 400, 403, 422]);
    await check("microapps", "DELETE", "/api/microapps/{appId}/{version}", "/api/microapps/nonexistent/0.0.0", undefined, [400, 403, 404]);
    await check("desktop", "PUT", "/api/desktop/recipes/{recipe_id}", "/api/desktop/recipes/nonexistent", { name: "x" }, [400, 404, 422]);
    await check("desktop", "DELETE", "/api/desktop/recipes", "/api/desktop/recipes", undefined, [200, 400, 404, 422]);
    await check("archive", "POST", "/api/archive/purge", "/api/archive/purge", { session_ids: [], project_ids: [] }, [200, 400, 409, 422]);
    await check("projects", "DELETE", "/api/projects/worktrees/{worktree_project_id}", "/api/projects/worktrees/999999", undefined, [400, 403, 404, 409, 503]);
    await check("projects", "DELETE", "/api/projects/{project_id}", "/api/projects/999999", undefined, [404]);

    const csv = ["domain,method,template,http_status,expected,ok,latency_ms"]
      .concat(rows.map((r) => `${r.domain},${r.method},${r.template},${r.http_status},${r.expected},${r.ok},${r.latency_ms}`))
      .join("\n") + "\n";
    fs.writeFileSync(outCsv, csv, "utf8");
    const passed = rows.filter((r) => r.ok).length;
    console.log(JSON.stringify({ total: rows.length, passed, failed: rows.length - passed, csv: outCsv, fails: rows.filter((r) => !r.ok) }, null, 2));
    assert.equal(passed, rows.length, "Some extra contract assertions failed");
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    if (path.basename(root).startsWith("chatcoder-extra-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
  }
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
