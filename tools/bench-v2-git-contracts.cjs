"use strict";
// plan-20261219-native-master：L5-BE-CONTRACT 真实 Git 仓库与工作树 22 条路由全量实测（隔离临时仓）。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createHash, randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");

const exePath = process.env.CHATCODER_NATIVE_EXE
  || "C:\\Users\\yueyuqingtian\\AppData\\Local\\Temp\\chatcoder_rust_1216\\backend-resources-1219-rust-ws3\\dist\\chatcoder-native\\chatcoder-server-rs.exe";
const gitExe = process.env.CHATCODER_DESKTOP_GIT || "D:\\environment\\Git\\cmd\\git.exe";
const outCsv = path.resolve(__dirname, "../docs/native-master/V2-CONTRACT-GIT.csv");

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

function runGit(cwd, args) {
  const r = spawnSync(gitExe, args, { cwd, windowsHide: true, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function seed(root, profileDir, repoDir) {
  const { DatabaseSync } = require("node:sqlite");
  const rawDb = path.join(root, "seed.sqlite3");
  const tables = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/tables.sql"), "utf8");
  const indexes = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/indexes.sql"), "utf8");
  const db = new DatabaseSync(rawDb);
  try {
    db.exec(tables);
    db.exec(indexes);
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'GitProj','${repoDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    db.exec(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'Git会话','auto',0,'active',0,'full','ask',1,0,'none',0);`);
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
  assert.ok(fs.existsSync(gitExe), "git.exe not found: " + gitExe);
  const gitSha = createHash("sha256").update(fs.readFileSync(gitExe)).digest("hex").toLowerCase();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-gitqa-")));
  const profileDir = path.join(root, "profile");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(repoDir);

  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.email", "qa@example.invalid"]);
  runGit(repoDir, ["config", "user.name", "ChatCoder QA"]);
  fs.writeFileSync(path.join(repoDir, "a.txt"), "line1\nline2\n");
  runGit(repoDir, ["add", "a.txt"]);
  runGit(repoDir, ["commit", "-m", "initial commit"]);
  fs.writeFileSync(path.join(repoDir, "a.txt"), "line1\nline2-mod\n");
  seed(root, profileDir, repoDir);

  const token = randomBytes(32).toString("hex");
  const child = spawn(exePath, ["--writable"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
      CHATCODER_SQLITE: path.join(profileDir, "chatcoder.sqlite3"),
      CHATCODER_DESKTOP_ORIGIN: "chatcoder-ui://workspace",
      CHATCODER_DESKTOP_PROFILE: profileDir,
      CHATCODER_DESKTOP_TOKEN: token,
      CHATCODER_DESKTOP_GIT: gitExe,
      CHATCODER_DESKTOP_GIT_SHA256: gitSha,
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
  const serverErrors = [];
  const probe = async (group, method, template, route, body) => {
    const res = await req(ready.port, token, method, route, body);
    rows.push({ group, method, template, http_status: res.status, latency_ms: res.ms });
    if ([500, 502, 504].includes(res.status)) {
      serverErrors.push({ method, route, status: res.status, body: res.text.slice(0, 200) });
    }
    return res;
  };

  try {
    // 1. Git 只读实时状态
    const st = await probe("git", "GET", "/api/git/status", "/api/git/status?project_id=1");
    await probe("git", "GET", "/api/git/branches", "/api/git/branches?project_id=1");
    await probe("git", "GET", "/api/git/diff", "/api/git/diff?project_id=1&path=a.txt");
    await probe("git", "GET", "/api/git/log", "/api/git/log?project_id=1");

    // 2. Git 16 条写路由实测（暂存/取消暂存/提交/建分支/stash/reset/resolve/discard/merge）
    await probe("git", "POST", "/api/git/stage", "/api/git/stage", { project_id: 1, paths: ["a.txt"] });
    await probe("git", "POST", "/api/git/unstage", "/api/git/unstage", { project_id: 1, paths: ["a.txt"] });
    await probe("git", "POST", "/api/git/stage-hunk", "/api/git/stage-hunk", { project_id: 1, path: "a.txt", patch: "" });
    await probe("git", "POST", "/api/git/unstage-hunk", "/api/git/unstage-hunk", { project_id: 1, path: "a.txt", patch: "" });
    await probe("git", "POST", "/api/git/stash/push", "/api/git/stash/push", { project_id: 1, message: "qa-stash" });
    await probe("git", "POST", "/api/git/stash/apply", "/api/git/stash/apply", { project_id: 1, ref: "stash@{0}" });
    await probe("git", "POST", "/api/git/stash/drop", "/api/git/stash/drop", { project_id: 1, ref: "stash@{0}" });
    await probe("git", "POST", "/api/git/stash/pop", "/api/git/stash/pop", { project_id: 1, ref: "stash@{0}" });
    await probe("git", "POST", "/api/git/discard", "/api/git/discard", { project_id: 1, paths: ["a.txt"] });
    fs.writeFileSync(path.join(repoDir, "b.txt"), "new file\n");
    await probe("git", "POST", "/api/git/stage", "/api/git/stage", { project_id: 1, paths: ["b.txt"] });
    await probe("git", "POST", "/api/git/commit", "/api/git/commit", { project_id: 1, message: "qa second commit" });
    await probe("git", "POST", "/api/git/branch", "/api/git/branch", { project_id: 1, name: "qa-branch", action: "create" });
    await probe("git", "POST", "/api/git/reset-soft", "/api/git/reset-soft", { project_id: 1 });
    await probe("git", "POST", "/api/git/merge/abort", "/api/git/merge/abort", { project_id: 1 });
    await probe("git", "POST", "/api/git/resolve", "/api/git/resolve", { project_id: 1, path: "a.txt", strategy: "ours" });
    await probe("git", "POST", "/api/git/sync", "/api/git/sync", { project_id: 1, action: "status" });
    await probe("git", "POST", "/api/git/sync/cancel", "/api/git/sync/cancel", { project_id: 1 });

    // 3. Worktree 创建与 6 条 merge/commit 路由实测
    const wt = await probe("projects", "POST", "/api/projects/{project_id}/worktrees", "/api/projects/1/worktrees", { name: "qa-wt", branch: "wt-branch" });
    const wtId = wt.json?.id ?? 999999;
    await probe("projects", "POST", "/api/projects/worktrees/{worktree_project_id}/commit", `/api/projects/worktrees/${wtId}/commit`, { message: "wt commit" });
    await probe("projects", "POST", "/api/projects/worktrees/{worktree_project_id}/merge/preview", `/api/projects/worktrees/${wtId}/merge/preview`, {});
    await probe("projects", "POST", "/api/projects/worktrees/{worktree_project_id}/merge/file", `/api/projects/worktrees/${wtId}/merge/file`, { path: "a.txt" });
    await probe("projects", "POST", "/api/projects/worktrees/{worktree_project_id}/merge/ai", `/api/projects/worktrees/${wtId}/merge/ai`, { path: "a.txt" });
    await probe("projects", "POST", "/api/projects/worktrees/{worktree_project_id}/merge/ai-all", `/api/projects/worktrees/${wtId}/merge/ai-all`, {});
    await probe("projects", "POST", "/api/projects/worktrees/{worktree_project_id}/merge/apply", `/api/projects/worktrees/${wtId}/merge/apply`, {});

    const csv = ["group,method,template,http_status,latency_ms"]
      .concat(rows.map((r) => `${r.group},${r.method},${r.template},${r.http_status},${r.latency_ms}`))
      .join("\n") + "\n";
    fs.writeFileSync(outCsv, csv, "utf8");
    const counts = {};
    for (const r of rows) counts[r.http_status] = (counts[r.http_status] || 0) + 1;
    console.log(JSON.stringify({ gitStatusOk: st.status, gitSha, total: rows.length, counts, serverErrors, rows: rows.map((r) => `${r.method} ${r.template} -> ${r.http_status}`) }, null, 2));
    assert.equal(serverErrors.length, 0, "Unexpected 500/502/504 in Git contract sweep!");
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    if (path.basename(root).startsWith("chatcoder-gitqa-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
  }
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
