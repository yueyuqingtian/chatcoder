"use strict";
// Local build only. This tool is not the formal Rust stage, a test, a packager,
// or a launcher. Run it only when an owner explicitly requests a fresh build.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { gunzipSync } = require("node:zlib");

const TARGET = "x86_64-pc-windows-msvc";
const RUST_ID = "1.100.1-" + TARGET;
const MSVC_ID = "14.44.35207";
const SDK_ID = "10.0.26100.0";
const REGISTRY = "index.crates.io-1949cf8c6b5b557f";
const EXE = "chatcoder-server-rs.exe";
const RELATIVE = "chatcoder-native/" + EXE;
const MiB = 1024 * 1024;
const CURRENT_RUN = Object.freeze({
  name:"chatcoder-local-rust-2032f9e7b00841be13b57083727d6d7c",
  placement:"038548e742d73e97a49298de8d903ceab01b11b2c7a27c7e558fe5b5570d8c5f",
  source:"27d0d293cde389d613303d05ef4f585fcbbf1ee45b377aa9770712a2a24b7b8e",
  binary:"8468b10c8bbabf380830bc04034cc08723b87f96d979cb1d38714d79aca1f60a", bytes:32485888,
  originalProducer:"c506a6a878849d5c9cdbf2c86bc1e948f062edd82313a922aef5fff8179c7650",
});
// These fingerprints are for the actual reviewed local toolchain and Cargo
// inputs, not for an already built app. Changes need a new source-only review.
const PIN = Object.freeze({
  cargo: "2f6ad610878d6bfcb3440ec9164f4260a009527446dde776917dd5d15ce01786",
  rustc: "f541bdcfb8aa8d620aaefd9d61ef2766261e8aac163f63e210935093d72f92d2",
  link: "a364af801a8539e4324d9489313dbf001d959128451fc99a27b24676bbac058f",
  cl: "fe251ef50a1545b1b0835ee17b1e785459712b38d79e45b5c1d3d28970a36619",
  lib: "fde148a275981855689c45f932dda56b10dc9289a0290826a0fb93478da34929",
  system_cmd: "ccd79a7568ea9240ccd6fe124807b9d3e4dbc3a4cf92954299ac3029f4a91d02",
  package: "0936f5c8a5f7d3172c702a407e667c9b2d19480010424c824aa07a0547770b75",
  manifest: "5becec32104559ea9049c9bbdc8d3ca37770e36aafb1cf42163436837c73fc2a",
  lock: "f782d4a6cbe2099b741a79c2899f7ea536287426751e7fd4b9907f3d16d2ae27",
});
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const exact = (a, b) => a.toLowerCase() === b.toLowerCase();
const ascii = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const invalid = message => { throw new Error(message); };
function maybe(p) {
  try { return fs.lstatSync(p, { bigint: true }); }
  catch (e) { if (e?.code !== "ENOENT") throw e; }
}
function absolute(p) {
  assert(typeof p === "string" && /^[a-z]:\\/i.test(p) && path.normalize(p) === p &&
    !/[\x00-\x1f\x7f";%<>|?*]/.test(p) &&
    p.slice(3).split("\\").every(x => x && x !== "." && x !== ".." && !/[ .]$/.test(x) && !x.includes(":")),
    "Expected a canonical absolute Windows drive path (no UNC, redirects or aliases)");
  return p;
}
function folder(p) {
  const root = path.parse(p).root;
  for (let d = p;; d = path.dirname(d)) {
    const st = maybe(d);
    assert(st?.isDirectory() && !st.isSymbolicLink() && exact(fs.realpathSync.native(d), d),
      "Directory unavailable or redirected");
    if (d === root) break;
  }
}
function plain(p, cap, expectedLinks = 1n) {
  folder(path.dirname(p));
  const meta = maybe(p);
  assert(meta?.isFile() && !meta.isSymbolicLink() && meta.nlink === expectedLinks && expectedLinks >= 1n &&
    meta.size > 0n && meta.size <= BigInt(cap) && exact(fs.realpathSync.native(p), p),
    "Expected a bounded single-link ordinary file");
  const fd = fs.openSync(p, "r");
  try {
    const same = s => typeof s?.isFile === "function" && s.isFile() && s.nlink === meta.nlink && s.dev === meta.dev &&
      s.ino === meta.ino && s.size === meta.size && s.mtimeNs === meta.mtimeNs && s.ctimeNs === meta.ctimeNs;
    assert(same(fs.fstatSync(fd, { bigint: true })), "File replaced before read");
    const data = Buffer.alloc(Number(meta.size));
    let cursor = 0;
    while (cursor < data.length) {
      const n = fs.readSync(fd, data, cursor, data.length - cursor, cursor);
      assert(n > 0, "Short input");
      cursor += n;
    }
    assert(same(fs.fstatSync(fd, { bigint: true })) && same(maybe(p) ?? {}),
      "File replaced during read");
    return data;
  } finally { fs.closeSync(fd); }
}
function freshFile(p, bytes) {
  fs.writeFileSync(p, bytes, { flag: "wx" });
  assert.equal(sha(plain(p, bytes.length)), sha(bytes), "Written bytes changed");
}
function mkdir(p) { fs.mkdirSync(p); folder(p); return p; }
function ensureFresh(p) { assert(!maybe(p), "Output already exists"); }
function noCargoConfig(p) {
  for (let d = p;; d = path.dirname(d)) {
    const c = path.join(d, ".cargo");
    if (maybe(c)) {
      folder(c);
      for (const name of ["config", "config.toml"]) ensureFresh(path.join(c, name));
    }
    if (d === path.dirname(d)) break;
  }
}
function beneath(root, relative) { return path.join(root, ...relative.split("/")); }
function safePart(name) {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) && !/\.$/.test(name) &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name);
}

function inventory(root) {
  const crate = path.join(root, "server-rs");
  folder(crate);
  for (const name of ["build.rs", ".cargo"]) ensureFresh(path.join(crate, name));
  const exactRoot = new Set(["Cargo.lock", "Cargo.toml", "contracts.tsv", "src", "sql", "assets",
    "tests", "README.md", "RECOVERY.md", ".gitignore"]);
  assert(fs.readdirSync(crate).every(x => exactRoot.has(x)), "Unlisted Rust root input");
  const entries = new Map(), folded = new Set();
  let bytes = 0;
  function add(relative) {
    const data = plain(beneath(root, relative), 8 * MiB);
    bytes += data.length;
    assert(entries.size < 1000 && bytes <= 64 * MiB && !folded.has(relative.toLowerCase()),
      "Source budget or case collision");
    folded.add(relative.toLowerCase());
    entries.set(relative, data);
  }
  add("package.json"); // current trae_wire.rs includes this exact existing parent file
  const packageBytes = entries.get("package.json");
  assert.equal(sha(packageBytes), PIN.package, "Root package metadata changed");
  const pkg = JSON.parse(packageBytes.toString("utf8"));
  assert(pkg?.name === "chatcoder" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version),
    "Not the expected ChatCoder root package metadata");
  for (const file of ["Cargo.lock", "Cargo.toml", "contracts.tsv"]) add("server-rs/" + file);
  assert.equal(sha(entries.get("server-rs/Cargo.toml")), PIN.manifest, "Cargo manifest changed");
  assert.equal(sha(entries.get("server-rs/Cargo.lock")), PIN.lock, "Cargo lock changed");
  function scan(relative, ext, depth = 0) {
    const dir = beneath(root, relative);
    folder(dir);
    assert(depth < 8, "Source nested too deeply");
    const children = fs.readdirSync(dir);
    assert(children.length && children.length <= 1000, "Unexpected source directory inventory");
    const seen = new Set();
    for (const name of children) {
      const lower = name.toLowerCase();
      assert(safePart(name) && !seen.has(lower), "Unexpected source name");
      seen.add(lower);
      const rel = relative + "/" + name, st = maybe(beneath(root, rel));
      if (st?.isDirectory() && !st.isSymbolicLink()) scan(rel, ext, depth + 1);
      else {
        assert(name.endsWith(ext), "Unlisted source input");
        add(rel);
      }
    }
  }
  scan("server-rs/src", ".rs");
  scan("server-rs/sql", ".sql");
  scan("server-rs/assets", ".json");
  assert(entries.has("server-rs/src/main.rs"), "Rust binary entry missing");
  const list = [...entries].sort(([a], [b]) => ascii(a, b));
  const manifest = list.map(([rel, data]) => sha(data) + "  " + rel + "\n").join("");
  return { list, manifest, digest: sha(manifest) };
}
function writeSource(snapshot, source) {
  for (const [relative, data] of source.list) {
    const parts = relative.split("/");
    let d = snapshot;
    for (const part of parts.slice(0, -1)) {
      d = path.join(d, part);
      if (!maybe(d)) mkdir(d); else folder(d);
    }
    freshFile(beneath(snapshot, relative), data);
  }
}

function lockRows(lock) {
  const rows = [];
  const ids = new Set();
  let owner = false;
  for (const block of lock.toString("utf8").split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const keys = {};
    for (const m of block.matchAll(/^(name|version|source|checksum) = "([^"\r\n]+)"\r?$/gm)) {
      assert(!Object.hasOwn(keys, m[1]), "Ambiguous Cargo lock key");
      keys[m[1]] = m[2];
    }
    const { name, version, source, checksum } = keys;
    if (source === undefined) {
      assert(!owner && name === "chatcoder-server-rs" && version === "0.1.0" && checksum === undefined,
        "Non-registry dependency not allowed");
      owner = true;
      continue;
    }
    assert(source === "registry+https://github.com/rust-lang/crates.io-index" &&
      /^[a-zA-Z0-9_-]+$/.test(name) && /^[0-9][a-zA-Z0-9.+-]*$/.test(version) &&
      /^[0-9a-f]{64}$/.test(checksum), "Unknown Cargo lock dependency");
    const archive = name + "-" + version + ".crate";
    assert(!ids.has(archive.toLowerCase()), "Duplicate Cargo lock dependency");
    ids.add(archive.toLowerCase());
    rows.push({ name, archive, checksum });
  }
  assert(owner && rows.length > 0 && rows.length < 1000, "Unexpected dependency count");
  return rows;
}
function indexPath(p) {
  const name = p.toLowerCase();
  const prefix = name.length < 3 ? String(name.length) :
    name.length === 3 ? "3/" + name[0] : name.slice(0, 2) + "/" + name.slice(2, 4);
  return prefix + "/" + name;
}
function prepareCache(cache, home, lock) {
  // Only known crates.io sparse index entries and lock-verified archives are
  // copied. No existing compiled cache, unpacked crate, Cargo config or secret.
  const sourceIndex = path.join(cache, "index", REGISTRY);
  const sourceArchives = path.join(cache, "cache", REGISTRY);
  const registry = mkdir(path.join(home, "registry"));
  const index = mkdir(path.join(mkdir(path.join(registry, "index")), REGISTRY));
  const sparse = mkdir(path.join(index, ".cache"));
  const archives = mkdir(path.join(mkdir(path.join(registry, "cache")), REGISTRY));
  folder(sourceIndex);
  folder(sourceArchives);
  const config = JSON.parse(plain(path.join(sourceIndex,"config.json"), 4096).toString("utf8"));
  assert(Object.keys(config).sort().join(",") === "api,dl" &&
    config.api === "https://crates.io" && config.dl === "https://static.crates.io/crates",
    "Unexpected local registry index identity");
  freshFile(path.join(index, "config.json"), Buffer.from(JSON.stringify(config) + "\n"));
  let total = 0, archivesCopied = 0;
  const seen = new Set();
  for (const row of lockRows(lock)) {
    const key = indexPath(row.name);
    if (!seen.has(key)) {
      const data = plain(beneath(path.join(sourceIndex, ".cache"), key), 8 * MiB);
      let dir = sparse;
      for (const part of key.split("/").slice(0, -1)) {
        dir = path.join(dir, part);
        if (!maybe(dir)) mkdir(dir); else folder(dir);
      }
      freshFile(beneath(sparse, key), data);
      total += data.length;
      seen.add(key);
    }
    const p = path.join(sourceArchives, row.archive);
    // A Windows-only cache may lack archives for foreign targets. Cargo itself
    // must stop offline if any missing archive is needed by this exact build.
    if (maybe(p)) {
      const data = plain(p, 128 * MiB);
      assert.equal(sha(data), row.checksum, "Cached crate differs from Cargo.lock");
      freshFile(path.join(archives,row.archive), data);
      total += data.length;
      archivesCopied++;
    }
    assert(total <= 768 * MiB, "Offline input budget exceeded");
  }
  assert(archivesCopied > 0, "Offline cache empty");
  return archivesCopied;
}

function identifyTools(opts) {
  const { toolchain, msvc, sdk, windows } = opts;
  const rust = path.join(toolchain, "rustup", "toolchains", RUST_ID);
  const rustBin = path.join(rust, "bin"), vcBin = path.join(msvc, "bin", "Hostx64", "x64");
  const sdkBin = path.join(sdk,"bin",SDK_ID,"x64"), system = path.join(windows, "System32");
  assert.equal(path.basename(msvc), MSVC_ID, "Unexpected MSVC tool version");
  const bin = {
    cargo: path.join(rustBin,"cargo.exe"), rustc: path.join(rustBin,"rustc.exe"),
    link: path.join(vcBin,"link.exe"), cl: path.join(vcBin,"cl.exe"), lib: path.join(vcBin,"lib.exe"),
  };
  for (const key of Object.keys(bin)) assert.equal(sha(plain(bin[key],128 * MiB)), PIN[key],
    "Unreviewed local executable: " + key);
  const includes = [path.join(msvc,"include"), ...["ucrt","shared","um","winrt","cppwinrt"]
    .map(k => path.join(sdk,"Include",SDK_ID,k))];
  const libs = [path.join(msvc,"lib","x64"), ...["ucrt","um"].map(k => path.join(sdk,"Lib",SDK_ID,k,"x64"))];
  for (const p of [rustBin,vcBin,sdkBin,system,...includes,...libs]) folder(p);
  // Windows services cmd.exe from WinSxS with an ordinary OS hard link. Only
  // this explicitly pinned OS executable may have more than one directory entry.
  const command = path.join(system,"cmd.exe");
  assert.equal(sha(plain(command, 4 * MiB, maybe(command)?.nlink ?? 0n)), PIN.system_cmd,
    "Unreviewed Windows system command processor");
  for (const p of [path.join(msvc,"lib","x64","libcmt.lib"),
    path.join(sdk,"Lib",SDK_ID,"um","x64","kernel32.lib")]) plain(p,32 * MiB);
  return { ...bin, rustBin, vcBin, sdkBin, system, includes, libs };
}
function envFor(tools, opts, home, target, temporary, profile) {
  // Full allowlist. Inherited user profile/account/provider vars, CARGO/RUST
  // flags, compiler wrappers, npm config, PATH and proxy settings are unused.
  // Set the Windows identity/profile keys explicitly: libuv may otherwise
  // restore them from the parent process even when this env is an allowlist.
  const profileRoot = path.parse(profile.home).root;
  return {
    SystemRoot: opts.windows, WINDIR: opts.windows, SystemDrive: path.parse(opts.windows).root.slice(0,2),
    ComSpec: path.join(tools.system,"cmd.exe"),
    PATH: [tools.vcBin,tools.rustBin,tools.sdkBin,tools.system].join(";"),
    INCLUDE: tools.includes.join(";"), LIB: tools.libs.join(";"),
    TEMP: temporary, TMP: temporary,
    HOME: profile.home, USERPROFILE: profile.home, APPDATA: profile.roaming, LOCALAPPDATA: profile.local,
    HOMEDRIVE: profileRoot.slice(0,2), HOMEPATH: profile.home.slice(profileRoot.length - 1),
    USERDOMAIN: "CHATCODER-LOCAL", USERNAME: "chatcoder-build", LOGONSERVER: "CHATCODER-LOCAL",
    CARGO_HOME: home, CARGO_TARGET_DIR: target, CARGO_NET_OFFLINE: "true",
    CARGO_REGISTRIES_CRATES_IO_PROTOCOL: "sparse", CARGO_INCREMENTAL: "0", CARGO_TERM_COLOR: "never",
    RUSTC: tools.rustc, CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER: tools.link,
    CC_x86_64_pc_windows_msvc: tools.cl, AR_x86_64_pc_windows_msvc: tools.lib,
    VSCMD_ARG_TGT_ARCH: "x64", VSCMD_ARG_HOST_ARCH: "x64",
  };
}

function requireAmd64Executable(bytes) {
  assert(bytes.length >= 4096 && bytes[0] === 77 && bytes[1] === 90, "Not an MZ executable");
  const pe = bytes.readUInt32LE(0x3c), n = bytes.length;
  assert(pe >= 0x40 && pe <= n - 24 && bytes.readUInt32LE(pe) === 0x4550 &&
    bytes.readUInt16LE(pe + 4) === 0x8664, "Not an AMD64 PE");
  const sections = bytes.readUInt16LE(pe + 6);
  const opt = bytes.readUInt16LE(pe + 20), flags = bytes.readUInt16LE(pe + 22), h = pe + 24;
  assert(sections > 0 && sections <= 96 && opt >= 112 && h + opt + sections * 40 <= n &&
    (flags & 2) !== 0 && (flags & 0x2000) === 0 && bytes.readUInt16LE(h) === 0x20b,
    "Invalid x64 executable headers");
  const entry = bytes.readUInt32LE(h + 16), image = bytes.readUInt32LE(h + 56);
  const headerSize = bytes.readUInt32LE(h + 60);
  assert(headerSize >= h + opt + sections * 40 && headerSize <= n && entry > 0 && entry < image,
    "Invalid PE image bounds");
  const raw = [], virtual = [];
  let hits = 0;
  for (let i = 0; i < sections; i++) {
    const s = h + opt + i * 40;
    const vs = bytes.readUInt32LE(s + 8), va = bytes.readUInt32LE(s + 12);
    const size = bytes.readUInt32LE(s + 16), from = bytes.readUInt32LE(s + 20);
    const end = va + Math.max(vs, size);
    assert(va >= headerSize && end <= image && (!size || from >= headerSize && from + size <= n),
      "PE section out of bounds");
    if (size) raw.push([from, from + size]);
    if (end > va) virtual.push([va,end]);
    if (entry >= va && entry < end && entry - va < size &&
      (bytes.readUInt32LE(s + 36) & 0x20000000) !== 0) hits++;
  }
  for (const ranges of [raw, virtual]) {
    ranges.sort((a,b) => a[0]-b[0]);
    assert(ranges.every((v,i) => i === 0 || ranges[i-1][1] <= v[0]), "PE sections overlap");
  }
  assert.equal(hits, 1, "PE entry is not backed by exactly one executable section");
}

function readBuildProduct(target) {
  const release = path.join(target,TARGET,"release");
  folder(release);
  const product = path.join(release,EXE);
  const info = maybe(product);
  assert(info?.isFile() && !info.isSymbolicLink() && (info.nlink === 1n || info.nlink === 2n),
    "Expected the ordinary fresh Cargo executable");
  function same(actual) {
    return actual?.isFile() && !actual.isSymbolicLink() && info.ino !== 0n &&
      actual.dev === info.dev && actual.ino === info.ino && actual.nlink === info.nlink &&
      actual.size === info.size && actual.mtimeNs === info.mtimeNs && actual.ctimeNs === info.ctimeNs;
  }
  let peer;
  if (info.nlink === 2n) {
    const candidates = [];
    const deps = path.join(release,"deps");
    if (maybe(deps)) {
      folder(deps);
      for (const name of fs.readdirSync(deps))
        if (/^chatcoder[-_]server[-_]rs-[0-9a-f]{16}\.exe$/.test(name))
          candidates.push(path.join(deps,name));
    }
    const unitRoot = path.join(release,"build","chatcoder-server-rs");
    if (maybe(unitRoot)) {
      folder(unitRoot);
      const units = fs.readdirSync(unitRoot);
      assert(units.length <= 64 && units.every(name => /^[0-9a-f]{16}$/.test(name)),
        "Unknown Cargo application unit layout");
      for (const unit of units) {
        const out = path.join(unitRoot,unit,"out");
        folder(path.dirname(out));
        if (!maybe(out)) continue;
        folder(out);
        const named = path.join(out,"chatcoder_server_rs.exe");
        if (maybe(named)) candidates.push(named);
      }
    }
    assert.equal(candidates.length,1,"Expected one Cargo executable hard-link peer");
    [peer] = candidates;
    assert(same(maybe(peer)) && exact(fs.realpathSync.native(peer),peer),
      "Cargo executable hard link does not stay inside the fresh target");
  }
  const data = plain(product,256 * MiB,info.nlink);
  assert(same(maybe(product)) && (!peer || same(maybe(peer))), "Cargo executable identity changed");
  return data;
}
function assertRunBinary(binary) {
  assert.equal(binary.length,CURRENT_RUN.bytes,"Current-run image size changed");
  assert.equal(sha(binary),CURRENT_RUN.binary,"Current-run image bytes changed");
  requireAmd64Executable(binary);
}
function validateCargoProfile(work, out) {
  folder(out);
  assert.deepEqual(fs.readdirSync(out),["work"],"Current-run root has unexpected output");
  assert.deepEqual(fs.readdirSync(work).sort(),["cargo-home","profile","source","target","temp"],
    "Current-run work roots changed or continuation already reserved");
  for (const name of ["dist","local-rust-build.json","local-rust-sources.sha256"])
    ensureFresh(path.join(out,name));
}
function validateExtracted(archive, packageDir, owner) {
  // Recheck what Cargo may compile or run as a dependency build script. The
  // current lock-verified crates are ordinary ustar entries; no extraction or
  // link following is performed here.
  const tar = gunzipSync(archive,{maxOutputLength:128 * MiB});
  const expected = new Map();
  const utf8 = span => {
    const n = span.indexOf(0);
    const bytes = n < 0 ? span : span.subarray(0,n);
    const value = bytes.toString("utf8");
    assert(Buffer.from(value).equals(bytes),"Bad archive path encoding");
    return value;
  };
  let end = 0, longName;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset,offset+512);
    if (header.every(x => x === 0)) { end=offset; break; }
    const kind = header[156], headerName = utf8(header.subarray(0,100));
    const magic = header.subarray(257,265).toString("latin1");
    const gnu = magic === "ustar  \x00";
    assert(gnu || magic === "ustar\x0000","Unsupported archive header format");
    const len = utf8(header.subarray(124,136)).trim();
    assert(/^[0-7]+$/.test(len),"Unexpected archive size");
    const size = Number.parseInt(len,8);
    const start = offset+512;
    assert(Number.isSafeInteger(size) && start+size <= tar.length,"Archive bounds");
    offset=start+Math.ceil(size/512)*512;
    const data = tar.subarray(start,start+size);
    if (kind === 76) {
      // Cargo published GNU L records in the pinned vcpkg archive. This may
      // describe only the path of the next regular file, never a link or PAX.
      assert(gnu && headerName === "././@LongLink" && longName === undefined &&
        size >= 2 && size <= 4096 && data.indexOf(0) === size-1,"Bad GNU archive long name");
      longName = utf8(data);
      continue;
    }
    assert(kind === 48 || kind === 0,"Non-file entry in locked archive");
    const prefix = gnu ? "" : utf8(header.subarray(345,500));
    const full = longName ?? ((prefix ? prefix + "/" : "") + headerName);
    longName = undefined;
    assert(full.startsWith(owner+"/"),"Archive path outside package");
    const rel = full.slice(owner.length+1);
    assert(rel.split("/").every(v => v && v !== "." && v !== ".." && !/[ .]$/.test(v) &&
      !/[\x00-\x1f\x7f\\:<>"|?*]/.test(v)) && rel !== ".cargo-ok" && !expected.has(rel),
      "Unexpected archive path");
    expected.set(rel,data);
    assert(expected.size <= 20000,"Archive inventory budget");
  }
  assert(longName === undefined && expected.size > 0 && end > 0 && tar.subarray(end).every(x => x === 0),
    "Archive is not a complete terminated file inventory");
  function visit(dir,rel="",depth=0) {
    const st = maybe(dir);
    assert(depth < 24 && st?.isDirectory() && !st.isSymbolicLink() &&
      exact(fs.realpathSync.native(dir),dir),"Redirected extracted crate directory");
    for (const name of fs.readdirSync(dir)) {
      const item = path.join(dir,name), key = rel+name, file = maybe(item);
      assert(file && !file.isSymbolicLink(),"Redirected extracted crate entry");
      if (file.isDirectory()) { visit(item,key+"/",depth+1); continue; }
      assert(file.isFile() && file.nlink===1n && exact(fs.realpathSync.native(item),item),
        "Expected a private extracted source file");
      const data = key === ".cargo-ok" ? Buffer.from('{"v":1}') : expected.get(key);
      assert(data && file.size===BigInt(data.length) && fs.readFileSync(item).equals(data),
        "Extracted dependency differs from the locked crate");
      if (key !== ".cargo-ok") expected.delete(key);
    }
  }
  folder(packageDir);
  visit(packageDir);
  assert.equal(expected.size,0,"Missing extracted dependency file");
  assert.equal(plain(path.join(packageDir,".cargo-ok"),64).toString("utf8"),'{"v":1}');
}
function verifyContinuedCache(home, lock) {
  assert.deepEqual(fs.readdirSync(home).sort(),[".global-cache",".package-cache",".package-cache-mutate","registry"],
    "Current-run Cargo home has unexpected configuration or credentials");
  for (const name of ["config","config.toml","credentials","credentials.toml","git"]) ensureFresh(path.join(home,name));
  const registry = path.join(home,"registry");
  folder(registry);
  assert.deepEqual(fs.readdirSync(registry).sort(),["CACHEDIR.TAG","cache","index","src"]);
  const index = path.join(registry,"index",REGISTRY);
  const archives = path.join(registry,"cache",REGISTRY);
  const sources = path.join(registry,"src",REGISTRY);
  for (const dir of [index,archives,sources]) {
    folder(dir);
    assert.deepEqual(fs.readdirSync(path.dirname(dir)),[REGISTRY]);
  }
  const config = JSON.parse(plain(path.join(index,"config.json"),4096));
  assert(Object.keys(config).sort().join(",")==="api,dl" &&
    config.api==="https://crates.io" && config.dl==="https://static.crates.io/crates","Unexpected local registry identity");
  const rows = lockRows(lock);
  const allowed = new Map(rows.map(row => [row.archive,row]));
  const names = fs.readdirSync(archives);
  assert.equal(names.length,267,"Current-run locked archive inventory changed");
  assert(names.every(name => allowed.has(name)),"Unexpected archive in current-run cache");
  const actualSources = fs.readdirSync(sources).sort();
  assert.deepEqual(actualSources,names.map(name=>name.slice(0,-6)).sort(),"Current-run extracted crate inventory changed");
  for (const name of names) {
    const row = allowed.get(name);
    const archive = plain(path.join(archives,name),128 * MiB);
    assert.equal(sha(archive),row.checksum,"Current-run archive changed");
    const source = name.slice(0,-6);
    validateExtracted(archive,path.join(sources,source),source);
  }
  return names.length;
}
function sameInventory(root, expected) {
  const seen = inventory(root);
  assert.equal(seen.manifest, expected.manifest, "Rust source bytes or inventory changed");
}
function parameters(args) {
  const names = ["source", "toolchain", "msvc", "sdk", "temp", "windows"];
  assert(args.length === names.length * 2, "Expected --source --toolchain --msvc --sdk --temp --windows");
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].slice(2);
    assert(args[i] === "--" + key && names.includes(key) && !Object.hasOwn(opts, key), "Unknown/duplicate option");
    opts[key] = absolute(args[i + 1]);
    folder(opts[key]);
  }
  return opts;
}
function disjointTemp(temp, roots) {
  const known = absolute(os.tmpdir());
  assert(exact(temp,known) && exact(fs.realpathSync.native(known),temp),
    "Use this process's canonical system TEMP directory");
  const under = (child, parent) => exact(child,parent) ||
    child.toLowerCase().startsWith(parent.toLowerCase() + "\\");
  assert(roots.every(root => !under(temp,root) && !under(root,temp)),
    "System TEMP overlaps the checkout or an input/tool root");
}
function main(args) {
  assert(process.platform === "win32" && process.arch === "x64", "Windows x64 host required");
  // Node can forward this parent variable independently of spawn options.env.
  assert(!process.env.NODE_V8_COVERAGE, "Unset NODE_V8_COVERAGE before invoking the local build tool");
  const continuing = args[0] === "--continue-current";
  const opts = parameters(continuing ? args.slice(1) : args);
  const producer = fs.realpathSync.native(__filename);
  const sourceRoot = fs.realpathSync.native(path.join(__dirname, ".."));
  assert(exact(opts.source, path.join(sourceRoot,"server-rs")), "Must use this tool's same-checkout server-rs");
  disjointTemp(opts.temp,[sourceRoot,opts.toolchain,opts.msvc,opts.sdk,opts.windows]);
  const producerHash = sha(plain(producer, MiB));
  const before = inventory(sourceRoot);
  const tools = identifyTools(opts);
  noCargoConfig(opts.temp);
  const output = continuing ? path.join(opts.temp,CURRENT_RUN.name) :
    mkdir(path.join(opts.temp,"chatcoder-local-rust-" + randomBytes(16).toString("hex")));
  const childFolder = (p,n) => {
    const d = path.join(p,n);
    if (continuing) folder(d); else mkdir(d);
    return d;
  };
  const work = childFolder(output,"work");
  if (continuing) {
    assert.equal(sha(output.toLowerCase()),CURRENT_RUN.placement,"Wrong current-run TEMP placement");
    assert.equal(before.digest,CURRENT_RUN.source,"Current-run checkout changed");
    assert.equal(before.list.length,261,"Current-run source count differs");
    assert(exact(opts.toolchain,path.join(sourceRoot,"tmp_kernel_1217","toolchain")) &&
      exact(opts.msvc,"D:\\aiTools\\VS2022BuildTools\\install\\VC\\Tools\\MSVC\\14.44.35207") &&
      exact(opts.sdk,"C:\\Program Files (x86)\\Windows Kits\\10") && exact(opts.windows,"C:\\Windows"),
      "Current-run tool locations changed");
    validateCargoProfile(work,output);
  }
  const snapshot = childFolder(work,"source");
  const home = childFolder(work,"cargo-home");
  const target = childFolder(work,"target");
  const temporary = childFolder(work,"temp");
  const profileHome = childFolder(work,"profile");
  const appData = childFolder(profileHome,"AppData");
  const profile = { home:profileHome, roaming:childFolder(appData,"Roaming"), local:childFolder(appData,"Local") };
  const lock = before.list.find(([p]) => p === "server-rs/Cargo.lock")[1];
  if (!continuing) writeSource(snapshot,before);
  sameInventory(snapshot,before);
  const archivesCopied = continuing ? verifyContinuedCache(home,lock) :
    prepareCache(path.join(opts.toolchain,"cargo","registry"),home,lock);
  const cwd = path.join(snapshot,"server-rs");
  noCargoConfig(cwd);
  if (continuing) {
    assertRunBinary(readBuildProduct(target));
    validateCargoProfile(work,output);
    // The reservation is not a receipt; a failed/interrupted continuation
    // cannot be attempted a second time or mistaken for a successful output.
    freshFile(path.join(work,"current-run-continuation.started"),
      Buffer.from(CURRENT_RUN.originalProducer + " " + CURRENT_RUN.binary + "\n"));
    process.stderr.write("Current isolated Rust continuation: validated, invoking Cargo offline.\n");
  }
  // Only this spawned Cargo command and its ordinary locked compilation tools:
  // no tests, product commands, staged executables or smoke verification.
  const child = spawnSync(tools.cargo,["build","--release","--locked","--offline",
    "--target",TARGET,"--bin","chatcoder-server-rs","-j","2"],{
    cwd, env: envFor(tools,opts,home,target,temporary,profile), shell:false, windowsHide:true,
    timeout: 30 * 60 * 1000, maxBuffer: 8 * MiB, input:"", stdio:["pipe","pipe","pipe"],
  });
  if (child.error || child.status !== 0 || child.signal)
    invalid("Offline Rust compilation failed; no local build receipt. Check installed tools and locked archives.");
  sameInventory(sourceRoot,before);
  sameInventory(snapshot,before);
  assert.equal(sha(plain(producer,MiB)), producerHash, "Build tool changed during compilation");
  identifyTools(opts);
  const built = readBuildProduct(target);
  if (continuing) assertRunBinary(built); else requireAmd64Executable(built);
  for (const name of ["dist","local-rust-build.json","local-rust-sources.sha256"])
    ensureFresh(path.join(output,name));
  const binHash = sha(built);
  const dist = mkdir(path.join(output,"dist"));
  const binDir = mkdir(path.join(dist,"chatcoder-native"));
  freshFile(path.join(binDir,EXE),built);
  assert.deepEqual(fs.readdirSync(dist),["chatcoder-native"]);
  assert.deepEqual(fs.readdirSync(binDir),[EXE]);
  freshFile(path.join(output,"local-rust-sources.sha256"),Buffer.from(before.manifest));
  const receipt = Buffer.from(JSON.stringify({
    format:1, kind:"native-local-build-only", qualification:"not_runtime_qualified", target:TARGET,
    source_count:before.list.length, source_fingerprint:before.digest,
    manifest_sha256:before.digest, cargo_lock_sha256:PIN.lock, cargo_manifest_sha256:PIN.manifest,
    producer_sha256:producerHash, files:{ [RELATIVE]:binHash },
    toolchain:{ id:RUST_ID, cargo_sha256:PIN.cargo, rustc_sha256:PIN.rustc,
      linker_sha256:PIN.link, cc_sha256:PIN.cl, lib_sha256:PIN.lib, system_cmd_sha256:PIN.system_cmd,
      msvc:MSVC_ID, sdk:SDK_ID },
    build:{ profile:"release", locked:true, offline:true, cached_archives:archivesCopied,
      ...(continuing ? { current_run_continued:true, cargo_exit:child.status,
        original_producer_sha256:CURRENT_RUN.originalProducer, initial_binary_sha256:CURRENT_RUN.binary } : {}) },
  },null,2)+"\n");
  freshFile(path.join(output,"local-rust-build.json"),receipt);
  console.log(JSON.stringify({
    kind:"native-local-build-only", output, source_fingerprint:before.digest,
    receipt_sha256:sha(receipt), binary_sha256:binHash,
  }));
}
try { main(process.argv.slice(2)); }
catch (e) {
  const reason = e?.code && e.code !== "ERR_ASSERTION" ? String(e.code) : String(e?.message || "failed");
  console.error("Local Rust build only: " + reason.split(/\r?\n/)[0].slice(0,180));
  process.exitCode = 1;
}
