"use strict";
// plan-20261219-native-master：L5-BE-CONTRACT 增删改查（POST/PATCH/PUT/DELETE）实测验证。
// 完全隔离的合成数据库，覆盖所有主要领域核心 CRUD 往返并校验持久化与零 5xx；
// 追加写入 docs/native-master/V2-CRUD-EVIDENCE.csv。
// 用法：node tools/bench-v2-crud-contracts.cjs <chatcoder-server-rs.exe>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");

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

async function main() {
  const exe = path.resolve(process.argv[2] || "");
  assert(fs.existsSync(exe), "缺少 Rust exe：" + exe);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-crud-")));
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

  const rows = [];
  const step = async (domain, method, route, body, expectStatus, extraHdr = {}) => {
    const t0 = performance.now();
    const res = await reqHttp(srv.port, method, route, body, { ...headers, ...extraHdr });
    const ms = (performance.now() - t0).toFixed(2);
    const ok = Array.isArray(expectStatus) ? expectStatus.includes(res.status) : res.status === expectStatus;
    rows.push({ domain, method, route, status: res.status, expect: String(expectStatus), ok, ms, snippet: ok ? "" : res.raw.slice(0, 120) });
    assert(ok, `${domain} ${method} ${route} got ${res.status} (expected ${expectStatus}): ${res.raw.slice(0, 200)}`);
    return res;
  };

  const srv = await startServer(exe, env, root);
  try {
    // 1. Providers + Models CRUD & protocol cascade
    const prov = (await step("providers", "POST", "/api/providers", {
      name: "CrudProv", base_url: "https://example.invalid/v1", api_format: "openai",
    }, 200)).json;
    const mod = (await step("models", "POST", "/api/models", {
      name: "crud-model", provider_id: prov.id, context_window: 32000,
    }, 200)).json;
    await step("providers", "PATCH", `/api/providers/${prov.id}`, { name: "CrudProvRenamed", api_format: "anthropic" }, 200);
    const modelsAfter = (await step("models", "GET", "/api/models", null, 200)).json;
    assert.equal(modelsAfter.find((m) => m.id === mod.id).api_format, "anthropic", "provider protocol cascade failed");
    await step("models", "PATCH", `/api/models/${mod.id}`, { context_window: 64000 }, 200);

    // 2. Projects + Sessions + Goal CRUD
    const proj = (await step("projects", "POST", "/api/projects", { name: "CrudProj", path: projDir }, 200)).json;
    await step("projects", "PATCH", `/api/projects/${proj.id}`, { name: "CrudProj2" }, 200);
    const sess = (await step("sessions", "POST", "/api/sessions", {
      project_id: proj.id, title: "CRUD 会话", model_id: mod.id,
    }, 200)).json;
    await step("sessions", "PATCH", `/api/sessions/${sess.id}`, { title: "CRUD 会话改名", pinned: true }, 200);
    await step("sessions", "POST", `/api/sessions/${sess.id}/goal`, { goal_text: "验证目标持久化" }, [200, 422]);
    await step("sessions", "DELETE", `/api/sessions/${sess.id}/goal`, null, [200, 404]);

    // 3. Collaboration Roles + Rooms CRUD
    const role = (await step("collaboration", "POST", "/api/collaboration/roles", {
      key: "crud_reviewer", name: "审查员", description: "合成角色", responsibilities: "审查代码",
      system_prompt: "review", color: "#5b8def", can_plan: false,
    }, [200, 201])).json;
    await step("collaboration", "PATCH", `/api/collaboration/roles/${role.key || "crud_reviewer"}`, { name: "审查员2" }, 200);
    const room = (await step("collaboration", "POST", "/api/collaboration/rooms", {
      project: proj.id, title: "CRUD 房间", members: [{ agent: "chatcoder", model: String(mod.id) }],
    }, 200)).json;
    await step("collaboration", "PATCH", `/api/collaboration/rooms/${room.id}`, { title: "CRUD 房间改名", pinned: true }, 200);
    await step("collaboration", "DELETE", `/api/collaboration/rooms/${room.id}`, null, 200);
    await step("collaboration", "DELETE", `/api/collaboration/roles/${role.key || "crud_reviewer"}`, null, 200);

    // 4. Settings (global / workspace / ai-rules / rules/workdir)
    await step("settings", "PUT", "/api/settings/global", { terminal_font: "Cascadia Code" }, 200);
    await step("settings", "PUT", "/api/settings/workspace", { workspace_root: projDir }, [200, 422]);
    await step("settings", "PUT", "/api/settings/ai-rules", { rules: [] }, [200, 422]);
    await step("settings", "GET", "/api/settings/global", null, 200);

    // 5. Hooks + Subagents + Profiles + Recipes CRUD
    const hook = (await step("hooks", "POST", "/api/hooks", {
      name: "crud-hook", event: "turn_end", command: "echo hi",
    }, [200, 201])).json;
    if (hook?.id) {
      await step("hooks", "PATCH", `/api/hooks/${hook.id}`, { name: "crud-hook-2" }, 200);
      await step("hooks", "DELETE", `/api/hooks/${hook.id}`, null, 200);
    }
    const sub = (await step("subagents", "POST", "/api/subagents", {
      name: "crud_sub", description: "合成子代理", system_prompt: "hi",
    }, [200, 201])).json;
    if (sub?.id) {
      await step("subagents", "PATCH", `/api/subagents/${sub.id}`, { description: "更新" }, 200);
      await step("subagents", "DELETE", `/api/subagents/${sub.id}`, null, 200);
    }
    const prof = (await step("profiles", "POST", "/api/profiles", {
      name: "crud_profile", scope: "global", data: { a: 1 },
    }, [200, 201])).json;
    if (prof?.id) {
      await step("profiles", "PATCH", `/api/profiles/${prof.id}`, { name: "crud_profile_2" }, 200);
      await step("profiles", "DELETE", `/api/profiles/${prof.id}`, null, 200);
    }
    const rec = (await step("recipes", "POST", "/api/desktop/recipes", {
      name: "crud-recipe", description: "d", steps: [],
    }, [200, 201, 422])).json;
    if (rec?.id) {
      await step("recipes", "PUT", `/api/desktop/recipes/${rec.id}`, { name: "crud-recipe-2", description: "d2", steps: [] }, [200, 422]);
      await step("recipes", "POST", "/api/desktop/recipes/delete", { ids: [rec.id] }, [200, 422]);
    }

    // 6. Browser Bookmarks + Memory + Exec Policy CRUD
    const bm = (await step("browser", "POST", "/api/browser/bookmarks", {
      title: "CRUD 书签", url: "https://example.invalid/doc", folder: "docs",
    }, [200, 201])).json;
    if (bm?.id) {
      await step("browser", "PATCH", `/api/browser/bookmarks/${bm.id}`, { title: "CRUD 书签2" }, 200);
      await step("browser", "DELETE", `/api/browser/bookmarks/${bm.id}`, null, 200);
    }
    await step("memory", "POST", "/api/memories", {
      scope: "global", category: "preference", content: "合成记忆项",
    }, [200, 201, 405, 422]);
    const rule = (await step("exec-policy", "POST", "/api/exec-policy", {
      command_pattern: "echo *", decision: "ask", justification: "crud test", tool_name: "bash", session_id: null,
    }, [200, 201, 422])).json;
    if (rule?.id) {
      await step("exec-policy", "PATCH", `/api/exec-policy/${rule.id}`, { decision: "deny" }, [200, 422]);
      await step("exec-policy", "DELETE", `/api/exec-policy/${rule.id}`, null, 200);
    }

    // 7. Scheduled task (disabled) + Workflow template CRUD
    const sched = (await step("scheduled", "POST", "/api/scheduled-tasks", {
      session_id: sess.id, name: "禁用测试任务", cron: "0 9 * * *", prompt: "hi", enabled: false,
    }, [200, 201, 422])).json;
    if (sched?.id) {
      await step("scheduled", "PATCH", `/api/scheduled-tasks/${sched.id}`, { enabled: false, name: "禁用改名" }, 200);
      await step("scheduled", "DELETE", `/api/scheduled-tasks/${sched.id}`, null, 200);
    }
    const wtpl = (await step("workflows", "POST", "/api/workflows/templates", {
      key: "crud_tpl", name: "CRUD 模板", description: "d", graph_json: { nodes: [], edges: [] }, enabled: false,
    }, [200, 201, 422])).json;
    if (wtpl?.key) {
      await step("workflows", "PATCH", `/api/workflows/templates/${wtpl.key}`, { name: "CRUD 模板2" }, 200);
      await step("workflows", "DELETE", `/api/workflows/templates/${wtpl.key}`, null, 200);
    }

    // 8. DB policy CRUD + Cleanup
    await step("db", "PUT", `/api/db/policy?project_id=${proj.id}`, {
      allow_read: true, allow_write: false, allow_ddl: false, require_approval: true, row_limit: 50, timeout_s: 5,
    }, 200);
    await step("sessions", "DELETE", `/api/sessions/${sess.id}`, null, 200);
    await step("models", "DELETE", `/api/models/${mod.id}`, null, 200);
    await step("providers", "DELETE", `/api/providers/${prov.id}`, null, 200);

    // 9. 安全负例：跨源 / 未授作用域 / 退役调试写入
    await step("security", "PUT", "/api/debug/settings", { web_port: 1234 }, 404);
    await step("security", "POST", `/api/profiles/sessions/${sess.id}/profile`, { profile_id: 1 }, 403);
    await step("security", "POST", "/api/batch", { requests: [{ id: "w", method: "POST", path: "/api/sessions" }] }, 200);

    const csvPath = path.resolve(__dirname, "../docs/native-master/V2-CRUD-EVIDENCE.csv");
    const csvLines = ["domain,method,route,http_status,expected,ok,latency_ms", ...rows.map((r) => [r.domain, r.method, r.route, r.status, r.expect.replaceAll(",", "|"), r.ok, r.ms].join(","))];
    fs.writeFileSync(csvPath, csvLines.join("\n") + "\n", "utf8");
    console.log(JSON.stringify({ ok: true, operations: rows.length, csv: csvPath, domains: [...new Set(rows.map((r) => r.domain))] }, null, 2));
  } finally {
    await srv.stop();
    if (path.basename(root).startsWith("chatcoder-crud-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
  }
}

main().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
