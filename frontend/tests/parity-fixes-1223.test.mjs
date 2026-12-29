/** plan-1223-parity-fixes-1：命令预览去 JSON、子代理时序折叠、present_ui 多版式归一化、多会话快照保真与回归护栏测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadPureTS } from "./load-pure-ts.mjs";

const require = createRequire(import.meta.resolve("vite"));
const esbuild = require("esbuild");

async function loadBundled(relative) {
  const entry = fileURLToPath(new URL("../src/" + relative, import.meta.url));
  const stubVue = {
    name: "stub-vue",
    setup(build) {
      build.onResolve({ filter: /\.vue$/ }, (args) => ({ path: args.path, namespace: "vue-stub" }));
      build.onLoad({ filter: /.*/, namespace: "vue-stub" }, () => ({ contents: "export default {};", loader: "js" }));
    },
  };
  const out = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    platform: "browser",
    external: ["@chatcoder/shared"],
    plugins: [stubVue],
  });
  const code = out.outputFiles[0].text;
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const tools = await loadBundled("native-stream/tools.ts");
const blocks = await loadPureTS("native-stream/processBlocks.ts");
const iui = await loadPureTS("native-stream/interactiveUi.ts");
const work = await loadBundled("native-stream/workSections.ts");
const stream = await loadBundled("native-stream/stream.ts");

test("command preview extracts actual command string and never leaks raw JSON", () => {
  const cases = [
    ["terminal_exec", { command: "npm run build" }, "npm run build"],
    ["bash", '{"command":"git status --short"}', "git status --short"],
    ["shell", JSON.stringify(JSON.stringify({ cmd: "cargo test --offline" })), "cargo test --offline"],
    ["run_command", { arguments: { commandLine: "pytest -q" } }, "pytest -q"],
    ["execute_command", { _raw: '{"command":"ls -la src/","cwd":"D:\\\\repo' }, "ls -la src/"],
    ["exec_command", { argv: ["git", "diff", "--stat"] }, "git diff --stat"],
  ];
  for (const [toolName, rawArgs, expected] of cases) {
    assert.equal(tools.extractCommand(tools.extractArgs(rawArgs)), expected, `extractCommand for ${toolName}`);
    const extra = {
      tool: toolName,
      args: rawArgs,
      args_preview: typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs),
    };
    const preview = tools.livePreview([{ key: "k1", extra }], { running: true, en: false, toolOutput: {} });
    assert.ok(preview.includes(expected), `livePreview(${toolName}) should contain command, got: ${preview}`);
    assert.ok(!preview.includes('{"'), `livePreview(${toolName}) must not leak raw JSON, got: ${preview}`);
  }
  const rawOnly = tools.livePreview(
    [{ key: "k2", extra: { tool: "custom_tool", args_preview: '{"alpha":1,"beta":2}' } }],
    { running: true, en: false, toolOutput: {} },
  );
  assert.ok(!rawOnly.includes('{"alpha"'), `raw JSON args_preview must never leak, got: ${rawOnly}`);
});

test("subagent reports and completions stay in chronological order and fold when turn completes", () => {
  const owner = { session_id: 9, id: 42 };
  const msg = (id, msg_type, content, extra = {}) => ({
    id, msg_type, content, session_id: 9, turn_id: 42, thread_id: null, sender_type: "agent", ...extra,
  });
  const c1 = msg(1, "tool_call", { call_key: "k1", tool: "fs_read", args: { path: "a.ts" } });
  const r1 = msg(2, "tool_result", { call_key: "k1", tool: "fs_read", ok: true, output: "ok" });
  const rep = msg(
    3,
    "text",
    { mailbox: { kind: "subagent_report" }, text: "【子代理进度汇报 subagent#1「研究助手」】阶段进展" },
    { sender_type: "system" },
  );
  const c2 = msg(4, "tool_call", { call_key: "k2", tool: "terminal_exec", args: { command: "npm test" } });
  const r2 = msg(5, "tool_result", { call_key: "k2", tool: "terminal_exec", ok: true, output: "pass" });
  const done = msg(
    6,
    "text",
    { mailbox: { kind: "subagent_completion" }, text: "【子代理已完成 subagent#1「研究助手」】子代理已完成" },
    { sender_type: "system" },
  );
  const finalReply = msg(7, "text", { text: "全部完成，共修复 8 项问题。" });
  const split = (rows) => tools.split(rows, { toolEvents: {}, toolOutput: {} });

  const grouped = blocks.processBlocks([c1, r1, rep, c2, r2, done, finalReply], owner, split);
  // 过程块（工具 + 子代理汇报）按时序合并为一个连续、可折叠的工具过程块，最终正文单独在外
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, "tools");
  assert.equal(grouped[0].flat, undefined);
  assert.deepEqual(
    grouped[0].groups.map((g) => g.key),
    ["k1", "subag-3", "k2", "subag-6"],
  );
  assert.equal(grouped[1].kind, "item");
  assert.equal(grouped[1].item.id, 7);

  // 回合完成后，workSections 应将该工具过程块（含子代理汇报）标记为可折叠（默认收起）
  const row = { kind: "turn", key: "t-42", turn: { id: 42, session_id: 9, status: "completed" }, messages: [c1, r1, rep, c2, r2, done, finalReply] };
  const result = work.workSections(row, grouped);
  assert.equal(result.canCollapse, true);
  assert.equal(result.collapsed, true);
  assert.equal(result.sections.some((s) => s.process && s.blocks.length === 1 && s.blocks[0] === grouped[0]), true);
  assert.equal(result.sections.some((s) => !s.process && s.blocks.some((b) => b.kind === "item" && b.item.id === 7)), true);

  // subagent_question 仍保持独立，不得被折叠隐藏
  const ask = msg(
    8,
    "text",
    { mailbox: { kind: "subagent_question" }, text: "【子代理提问 subagent#1「研究助手」】请确认方案" },
    { sender_type: "system" },
  );
  const withAsk = blocks.processBlocks([c1, r1, ask, finalReply], owner, split);
  assert.equal(withAsk.some((b) => b.kind === "tools" && b.flat === true && b.groups[0]?.key === "subag-8"), true);
});

test("present_ui payload normalizer supports multi-variant and legacy content formats", () => {
  const multi = iui.normalizeUiPayload({
    title: "登录页比选",
    kind: "comparison",
    layout: "grid",
    selection: { enabled: true, mode: "multiple", confirm_label: "采用所选" },
    variants: [
      { id: "a", label: "极简灰", html: "<div>A</div>", summary: "黑白灰" },
      { id: "b", label: "高对比", html: "<div>B</div>" },
    ],
  });
  assert.ok(multi);
  assert.equal(multi.layout, "grid");
  assert.equal(multi.selection.mode, "multiple");
  assert.equal(multi.variants.length, 2);
  const detail = iui.buildUiSelectionDetail(multi, [multi.variants[0]], "call-1");
  assert.ok(detail.includes("极简灰") && detail.includes("<div>A</div>"));

  const legacy = iui.normalizeUiPayload({ title: "旧版卡片", content: "<section>legacy</section>" });
  assert.ok(legacy);
  assert.equal(legacy.variants.length, 1);
  assert.equal(legacy.variants[0].html, "<section>legacy</section>");
  assert.equal(legacy.selection.enabled, false);
});

test("stream reducer restores session.live args/output and promotes pre-REST tool.call without dropping", () => {
  let state = {
    sessionId: 12, messages: [], turns: [], live: "", thinking: "",
    running: false, runId: null, toolEvents: {}, toolOutput: {}, approvals: [],
  };
  const host = {
    read: () => state,
    write: (patch) => { state = { ...state, ...patch }; },
    refresh: () => {},
  };
  const reducer = stream.createStreamReducer(host);

  // 场景 1：REST 尚未返回前先收到实时 tool.call，不应被 !running 丢弃
  reducer.receive({
    event: "tool.call",
    payload: { session_id: 12, turn_id: 88, call_key: "c1", tool: "terminal_exec", args: { command: "npm test" }, live_rev: 1 },
  });
  reducer.flush();
  assert.equal(state.running, true);
  assert.equal(state.runId, 88);
  assert.equal(state.toolEvents?.c1?.tool, "terminal_exec");
  assert.deepEqual(state.toolEvents?.c1?.args, { command: "npm test" });

  // 场景 2：session.live 快照恢复 tool_events + tool_output，并跳过旧 live_rev
  reducer.receive({
    event: "session.live",
    payload: {
      session_id: 12,
      turn_id: 88,
      rev: 5,
      live: "正在运行检查",
      thinking: "分析中",
      tool_events: {
        c1: { call_key: "c1", tool: "terminal_exec", args: { command: "npm test" }, ok: true },
        c2: { call_key: "c2", tool: "fs_read", args: { path: "src/app.ts" } },
      },
      tool_output: { c1: "all tests passed\n" },
    },
  });
  reducer.flush();
  assert.equal(state.live, "正在运行检查");
  assert.equal(state.toolEvents?.c2?.tool, "fs_read");
  assert.equal(state.toolOutput?.c1, "all tests passed\n");

  // 过期的 live_rev <= 5 的增量不得重复拼接
  reducer.receive({
    event: "token.delta",
    payload: { session_id: 12, turn_id: 88, delta: "重复片段", live_rev: 3 },
  });
  reducer.flush();
  assert.equal(state.live, "正在运行检查");
  reducer.dispose();
});

test("source parity guards: queue direct send, sidebar marquee, graphite monochrome theme, browser refs", () => {
  const read = (p) => readFileSync(new URL("../src/" + p, import.meta.url), "utf8");
  const queueSrc = read("native-stream/queue.ts");
  assert.match(queueSrc, /function resume[\s\S]*if\s*\(state\.running\)[\s\S]*flushWhileRunning/);

  const sidebarCss = read("features/sidebar/sidebar-parity.css");
  assert.match(sidebarCss, /:not\(\.is-marquee\)\s*>\s*\.sb-title-inner/);
  assert.match(sidebarCss, /\.is-marquee\s*>\s*\.sb-title-inner[\s\S]*width:\s*max-content/);

  const nightCss = read("design/night.css");
  assert.match(nightCss, /#1c1c1c/i);
  assert.match(nightCss, /#1e1e1e/i);
  assert.match(nightCss, /#343434/i);
  assert.doesNotMatch(nightCss, /#181a20|#20242c/i);

  const composerVue = read("features/session/Composer.vue");
  assert.match(composerVue, /BrowserRefPreviewModal/);
  assert.match(composerVue, /composer-browser-refs/);

  const browserTs = read("native-inspector/browser.ts");
  assert.match(browserTs, /p\.scope\.profile\s*\?\s*!!p\.scope\.profile\.imageUploads\s*:\s*true/);
});
