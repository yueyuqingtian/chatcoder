"use strict";
// Source snapshot plan only. It is not a backend receipt, package verifier or builder.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

const FRONT = [
  ["index.html", "main"], ["microapp.html", "microapp"], ["pet.html", "pet"],
];
const ENTRY = "electron/native-main.cjs";
const BACKEND = "chatcoder-native/chatcoder-server-rs.exe";
// Mirror only this byte-pinned, immutable producer definition. Never import or execute it.
const NATIVE_IDENTITY_SOURCE = "electron/native-identity.cjs";
const NATIVE_IDENTITY_SHA256 = "af8acbb9e6c0302784017d8f802cbf7137ec659a322855f2d46e05cf9c7c8aa8";
const LOCAL_PROOF_SOURCE = "tools/native-local-user-validation-proof.cjs";
const LOCAL_VUE_PRODUCER = "frontend/scripts/build-native-local-user-validation.mjs";
const LOCAL_RUST_PRODUCER = "tools/build-native-local-user-validation.cjs";
const LOCAL_VUE_LARGER_SOURCE = "frontend/src/native/conversation.ts";
const USER_VALIDATION_MODE = Object.freeze({
  flag: "--user-validation-20261218a",
  profile: "user-validation-20261218a",
  appId: "com.chatcoder.uservalidation.20261218a",
  productName: "ChatCoder User Validation",
  packageName: "chatcoder-user-validation-20261218a",
  appDataFolder: "ChatCoder User Validation 20261218A",
  packageRootBasename: "chatcoder-candidate-user-validation-20261218a",
});
const RETAINED_LOCAL_USER_VALIDATION_MODE = Object.freeze({
  flag: "--local-user-validation-20261218a",
  profile: "local-user-validation-20261218a",
  appId: "com.chatcoder.localuservalidation.20261218a",
  productName: "ChatCoder Local User Validation",
  packageName: "chatcoder-local-user-validation-20261218a",
  appDataFolder: "ChatCoder Local User Validation 20261218A",
  packageRootBasename: "chatcoder-local-candidate-user-validation-20261218a",
});
const LOCAL_USER_VALIDATION_MODE = Object.freeze({
  flag: "--local-user-validation-20261219b",
  profile: "local-user-validation-20261219b",
  appId: "com.chatcoder.localuservalidation.20261219b",
  productName: "ChatCoder Local User Validation",
  packageName: "chatcoder-local-user-validation-20261219b",
  appDataFolder: "ChatCoder Local User Validation 20261219B",
  packageRootBasename: "chatcoder-local-candidate-user-validation-20261219b",
});
const OMIT_ELECTRON = new Set(["main.cjs", "backend-runtime.cjs", "native-preview.cjs"]);
const ELECTRON_FILES = [
  "electron/loading.html", "electron/vendor/gsap.min.js", "electron/build/icon.png",
  "electron/build/icon.ico", "CHANGELOG.md", "tools/check-desktop-resources.cjs",
];
const LOCKS = ["package-lock.json", "frontend/package-lock.json", "client/package-lock.json",
  "electron/vendor/package-lock.json", "server-rs/Cargo.lock"];
const CONFIG = ["package.json", "frontend/package.json", "client/package.json", "packages/shared/package.json",
  "frontend/vite.config.ts", "client/vite.native.config.ts", "frontend/tsconfig.json",
  "electron/vendor/package.json", "electron/vendor/integrity.json", "electron/vendor/NOTICE.md"];
const RECIPES = ["frontend/scripts/package-native.cjs", "frontend/scripts/link-native.cjs",
  "frontend/scripts/native-evidence.py", "frontend/scripts/vendor-evidence.cjs",
  "tools/cordis-runtime.cjs", "tools/stage-rust-backend.cjs", "tools/report-rust-matrix.cjs",
  "tools/plan-native-windows-assets.cjs", "tools/plan-native-user-validation-inputs.cjs",
  LOCAL_VUE_PRODUCER, LOCAL_RUST_PRODUCER, LOCAL_PROOF_SOURCE];
const NATIVE_ADDONS = [
  "node_modules/node-pty/prebuilds/win32-x64/conpty.node",
  "node_modules/koffi/build/koffi/win32_x64/koffi.node",
  "node_modules/@hicccc77/electron-liquid-glass/prebuilds/win32-x64/@hicccc77+electron-liquid-glass.node",
];
const CLIENT_SHARED = ["api", "browserAgent", "components", "microapp", "perf", "pet",
  "plugins", "store", "styles", "types", "utils"];
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_BINARY = 512 * 1024 * 1024;
const MAX_RECORDS = 12000;
const MAX_DIRECTORIES = 3000;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?$/i;
const HASH = /^[a-f0-9]{64}$/;
const LEGACY_DEP = /(?:^|\/)(?:react(?:-dom|-is|-refresh|-reconciler)?|preact|@vitejs\/plugin-react|@radix-ui\/react-[^/]*)(?:\/|$)/i;

class Stop extends Error {}
const requireThat = (ok, reason) => { if (!ok) throw new Stop(reason); };
const nameOK = name => !!name && name.length <= 255 && !name.startsWith(".") &&
  !/[. ]$/.test(name) && !/[\x00-\x1f\x7f\\/:<>?"|*]/.test(name) &&
  !/^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
const absolute = text => typeof text === "string" && /^[A-Za-z]:[\\/]/.test(text) &&
  text.split(/[\\/]/).slice(1).every(nameOK);
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
const pathWithin = (parent, target) => {
  const rel = path.relative(parent, target);
  return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
};
const sha = value => createHash("sha256").update(value).digest("hex");
const stamp = stat => ["dev", "ino", "mode", "size", "mtimeNs", "ctimeNs", "nlink"].map(k => String(stat[k])).join(":");

function ordinary(file, folder, missingAllowed = false) {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (error.code === "ENOENT" && missingAllowed) return undefined;
    throw error;
  }
  requireThat(!stat.isSymbolicLink() && (folder ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)
    && samePath(file, fs.realpathSync.native(file)), "unexpected_non_plain_input");
  return stat;
}
function ancestors(folder) {
  const chain = [];
  for (let f = folder; ; f = path.dirname(f)) {
    chain.push(f);
    if (path.dirname(f) === f) break;
  }
  for (const f of chain.reverse()) ordinary(f, true);
}
function select(checkout, destination) {
  requireThat(process.platform === "win32" && absolute(checkout) && absolute(destination),
    "explicit_absolute_windows_source_and_fresh_destination_required");
  const root = path.resolve(checkout), target = path.resolve(destination), temp = path.resolve(os.tmpdir());
  requireThat(samePath(root, path.resolve(__dirname, "..")), "source_must_be_this_checkouts_root");
  requireThat(samePath(path.dirname(target), temp) && !pathWithin(root, target) &&
    /^chatcoder-user-validation-[a-z0-9-]{1,48}$/.test(path.basename(target)), "isolated_system_temp_destination_required");
  ancestors(root);
  ancestors(temp);
  try { fs.lstatSync(target); throw new Stop("destination_must_not_exist"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return { root, target };
}
function inventory(root) {
  const records = new Map(), directories = new Map(), files = new Map();
  function resolve(rel) {
    const parts = rel.split("/");
    requireThat(parts.length <= 24 && parts.every(nameOK), "unsafe_relative_source_member");
    let full = root;
    for (const part of parts.slice(0, -1)) {
      full = path.join(full, part);
      requireThat(ordinary(full, true, true), "missing_source_input:" + rel);
    }
    return path.join(full, parts.at(-1));
  }
  function capture(rel, { text = false, cap = MAX_BYTES, nonEmpty = false } = {}) {
    requireThat(!records.has(rel) && records.size < MAX_RECORDS, "duplicate_or_excessive_input_inventory");
    const full = resolve(rel), before = ordinary(full, false, true);
    requireThat(before, "missing_source_input:" + rel);
    requireThat(before.size <= BigInt(cap) && (!nonEmpty || before.size > 0n), "input_size_outside_static_limit:" + rel);
    const digest = createHash("sha256"), chunks = [];
    const buffer = Buffer.allocUnsafe(128 * 1024);
    const fd = fs.openSync(full, "r");
    let n, consumed = 0;
    try {
      requireThat(stamp(fs.fstatSync(fd, { bigint: true })) === stamp(before), "input_changed_on_open:" + rel);
      while ((n = fs.readSync(fd, buffer, 0, buffer.length, consumed))) {
        consumed += n;
        requireThat(consumed <= Number(before.size), "input_changed_during_read:" + rel);
        const chunk = buffer.subarray(0, n);
        digest.update(chunk);
        if (text) chunks.push(Buffer.from(chunk));
      }
      requireThat(consumed === Number(before.size) && stamp(fs.fstatSync(fd, { bigint: true })) === stamp(before) &&
        stamp(ordinary(full, false)) === stamp(before), "input_changed_during_read:" + rel);
    } finally { fs.closeSync(fd); }
    records.set(rel, { file: rel, bytes: consumed, sha256: digest.digest("hex") });
    files.set(full, stamp(before));
    return text ? new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)) : undefined;
  }
  function list(rel) {
    const full = resolve(rel), stat = ordinary(full, true, true);
    requireThat(stat, "missing_source_input:" + rel);
    const names = fs.readdirSync(full).sort();
    requireThat(names.length <= MAX_RECORDS && (directories.has(full) || directories.size < MAX_DIRECTORIES),
      "directory_inventory_limit");
    directories.set(full, names.join("\0"));
    return names;
  }
  function walk(rel, suffix, accept, strict = false, depth = 0) {
    requireThat(depth <= 15, "source_depth_limit:" + rel);
    for (const name of list(rel)) {
      if (!strict && (/^(?:node_modules|tests?|__tests__|fixtures)$/i.test(name) || name.startsWith("."))) continue;
      requireThat(nameOK(name) && (!strict || /^[\w.-]+$/.test(name)), "unexpected_source_name:" + rel);
      const child = rel + "/" + name, stat = fs.lstatSync(resolve(child));
      if (stat.isDirectory() && !stat.isSymbolicLink()) walk(child, suffix, accept, strict, depth + 1);
      else if (suffix.test(name) && (strict || !/\.(?:test|spec|harness)\./i.test(name))) accept(child);
      else requireThat(!strict, "unlisted_strict_source_member:" + child);
    }
  }
  function finish() {
    for (const [full, before] of files) requireThat(stamp(ordinary(full, false)) === before, "input_changed_before_final_read");
    for (const [full, before] of directories) {
      ordinary(full, true);
      requireThat(fs.readdirSync(full).sort().join("\0") === before, "directory_changed_before_final_read");
    }
    return [...records.values()].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  }
  return { resolve, capture, list, walk, finish };
}
function parse(content, name) {
  try { return JSON.parse(content); } catch { throw new Stop("invalid_source_json:" + name); }
}
function versionOf(lock, key) {
  const value = lock.packages?.[key]?.version;
  requireThat(typeof value === "string" && VERSION.test(value), "missing_locked_version:" + key);
  return value;
}

function plan(args) {
  requireThat((args.length === 2 || args.length === 3 && HASH.test(args[2])),
    "usage_checkout_root_fresh_temp_root_optional_previous_snapshot_sha256");
  const { root, target } = select(args[0], args[1]);
  const inv = inventory(root);
  const { capture, walk, list } = inv;
  const json = rel => parse(capture(rel, { text: true }), rel);
  const desktop = json("package.json"), lock = json(LOCKS[0]), vue = json(LOCKS[1]), client = json(LOCKS[2]);
  const vendor = json(LOCKS[3]);
  requireThat(desktop.main === "electron/main.cjs" && desktop.build?.appId === "com.chatcoder.desktop" &&
    desktop.build?.npmRebuild === false && desktop.version === versionOf(lock, ""),
  "unexpected_product_version_or_legacy_metadata_shape");
  const expectedResources = desktop.build.extraResources;
  requireThat(Array.isArray(expectedResources) &&
    expectedResources.some(row => row.from === "client/dist" && row.to === "frontend") &&
    expectedResources.some(row => row.from === "server/dist/chatcoder-native" && row.to === "server/chatcoder-native"),
  "native_staging_folder_contract_changed");

  const entryInputs = FRONT.map(([html, script]) => {
    const want = "/src/native/" + script + ".ts";
    const raw = capture("frontend/" + html, { text: true });
    const scripts = [...raw.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)];
    requireThat(scripts.length === 1 && scripts[0][1] === want && /\btype\s*=\s*["']module["']/i.test(scripts[0][0]),
      "not_a_native_vue_entry:" + html);
    return { html, source: "frontend" + want, futureResource: "resources/frontend/" + html };
  });
  const legacy = [...[...OMIT_ELECTRON].map(name => "electron/" + name), "client/dist from old React",
    "server/dist/chatcoder-server", "server/dist/chatcoder-index-worker", "release from old builds",
    "user profiles/databases", ".env and development artifacts"];
  const electronModules = list("electron").filter(name =>
    /^[\w.-]+\.cjs$/.test(name) && !OMIT_ELECTRON.has(name) && !/\.(?:test|harness)\./.test(name)).map(name => "electron/" + name);
  requireThat([ENTRY, "electron/preload.cjs", NATIVE_IDENTITY_SOURCE, "electron/microapp-preload.cjs",
    "electron/pet-preload.cjs"].every(name => electronModules.includes(name)), "native_entry_or_preload_missing");
  const vendorMeta = json("electron/vendor/package.json"), vendorIntegrity = json("electron/vendor/integrity.json");
  requireThat(vendorIntegrity.lock === sha(JSON.stringify(vendor)) &&
    vendorIntegrity.manifest === sha(JSON.stringify(vendorMeta)), "cordis_lock_or_manifest_differs_from_installed_record");
  const alreadyRead = new Set(["package.json", "electron/vendor/package.json", "electron/vendor/integrity.json"]);
  for (const rel of [...CONFIG, ...RECIPES, ...ELECTRON_FILES, ...electronModules]) {
    if (!alreadyRead.has(rel)) capture(rel);
  }

  const nativeDependencies = Object.entries(lock.packages).filter(([key, record]) => key && !record.dev)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, record]) => {
      requireThat(/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/.test(key) &&
        !record.link && !LEGACY_DEP.test(key), "unexpected_production_dependency");
      const version = versionOf(lock, key);
      requireThat(json(key + "/package.json").version === version, "installed_desktop_dependency_mismatch:" + key);
      return { directory: key, version };
    });
  const tools = Object.fromEntries(["electron", "electron-builder", "@electron/asar"].map(name => {
    const key = "node_modules/" + name, version = versionOf(lock, key);
    requireThat(json(key + "/package.json").version === version, "installed_desktop_tool_version_mismatch:" + name);
    return [name, version];
  }));
  function installed(lockFile, prefix, names) {
    return names.map(name => {
      const key = "node_modules/" + name, version = versionOf(lockFile, key);
      const member = prefix + "/" + key + "/package.json";
      const packageMeta = json(member);
      requireThat(packageMeta.name === name && packageMeta.version === version, "installed_input_version_mismatch:" + member);
      return { name, version };
    });
  }
  const rendererLocks = {
    frontend: installed(vue, "frontend", ["vite", "vue", "naive-ui", "semver", "@vitejs/plugin-vue"]),
    clientShared: installed(client, "client", ["vue", "naive-ui", "pdfjs-dist", "@tailwindcss/vite"]),
  };
  const vendorLocks = installed(vendor, "electron/vendor",
    ["@deepseek-ai/cordis", "@deepseek-ai/cordis-plugin-loader", "@deepseek-ai/cordis-plugin-include"]);
  requireThat(vendorLocks.every(({ name, version }) => vendorIntegrity.units?.[name]?.version === version),
    "cordis_installed_version_differs_from_integrity_record");
  for (const rel of ["node_modules/electron/dist/electron.exe", ...NATIVE_ADDONS]) {
    capture(rel, { cap: MAX_BINARY, nonEmpty: true });
  }

  // This conservative source set is not an import graph or a claim about packaged bytes.
  const webSources = /\.(?:ts|css|vue|txt|json|svg|png|woff2?)$/i;
  let knownVueSourceLines;
  walk("frontend/src", webSources, rel => {
    if (rel!==LOCAL_VUE_LARGER_SOURCE) return capture(rel);
    const source=capture(rel,{text:true});
    knownVueSourceLines=source.replace(/\r?\n$/,"").split(/\r?\n/).length;
  });
  walk("packages/shared/src", /\.ts$/, capture);
  for (const dir of CLIENT_SHARED) walk("client/src/" + dir, webSources, capture);
  capture(LOCKS[4]);
  capture("server-rs/Cargo.toml");
  capture("server-rs/contracts.tsv");
  requireThat(list("server-rs").every(name => name !== "build.rs"), "rust_stage_does_not_accept_build_script");
  const stockSourceSizeBlockers = [];
  walk("server-rs/src", /\.rs$/, rel => {
    const source = capture(rel, { text: true });
    const lines = source.replace(/\r?\n$/, "").split("\n").length;
    if (lines > 800) stockSourceSizeBlockers.push({ file: rel, lines });
  }, true);
  if (fs.existsSync(path.join(root, "server-rs/crates"))) {
    walk("server-rs/crates", /(?:\.rs|\.sql|\.json|Cargo\.toml)$/i, rel => {
      const source = capture(rel, { text: true });
      if (rel.endsWith(".rs")) {
        const lines = source.replace(/\r?\n$/, "").split("\n").length;
        if (lines > 800) stockSourceSizeBlockers.push({ file: rel, lines });
      }
    }, true);
  }
  walk("server-rs/sql", /\.sql$/, capture, true);
  walk("server-rs/assets", /\.json$/, capture, true);
  const sources = inv.finish();
  requireThat(entryInputs.every(entry => sources.some(item => item.file === entry.source)) &&
    sources.some(item => item.file === "server-rs/src/main.rs") && sources.every(item => !/\.[jt]sx$/i.test(item.file)),
  "native_source_inventory_incomplete");
  requireThat(sources.find(item => item.file === NATIVE_IDENTITY_SOURCE)?.sha256 === NATIVE_IDENTITY_SHA256,
    "native_user_validation_definition_changed_review_static_mapping");
  select(args[0], args[1]); // Recheck that no existing materials root would be targeted.
  const snapshotSha256 = sha(JSON.stringify(sources));
  requireThat(!args[2] || snapshotSha256 === args[2], "previous_input_snapshot_changed");
  return {
    kind: "chatcoder-user-validation-source-plan", format: 1, built: "not_built",
    qualification: "not_runtime_qualified", readyToBuildOrSend: false, packageOrOfficialReceipt: false,
    productVersion: desktop.version, destinationName: path.basename(target),
    userValidationMode: { ...USER_VALIDATION_MODE, definitionFile: NATIVE_IDENTITY_SOURCE, definitionSha256: NATIVE_IDENTITY_SHA256 },
    localUserValidationMode: { ...LOCAL_USER_VALIDATION_MODE, definitionFile: NATIVE_IDENTITY_SOURCE,
      definitionSha256: NATIVE_IDENTITY_SHA256, flagDefinitionFile: NATIVE_IDENTITY_SOURCE },
    retainedLocalUserValidationMode: { ...RETAINED_LOCAL_USER_VALIDATION_MODE,
      verifyOnly: true, definitionFile: NATIVE_IDENTITY_SOURCE, definitionSha256: NATIVE_IDENTITY_SHA256 },
    snapshotSha256, inputs: sources, rendererLocks, tools, nativeDependencies, vendorLocks,
    stockSourceSizeBlockers, entryInputs,
    vueKnownSourceSize: { file: LOCAL_VUE_LARGER_SOURCE, lines: knownVueSourceLines ?? null,
      formalLimit: 800, maxAllowedByLocalProducerForThisSourceOnly: 1600, actualBuiltGraphNotInspected: true },
    expectedCopiesIfSeparatelyApproved: {
      programModules: electronModules, stagingSourceFiles: ELECTRON_FILES,
      renderer: "fresh_audited_Vue_dist_only_into_resources/frontend",
      runtime: "resources/server/" + BACKEND,
      unpacked: NATIVE_ADDONS.map(file => "resources/app.asar.unpacked/" + file),
      absentFromNativeDistribution: legacy, lockFilesAreInputsNotShippingEvidence: LOCKS,
    },
    isolation: {
      materialsRoot: "separate_caller_selected_system_temp/chatcoder-user-validation-<fresh-tag>",
      packageRoots: {
        formalValidation: "system_temp/" + USER_VALIDATION_MODE.packageRootBasename,
        unqualifiedLocal: "system_temp/" + LOCAL_USER_VALIDATION_MODE.packageRootBasename,
        retainedUnqualifiedLocal: "system_temp/" + RETAINED_LOCAL_USER_VALIDATION_MODE.packageRootBasename,
      },
      localProducerMaterialRoots: ["system_temp/chatcoder-local-vue-<fresh-tag>", "system_temp/chatcoder-local-rust-<fresh-tag>"],
      appDataProfiles: [USER_VALIDATION_MODE, RETAINED_LOCAL_USER_VALIDATION_MODE, LOCAL_USER_VALIDATION_MODE].map(mode => ({
        profile: mode.profile, electronUserData: mode.appDataFolder,
        electronChromium: mode.appDataFolder + "/chromium", rustProfile: mode.appDataFolder + "/engine/rust-profile",
      })),
      runtimeProfileAnchor: {
        file: "profile-identity.json", onlyBinds: ["profile", "rust_executable_sha256", "vue_source_graph_sha256"],
        bindsPackagedElectronDistribution: false,
      },
      launchEnvironmentAdaptersNotInherited: ["Antigravity", "Trae", "Codex"],
      doNotReuse: ["com.chatcoder.desktop", "com.chatcoder.native", "com.chatcoder.dailycandidate.20261217a",
        RETAINED_LOCAL_USER_VALIDATION_MODE.appId],
      buildRootAndRuntimeProfileNotInspectedOrCreated: true,
      sideEffectsPerformed: false, outputDirectoriesAllocatedByPlan: false, osSandboxAsserted: false,
    },
    prerequisitesCommon: [
      "explicit_build_approval",
      "fresh_same_version_Vue_three_entry_graph_and_separate_audit",
      "fresh_same_version_Rust_only_x64_binary",
      "verify_actual_distribution_and_separate_profile_then_user_acceptance",
    ],
    lanes: {
      formal: {
        profile: USER_VALIDATION_MODE.profile, graphKind: "desktop-vue",
        futureRustFiles: ["backend-manifest.json", "backend-sources.sha256", "backend-evidence.json"],
        requiresRealStageEvidence: true, maxStockRustSourceLines: 800,
        blockersObservedInStockRustSources: stockSourceSizeBlockers.length,
        status: "formal_stage_gates_unchanged_no_current_release_materials_asserted",
      },
      unqualifiedLocal: {
        profile: LOCAL_USER_VALIDATION_MODE.profile, graphKind: "desktop-vue-local-user-validation",
        vueProducer: LOCAL_VUE_PRODUCER, vueAudit: "frontend/scripts/native-evidence.py --local-user-validation",
        rustProducer: LOCAL_RUST_PRODUCER, materialProof: LOCAL_PROOF_SOURCE,
        futureInputs: ["native-graph.json", "graph-audit.json", "local-rust-build.json", "local-rust-sources.sha256"],
        futureCandidateReceipt: "local-candidate.json", qualification: "not_runtime_qualified",
        stockRustSizeGuardNotUsedByLocalProducer: true, canSubstituteForFormalEvidence: false,
        status: "package_mode_in_source_no_current_build_graph_audit_or_candidate_asserted",
      },
      packageProducer: "frontend/scripts/package-native.cjs",
      formalReadOnlyDistributionVerifier: "frontend/scripts/link-native.cjs",
      directoryCandidatePath: "staging/win-unpacked",
      existingCandidateDirectoryIsNotAnInstaller: true,
    },
    nsis: "no_native_recipe_verified",
    limits: "No Vite graph, installed dependency-tree integrity, package, signature, runtime evidence or acceptance is asserted.",
  };
}
if (require.main === module) {
  try { process.stdout.write(JSON.stringify(plan(process.argv.slice(2))) + "\n"); }
  catch (error) {
    process.stdout.write(JSON.stringify({
      kind: "chatcoder-user-validation-source-plan", built: "not_built", qualification: "not_runtime_qualified",
      readyToBuildOrSend: false, reason: error instanceof Stop ? error.message : "source_plan_inputs_unreadable",
    }) + "\n");
    process.exitCode = 2;
  }
}
