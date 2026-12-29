"use strict";

// Frozen product host logic + mock Electron, network, and byte-backed FS.
// Only the trusted, hashed source is evaluated. The VM is not an OS sandbox.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE_SHA = "aad1b779034a63805941acf46db4fe9e73c06ef8390b656760781d935d29cc38";
const MANIFEST = "https://petdex.dev/api/manifest";
const PARTITION = "native-pet-gallery";
const NOW = 1800000000000;
const DAY = 24 * 60 * 60 * 1000;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const plain = value => JSON.parse(JSON.stringify(value));
const elem = (slug, displayName) => ({ slug, displayName, kind: "fixture", submittedBy: "fixture" });
const OLD = elem("old-fixture", "Old Fixture");
const NEW = elem("new-fixture", "New Fixture");
const OTHER = elem("other-fixture", "Other Fixture");
const bytesOf = value => Buffer.from(JSON.stringify(value), "utf8");
const seed = (at, pets, total = pets.length) => bytesOf({ validated: 1, at, total, pets });
const sameBytes = (a, b) => a === null || b === null ? a === b : a.equals(b);
const jsonResponse = value => new Response(JSON.stringify(value), {
  status: 200, headers: { "content-type": "application/json" },
});

function loadFrozenSource() {
  assert.equal(require.main, module, "run only as a standalone fixture");
  assert.equal(process.argv.length, 2, "no fixture-root, profile, endpoint or other overrides");
  const filename = path.resolve(__dirname, "..", "..", "electron", "pet.cjs");
  assert(fs.lstatSync(filename).isFile(), "frozen source must be a regular file");
  const src = fs.readFileSync(filename);
  assert.equal(sha(src), SOURCE_SHA, "host source differs; review and re-pin before use");
  return new vm.Script(src.toString("utf8"), { filename });
}

function fixture(script, name, initial, queue = []) {
  // These paths exist only as strings in this closure; they never reach Node fs.
  const home = path.win32.join("Q:\\__chatcoder_pet_catalog_memory__", name, "home");
  const userData = path.win32.join(home, ".chatcoder");
  const pets = path.win32.join(userData, "pets");
  const pref = path.win32.join(userData, "pet-pref.json");
  const cache = path.win32.join(userData, "pet-manifest.json");
  const registered = new Map();
  const expected = queue.slice();
  const denied = [];
  const fetches = [];
  const writes = [];
  let cacheBytes = initial === null ? null : Buffer.from(initial);
  let reads = 0, statuses = 0, syntheticPrefMisses = 0, mkdirNoops = 0;
  let migrations = 0, watchdogs = 0, timeouts = 0, partitions = 0;
  let armed = false;

  function deny(what) {
    denied.push(what);
    throw new Error("fixture boundary refused " + what);
  }
  function exact(condition, what) {
    if (!condition) deny(what);
  }
  const missing = () => Object.assign(new Error("synthetic ENOENT"), { code: "ENOENT" });
  const forbidden = name => () => deny(name);
  const unavailable = name => new Proxy(forbidden(name), {
    get(_target, key) { return deny(name + "." + String(key)); },
    construct() { return deny(name + " construct"); },
  });
  const constants = Object.freeze({ R_OK: 4, W_OK: 2 });

  const scopedFs = Object.freeze({
    constants,
    mkdirSync(p, opts) {
      exact(!armed && p === pets && opts?.recursive === true, "mkdir");
      mkdirNoops++; // synthetic pets dir is already present; no write.
    },
    accessSync(p, flags) {
      exact(p === pets && flags === (armed ? constants.R_OK | constants.W_OK : constants.W_OK), "access");
    },
    realpathSync: Object.freeze({ native(p) {
      exact(armed && p === pets, "realpath");
      return p;
    } }),
    opendirSync(p) {
      exact(armed && p === pets, "opendir");
      let index = 0, closed = false;
      return Object.freeze({
        readSync() {
          exact(!closed, "read closed directory");
          return index++ ? null : { name: OLD.slug, isDirectory: () => true, isSymbolicLink: () => false };
        },
        closeSync() { exact(!closed, "duplicate directory close"); closed = true; },
      });
    },
    statSync(p) {
      exact(armed && p === cache, "stat");
      statuses++;
      if (cacheBytes === null) throw missing();
      return { size: cacheBytes.length };
    },
    readFileSync(p, encoding) {
      exact(encoding === "utf8", "read encoding");
      if (!armed && p === pref) { syntheticPrefMisses++; throw missing(); }
      exact(armed && p === cache, "read");
      reads++;
      if (cacheBytes === null) throw missing();
      return cacheBytes.toString("utf8");
    },
    writeFileSync(p, body) {
      exact(armed && p === cache && typeof body === "string" && Buffer.byteLength(body) <= 4096, "write");
      cacheBytes = Buffer.from(body, "utf8");
      writes.push(sha(cacheBytes));
    },
    readdirSync() { migrations++; return deny("migration enumeration"); },
    cpSync: forbidden("migration copy"),
    rmSync: forbidden("migration delete"),
  });
  const fsPort = new Proxy(scopedFs, { get(target, key) {
    return Object.hasOwn(target, key) ? target[key] : deny("unsupported fs method");
  } });
  const timeoutSignal = Object.freeze({});
  const client = Object.freeze({ async fetch(url, init) {
    exact(armed && (url === MANIFEST || url === MANIFEST + "/"), "unapproved gallery URL");
    exact(init && init.signal === timeoutSignal && init.redirect === "manual" &&
      init.credentials === "omit" && init.referrerPolicy === "no-referrer" &&
      Object.keys(init).length === 4, "gallery request options");
    const next = expected.shift();
    exact(next?.url === url, "unexpected gallery transport call");
    fetches.push(url);
    return next.respond(); // manufactured Response or failure only; never a fetch.
  } });
  const electron = Object.freeze({
    app: Object.freeze({
      isPackaged: false,
      getPath(key) { exact(key === "userData", "app path"); return userData; },
    }),
    ipcMain: Object.freeze({ handle(channel, handler) {
      exact(!armed && /^pet:[a-zA-Z]+$/.test(channel) && typeof handler === "function" &&
        !registered.has(channel), "IPC registration");
      registered.set(channel, handler);
    } }),
    session: Object.freeze({ fromPartition(name) {
      exact(armed && name === PARTITION, "session partition");
      partitions++;
      return client;
    } }),
    net: unavailable("legacy net"),
    BrowserWindow: unavailable("window"),
    screen: unavailable("screen"),
    dialog: unavailable("dialog"),
    shell: unavailable("shell"),
    powerMonitor: undefined,
  });
  const mockModule = { exports: {} };
  const osPort = Object.freeze({ homedir: () => home });
  const cancelPort = Object.freeze({ petCancellation: () => forbidden("turn cancellation") });
  const imports = new Map([
    ["electron", electron], ["path", path.win32], ["fs", fsPort],
    ["os", osPort], ["./glass-diagnostics.cjs", unavailable("DWM")],
    ["./pet-cancel.cjs", cancelPort],
  ]);
  const sandbox = vm.createContext({
    module: mockModule,
    require(name) { exact(imports.has(name), "import"); return imports.get(name); },
    process: Object.freeze({ env: Object.freeze({}) }),
    URL,
    Buffer: Object.freeze({ from: (...args) => Buffer.from(...args), concat: (...args) => Buffer.concat(...args) }),
    Date: Object.freeze({ now: () => NOW }),
    AbortSignal: Object.freeze({ timeout(ms) {
      exact(armed && ms === 20000, "unexpected timeout");
      timeouts++;
      return timeoutSignal;
    } }),
    setInterval(handler, ms) {
      exact(!armed && typeof handler === "function" && ms === 1000, "watchdog");
      watchdogs++;
      return Object.freeze({ unref() {} }); // never run or retain handler.
    },
    setTimeout: forbidden("timer"), clearTimeout: forbidden("timer clear"),
    fetch: forbidden("ambient fetch"),
  }, { codeGeneration: { strings: false, wasm: false } });
  script.runInContext(sandbox, { timeout: 1500 });
  mockModule.exports.registerPetIpc(Object.freeze({
    nativeHost: Object.freeze({ backendRequest: forbidden("backend request") }),
    getMainWindow: forbidden("get main window"),
    getBackendPort: forbidden("get backend port"),
    logErr: forbidden("host error log"),
  }));
  assert.equal(mkdirNoops, 1, "same fake home and userData must hit migration no-op");
  assert.equal(syntheticPrefMisses, 1);
  assert.equal(watchdogs, 1);
  assert.equal(migrations, 0);
  assert.deepEqual(denied, [], "blocked side-effect during host registration");
  const handler = registered.get("pet:listManifest");
  assert.equal(typeof handler, "function");
  armed = true;
  const sentinel = Object.freeze({});
  return {
    invoke: async (opts = {}) => plain(await handler(sentinel, Object.freeze({ ...opts }))),
    snapshot: () => cacheBytes === null ? null : Buffer.from(cacheBytes),
    verify({ transport = 0, partition = transport, write = 0, calls = 1, read = calls } = {}) {
      assert.deepEqual(denied, [], "a product catch cannot hide a boundary violation");
      assert.equal(expected.length, 0);
      assert.equal(migrations, 0);
      assert.equal(fetches.length, transport);
      assert.equal(partitions, partition);
      assert.equal(timeouts, partition);
      assert.equal(writes.length, write);
      assert.equal(statuses, calls);
      assert.equal(reads, read);
      return { case: name, hostInvocations: calls, mockedFetches: transport, syntheticCacheWrites: write,
        cacheSha256: cacheBytes === null ? null : sha(cacheBytes) };
    },
  };
}

const outcome = (r, fromCache, stale) => {
  assert.equal(r.fromCache, fromCache);
  assert.equal(r.stale, stale);
};
const slugs = (r, expected) => {
  assert.equal(r.shown, expected.length);
  assert.deepEqual(r.pets.map(p => p.slug), expected);
};
function failed(r, reason) {
  outcome(r, false, false);
  slugs(r, []);
  assert.equal(r.total, 0);
  assert.match(r.error, reason);
}
const response = (respond, url = MANIFEST) => ({ url, respond });
const disconnect = () => { throw new Error("fixture transport failed"); };

async function main() {
  const script = loadFrozenSource();
  const cases = [];
  const freshBytes = seed(NOW - 1000, [OLD, OTHER], 9);
  {
    const f = fixture(script, "fresh-cache-query", freshBytes);
    const r = await f.invoke({ query: " OLD FIXTURE " });
    outcome(r, true, false);
    assert.equal(r.total, 9);
    assert.equal(r.error, null);
    slugs(r, [OLD.slug]);
    assert.equal(r.pets[0].installed, true);
    assert.equal(r.pets[0].previewUrl, "https://assets.petdex.dev/pets/old-fixture/preview.webp");
    assert(sameBytes(f.snapshot(), freshBytes));
    cases.push(f.verify());
  }
  const staleBytes = seed(NOW - DAY - 1000, [OLD], 9);
  {
    const f = fixture(script, "stale-transport-failure", staleBytes, [response(disconnect)]);
    const r = await f.invoke();
    outcome(r, true, true);
    assert.equal(r.total, 9);
    slugs(r, [OLD.slug]);
    assert.match(r.error, /\u65e0\u6cd5\u8fde\u63a5\u516c\u5f00\u56fe\u5e93.*\u663e\u793a\u4e0a\u6b21\u6210\u529f\u7684\u7f13\u5b58/);
    assert(sameBytes(f.snapshot(), staleBytes));
    cases.push(f.verify({ transport: 1 }));
  }
  {
    const f = fixture(script, "missing-cache-http-503", null, [response(() => new Response("", { status: 503 }))]);
    failed(await f.invoke(), /HTTP 503/);
    assert.equal(f.snapshot(), null);
    cases.push(f.verify({ transport: 1, read: 0 }));
  }
  {
    const broken = Buffer.from('{"malformed":', "utf8");
    const f = fixture(script, "bad-cache-invalid-response", broken,
      [response(() => jsonResponse({ pets: [NEW, NEW] }))]);
    failed(await f.invoke(), /\u76ee\u5f55\u683c\u5f0f\u4e0d\u517c\u5bb9/);
    assert(sameBytes(f.snapshot(), broken));
    cases.push(f.verify({ transport: 1 }));
  }
  {
    const legacy = bytesOf({ at: NOW - 1000, total: 0, pets: [] });
    const f = fixture(script, "legacy-empty-not-success", legacy, [response(disconnect)]);
    failed(await f.invoke(), /\u65e0\u6cd5\u8fde\u63a5\u516c\u5f00\u56fe\u5e93/);
    assert(sameBytes(f.snapshot(), legacy));
    cases.push(f.verify({ transport: 1 }));
  }
  {
    const f = fixture(script, "force-200-update-and-readback", freshBytes,
      [response(() => jsonResponse({ total: 7, pets: [NEW, OTHER] }))]);
    const r = await f.invoke({ force: true });
    outcome(r, false, false);
    assert.equal(r.error, null);
    assert.equal(r.total, 7);
    slugs(r, [NEW.slug, OTHER.slug]);
    assert.equal(r.pets.some(p => p.installed), false);
    const saved = seed(NOW, [NEW, OTHER], 7);
    assert(sameBytes(f.snapshot(), saved));
    const replay = await f.invoke();
    assert.deepEqual(replay, { ...r, fromCache: true });
    assert(sameBytes(f.snapshot(), saved));
    cases.push(f.verify({ transport: 1, write: 1, calls: 2 }));
  }
  {
    const f = fixture(script, "redirect-outside-denied", null, [response(() => new Response(null, {
      status: 302, headers: { location: "https://not-a-real-target.invalid/api/manifest" },
    }))]);
    failed(await f.invoke(), /\u91cd\u5b9a\u5411/);
    assert.equal(f.snapshot(), null);
    cases.push(f.verify({ transport: 1, read: 0 }));
  }
  {
    const f = fixture(script, "same-manifest-slash", null, [
      response(() => new Response(null, { status: 302, headers: { location: "/api/manifest/" } })),
      response(() => jsonResponse({ pets: [] }), MANIFEST + "/"),
    ]);
    const r = await f.invoke();
    outcome(r, false, false);
    slugs(r, []);
    assert.equal(r.total, 0);
    assert.equal(r.error, null);
    assert(sameBytes(f.snapshot(), seed(NOW, [])));
    assert.deepEqual(await f.invoke(), { ...r, fromCache: true });
    cases.push(f.verify({ transport: 2, partition: 1, write: 1, calls: 2, read: 1 }));
  }

  console.log(JSON.stringify({
    fixture: "native-pet-catalog", passed: true, sourceSha256: SOURCE_SHA,
    host: "real pet:listManifest from frozen source", electron: "mock",
    transport: "mock; zero requests sent", filesystem: "byte-backed synthetic memory; zero cache disk I/O",
    publicPetdexAvailabilityVerified: false, nativeWindowOrUiVerified: false, cases,
  }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
