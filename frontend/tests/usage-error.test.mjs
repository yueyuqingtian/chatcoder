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
  entryPoints: [fileURLToPath(new URL("../src/core/usage.ts", import.meta.url))],
});
const usage = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

test("BE-USAGE-001 错误分类：503 过载忙态、404/410/501 不可用态、其余为一般失败", () => {
  assert.equal(usage.classifyUsageError({ status: 503, message: "usage busy" }), "busy");
  assert.equal(usage.classifyUsageError({ status: 404, message: "not found" }), "disabled");
  assert.equal(usage.classifyUsageError({ status: 501, message: "not implemented" }), "disabled");
  assert.equal(usage.classifyUsageError({ status: 410, message: "gone" }), "disabled");
  assert.equal(usage.classifyUsageError({ status: 422, message: "unprocessable" }), "error");
  assert.equal(usage.classifyUsageError({ status: 500, message: "internal" }), "error");
  assert.equal(usage.classifyUsageError(new Error("network down")), "error");
  assert.equal(usage.classifyUsageError(null), "error");
});
