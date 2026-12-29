import {test} from "node:test";
import {strict as assert} from "node:assert";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
function local(path,deps={},window={}){
  const source=readFileSync(new URL(path,import.meta.url),"utf8");
  const {code}=require("esbuild").transformSync(source,{loader:"ts",format:"cjs",target:"es2022"});
  const module={exports:{}};
  new Function("module","exports","require","window",code)(module,module.exports,name=>{
    assert.ok(Object.hasOwn(deps,name),"意外依赖："+name);
    return deps[name];
  },window);
  return module.exports;
}

const deferred = () => Promise.withResolvers();
function instance(overrides) {
  const ev = {};
  const api = {
    onUpdateStatus: fn => ev.status = fn,
    onUpdateChannels: fn => ev.channels = fn,
    ...overrides,
  };
  const lib = local("../../client/src/store/updater.vanilla.ts", {
    "zustand/vanilla": require("zustand/vanilla"),
    "../utils/releaseNotes": { htmlReleaseNotesToMarkdown: s => s },
  }, { chatcoderAPI: api });
  const read = lib.updaterState.getState;
  read().init();
  return { read, ev };
}
const available = { state: "available", version: "1.2.0", notes: "示例" };
const partial = { state: "downloading", percent: 42, version: "1.2.0" };
const ready = { state: "downloaded", version: "1.2.0" };
const mirror = { mode: "mirror1", effective: "mirror1" };
const chosen = { mode: "github", effective: "github" };

test("启动读取均可迟到，推送和用户已确认的选择不被覆盖", async () => {
  const boot = deferred(), channel = deferred(), auto = deferred();
  const { read, ev } = instance({
    getUpdateState: () => boot.promise, getUpdateChannels: () => channel.promise,
    getUpdateSettings: () => auto.promise, setUpdateSettings: async value => value,
  });
  ev.status(available);
  ev.channels(chosen);
  await read().setAutoDownload(false);
  boot.resolve({ state: "idle" });
  channel.resolve(mirror);
  auto.resolve({ autoDownload: true });
  await Promise.all([boot.promise, channel.promise, auto.promise]);
  assert.deepEqual(read().status, available);
  assert.equal(read().channels.effective, "github");
  assert.equal(read().autoDownload, false);
});

test("检查更新不重复、迟到的完成不能覆盖新的实时推送", async () => {
  const check = deferred();
  let calls = 0;
  const { read, ev } = instance({ checkForUpdates: () => { calls++; return check.promise; } });
  const op = read().checkForUpdates();
  await read().checkForUpdates();
  ev.status(available);
  check.resolve({ state: "none" });
  await op;
  assert.equal(calls, 1);
  assert.deepEqual(read().status, available);
});

test("主进程无有效结果时恢复手动重试，不假装下载成功或永久转圈", async () => {
  const { read, ev } = instance({ checkForUpdates: async () => { throw Error("offline"); } });
  await read().checkForUpdates();
  assert.equal(read().status.state, "error");
  for (const invalid of [{ state: "downloaded" }, { state: "other" }, { state: "downloading", percent: NaN }]) {
    ev.status(invalid);
    assert.equal(read().status.state, "error");
  }
});

test("检查返回原始 Electron 结果时已推送的有效 available 不被误判", async () => {
  const { read, ev } = instance({ checkForUpdates: async () => {
    ev.status({ state: "checking" });
    ev.status(available);
    return { updateInfo: { version: "1.2.0" } };
  } });
  await read().checkForUpdates();
  assert.deepEqual(read().status, available);
});

test("下载、换源、取消的旧回执迟到或失败不能覆盖新的完成状态", async () => {
  for (const [action, method] of [["downloadUpdate","downloadUpdate"], ["switchToPrimary","switchUpdateSourceToPrimary"],
                                  ["cancelDownload","cancelUpdateDownload"]]) {
    for (const failed of [true, false]) {
      const reply = deferred();
      let writes = 0;
      const { read, ev } = instance({ [method]: () => { writes++; return reply.promise; } });
      ev.status(action === "downloadUpdate" ? available : partial);
      const op = read()[action]();
      ev.status(ready);
      if (failed) reply.reject(new Error("合成错误"));
      else reply.resolve(partial);
      await op;
      assert.equal(writes, 1);
      assert.deepEqual(read().status, ready);
    }
  }
});

test("不触发真实安装：无下载结果与校验阶段拒绝越序操作", async () => {
  const calls = [];
  const tap = name => async () => { calls.push(name); };
  const { read, ev } = instance({ installUpdate: tap("install"), downloadUpdate: tap("download"),
    cancelUpdateDownload: tap("cancel"), switchUpdateSourceToPrimary: tap("primary") });
  for (const status of [null, { ...partial, phase: "verifying", percent: 100 }]) {
    if (status) ev.status(status);
    for (const action of ["installUpdate", "downloadUpdate", "cancelDownload", "switchToPrimary"]) await read()[action]();
  }
  assert.deepEqual(calls, []);
});

test("线路同步后旧测速和渠道回执不能重置选择，错误回执不保留乐观值", async () => {
  const m = deferred(), c = deferred();
  const { read, ev } = instance({ measureUpdateChannels: () => m.promise, setUpdateChannel: () => c.promise,
    setUpdateSettings: async () => ({}) });
  ev.channels(mirror);
  const tasks = [read().measureChannels(), read().setChannel("mirror2"), read().setAutoDownload(false)];
  ev.channels(chosen);
  m.resolve(mirror);
  c.resolve({ mode: "mirror2", effective: "mirror2" });
  await Promise.all(tasks);
  assert.equal(read().channels.effective, "github");
  assert.equal(read().autoDownload, true);
});

test("历史首读合并，主动刷新优先，旧回执和失败不抹去已读记录", async () => {
  const old = deferred(), refresh = deferred();
  let count = 0;
  const { read } = instance({ getReleaseNotes: async () => [old.promise,refresh.promise][count++] });
  const a = read().loadReleaseHistory(), b = read().loadReleaseHistory();
  const c = read().loadReleaseHistory(true), d = read().loadReleaseHistory(true);
  assert.equal(count, 2);
  refresh.resolve({ ok: true, source: "local", releases: [{ version: "1.2.3", notes: "新记录" }] });
  await Promise.all([c,d]);
  old.resolve({ ok: true, source: "local", releases: [{ version: "1.2.2", notes: "旧记录" }] });
  await Promise.all([a,b]);
  await read().loadReleaseHistory(true);
  assert.equal(read().releaseHistory[0].version, "1.2.3");
  assert.equal(read().releaseSource, "none");
});
