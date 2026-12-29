import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

let seq = 0;
async function loadFresh(storage) {
  globalThis.localStorage = storage;
  const entry = fileURLToPath(new URL("../src/core/dismissedErrors.ts", import.meta.url));
  const res = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    plugins: [{
      name: "vue-stub",
      setup(b) {
        b.onResolve({ filter: /^vue$/ }, () => ({ path: "vue", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export function shallowRef(v){ return { value: v }; }",
          loader: "js",
        }));
      },
    }],
  });
  const code = `${res.outputFiles[0].text}\n// reload-${++seq}`;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

function memStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    dump: () => map.get("chatcoder.dismissed-errors"),
  };
}

test("error dismissal persists across reloads and respects the 400-key cap", async () => {
  const store = memStorage();
  const a = await loadFresh(store);
  const key = a.errorKey(42, "  upstream timeout happened  ");
  assert.equal(key, "42:upstream timeout happened");
  assert.equal(a.isErrorDismissed(key), false);
  a.dismissError(key);
  assert.equal(a.isErrorDismissed(key), true);

  // 模拟切换会话或重启后重新加载模块
  const b = await loadFresh(store);
  assert.equal(b.isErrorDismissed(key), true);
  assert.equal(b.isErrorDismissed(b.errorKey(42, "different error message")), false);

  for (let i = 0; i < 410; i++) b.dismissError(b.errorKey(1000 + i, "err"));
  const parsed = JSON.parse(store.dump());
  assert.equal(parsed.length, 400);
  assert.equal(parsed.includes(key), false);
});
