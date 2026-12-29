"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const { createFrontendIntegrity, verifyFrontendIntegrity } = require("./build-native-installer.cjs");
const sha = value => createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-frontend-integrity-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  function put(relative, content) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const chunks = [];
  for (const [page, kind] of [["index.html","main"], ["microapp.html","microapp"], ["pet.html","pet"]]) {
    const file = "assets/" + kind + "-stub123.js", code = "export const moduleName = " + JSON.stringify(kind) + ";";
    put(file, code);
    put(page, '<script type="module" crossorigin src="./' + file + '"></script>');
    chunks.push({ file, sha: sha(code), entry: true, imports: [], lazy: [] });
  }
  const workerEntries = ["assets/markdown.worker-stub.js"];
  put(workerEntries[0], "export {};");
  put("assets/style.css", "body{}");
  const files = [["frontend/src/fixture.vue", sha("fixture")]];
  const graph = { kind: "desktop-vue", react: [], files, sourceSha256: sha(JSON.stringify(files)),
    vendors: ["@vue/runtime-dom/runtime.js", "naive-ui/index.js"], chunks, workerEntries };
  const receipt = createFrontendIntegrity(dir, graph);
  const bytes = Buffer.from(JSON.stringify(receipt));
  const metadata = { sourceSha256: graph.sourceSha256, frontendIntegritySha256: sha(bytes) };
  return { dir, put, graph, receipt, bytes, metadata };
}

test("release receipt binds every packaged frontend file, all chunks, and three distinct entries", t => {
  const f = fixture(t);
  assert.deepEqual(verifyFrontendIntegrity(f.dir, f.bytes, f.metadata), { files: 8, chunks: 3, workers: 1 });
  assert.equal(Object.hasOwn(f.receipt, "vendors"), false);
  assert.equal(Object.hasOwn(f.receipt, "sourceFiles"), false);
  assert.throws(() => verifyFrontendIntegrity(f.dir, f.bytes, { sourceSha256: f.graph.sourceSha256 }), /完整性证明/);
  assert.throws(() => verifyFrontendIntegrity(f.dir, Buffer.from("{}"), f.metadata), /完整性证明/);
});

test("stale or mixed React entry, mutated chunks, and unlisted script are rejected before packaging", t => {
  const f = fixture(t);
  f.put("index.html", '<script type="module" src="./assets/pet-stub123.js"></script>');
  assert.throws(() => createFrontendIntegrity(f.dir, f.graph), /HTML 未指向/);
  f.put("index.html", '<script type="module" src="./assets/main-stub123.js"></script>');
  f.put("assets/main-stub123.js", "export const modified = true;");
  assert.throws(() => createFrontendIntegrity(f.dir, f.graph), /chunk 与构建图不一致/);
  f.put("assets/main-stub123.js", 'export const moduleName = "main";');
  f.put("assets/react-old.js", 'const element = Symbol.for("react.element");');
  assert.throws(() => createFrontendIntegrity(f.dir, f.graph), /React 运行时标识/);
  f.put("assets/react-old.js", "const unrelated = true;");
  assert.throws(() => createFrontendIntegrity(f.dir, f.graph), /未登记的可执行脚本/);
});

test("the formal verifier fails on missing, extra or changed files after packaging", t => {
  const f = fixture(t);
  f.put("assets/style.css", "body{margin:0}");
  assert.throws(() => verifyFrontendIntegrity(f.dir, f.bytes, f.metadata), /文件集合或 SHA-256/);
  f.put("assets/style.css", "body{}");
  f.put("assets/unexpected.txt", "extra");
  assert.throws(() => verifyFrontendIntegrity(f.dir, f.bytes, f.metadata), /文件集合或 SHA-256/);
  fs.unlinkSync(path.join(f.dir, "assets/unexpected.txt"));
  fs.unlinkSync(path.join(f.dir, "assets/style.css"));
  assert.throws(() => verifyFrontendIntegrity(f.dir, f.bytes, f.metadata), /文件集合或 SHA-256/);
});

