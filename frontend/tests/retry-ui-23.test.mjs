/** plan-retry-ui-23：验证重试状态文案（含 404/5xx 且不泄露原文）、工具合并预览全类型格式化、
 *  按时序逐条仅播一次（主会话 / 普通子代理 / 工作流子代理共用）以及红底错误卡片分类与渲染。 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as vue from "vue";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { parse, compileScript } from "vue/compiler-sfc";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");

const bundled = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    contents: [
      'export * from "./native-stream/retryStatus";',
      'export * from "./native-stream/tools";',
      'export * from "./native-stream/liveReadOwner";',
      'export { ProcessHeading } from "./plugins/processHeading";',
      'export { default as NativeErrorCard } from "./native-stream/NativeErrorCard.vue";',
    ].join("\n"),
  },
  platform: "node",
  format: "cjs",
  bundle: true,
  write: false,
  external: ["vue", "naive-ui"],
  loader: { ".css": "empty" },
  plugins: [
    {
      name: "vue-sfc",
      setup(b) {
        b.onLoad({ filter: /\.vue$/ }, ({ path }) => {
          if (!/NativeErrorCard\.vue$/.test(path)) {
            return { contents: "export default () => null;", loader: "js" };
          }
          const { descriptor } = parse(readFileSync(path, "utf8"), { filename: path });
          return {
            contents: compileScript(descriptor, { id: "retry-ui-23", inlineTemplate: true }).content,
            loader: "ts",
          };
        });
        b.onResolve({ filter: /\/(?:rowTip|api\/client)$/ }, (args) => ({ path: args.path, namespace: "ports" }));
        b.onLoad({ filter: /.*/, namespace: "ports" }, () => ({
          contents: "export const glyph = () => null, rowTip = () => null, resolveFileUrl = x => x, api = {}, ApiError = Error;",
        }));
      },
    },
  ],
});

const mod = { exports: {} };
const naiveStub = {
  NCollapseTransition: (_, { slots }) => h("div", slots.default?.()),
  NTooltip: (_, { slots }) => h("span", slots.trigger?.()),
};
new Function("module", "exports", "require", bundled.outputFiles[0].text)(
  mod,
  mod.exports,
  (name) => (name === "vue" ? vue : name === "naive-ui" ? naiveStub : require(name)),
);

const { retryStatus, formatToolPreview, useProcessCadence, ProcessHeading, NativeErrorCard } = mod.exports;

test("retryStatus 展示安全错误类别与状态码且绝不泄露上游原文", () => {
  assert.equal(
    retryStatus("retry.waiting", { attempt: 1, max_retries: 3, wait_secs: 10, error_kind: "http_404", http_status: 404, reason: "secret-body" }),
    "遇到 HTTP 404，10 秒后重试（1/3）",
  );
  assert.equal(
    retryStatus("retry.waiting", { attempt: 2, max_retries: 3, wait_secs: 20, error_kind: "rate_limit", http_status: 429, reason: "secret" }),
    "请求过于频繁（HTTP 429），20 秒后重试（2/3）",
  );
  assert.equal(
    retryStatus("retry.waiting", { attempt: 3, max_retries: 3, wait_secs: 30, error_kind: "server_error", http_status: 503, reason: "secret" }),
    "服务暂时异常（HTTP 503），30 秒后重试（3/3）",
  );
  assert.equal(
    retryStatus("retry.waiting", { attempt: 1, max_retries: 3, wait_secs: 2.5, reason: "敏感信息" }),
    "请求暂时失败，2.5 秒后重试（1/3）",
  );
  assert.equal(retryStatus("retry.sending", {}), "正在重新请求模型…");
});

test("formatToolPreview 覆盖浏览器、工作流 args_preview、命令与文件工具", () => {
  assert.equal(
    formatToolPreview({ key: "b1", extra: { tool: "browser_click", args: { text: "收费" } } }, false),
    "点击 收费",
  );
  assert.equal(
    formatToolPreview({ key: "b2", extra: { tool: "browser_scroll", args: { direction: "down" } } }, false),
    "滚动 向下",
  );
  assert.equal(
    formatToolPreview({ key: "w1", first: { content: { tool: "fs_read", args_preview: "src/app.rs" } } }, false),
    "读取 src/app.rs",
  );
  assert.equal(
    formatToolPreview({ key: "w2", first: { content: { tool: "grep", args: { pattern: "retry_policy" } } } }, false),
    "搜索 retry_policy",
  );
});

test("useProcessCadence 对所有工具类型按时序逐条仅展示一次（含主会话与两类子代理）", async (t) => {
  const timers = new Map();
  let nextId = 1;
  const oldWindow = globalThis.window;
  globalThis.window = {
    setTimeout(fn) {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(fn) {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
  };
  t.after(() => {
    globalThis.window = oldWindow;
  });

  for (const child of [false, true]) {
    const scope = vue.effectScope();
    const rows = vue.shallowRef([
      { key: "k1", first: { content: { tool: child ? "fs_read" : "browser_navigate", args: child ? { path: "a.ts" } : { url: "http://example.local" } } } },
    ]);
    const pending = vue.shallowRef(new Set(["k1"]));
    const owner = vue.ref(true);
    const open = vue.ref(false);
    const model = {
      sessionId: 7,
      runId: child ? 0 : 11,
      childThreadReader: child,
      childTrace: child ? { thread: 5 } : undefined,
      running: true,
      thinking: "",
      en: false,
    };
    let cadence;
    scope.run(() => {
      cadence = useProcessCadence(rows, pending, owner, open, () => model);
    });
    const seen = [];
    const record = () => {
      if (cadence.text.value && seen.at(-1) !== cadence.text.value) seen.push(cadence.text.value);
    };
    record();

    // 同一批到达已完成 + 未完成的调用：仍必须逐条按序仅播一次。
    rows.value = [
      ...rows.value,
      { key: "k2", first: { content: { tool: "grep", args: { pattern: "foo" } } }, reply: { content: { ok: true } } },
      { key: "k3", first: { content: { tool: "fs_write", args_preview: "out.ts" } }, reply: { content: { ok: true } } },
    ];
    pending.value = new Set();
    await vue.nextTick();
    // 重复更新同一批不重复入队。
    rows.value = [...rows.value];
    await vue.nextTick();

    for (let step = 0; step < 5; step++) {
      const fns = [...timers.values()];
      timers.clear();
      if (!fns.length) break;
      for (const fn of fns) fn();
      await vue.nextTick();
      record();
    }
    scope.stop();
    assert.deepEqual(seen, [
      child ? "读取 a.ts" : "打开 http://example.local",
      "搜索 foo",
      "写入 out.ts",
    ]);
  }
});

test("NativeErrorCard 与 ProcessHeading 渲染对齐老版红底卡片与流光 key", async () => {
  const errHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(NativeErrorCard, {
          text: "Ta+3 返回 HTTP 404：Not Found（已自动重试 3 次仍失败）",
          variant: "trailing",
          canRetry: true,
        }),
    }),
  );
  assert.match(errHtml, /turn-item turn-item-error flow-error-card/);
  assert.match(errHtml, /接口暂不可用（HTTP 404）/);
  assert.match(errHtml, /已重试 3 次/);
  assert.match(errHtml, /err-detail/);

  const headingHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(ProcessHeading, {
          view: {
            icon: { d: "", name: "t", size: 16, stroke: 1.8 },
            chevron: { d: "", name: "c", size: 11, stroke: 1.8 },
            verb: "浏览",
            summary: "2 次调用",
            preview: "点击 收费",
            previewKey: "seq:k2",
            open: false,
            toggle() {},
            busy: () => true,
          },
        }),
    }),
  );
  assert.match(headingHtml, /tc-process-preview text-shine/);
  assert.match(headingHtml, /点击 收费/);
});
