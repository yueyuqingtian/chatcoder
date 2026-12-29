"use strict";
// DEC22-E: read-only packaged-byte preflight, not a launcher or OS isolation receipt.
// Usage: node tools/preflight-native-gray.cjs D:\...\NATIVE-PACKAGE-MANIFEST.json
// Exit 2 = candidate invalid; exit 3 = selected package checked, gray run still HOLD.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const asar = require("@electron/asar");

const repo = path.resolve(__dirname, "..");
const manifestName = "NATIVE-PACKAGE-MANIFEST.json";
const shaPattern = /^[a-f0-9]{64}$/;
const packPattern = /^\.pack-chatcoder-[a-z0-9][a-z0-9.-]{2,75}$/;
const distPattern = /^native-dist-([a-z0-9][a-z0-9._-]{2,48})$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const entryNames = ["index.html", "microapp.html", "pet.html"];
const eq = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const need = (condition, code) => { if (!condition) throw new Error(code); };

function ordinary(p, dir, max = Number.MAX_SAFE_INTEGER) {
  const rel = path.relative(repo, p);
  const parts = rel.split(path.sep);
  need(rel && !path.isAbsolute(rel) && parts.every(part =>
    part && part !== "." && part !== ".." && !/[ .]$/.test(part) &&
    !/[<>:"/\\|?*\u0000-\u001f]/.test(part)), "outside_or_invalid_path");
  let cursor = repo;
  const root = fs.lstatSync(cursor);
  need(root.isDirectory() && !root.isSymbolicLink() &&
    eq(cursor, fs.realpathSync.native(cursor)), "workspace_link");
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    const st = fs.lstatSync(cursor);
    need(!st.isSymbolicLink() && eq(cursor, fs.realpathSync.native(cursor)), "linked_candidate_path");
    if (i < parts.length - 1 || dir) {
      need(st.isDirectory(), "not_candidate_directory");
    } else {
      need(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= max,
        "not_ordinary_candidate_file");
      return st;
    }
  }
  return null;
}

function onFile(file, limit, inspect) {
  const expected = ordinary(file, false, limit);
  const fd = fs.openSync(file, "r");
  try {
    const actual = fs.fstatSync(fd);
    need(actual.isFile() && actual.nlink === 1 && actual.dev === expected.dev &&
      actual.ino === expected.ino && actual.size === expected.size &&
      actual.mtimeMs === expected.mtimeMs, "candidate_changed");
    const value = inspect(fd, actual.size);
    const after = fs.fstatSync(fd);
    need(after.size === actual.size && after.mtimeMs === actual.mtimeMs, "candidate_changed");
    return value;
  } finally { fs.closeSync(fd); }
}

function sha(fd, size) {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(256 * 1024);
  for (let pos = 0; pos < size;) {
    const count = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
    need(count > 0, "candidate_changed");
    hash.update(buf.subarray(0, count));
    pos += count;
  }
  return hash.digest("hex");
}

function exe(file, allowedMachines) {
  return onFile(file, 1024 * 1024 * 1024, (fd, size) => {
    const header = Buffer.alloc(64);
    const pe = Buffer.alloc(26);
    need(fs.readSync(fd, header, 0, header.length, 0) === header.length &&
      header.readUInt16LE(0) === 0x5a4d, "invalid_pe");
    const offset = header.readUInt32LE(60);
    need(offset >= 64 && offset <= size - pe.length &&
      fs.readSync(fd, pe, 0, pe.length, offset) === pe.length &&
      pe.readUInt32LE(0) === 0x4550, "invalid_pe");
    const machine = pe.readUInt16LE(4);
    need(allowedMachines.includes(machine) &&
      pe.readUInt16LE(24) === (machine === 0x8664 ? 0x20b : 0x10b), "unexpected_pe_arch");
    return { size, machine: machine.toString(16), sha256: sha(fd, size) };
  });
}

function asarMetadata(file) {
  ordinary(file, false, 128 * 1024 * 1024);
  for (const item of ["package.json", "electron/native-main.cjs"]) {
    const entry = asar.statFile(file, item, false);
    need(entry && !entry.link && !entry.unpacked && Number.isSafeInteger(entry.size) &&
      entry.size > 0 && entry.size < 1024 * 1024, "asar_entry_invalid");
  }
  return JSON.parse(asar.extractFile(file, "package.json", false).toString("utf8"));
}

function preflight(args) {
  need(process.platform === "win32" && args.length === 1 &&
    /^[A-Za-z]:\\/.test(args[0]) && args[0] === path.normalize(args[0]),
    "expected_one_absolute_repo_manifest");
  const manifest = args[0];
  const [pack, dist, name, ...rest] = path.relative(repo, manifest).split(path.sep);
  const tag = distPattern.exec(dist ?? "")?.[1];
  need(!rest.length && name === manifestName && packPattern.test(pack) && tag,
    "expected_new_native_package_manifest");
  const output = path.join(repo, pack, dist, "release");
  const unpacked = path.join(output, "win-unpacked");
  const m = onFile(manifest, 64 * 1024, fd => JSON.parse(fs.readFileSync(fd, "utf8")));
  need(m && m.tag === tag && versionPattern.test(m.version) &&
    m.kind === "pure-vue-rust-isolated" && m.python === false && m.react === false &&
    m.dirOnly === false && eq(m.outputDir, output) && eq(m.unpacked, unpacked) &&
    shaPattern.test(m.exeSha256) && shaPattern.test(m.frontendSourceSha256), "package_manifest_mismatch");
  ordinary(unpacked, true);
  const resources = path.join(unpacked, "resources");
  const archive = path.join(resources, "app.asar");
  const pkg = asarMetadata(archive);
  const meta = pkg.chatcoderNative;
  need(pkg.main === "electron/native-main.cjs" && pkg.version === m.version &&
    meta?.revision === m.exeSha256 && meta?.sourceSha256 === m.frontendSourceSha256, "asar_identity_mismatch");
  const engine = path.join(resources, "server", "chatcoder-native");
  const rust = exe(path.join(engine, "chatcoder-server-rs.exe"), [0x8664]);
  need(rust.sha256 === m.exeSha256 &&
    onFile(path.join(engine, "coverage.json"), 64 * 1024,
      fd => JSON.parse(fs.readFileSync(fd, "utf8")).sha256) === rust.sha256, "rust_identity_mismatch");
  for (const name of ["chatcoder-server", "chatcoder-index-worker"]) {
    need(!fs.lstatSync(path.join(resources, "server", name), { throwIfNoEntry: false }),
      "legacy_server_resource_present");
  }
  const frontend = path.join(resources, "frontend");
  const entries = Object.fromEntries(entryNames.map(entry => [entry,
    onFile(path.join(frontend, entry), 1024 * 1024, (fd, size) => {
      const html = fs.readFileSync(fd, "utf8");
      const assets = [...html.matchAll(/(?:href|src)="\.\/(assets\/[^"?#]+)"/g)].map(m => m[1]);
      need(assets.length > 0 && assets.some(asset => asset.endsWith(".js")), "frontend_entry_incomplete");
      for (const asset of new Set(assets)) {
        const parts = asset.split("/");
        need(parts.every(part => part && part !== "." && part !== ".." &&
          !/[\\:%]/.test(part)), "unsafe_frontend_asset");
        ordinary(path.join(frontend, ...parts), false);
      }
      return { directRefs: new Set(assets).size, sha256: sha(fd, size) };
    }),
  ]));
  const setup = exe(path.join(output, "ChatCoder-Native-" + m.version + "-" + tag + "-Setup.exe"), [0x14c, 0x8664]);
  const launcher = exe(path.join(unpacked, "ChatCoder Native.exe"), [0x8664]);
  return {
    candidateVerified: true, grayReady: false, status: "hold",
    evidence: {
      tag, version: m.version, nsisArtifact: setup, directoryLauncher: launcher,
      asarSha256: onFile(archive, 128 * 1024 * 1024, sha), rust,
      declaredFrontendSourceSha256: m.frontendSourceSha256, entries,
    },
    // This verifies the named package's selected artifacts, not embedded setup equivalence,
    // rebuilt frontend provenance, or the environment in which someone may launch it.
    requiredButUnproven: [
      "operating_system_egress_isolation",
      "production_data_and_workspace_inaccessible",
      "fresh_profile_identity_and_safe_adoption",
      "historical_tools_and_automation_disabled",
    ],
  };
}

try {
  console.log(JSON.stringify(preflight(process.argv.slice(2)), null, 2));
  process.exitCode = 3;
} catch (error) {
  const text = error instanceof Error ? error.message : "";
  const code = /^[a-z_]{5,60}$/.test(text) ? text : "candidate_read_or_parse_failed";
  console.log(JSON.stringify({ candidateVerified: false, grayReady: false, status: "invalid", error: code }));
  process.exitCode = 2;
}
