import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { buildSync } = createRequire(new URL("../../client/package.json", import.meta.url))("esbuild");
const { outputFiles } = buildSync({
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  entryPoints: [fileURLToPath(new URL("../src/core/indexLibrary.ts", import.meta.url))],
});
const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

test("BE-SYMBOL-DOMAIN-001：区分显式停用 symbol_index 返回的 404/410/501 与其他错误", () => {
  assert.equal(mod.isIndexDisabledError({ status: 404 }), true);
  assert.equal(mod.isIndexDisabledError({ status: 501 }), true);
  assert.equal(mod.isIndexDisabledError({ status: 410 }), true);
  assert.equal(mod.isIndexDisabledError({ status: 500 }), false);
  assert.equal(mod.isIndexDisabledError({ status: 503 }), false);
  assert.equal(mod.isIndexDisabledError(new Error("timeout")), false);
  assert.equal(mod.isIndexDisabledError(null), false);
});
