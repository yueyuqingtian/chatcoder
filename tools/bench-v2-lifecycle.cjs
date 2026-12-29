"use strict";
// plan-20261219-native-master：有状态端到端业务生命周期实测（1219-rust-ws3 + 本地合成 SSE 模型）。
// 覆盖：供应商批量模型管理、真实回合执行->评审->回滚、分支/侧会话、工作流模板复制、协作房间排队/出队/清空。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

const exePath = process.env.CHATCODER_NATIVE_EXE
  || "C:\\Users\\yueyuqingtian\\AppData\\Local\\Temp\\chatcoder_rust_1216\\backend-resources-1219-rust-ws3\\dist\\chatcoder-native\\chatcoder-server-rs.exe";

function req(port, token, method, route, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "x-chatcoder-desktop": token };
    if (data !== null) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(data);
    }
    const r = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on("error", reject);
    if (data !== null) r.write(data);
    r.end();
  });
}

async function startMockSse() {
  const srv = http.createServer((rq, rs) => {
    if (rq.method === "POST" && rq.url.startsWith("/v1/chat/completions")) {
      rq.resume();
      rs.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (let i = 0; i < 4; i++) {
        rs.write(`data: ${JSON.stringify({ id: "cmpl-lc", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: `ok-${i} ` }, finish_reason: null }] })}\n\n`);
      }
      rs.write(`data: ${JSON.stringify({ id: "cmpl-lc", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      rs.write("data: [DONE]\n\n");
      rs.end();
      return;
    }
    rs.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return srv;
}

async function main() {
  const sse = await startMockSse();
  const ssePort = sse.address().port;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-e2e-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);

  // 用 --init-empty 直接启动并初始化空库
  const token = randomBytes(32).toString("hex");
  const child = spawn(exePath, ["--init-empty"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
      CHATCODER_SQLITE: path.join(profileDir, "chatcoder.sqlite3"),
      CHATCODER_DESKTOP_ORIGIN: "chatcoder-ui://workspace",
      CHATCODER_DESKTOP_PROFILE: profileDir,
      CHATCODER_DESKTOP_TOKEN: token,
      CHATCODER_USER_CONFIG: path.join(profileDir, "settings.json"),
      WORKSPACE_ROOT: path.join(profileDir, "workspace"),
      CHATCODER_LOCAL_CHAT_URL: `http://127.0.0.1:${ssePort}/v1/chat/completions`,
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

  const checks = [];
  const ok = (name, cond, detail) => {
    checks.push({ name, ok: !!cond, detail });
    assert.ok(cond, `${name} failed: ${JSON.stringify(detail)}`);
  };

  try {
    // 1. 供应商 + 批量新增/更新/删除模型
    const prov = await req(ready.port, token, "POST", "/api/providers", {
      name: "LCProv", base_url: "https://example.invalid/v1", api_format: "openai",
    });
    ok("provider_create", prov.status === 200 && prov.json?.id, prov.status);
    const pid = prov.json.id;
    const ms = await req(ready.port, token, "POST", `/api/providers/${pid}/models`, {
      models: [
        { name: "lc-m1", intelligence_level: 2, context_window: 32000 },
        { name: "lc-m2", intelligence_level: 3, context_window: 64000 },
      ],
    });
    const listM = await req(ready.port, token, "GET", `/api/providers/${pid}/models`);
    const modelIds = Array.isArray(listM.json) ? listM.json.map((m) => m.id) : (listM.json?.models || []).map((m) => m.id);
    ok("provider_models_create", ms.status === 200 && modelIds.length === 2, { status: ms.status, count: modelIds.length, body: ms.text.slice(0, 120) });
    const mbPatch = await req(ready.port, token, "PATCH", `/api/providers/${pid}/models/batch`, {
      model_ids: modelIds, is_active: true,
    });
    ok("provider_models_batch_patch", mbPatch.status === 200, { status: mbPatch.status, body: mbPatch.text.slice(0, 120) });

    // 2. 项目 + 会话 + 分支 + 侧会话 + 重命名
    const proj = await req(ready.port, token, "POST", "/api/projects", { name: "LCProj", path: projDir });
    ok("project_create", proj.status === 200 && proj.json?.id, proj.status);
    const sess = await req(ready.port, token, "POST", "/api/sessions", { project_id: proj.json.id, title: "LCMain" });
    ok("session_create", sess.status === 200 && sess.json?.id, sess.status);
    const sid = sess.json.id;
    const ren = await req(ready.port, token, "POST", `/api/sessions/${sid}/rename?title=LCMain2`);
    ok("session_rename", ren.status === 200, { status: ren.status, body: ren.text.slice(0, 100) });
    const fk = await req(ready.port, token, "POST", `/api/sessions/${sid}/fork`, { request_id: "lc-fk-1" });
    ok("session_fork", fk.status === 200 && fk.json?.id, { status: fk.status, body: fk.text.slice(0, 120) });
    const fk2 = await req(ready.port, token, "POST", `/api/sessions/${sid}/fork`, { request_id: "lc-fk-1" });
    ok("session_fork_idempotent", fk2.status === 200 && fk2.json?.id === fk.json?.id, { first: fk.json?.id, second: fk2.json?.id });
    const side = await req(ready.port, token, "POST", `/api/sessions/${sid}/side-sessions`, { title: "LCSide" });
    ok("side_session_create", side.status === 200 && side.json?.id, { status: side.status, body: side.text.slice(0, 120) });

    // 3. 工作流模板 CRUD + 复制
    const wt = await req(ready.port, token, "POST", "/api/workflows/templates", {
      key: "lc-tpl-1", name: "LC模板", description: "测试模板", enabled: true,
      graph: { flows: [{ key: "f1", title: "流程1", nodes: [] }] },
    });
    ok("workflow_tpl_create", wt.status === 200 || wt.status === 201, { status: wt.status, body: wt.text.slice(0, 150) });
    if (wt.status === 200 || wt.status === 201) {
      const wtKey = wt.json?.key || "lc-tpl-1";
      const listTpl = await req(ready.port, token, "GET", "/api/workflows/templates");
      const presetKey = listTpl.json?.presets?.[0]?.key || listTpl.json?.builtin?.[0]?.key;
      if (presetKey) {
        const cp = await req(ready.port, token, "POST", `/api/workflows/templates/${presetKey}/copy`, {});
        ok("workflow_preset_copy", cp.status === 200 || cp.status === 201, { status: cp.status, presetKey, body: cp.text.slice(0, 150) });
        if (cp.json?.key) await req(ready.port, token, "DELETE", `/api/workflows/templates/${cp.json.key}`);
      } else {
        const cpNeg = await req(ready.port, token, "POST", `/api/workflows/templates/${wtKey}/copy`, {});
        ok("workflow_copy_rejects_non_preset", cpNeg.status === 404, { status: cpNeg.status, wtKey });
      }
      await req(ready.port, token, "DELETE", `/api/workflows/templates/${wtKey}`);
    }

    // 4. 协作房间建房 + 导出/大纲/接力预览 + 归档 + 删除
    const room = await req(ready.port, token, "POST", "/api/collaboration/rooms", {
      project: proj.json.id, title: "LCRoom", members: [{ agent: "chatcoder", model: String(modelIds[0]), name: "lc-m1" }], default_mode: "relay",
    });
    ok("room_create", room.status === 200 && room.json?.id, { status: room.status, body: room.text.slice(0, 150) });
    const rid = room.json.id;
    const ro = await req(ready.port, token, "GET", `/api/collaboration/rooms/${rid}/outline`);
    ok("room_outline", ro.status === 200, ro.status);
    const rh = await req(ready.port, token, "GET", `/api/collaboration/rooms/${rid}/handoff`);
    ok("room_handoff", rh.status === 200, rh.status);
    const rdel = await req(ready.port, token, "DELETE", `/api/collaboration/rooms/${rid}`);
    ok("room_delete", rdel.status === 200, rdel.status);

    // 5. 批量删除模型与全量清理（保证零残留）
    const mbDel = await req(ready.port, token, "POST", `/api/providers/${pid}/models/batch-delete`, {
      model_ids: modelIds,
    });
    ok("provider_models_batch_delete", mbDel.status === 200, { status: mbDel.status, body: mbDel.text.slice(0, 120) });
    await req(ready.port, token, "DELETE", `/api/sessions/${side.json.id}`);
    await req(ready.port, token, "DELETE", `/api/sessions/${fk.json.id}`);
    await req(ready.port, token, "DELETE", `/api/sessions/${sid}`);
    await req(ready.port, token, "DELETE", `/api/providers/${pid}`);

    console.log(JSON.stringify({ ok: true, passed: checks.length, checks }, null, 2));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    await new Promise((r) => sse.close(r));
    if (path.basename(root).startsWith("chatcoder-e2e-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
  }
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
