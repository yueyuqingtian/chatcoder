"use strict";
// Read-only preflight of a single isolated set of existing Native package materials.
// Never creates a producer receipt, builds, downloads, loads app modules, or runs a child.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

const HEX = /^[a-f0-9]{64}$/;
const ENTRIES = ["index.html", "microapp.html", "pet.html"];
// vite.native.config.ts copies PDF.js public support assets outside its Rollup graph.
// Only these observed names from that producer are admitted as outside-graph JS.
const PDF_SUPPORT_JS = new Set([
  "pdf-assets/wasm/jbig2_nowasm_fallback.js",
  "pdf-assets/wasm/openjpeg_nowasm_fallback.js",
  "pdf-assets/wasm/quickjs-eval.js",
]);
const EXE = "chatcoder-native/chatcoder-server-rs.exe";
const REQUIRED = [
  "frontend/native-graph.json", "frontend/graph-audit.json",
  ...ENTRIES.map(name => "frontend/dist/" + name),
  "backend/backend-manifest.json", "backend/backend-sources.sha256", "backend/backend-evidence.json",
  "backend/dist/" + EXE,
];
const MAX_FILES = 4096, MAX_MANIFEST = 32 * 1024 * 1024, MAX_ASSET = 64 * 1024 * 1024;
const WEBSUM = 1024 * 1024 * 1024, MAX_BINARY = 512 * 1024 * 1024;
const legacy = /(?:^|\/)(?:react(?:-dom|-is|-refresh|-reconciler)?|preact|@vitejs\/plugin-react|@radix-ui\/react-[^/]*)(?:\/|$)|\.[jt]sx$/i;
const disallowedAsset = /\.(?:py[cd]?|exe|dll|node|sqlite3?|db3?|wal|shm|env|cmd|bat|ps1|lnk|pfx|pem)$/i;
const RUNTIME_MARKER = /__SECRET_INTERNALS_DO_NOT_USE|Symbol\.for\(["']react\.(?:transitional\.)?element|react-dom\/client|react-jsx-runtime/;
const pinned = value => typeof value === "string" && HEX.test(value);
const lower = s => s.toLowerCase();
const sorted = rows => [...rows].sort();
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
const hashText = data => createHash("sha256").update(data).digest("hex");
const integer = n => Number.isSafeInteger(n) && n >= 0;
function need(ok, reason) { if (!ok) throw new Rejected(reason); }
class Rejected extends Error {}

function normalRelative(name) {
  if (typeof name !== "string" || !name.length || name.length > 512) return false;
  return name.split("/").every(part => !!part && !part.startsWith(".") &&
    !/[\x00-\x1f\x7f\\:<>?"|*]/.test(part) && !/[ .]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}
function ordinary(full, kind, missingAllowed = false) {
  let stat;
  try { stat = fs.lstatSync(full, { bigint: true }); }
  catch (error) {
    if (missingAllowed && error.code === "ENOENT") return undefined;
    throw error;
  }
  need(!stat.isSymbolicLink() && (kind === "folder" ? stat.isDirectory() :
    stat.isFile() && stat.nlink === 1n), "non_plain_material_path");
  need(lower(fs.realpathSync.native(full)) === lower(full), "reparse_or_aliased_material_path");
  return stat;
}
function scope(rootArg) {
  need(process.platform === "win32", "windows_material_path_required");
  need(typeof rootArg === "string" && /^[A-Za-z]:[\\/]/.test(rootArg) &&
    !rootArg.split(/[\\/]/).includes(".."), "explicit_local_material_path_required");
  const root = path.resolve(rootArg), temp = path.resolve(os.tmpdir());
  const checkout = path.resolve(__dirname, "..");
  need(path.basename(root).match(/^chatcoder-native-materials-[a-z0-9-]+$/) &&
    lower(path.dirname(root)) === lower(temp) &&
    lower(root) !== lower(checkout) && !lower(root).startsWith(lower(checkout + path.sep)),
  "requires_isolated_named_system_temp_root");
  const chain = [root];
  while (chain.at(-1) !== path.dirname(chain.at(-1))) chain.push(path.dirname(chain.at(-1)));
  for (const dir of chain.reverse()) {
    if (!ordinary(dir, "folder", dir === root)) return undefined;
  }
  return root;
}
function entry(root, rel, folder = false, optional = false) {
  need(normalRelative(rel), "invalid_material_member");
  const names = rel.split("/");
  let full = root;
  for (let i = 0; i < names.length; i++) {
    full = path.join(full, names[i]);
    const stat = ordinary(full, i === names.length - 1 && !folder ? "file" : "folder", optional);
    if (!stat) return undefined;
    if (i === names.length - 1) return { full, stat };
  }
}
function identity(a, b) {
  return ["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"].every(key => a[key] === b[key]);
}
function read(root, rel, max, bytes = false, inspect, allowEmpty = false) {
  const { full, stat } = entry(root, rel);
  need(stat.size >= (allowEmpty ? 0n : 1n) && stat.size <= BigInt(max), "material_size_out_of_range");
  const fd = fs.openSync(full, "r");
  try {
    need(identity(stat, fs.fstatSync(fd, { bigint: true })), "material_changed_while_opening");
    if (inspect) inspect(fd, Number(stat.size));
    const h = createHash("sha256"), buffer = Buffer.allocUnsafe(128 * 1024);
    const pieces = bytes ? [] : null;
    let count = 0, n;
    // Positional reads from the same open file, starting at byte zero even for PE preflight.
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, count))) {
      count += n;
      need(count <= Number(stat.size), "material_grew_during_read");
      h.update(buffer.subarray(0, n));
      if (pieces) pieces.push(Buffer.from(buffer.subarray(0, n)));
    }
    need(count === Number(stat.size) && identity(stat, fs.fstatSync(fd, { bigint: true })) &&
      identity(stat, ordinary(full, "file")), "material_changed_during_read");
    return { hash: h.digest("hex"), bytes: pieces ? Buffer.concat(pieces) : undefined, count };
  } finally { fs.closeSync(fd); }
}
function json(root, rel, pin) {
  const value = read(root, rel, MAX_MANIFEST, true);
  need(!pin || value.hash === pin, "receipt_sha256_mismatch:" + rel);
  let decoded;
  try { decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(value.bytes)); }
  catch { throw new Rejected("receipt_invalid_json:" + rel); }
  need(object(decoded), "receipt_not_an_object:" + rel);
  return { value: decoded, hash: value.hash };
}
function sameSet(a, b) {
  return Array.isArray(a) && Array.isArray(b) && new Set(a).size === a.length &&
    new Set(b).size === b.length && JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}
function exactDir(root, rel, expected) {
  const full = rel ? entry(root, rel, true).full : root;
  need(sameSet(fs.readdirSync(full), expected), "unexpected_material_members:" + (rel || "root"));
}
function walk(root, name, readAsset) {
  let count = 0, size = 0, visited = 0;
  function visit(prefix = "", depth = 0) {
    need(depth <= 12 && ++visited <= MAX_FILES, "material_inventory_too_large");
    const dir = entry(root, name + (prefix ? "/" + prefix : ""), true).full;
    for (const basename of fs.readdirSync(dir)) {
      const rel = prefix ? prefix + "/" + basename : basename;
      need(normalRelative(rel), "invalid_inventory_member");
      need(++visited <= MAX_FILES, "material_inventory_too_large");
      const candidate = path.join(dir, basename);
      const stat = fs.lstatSync(candidate, { bigint: true });
      if (stat.isDirectory() && !stat.isSymbolicLink()) visit(rel, depth + 1);
      else {
        need(stat.isFile() && !stat.isSymbolicLink(), "non_plain_inventory_member");
        count++;
        size += Number(stat.size);
        need(count <= MAX_FILES && size <= WEBSUM, "material_inventory_too_large");
        readAsset(rel);
      }
    }
  }
  visit();
  return { count, bytes: size };
}
function frontend(root, pin) {
  const { value: graph, hash: graphSha } = json(root, "frontend/native-graph.json");
  const { value: audit } = json(root, "frontend/graph-audit.json", pin);
  const approved = audit.release;
  need(object(approved) && graph.kind === "desktop-vue" && approved.type === graph.kind &&
    Array.isArray(graph.react) && graph.react.length === 0 && Array.isArray(approved.mainEntries) &&
    approved.mainEntries.length === ENTRIES.length && ENTRIES.every((name, i) => approved.mainEntries[i] === name),
  "expected_desktop_vue_with_three_entries");
  need(approved.manifest === graphSha && pinned(graph.sourceSha256) &&
    approved.input === graph.sourceSha256 && Array.isArray(graph.files) &&
    graph.files.length > 0 && graph.files.length <= MAX_FILES && approved.sourceCount === graph.files.length &&
    graph.files.every(row => Array.isArray(row) && row.length === 2 && normalRelative(row[0]) &&
      !legacy.test(row[0]) && pinned(row[1])) && new Set(graph.files.map(row => row[0])).size === graph.files.length &&
    hashText(JSON.stringify(graph.files)) === graph.sourceSha256, "frontend_source_graph_does_not_bind_audit");
  need(Array.isArray(graph.vendors) && approved.vendorModules === graph.vendors.length &&
    graph.vendors.every(v => normalRelative(v) && !legacy.test(v)) &&
    graph.vendors.some(v => v.startsWith("@vue/runtime-dom/")) && graph.vendors.some(v => v.startsWith("naive-ui/")),
  "unexpected_frontend_runtime");
  need(object(approved.assets) && Object.keys(approved.assets).length > 0 &&
    Object.keys(approved.assets).length <= MAX_FILES &&
    Object.entries(approved.assets).every(([rel,pin]) => normalRelative(rel) && pinned(pin)),
  "invalid_frontend_asset_receipt");
  const assets = Object.keys(approved.assets);
  need(sameSet(assets.filter(file => file.endsWith(".html")), ENTRIES), "unexpected_frontend_html_entries");
  need(Array.isArray(graph.chunks) && graph.chunks.filter(row => row?.entry === true).length === 3 &&
    graph.chunks.every(row => object(row) && typeof row.entry === "boolean" && normalRelative(row.file) &&
      pinned(row.sha) && approved.assets[row.file] === row.sha &&
      Array.isArray(row.imports) && Array.isArray(row.lazy) &&
      [...row.imports, ...row.lazy].every(name => Object.hasOwn(approved.assets, name))) &&
    Array.isArray(graph.workerEntries) && graph.workerEntries.length > 0 &&
    Array.isArray(graph.workerFiles) && graph.workerFiles.length > 0 &&
    graph.workerFiles.every(file => graph.files.some(row => row[0] === file)) &&
    sameSet(assets.filter(file => /^assets\/.*\.js$/.test(file)), [...graph.workerEntries, ...graph.chunks.map(row => row.file)]),
  "frontend_workers_or_chunks_do_not_bind_audit");
  const outsideGraphJs = assets.filter(file => /\.js$/i.test(file) && !/^assets\/.*\.js$/.test(file));
  need(outsideGraphJs.every(file => PDF_SUPPORT_JS.has(file)), "unexpected_js_outside_frontend_graph");
  const additionalScripts = assets.filter(file => /\.[cm]js$/i.test(file));
  need(graph.vendors.includes("pdfjs-dist/build/pdf.worker.min.mjs")
    ? additionalScripts.length === 1 && /^assets\/pdf\.worker\.min-[\w-]+\.mjs$/.test(additionalScripts[0])
    : additionalScripts.length === 0, "unexpected_extra_frontend_script");
  const seen = [];
  const verified = walk(root, "frontend/dist", rel => {
    need(!legacy.test(rel) && !disallowedAsset.test(rel) && Object.hasOwn(approved.assets, rel),
      "unexpected_frontend_asset_member");
    const executableText = /\.(?:js|mjs|cjs|html)$/i.test(rel);
    const material = read(root, "frontend/dist/" + rel, MAX_ASSET, executableText, undefined, !executableText);
    need(material.hash === approved.assets[rel], "frontend_asset_sha256_mismatch");
    if (executableText) need(!RUNTIME_MARKER.test(material.bytes.toString("utf8")), "legacy_render_runtime_found");
    seen.push(rel);
  });
  need(sameSet(seen, assets), "frontend_asset_inventory_incomplete");
  return { graphSha256: graphSha, auditSha256: pin, sourceSha256: graph.sourceSha256, ...verified };
}
function pe64(fd, size) {
  const dos = Buffer.alloc(64), coff = Buffer.alloc(24);
  need(size >= dos.length && fs.readSync(fd, dos, 0, dos.length, 0) === dos.length &&
    dos.readUInt16LE(0) === 0x5a4d, "not_a_windows_executable");
  const start = dos.readUInt32LE(60);
  need(start >= dos.length && start <= 1024 * 1024 && start + coff.length <= size &&
    fs.readSync(fd, coff, 0, coff.length, start) === coff.length && coff.readUInt32LE(0) === 0x4550 &&
    coff.readUInt16LE(4) === 0x8664 && (coff.readUInt16LE(22) & 0x2002) === 0x0002,
  "expected_windows_x64_application_pe");
  const sectionCount = coff.readUInt16LE(6), optionalLength = coff.readUInt16LE(20);
  const optionalAt = start + coff.length, tableAt = optionalAt + optionalLength;
  const tableLength = sectionCount * 40, tableEnd = tableAt + tableLength;
  need(sectionCount >= 1 && sectionCount <= 96 && optionalLength >= 112 &&
    optionalLength <= 4096 && tableEnd <= size, "windows_pe_headers_incomplete");
  const optional = Buffer.alloc(optionalLength), table = Buffer.alloc(tableLength);
  need(fs.readSync(fd, optional, 0, optional.length, optionalAt) === optional.length &&
    fs.readSync(fd, table, 0, table.length, tableAt) === table.length &&
    optional.readUInt16LE(0) === 0x20b && [2, 3].includes(optional.readUInt16LE(68)) &&
    optional.readUInt32LE(108) <= Math.floor((optionalLength - 112) / 8),
  "expected_windows_pe32plus_application_headers");
  const entry = optional.readUInt32LE(16), imageSize = optional.readUInt32LE(56);
  const headerSize = optional.readUInt32LE(60);
  need(entry > 0 && entry < imageSize && headerSize >= tableEnd && headerSize <= size &&
    headerSize < imageSize, "invalid_windows_pe_bounds");
  const virtual = [], disk = [];
  let executableEntryCount = 0;
  for (let i = 0; i < sectionCount; i++) {
    const at = i * 40;
    const virtualSize = table.readUInt32LE(at + 8), rva = table.readUInt32LE(at + 12);
    const rawSize = table.readUInt32LE(at + 16), rawAt = table.readUInt32LE(at + 20);
    const span = Math.max(virtualSize, rawSize), flags = table.readUInt32LE(at + 36);
    const rvaEnd = rva + span, rawEnd = rawAt + rawSize;
    need(span > 0 && rva >= headerSize && rvaEnd <= imageSize &&
      (rawSize === 0 || rawAt >= headerSize && rawEnd <= size), "invalid_windows_pe_section_bounds");
    virtual.push([rva, rvaEnd]);
    if (rawSize > 0) disk.push([rawAt, rawEnd]);
    // The entry RVA must land inside the executable section's material bytes,
    // not just alignment padding or a zero-filled virtual tail.
    const populated = Math.min(virtualSize || rawSize, rawSize);
    if ((flags & 0x20000000) !== 0 && entry >= rva && entry - rva < populated) {
      executableEntryCount++;
    }
  }
  function distinct(ranges) {
    ranges.sort((a, b) => a[0] - b[0]);
    return ranges.every(([lo], i) => i === 0 || ranges[i - 1][1] <= lo);
  }
  need(executableEntryCount === 1 && distinct(virtual) && distinct(disk), "invalid_windows_pe_entry_or_overlapping_sections");
}
const REQUIRED_SOURCE = ["Cargo.lock", "Cargo.toml", "contracts.tsv", "src/main.rs"];
function backend(root, manifestPin, evidencePin) {
  const { value: manifest } = json(root, "backend/backend-manifest.json", manifestPin);
  const { value: evidence } = json(root, "backend/backend-evidence.json", evidencePin);
  need(manifest.kind === "rust-only" && manifest.python === false && object(manifest.files) &&
    sameSet(Object.keys(manifest.files), [EXE]) && pinned(manifest.files[EXE]),
  "expected_exact_rust_only_manifest");
  exactDir(root, "backend/dist", ["chatcoder-native"]);
  exactDir(root, "backend/dist/chatcoder-native", ["chatcoder-server-rs.exe"]);
  const binary = read(root, "backend/dist/" + EXE, MAX_BINARY, false, pe64);
  need(binary.hash === manifest.files[EXE], "rust_executable_sha256_mismatch");
  const sources = read(root, "backend/backend-sources.sha256", MAX_MANIFEST, true);
  need(pinned(manifest.source_fingerprint) && sources.hash === manifest.source_fingerprint &&
    integer(manifest.source_count) && manifest.source_count > 0 && manifest.source_count <= MAX_FILES,
  "backend_source_manifest_sha256_mismatch");
  let sourceText;
  try { sourceText = new TextDecoder("utf-8", { fatal: true }).decode(sources.bytes); }
  catch { throw new Rejected("invalid_backend_source_lines"); }
  const lines = sourceText.slice(0, -1).split("\n"), names = [];
  need(sourceText.endsWith("\n") && lines.length === manifest.source_count, "backend_source_count_mismatch");
  for (const row of lines) {
    const at = /^([a-f0-9]{64})  (.+)$/.exec(row);
    need(at && normalRelative(at[2]) && (REQUIRED_SOURCE.includes(at[2]) ||
      /^(?:src\/.+\.rs|sql\/.+\.sql|assets\/.+\.json)$/.test(at[2])),
    "invalid_backend_source_member");
    names.push(at[2]);
  }
  need(new Set(names).size === names.length && JSON.stringify(names) === JSON.stringify(sorted(names)) &&
    REQUIRED_SOURCE.every(name => names.includes(name)), "backend_source_inventory_not_exact");
  // A pre-existing QA receipt is required, anchored by an independently supplied
  // hash. These comparisons do not repeat the tests or prove authorship/signature.
  const stages = ["matrix", "live", "selected", "capabilities", "protocols", "schema", "restart", "turns", "boundary"];
  const qaTools = ["bench-native-only.cjs", "backend-qa/native-text-paths.cjs",
    "backend-qa/native-selected-refs.cjs", "backend-qa/native-capabilities.cjs", "backend-qa/native-restart.cjs",
    "backend-qa/native-turn-selection.cjs", "backend-qa/native-model-boundaries.cjs", "backend-qa/native-protocols.cjs",
    "bench-native-schema.cjs", "report-rust-matrix.cjs", "stage-rust-backend.cjs"];
  need(stages.every(key => object(evidence[key]) && evidence[key].sha256 === binary.hash) &&
    JSON.stringify(evidence.args) === JSON.stringify(["build", "--release", "--locked", "--offline", "-j", "2"]) &&
    object(evidence.qa) && sameSet(Object.keys(evidence.qa), qaTools) && qaTools.every(name => pinned(evidence.qa[name])) &&
    object(evidence.live.registry) && [manifest.http, manifest.ws, manifest.extra_http, manifest.pending].every(integer) &&
    manifest.http + manifest.ws + manifest.pending === 406 &&
    evidence.live.registry.http === manifest.http && evidence.live.registry.ws === manifest.ws &&
    evidence.live.registry.extra === manifest.extra_http && evidence.matrix.rows === 406 + manifest.extra_http &&
    object(evidence.matrix.stats) && (evidence.matrix.stats["未注册_无回退"] ?? 0) === manifest.pending &&
    evidence.capabilities.checks?.capabilities?.cases === 27 && evidence.protocols.checks?.protocols?.turns === 20 &&
    ["cleanRestart", "leaseRejected", "idempotent", "refsResumeRefused", "manualResume", "newTurn"]
      .every(key => evidence.restart[key] === true) && evidence.restart.unsolicited === 0 &&
    evidence.restart.foreignKeyViolations === 0 && evidence.turns.turnSelection?.count === 12000 &&
    evidence.turns.turnSelection?.concurrent === 32 && evidence.boundary.models?.denied === 12 &&
    evidence.boundary.models?.noPersistence === true,
  "existing_backend_evidence_not_bound_to_binary");
  return { executableSha256: binary.hash, executableBytes: binary.count, manifestSha256: manifestPin,
    existingEvidenceSha256: evidencePin, sourceSha256: sources.hash, sourceFiles: names.length };
}

function main(args) {
  const [rootArg, frontendPin, manifestPin, evidencePin] = args;
  const pins = [frontendPin, manifestPin, evidencePin];
  need(args.length === 4 && pins.every(pinned), "usage_requires_isolated_root_and_three_independent_sha256_pins");
  need(new Set(pins).size === pins.length, "receipt_roles_require_distinct_sha256_pins");
  const root = scope(rootArg);
  const missing = root ? REQUIRED.filter(rel => !entry(root, rel, false, true)) : REQUIRED;
  if (missing.length) return { ok: false, reason: "missing_native_package_materials", missing };
  exactDir(root, "", ["backend", "frontend"]);
  exactDir(root, "frontend", ["dist", "graph-audit.json", "native-graph.json"]);
  exactDir(root, "backend", ["dist", "backend-evidence.json", "backend-manifest.json", "backend-sources.sha256"]);
  return {
    ok: true, format: 1, status: "static_native_materials_matched_not_packaged",
    frontend: frontend(root, frontendPin), backend: backend(root, manifestPin, evidencePin),
    runtimeVerification: "not_run_no_new_runtime_evidence", sourceCheckoutComparison: "not_run",
    windowsDirectoryCandidate: {
      status: "not_built", authorizedSeparateStep: "frontend/scripts/package-native.cjs",
      directoryName: "chatcoder-candidate-<fresh-tag>", parent: "system_temp_outside_the_checkout",
      postBuildReadOnlyVerification: "frontend/scripts/link-native.cjs",
    },
    nsis: { status: "no_native_recipe_verified", installerCreated: false },
  };
}

if (require.main === module) {
  let outcome;
  try { outcome = main(process.argv.slice(2)); }
  catch (error) {
    outcome = { ok: false, reason: error instanceof Rejected ? error.message : "native_materials_unreadable" };
  }
  process.stdout.write(JSON.stringify(outcome) + "\n");
  if (!outcome.ok) process.exitCode = 2;
}
