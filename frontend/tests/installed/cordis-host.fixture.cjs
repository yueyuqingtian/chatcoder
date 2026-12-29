// 测试限定：新创建的临时目录、手写的纯计数样例。真实 Cordis / 主进程注册器 / 预载层，内存 IPC。
// 不连真实后端，不读取用户插件、不调用 npm、只安装本脚本生成的样例、不启动应用/连接器子进程。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createInterface } = require("node:readline");

const desktop = path.resolve(__dirname, "../../../electron");
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-local-reading-")));
const fixture = path.join(scratch, "isolated");
fs.mkdirSync(fixture);
process.env.CHATCODER_PLUGIN_ROOT = fixture;
const runtime = require(path.join(desktop, "cordis-host.cjs"));
assert.equal(runtime.defaultRoot(), fixture);
const sample = require("./reading-sample.cjs");
const {name,protocol,pkg,target}=sample(scratch,fixture,runtime);
if (process.versions.electron) sample.useLocalModule(pkg);
const main = new Map();
const signals = [];
const notices = [];
const ipcRenderer = new EventEmitter();
const ipcMain = new EventEmitter();
ipcMain.handle = (key,fn) => {
  assert.ok(!main.has(key));
  main.set(key,fn);
};
const win = {
  isDestroyed:()=>false,
  webContents:{send:(key,payload)=>ipcRenderer.emit(key,{},structuredClone(payload))},
};
ipcRenderer.invoke=async (key,...args) => {
  assert.ok(["cordis:status","cordis:reload","cordis:setEnabled","cordis:install","cordis:uninstall"].includes(key));
  return structuredClone(await main.get(key)({sender:win.webContents},...args));
};
let api;
const bindings={
  electron:{
    dialog:{showOpenDialog:async()=>({canceled:false,filePaths:[pkg]})},
    ipcMain, ipcRenderer, contextBridge:{exposeInMainWorld:(key,value)=>{
      assert.equal(key,"chatcoderAPI");
      api=value;
    }},
    BrowserWindow:{getAllWindows:()=>[win]},
  },
  path, fs,
  "./cordis-host.cjs":runtime,
  "./plugin-metadata.cjs":{listUserPluginMetadata:async()=>[]},
  "./external-microapps.cjs":{createExternalMicroapps:()=>({})},
  "./plugin-bridge.cjs":{startPluginBridge:async()=>({file:"synthetic-only"})},
};
function entry(filename) {
  const source=fs.readFileSync(path.join(desktop,filename),"utf8");
  const mod={exports:{}};
  vm.runInNewContext(source,{
    module:mod,__dirname:desktop,
    require:key=>{assert.ok(Object.hasOwn(bindings,key),key);return bindings[key];},
    process:{platform:process.platform,execPath:process.execPath},
  },{filename,timeout:4000});
  return mod.exports;
}
const {cordisHost:host}=entry("desktop-plugins.cjs")({
  backend:{ready:()=>false}, mainWindow:win, log:()=>{},logErr:()=>{},
});
entry("preload.cjs");
const stopStatus=api.onCordisChanged(rows=>signals.push(rows));
const stopNotes=api.onCordisNotify(note=>notices.push(note));

async function invoke(action) {
  signals.length=notices.length=0;
  let result;
  switch (action) {
    case "status": result=await api.cordisStatus(); break;
    case "reload": result=await api.cordisReload(); break;
    case "off":
    case "on":
      result=await api.cordisSetEnabled(name,action==="on");
      assert.equal(result.ok,true,result.error);
      break;
    default: throw new Error("仅接受计数夹具的固定动作");
  }
  const rows=await api.cordisStatus();
  assert.equal(rows.length,1);
  assert.equal(rows[0].name,name);
  assert.equal(rows[0].hasClient,true);
  assert.equal(rows[0].clientPlatform,"web");
  assert.ok(["loaded","disabled"].includes(rows[0].status),rows[0].error);
  if (action==="off"||action==="on") assert.equal(rows[0].status,action==="on"?"loaded":"disabled");
  assert.equal(signals.length,action==="status"?0:1);
  if(signals.length) assert.deepEqual(signals[0],rows);
  const tools = host.listTools();
  assert.equal(tools.length,rows[0].status==="loaded"?1:0);
  let value=null;
  if (tools.length) {
    assert.equal(tools[0].plugin,name);
    assert.equal(tools[0].risk,"low");
    value=(await host.callTool(name,"chapterCount",{headers:["山","海"]})).text;
    assert.equal(value,"2章");
  }
  return {action,result,value,signals:[...signals],notices:[...notices],status:rows[0].status};
}

async function run() {
  await host.load();
  assert.deepEqual(host.status(),[]);
  assert.equal(host.root(),fixture);
  const install=await api.cordisInstall();
  assert.equal(install.ok,true,install.error);
  assert.equal(install.plugin?.status,"loaded",install.plugin?.error);
  assert.equal(fs.realpathSync(target),target);
  if (process.argv.includes("--stdio-fixture")) {
    const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
    for await (const line of lines) {
      const outcome=await invoke(line.trim());
      process.stdout.write("fixture:"+JSON.stringify(outcome)+"\n");
    }
  } else {
    const outcomes=[];
    for(const op of ["status","off","reload","on","reload"]) {
      const {action,value,status}=await invoke(op);
      outcomes.push({action,value,status});
    }
    assert.deepEqual(outcomes.map(row=>row.value),["2章",null,null,"2章","2章"]);
    process.stdout.write(JSON.stringify({engine:runtime.HOST_DSH_VERSION,outcomes})+"\n");
  }
  assert.equal(host.root(),fixture);
  assert.equal(fs.realpathSync(target),target);
  assert.equal(path.dirname(target),fs.realpathSync(fixture));
  const removal=await api.cordisUninstall(name);
  assert.equal(removal.ok,true,removal.error);
  assert.equal(fs.existsSync(target),false);
  assert.deepEqual(host.status(),[]);
  assert.deepEqual(host.listTools(),[]);
}
module.exports = run().finally(()=>{
  stopStatus();stopNotes();
  assert.equal(ipcRenderer.listenerCount("cordis:changed"),0);
  assert.equal(ipcRenderer.listenerCount("cordis:notify"),0);
  host.unload();
  assert.equal(host.listTools().length,0);
}).catch(err=>{console.error(err);process.exitCode=1;});
