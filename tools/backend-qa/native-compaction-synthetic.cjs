"use strict";
// RC4 ordinary text compaction: real Rust, real loopback HTTP/WS, fresh synthetic profile.
// Operator must independently fence DACL/OS egress. This script does not verify those fences.
// Windows: node tools/backend-qa/native-compaction-synthetic.cjs <pinned Rust exe> <sha256>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");

const [input, revision, ...extra] = process.argv.slice(2);
assert.equal(process.platform, "win32");
assert.equal(extra.length, 0);
assert(/^[a-f0-9]{64}$/.test(revision ?? ""), "exact lowercase Rust SHA-256 required");
const lower = p => p.toLowerCase();
const sha = value => createHash("sha256").update(value).digest("hex");
const exe = fs.realpathSync.native(input);
assert.equal(lower(exe), lower(input), "use exact pinned executable, not an alias");
assert.equal(path.basename(exe), "chatcoder-server-rs.exe");
assert.equal(sha(fs.readFileSync(exe)), revision);
const repo = fs.realpathSync.native(path.join(__dirname, "..", ".."));
function dedicated(p) {
  assert(typeof p === "string" && /^[A-Za-z]:\\[^\\]/.test(p), "fixture TEMP must be a drive path");
  assert.equal(lower(path.resolve(p)), lower(p), "fixture TEMP must already be normalized");
  assert.equal(lower(fs.realpathSync.native(p)), lower(p), "fixture TEMP must not resolve elsewhere");
  for (let at = p; path.dirname(at) !== at; at = path.dirname(at)) {
    const meta = fs.lstatSync(at);
    assert(meta.isDirectory() && !meta.isSymbolicLink(), "reparse/invalid fixture TEMP ancestor");
  }
  assert.equal(lower(path.basename(p)), "chatcoder-dec22-isolated");
  return p;
}
const temp = dedicated(process.env.TEMP);
assert.equal(lower(dedicated(process.env.TMP)), lower(temp));
assert.equal(lower(dedicated(os.tmpdir())), lower(temp));
const contains = (a, b) => lower(b) === lower(a) || lower(b).startsWith(lower(a).replace(/\\$/, "") + "\\");
for (const outside of [repo, path.dirname(exe)]) assert(!contains(outside, temp) && !contains(temp, outside));
const root = fs.mkdtempSync(path.join(temp, "native-compaction-"));
assert.equal(lower(fs.realpathSync.native(root)), lower(root));
assert.equal(lower(path.dirname(root)), lower(temp));
const subdir = name => { const p = path.join(root, name); fs.mkdirSync(p); return p; };
const profile = subdir("profile"), project = subdir("empty-project");
const db = path.join(profile, "chatcoder.sqlite3");
const origin = "chatcoder-ui://workspace", token = randomBytes(32).toString("hex");
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
  PATH: subdir("empty-path"), TEMP: root, TMP: root, HOME: subdir("home"), USERPROFILE: subdir("user"),
  APPDATA: subdir("roaming"), LOCALAPPDATA: subdir("local"), UPLOADS_DIR: subdir("uploads"),
  CHATCODER_MICROAPP_ROOT: subdir("apps"), CHATCODER_MICROAPP_EXT_ROOT: subdir("extensions"),
  CHATCODER_SQLITE: db, CHATCODER_USER_CONFIG: path.join(profile, "settings.json"),
  CHATCODER_DESKTOP_PROFILE: profile, CHATCODER_DESKTOP_ORIGIN: origin, CHATCODER_DESKTOP_TOKEN: token,
  CHATCODER_BUILD_REVISION: revision, SERVER_PORT: "0", SYMBOL_INDEX_AUTO_UPDATE: "0",
};
const { WebSocket } = require(path.join(repo, "node_modules", "undici"));

const MODEL = "dec22-compact-local";
const WINDOW = 8192;
const MIDDLE = "DEC22_FIXTURE_CENTRE_MUST_NOT_BE_IN_EXCERPT_🧩";
const users = Array.from({ length: 6 }, (_, n) => "合成压缩固定问题 #" + (n + 1));
const answers = [
  "开头🧭。山".repeat(1) + "山".repeat(180) + "\n" + MIDDLE + "\n" + "海".repeat(180) + "末尾🪷。",
  "合成次轮答复", "合成低于阈值答复", "合成达到阈值答复", "合成摘要投影答复", "合成恢复投影答复",
];
const usage = [64, 64, 7372, 7373, 64, 64];
const pos = n => Number.isSafeInteger(n) && n > 0;
const user = content => ({ role: "user", content });
const agent = content => ({ role: "assistant", content });
const raw = value => Buffer.from(value, "utf8");
const single = (rows, label) => { assert.equal(rows.length, 1, label); return rows[0]; };
const sse = data => "data: " + JSON.stringify(data) + "\n\n";

let modelPolls = 0, modelFault = false, expected = null;
const observed = [];
const model = http.createServer(async (req, res) => {
  modelPolls++;
  try {
    const ownPort = model.address().port;
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    assert.equal(req.socket.localAddress, "127.0.0.1");
    assert.equal(req.socket.localPort, ownPort);
    assert.equal(req.headers.host, "127.0.0.1:" + ownPort);
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/chat/completions");
    assert(req.headers["content-type"]?.startsWith("application/json"));
    assert(!Object.keys(req.headers).some(k => k === "authorization" || k === "proxy-authorization" ||
      k === "x-chatcoder-desktop" || k === "origin" || k === "cookie" || k === "forwarded" || k.startsWith("x-forwarded-")));
    const call = expected;
    expected = null;
    assert(call && call.n === modelPolls - 1 && call.n < answers.length, "unexpected/duplicate model poll");
    const bytes = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      assert(total <= 65_536, "fixture envelope exceeds bound");
      bytes.push(chunk);
    }
    const q = JSON.parse(Buffer.concat(bytes).toString("utf8"));
    assert.equal(q.model, MODEL);
    assert.equal(q.stream, true);
    assert.deepEqual(q.stream_options, { include_usage: true });
    assert(Object.keys(q).every(k => ["model", "messages", "stream", "stream_options", "temperature", "max_tokens"].includes(k)));
    assert.deepEqual(q.messages, call.messages, "real provider-visible envelope has wrong full or projected history");
    observed.push({ index: call.n + 1, messages: q.messages.length, sha256: sha(JSON.stringify(q.messages)),
      scriptedPromptTokens: usage[call.n] });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.end(sse({ choices: [{ index: 0, delta: { content: answers[call.n] } }] }) +
      sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: usage[call.n], completion_tokens: call.n === 0 ? 390 : 12,
          total_tokens: usage[call.n] + (call.n === 0 ? 390 : 12) } }) + "data: [DONE]\n\n");
  } catch {
    modelFault = true;
    res.destroy();
  }
});
model.requestTimeout = 9_000;
model.headersTimeout = 9_000;
let child, childDone, port, ws, wsFault = false;
const tape = [];
let httpRequests = 0;
const auth = { Origin: origin, "x-chatcoder-desktop": token };
function request(method, route, body, status = 200) {
  httpRequests++;
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method, agent: false,
      headers: { ...auth, ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) } }, res => {
      const chunks = [];
      let bytes = 0;
      res.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > 96 * 1024) req.destroy(Error("fixture response exceeds bound"));
        else chunks.push(chunk);
      });
      res.on("aborted", () => reject(Error("fixture response aborted")));
      res.on("error", reject);
      res.on("end", () => {
        try {
          assert.equal(res.statusCode, status, method + " " + route + ": unexpected status");
          const value = Buffer.concat(chunks).toString("utf8");
          assert(!value.includes(token), "desktop admission secret must not reach public receipts");
          resolve(JSON.parse(value));
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.setTimeout(8_000, () => req.destroy(Error("fixture API timeout")));
    req.end(data ?? undefined);
  });
}
async function eventually(read, why) {
  for (let i = 0; i < 100; i++) {
    assert(!modelFault, "local synthetic provider rejected an envelope");
    assert(!wsFault, "synthetic owner WebSocket failed");
    const found = read();
    if (found) return found;
    await wait(50);
  }
  throw Error("no receipt: " + why);
}
async function launch() {
  assert.deepEqual(fs.readdirSync(profile), []);
  assert.deepEqual(fs.readdirSync(env.PATH), []);
  child = spawn(exe, ["--init-empty"], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  childDone = new Promise(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ failed: true }));
  });
  child.stderr.resume();
  let std = "";
  const readyLine = new Promise((resolve, reject) => {
    child.stdout.on("data", part => {
      if (std.includes("\n")) return;
      std += part.toString("utf8");
      if (std.length >= 8192) return reject(Error("Rust readiness line exceeds bound"));
      if (std.includes("\n")) resolve(std.split("\n", 1)[0]);
    });
  });
  const line = await Promise.race([readyLine, childDone.then(() => { throw Error("isolated Rust exited before readiness"); }),
    wait(15_000, undefined, { ref: false }).then(() => { throw Error("isolated Rust readiness timeout"); })]);
  assert(!line.includes(token));
  const ready = JSON.parse(line);
  assert(ready.event === "ready" && ready.engine === "rust" && ready.writable && ready.pid === child.pid);
  assert(pos(ready.port) && ready.port <= 65_535);
  port = ready.port;
  const health = await request("GET", "/api/health");
  assert(health.pid === child.pid && health.build_revision === revision && health.engine === "rust" &&
    health.service === "chatcoder" && health.status === "ok");
  assert.deepEqual([health.database?.kind, health.database?.path, health.desktop_capabilities?.profile], ["sqlite", db, "isolated"]);
}
const ownerRoute = sid => "/api/turns/sessions/" + sid;
const indexRoute = sid => "/api/sessions/" + sid + "/compactions";
const same = (m, sid, tid) => pos(m.id) && m.session_id === sid && m.turn_id === tid && m.thread_id === null;
const event = (name, sid, tid) => tape.filter(f => f.event === name && f.payload?.session_id === sid &&
  (tid === undefined || f.payload?.turn_id === tid));
async function run() {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const base = "http://127.0.0.1:" + model.address().port + "/v1";
  env.CHATCODER_LOCAL_CHAT_URL = base + "/chat/completions";
  await launch();
  const config = await request("GET", "/api/settings/global");
  assert.equal(config.auto_compact_threshold_ratio, 0.90);
  assert.equal(Math.ceil(WINDOW * config.auto_compact_threshold_ratio), usage[3]);
  const m = await request("POST", "/api/models", { name: MODEL, base_url: base, api_format: "openai", context_window: WINDOW });
  assert(pos(m.id) && m.name === MODEL && m.base_url === base && m.context_window === WINDOW &&
    m.api_format === "openai" && m.has_api_key === false);
  const p = await request("POST", "/api/projects", { name: "DEC22 空合成项目", path: project, auto_scan_rules: false });
  assert(pos(p.id) && lower(p.path) === lower(project) && p.auto_scan_rules === false);
  const createSession = async title => {
    const s = await request("POST", "/api/sessions", { project_id: p.id, title, model_id: m.id,
      permission_mode: "chat", approval_mode: "ask" });
    assert(pos(s.id) && s.project_id === p.id && s.model_id === m.id && s.permission_mode === "chat" && s.title === title);
    return s.id;
  };
  const sid = await createSession("DEC22 合成压缩原会话"), other = await createSession("DEC22 合成相邻会话");
  assert.notEqual(other, sid);
  ws = new WebSocket("ws://127.0.0.1:" + port + "/ws/sessions/" + sid, { headers: auth });
  ws.onerror = () => { wsFault = true; };
  ws.onclose = () => { wsFault = true; };
  ws.onmessage = e => {
    try {
      assert(typeof e.data === "string" && e.data.length < 32768 && tape.length < 256 && !e.data.includes(token));
      const f = JSON.parse(e.data);
      assert(typeof f.event === "string");
      if (["message.created", "compact.completed", "turn.completed", "turn.failed", "turn.interrupted"].includes(f.event))
        assert(f.payload?.session_id === sid && pos(f.seq), "foreign or ephemeral archive receipt");
      tape.push(f);
    } catch { wsFault = true; }
  };
  await eventually(() => ws.readyState === WebSocket.OPEN, "owner WS handshake");
  ws.send(JSON.stringify({ event: "sync.request", payload: { last_seq: 0 } }));
  const sync = await eventually(() => tape.find(f => f.event === "sync.response"), "owner WS sync");
  assert.equal(sync.payload.reset_required, false);

  const histories = id => request("GET", ownerRoute(id) + "/messages");
  const turns = id => request("GET", ownerRoute(id));
  const indexes = id => request("GET", indexRoute(id));
  const snapshot = async id => {
    const page = await request("GET", ownerRoute(id) + "/messages/page");
    assert(Number.isSafeInteger(page.revision) && page.revision >= 0);
    return { rows: await histories(id), turns: await turns(id), index: await indexes(id), revision: page.revision };
  };
  const peer = await snapshot(other);
  assert.deepEqual([peer.rows, peer.turns, peer.index], [[], [], []]);
  const current = await snapshot(sid);
  assert.deepEqual([current.rows, current.turns, current.index], [[], [], []]);

  const canonical = [], pairs = [];
  const post = async (n, history) => {
    assert(n === pairs.length && modelPolls === n && expected === null);
    expected = { n, messages: [...history, user(users[n])] };
    const created = await request("POST", "/api/turns", { session_id: sid, mode: "chat", content: users[n] });
    assert(pos(created.id) && created.session_id === sid && pos(created.user_message_id));
    const tid = created.id;
    const terminal = await eventually(() => {
      assert(!event("turn.failed", sid, tid).length && !event("turn.interrupted", sid, tid).length);
      return event("turn.completed", sid, tid)[0];
    }, "own completed turn " + (n + 1));
    assert.equal(terminal.payload.status, "completed");
    assert.equal(event("turn.completed", sid, tid).length, 1);
    assert.equal(modelPolls, n + 1);
    assert.equal(expected, null);
    const rows = (await histories(sid)).filter(r => r.turn_id === tid);
    assert(rows.every(r => same(r, sid, tid)));
    const u = single(rows.filter(r => r.sender_type === "user" && r.msg_type === "text"), "own original user");
    const a = single(rows.filter(r => r.sender_type === "agent" && r.msg_type === "text"), "own original assistant");
    assert.equal(u.id, created.user_message_id);
    assert(pos(a.sender_id) && a.id > u.id);
    assert.deepEqual(raw(u.content.text), raw(users[n]));
    assert.deepEqual(raw(a.content.text), raw(answers[n]));
    assert(rows.every(r => [u.id, a.id].includes(r.id) || r.msg_type === "summary"));
    const done = single((await turns(sid)).filter(t => t.id === tid), "own retained turn");
    assert(done.session_id === sid && done.status === "completed" && done.user_message_id === u.id);
    assert.equal(done.token_usage, usage[n] + (n === 0 ? 390 : 12));
    const pair = { tid, u, a, terminal };
    pairs.push(pair);
    canonical.push(user(users[n]), agent(answers[n]));
    return pair;
  };
  for (let n = 0; n < 3; n++) {
    await post(n, canonical);
    assert.deepEqual(await indexes(sid), []);
    assert.equal(event("compact.completed", sid).length, 0);
  }
  const before = (await histories(sid)).slice();
  const pressure = await post(3, canonical);
  const checkpoints = await indexes(sid);
  const item = single(checkpoints, "one durable compaction index");
  const originalIds = [pairs[0].a.id, pairs[1].a.id];
  assert.equal(item.index, 1);
  assert.equal(item.compaction_id, "native-" + sid + "-" + pressure.tid + "-1");
  assert.equal(item.trigger, "pressure");
  assert(pos(item.summary_message_id) && item.shadowed_tokens >= 256 && item.saved_tokens > 128);
  assert.deepEqual(item.shadowed_ids, originalIds);
  const stored = await histories(sid);
  for (const old of before) assert.deepEqual(stored.find(m => m.id === old.id), old, "compaction changed canonical old row");
  const summary = single(stored.filter(r => r.msg_type === "summary"), "one durable summary");
  assert(same(summary, sid, pressure.tid) && summary.sender_type === "system" && summary.id === item.summary_message_id);
  assert(summary.content.checkpoint === true && summary.content.index === 1 && summary.content.compaction_id === item.compaction_id);
  assert.deepEqual(summary.content.shadowed_ids, originalIds);
  const text = summary.content.text;
  assert(text.startsWith("<compacted-summary>") && text.endsWith("</compacted-summary>"),
    "local excerpt marker was absent");
  assert(text.includes("开头🧭") && text.includes("末尾🪷") && !text.includes(MIDDLE) && !text.includes(answers[0]));
  assert(text.includes(answers[1]) && text.includes("#" + pairs[0].a.id) && text.includes("#" + pairs[1].a.id));
  const made = single(tape.filter(e => e.event === "message.created" && e.payload?.msg?.id === summary.id),
    "exact summary commit WS receipt");
  const completed = single(event("compact.completed", sid), "one compact.completed WS receipt");
  assert.deepEqual(made.payload.msg, summary);
  assert.deepEqual(completed.payload, { session_id: sid, turn_id: pressure.tid, summary_message_id: summary.id });
  assert(made.seq < completed.seq && completed.seq < pressure.terminal.seq);
  const compaction = indexRoute(sid) + "/" + item.compaction_id;
  assert.deepEqual(await request("GET", compaction + "/messages"), [pairs[0].a, pairs[1].a]);

  const projected = [canonical[0], agent(text), canonical[2], ...canonical.slice(4)];
  await post(4, projected);
  const held = await snapshot(sid);
  const attemptOther = indexRoute(other) + "/" + item.compaction_id;
  assert.equal((await request("GET", attemptOther + "/messages", undefined, 404)).error?.code, "http_404");
  assert.equal((await request("POST", attemptOther + "/restore", {}, 404)).error?.code, "http_404");
  assert.deepEqual(await snapshot(sid), held);
  assert.deepEqual(await snapshot(other), peer);
  assert.equal(modelPolls, 5);

  // Leave no admitted turn or queued/model poll. Both bodies are bounded by 25 KiB
  // and below the independent 256 KiB per-message guard; one fails only at envelope fitting.
  const badInputs = [
    { content: "界".repeat(WINDOW - 4), message: "本轮正文、引用和工具超过模型窗口，未修改或发送" },
    { content: "界".repeat(WINDOW + 1), message: "消息超过本机模型上下文预算" },
  ];
  const oldTape = tape.length;
  for (const bad of badInputs) {
    assert(raw(bad.content).length < 25_000);
    const response = await request("POST", "/api/turns", { session_id: sid, mode: "chat", content: bad.content }, 413);
    assert.equal(response.error?.code, "http_413");
    assert.equal(response.error?.message, bad.message);
    assert.deepEqual(await snapshot(sid), held);
    assert.equal(modelPolls, 5);
  }
  assert(!tape.slice(oldTape).some(f => ["message.created", "turn.started", "turn.completed", "turn.failed",
    "turn.interrupted", "compact.completed"].includes(f.event)));
  assert.deepEqual(await request("POST", compaction + "/restore", {}), { ok: true, restored_messages: 2 });
  const restored = await histories(sid);
  for (const original of [...held.rows].filter(m => m.id !== summary.id))
    assert.deepEqual(restored.find(m => m.id === original.id), original, "restore changed canonical old row");
  assert.deepEqual(restored.find(m => m.id === summary.id), { ...summary, content: { ...summary.content, restored: true } });
  assert.deepEqual(await request("GET", compaction + "/messages"), [pairs[0].a, pairs[1].a]);
  assert.deepEqual(await indexes(sid), checkpoints, "the historical index must remain inspectable");

  await post(5, canonical);
  const final = await snapshot(sid);
  assert.deepEqual(final.turns.map(t => t.id).sort((a, b) => a - b), pairs.map(r => r.tid));
  assert.deepEqual(final.rows.filter(m => m.msg_type !== "summary").map(m => m.id), pairs.flatMap(r => [r.u.id, r.a.id]));
  assert.deepEqual(final.index, checkpoints);
  assert.deepEqual(await snapshot(other), peer);
  assert.equal(event("compact.completed", sid).length, 1);
  assert.equal(event("turn.completed", sid).length, 6);
  assert.equal(observed.length, 6);
  assert.equal(modelPolls, 6);
  assert(!modelFault && !wsFault);
  assert.deepEqual(fs.readdirSync(project), []);
  assert.equal(sha(fs.readFileSync(exe)), revision);
  return { product: "pinned-rust", revision, data: "new-empty-synthetic-profile", localSyntheticModelRequests: modelPolls,
    httpRequests, projectId: p.id, sessionId: sid, siblingSessionId: other, turnIds: pairs.map(r => r.tid),
    checkpoint: { id: item.compaction_id, summaryMessageId: summary.id, originalIds,
      archivedUtf8Sha256: [pairs[0].a, pairs[1].a].map(row => sha(raw(row.content.text))),
      eventSeq: completed.seq, retainedAfterRestore: true },
    threshold: { mode: "scripted-model-usage", ratio: config.auto_compact_threshold_ratio, window: WINDOW,
      below: usage[2], triggered: usage[3], measuredRealTokenizer: false },
    checks: { independentWindow413: 2, rejectedTurnsAdded: 0, rejectedModelCalls: 0, otherSession404: 2,
      archivedBodiesUnchanged: true, nextActualEnvelopeUsesExcerpt: true, afterRestoreActualEnvelopeUsesOriginals: true,
      arbitraryTools: false, realVue: false, productionData: false, osEgressVerifiedByFixture: false }, observed };
}
(async () => {
  let result;
  try { result = await run(); }
  finally {
    if (ws) ws.close();
    if (child && child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill();
      await Promise.race([childDone, wait(8_000, undefined, { ref: false }).then(() => {
        throw Error("fixture Rust exit not confirmed");
      })]).finally(() => model.closeAllConnections());
    } else {
      model.closeAllConnections();
    }
    if (model.listening) await new Promise(resolve => model.close(resolve));
  }
  if (result) console.log(JSON.stringify(result));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
