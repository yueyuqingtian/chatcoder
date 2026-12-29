"use strict";

// DEC22-COLD-P0. Pure policy only: not imported by the desktop bootstrap.
// Calling the current packaged app with this flag is NOT an acceptance path.
// The future caller must take HOLD as a terminal outcome before normal imports,
// profile creation, Electron ready, network use, or child launch. This module
// does not open a handle, create a directory, acquire authority, or start work.
const FLAG = "--chatcoder-packaged-synthetic-cold-v1";
const PACKAGE = "chatcoder-packaged-synthetic-cold-v1";
const SCHEMA = "chatcoder-packed-synthetic-cold-v1";
const RESERVED = /^[-/]+chatcoder-packaged-synthetic-cold/i;
const RESERVED_PACKAGE = /^chatcoder-packaged-synthetic-cold(?:$|[-._])/i;
const SHA = /^[a-f0-9]{64}$/;
const FIELDS = ["rustSha256", "schema", "testOnly", "vueSha256"];
const ORDINARY = Object.freeze({ decision: "ordinary_unchanged" });
const hold = reason => Object.freeze({ decision: "hold", reason });

function parse(text, limit) {
  if (typeof text !== "string" || text.length === 0 || text.length > limit) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

function hasRecord(value) {
  // The only caller of this helper passes fresh JSON.parse output, not objects
  // from the renderer, environment, or a caller-supplied getter/Proxy.
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function compactJson(text) {
  // Use a bounded lexical pass over already-valid JSON. An exact stringify
  // comparison rejects duplicate / implicit key representations. Packaging
  // can use JSON.stringify with optional indentation; input never gets fixed.
  let compact = "", quoted = false, escaped = false;
  for (const ch of text) {
    if (quoted) {
      compact += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      compact += ch;
      quoted = true;
    } else if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") {
      compact += ch;
    }
  }
  return compact;
}

function isPinnedMarker(marker) {
  return hasRecord(marker) && Object.keys(marker).sort().join("\0") === FIELDS.join("\0") &&
    marker.schema === SCHEMA && marker.testOnly === true &&
    typeof marker.rustSha256 === "string" && SHA.test(marker.rustSha256) &&
    typeof marker.vueSha256 === "string" && SHA.test(marker.vueSha256);
}

/**
 * argvJson is the JSON serialization of the application arguments ONLY (no
 * executable); packageJson is the exact immutable ASAR package JSON text the
 * eventual bootstrap reads itself. No explicit request may fall back.
 */
function decidePackagedSyntheticCold(argvJson, packageJson, ...unexpected) {
  if (unexpected.length) return hold("no_external_witness_input");
  const argv = parse(argvJson, 4096);
  if (!Array.isArray(argv) || argv.length > 32 ||
      !argv.every(arg => typeof arg === "string" && arg.length <= 1024 && !arg.includes("\0"))) {
    return hold("invalid_argv");
  }
  const manifest = parse(packageJson, 65536);
  if (!hasRecord(manifest) || !Object.hasOwn(manifest, "name") ||
      typeof manifest.name !== "string" || !manifest.name.trim()) return hold("invalid_package_manifest");
  // Validate before ordinary_unchanged: duplicate name or encoded key text
  // must not turn a specialized manifest into a normal launch.
  if (JSON.stringify(manifest) !== compactJson(packageJson)) return hold("noncanonical_cold_package_manifest");
  const reserved = argv.some(arg => RESERVED.test(arg.trim()));
  const specialized = RESERVED_PACKAGE.test(manifest.name.trim()) || Object.hasOwn(manifest, "chatcoderSyntheticCold");
  if (!reserved && !specialized) return ORDINARY;
  if (argv.length !== 1 || argv[0] !== FLAG) return hold("exact_flag_required");
  if (!specialized) return hold("ordinary_package_has_no_cold_entry");
  if (manifest.name !== PACKAGE || Object.hasOwn(manifest, "chatcoderNative") ||
      !Object.hasOwn(manifest, "chatcoderSyntheticCold") || !isPinnedMarker(manifest.chatcoderSyntheticCold)) {
    return hold("invalid_cold_package_identity");
  }

  // Intentionally no verifier, admission type, plan, or success path yet.
  // A future native supervisor must first own a fresh protected root and live
  // private one-shot channel, and independently bind the exact packaged process,
  // staged Rust/Vue identity and run incarnation to that root. Future readiness
  // must retain those OS handles through shutdown. It cannot come from argv, an
  // environment flag, testOnly, metadata hashes alone, or a JS-injected verifier.
  return hold("trusted_supervisor_unavailable");
}

module.exports = Object.freeze({ decidePackagedSyntheticCold });

// Manually selected plain-Node negative cases only. No Electron import or app.
if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== "--pure-negative-tests") {
    process.exitCode = 2;
  } else {
    const assert = require("node:assert/strict");
    const q = JSON.stringify;
    const marker = { schema: SCHEMA, testOnly: true, rustSha256: "1".repeat(64), vueSha256: "2".repeat(64) };
    const ordinary = q({ name: "chatcoder-vue-rust", chatcoderNative: { qualification: "not_runtime_qualified" } });
    const specialized = (extra = {}) => q({ name: PACKAGE, chatcoderSyntheticCold: marker, ...extra }, null, 2);
    const go = (argv, pkg, ...rest) => decidePackagedSyntheticCold(q(argv), pkg, ...rest);
    let cases = 0;
    const check = (result, expected) => {
      assert.deepEqual(result, expected === "ordinary_unchanged" ? ORDINARY : { decision: "hold", reason: expected });
      assert(Object.isFrozen(result));
      assert(!Object.hasOwn(result, "plan"));
      cases++;
    };

    check(go([], ordinary), "ordinary_unchanged");
    check(go(["--chatcoder-native-check"], ordinary), "ordinary_unchanged");
    check(go([], q({ name: "chatcoder-vue-rust", version: "0.10.7" }, null, 2)), "ordinary_unchanged");
    check(go([], q({ name: PACKAGE + "2" })), "exact_flag_required");
    check(go([], q({ name: "chatcoder-packaged-synthetic-cold-v2" })), "exact_flag_required");
    check(go([], q({ name: "CHATCODER-PACKAGED-SYNTHETIC-COLD-V2" })), "exact_flag_required");
    check(go([FLAG], q({ name: "chatcoder-packaged-synthetic-cold-v2" })), "invalid_cold_package_identity");
    check(go([], '{"name":"' + PACKAGE + '","name":"chatcoder-vue-rust"}'), "noncanonical_cold_package_manifest");
    check(go([], '{"name":"ordinary","na\\u006de":"chatcoder-vue-rust"}'), "noncanonical_cold_package_manifest");
    check(go([], '{"name":"ordinary","name":"chatcoder-vue-rust"}'), "noncanonical_cold_package_manifest");
    check(go([], '{"name":"ordinary",}'), "invalid_package_manifest");
    check(go([], '{"name":false}'), "invalid_package_manifest");
    check(go([FLAG], ordinary), "ordinary_package_has_no_cold_entry");
    check(go(["/" + FLAG.slice(2)], ordinary), "exact_flag_required");
    check(go([FLAG.toUpperCase()], ordinary), "exact_flag_required");
    check(go([FLAG + "=1"], specialized()), "exact_flag_required");
    check(go([" " + FLAG], specialized()), "exact_flag_required");
    check(go([FLAG, FLAG], specialized()), "exact_flag_required");
    check(go([FLAG, "--chatcoder-native-check"], specialized()), "exact_flag_required");
    check(go(["--", FLAG], specialized()), "exact_flag_required");
    check(go([], specialized()), "exact_flag_required");
    check(go([], q({ name: "ordinary", chatcoderSyntheticCold: null })), "exact_flag_required");
    check(go([FLAG], specialized({ name: "ordinary" })), "invalid_cold_package_identity");
    check(go([FLAG], q({ name: PACKAGE })), "invalid_cold_package_identity");
    check(go([FLAG], specialized({ chatcoderNative: {} })), "invalid_cold_package_identity");
    check(go([FLAG], specialized({ chatcoderSyntheticCold: { ...marker, testOnly: "true" } })), "invalid_cold_package_identity");
    check(go([FLAG], specialized({ chatcoderSyntheticCold: { ...marker, rustSha256: "a".repeat(63) } })), "invalid_cold_package_identity");
    check(go([FLAG], specialized({ chatcoderSyntheticCold: { ...marker, vueSha256: "A".repeat(64) } })), "invalid_cold_package_identity");
    check(go([FLAG], specialized({ chatcoderSyntheticCold: { ...marker, schema: "other" } })), "invalid_cold_package_identity");
    check(go([FLAG], specialized({ chatcoderSyntheticCold: { ...marker, verified: true } })), "invalid_cold_package_identity");
    check(go([FLAG], specialized().replace(/^\{/, '{"name":"' + PACKAGE + '",')), "noncanonical_cold_package_manifest");
    check(go([FLAG], specialized().replace('"testOnly": true', '"testOnly": false, "testOnly": true')),
      "noncanonical_cold_package_manifest");
    check(go([FLAG], specialized().replace('"schema"', '"sch\\u0065ma"')), "noncanonical_cold_package_manifest");
    check(go([FLAG], specialized()), "trusted_supervisor_unavailable");
    check(go([FLAG], specialized({ supervisorVerified: true, root: "pretend", socket: "pretend" })),
      "trusted_supervisor_unavailable");
    let entered = false;
    const untrusted = () => { entered = true; throw Error("unexpected call"); };
    check(go([FLAG], specialized(), untrusted), "no_external_witness_input");
    check(decidePackagedSyntheticCold(untrusted, specialized()), "invalid_argv");
    check(decidePackagedSyntheticCold(q([FLAG]), untrusted), "invalid_package_manifest");
    assert.equal(entered, false);
    check(decidePackagedSyntheticCold(q([FLAG, "\0"]), specialized()), "invalid_argv");
    check(decidePackagedSyntheticCold(" ".repeat(4097), specialized()), "invalid_argv");
    check(decidePackagedSyntheticCold(q([FLAG]), " ".repeat(65537)), "invalid_package_manifest");
    console.log(q({ case: "packaged-synthetic-cold-p0-pure-negative", cases, granted: 0, productRun: false }));
  }
}
