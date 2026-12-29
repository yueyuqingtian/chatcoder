// 离线复用主进程的插件登记逻辑。内存连接器只登记，不启动任何 MCP、桥、本机服务或进程。
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");

const source = fs.readFileSync(path.join(__dirname, "../../../electron/desktop-plugins.cjs"), "utf8");
const description = "在应用内安装的 dsh 第三方插件提供的工具。插件安装后，在此启用连接器即可让 AI 调用。";
const desktop = "X:/offline-counting/electron";
const file = path.join("X:/ephemeral", "count.fixture");
const command = "disabled-count-only.invalid";
const name = "dsh-plugins";
const url = "http://127.0.0.1:19864/api";
const want = {command,args:[path.join(desktop,"plugin-mcp.cjs"),file],env:{ELECTRON_RUN_AS_NODE:"1"}};
const seed = {
  name,display_name:"第三方插件",description,source:"plugin",transport:"stdio",...want,is_active:false,
};
function instance(serve) {
  const trace={bridges:0,errors:[],requests:[],unexpected:[],online:true};
  const desktopHost={root:()=>"/synthetic"};
  const bindings={
    path, fs:{},
    electron:{ipcMain:{handle(){}},BrowserWindow:{}},
    "./plugin-metadata.cjs":{listUserPluginMetadata:async()=>[]},
    "./external-microapps.cjs":{createExternalMicroapps:()=>({})},
    "./cordis-host.cjs":{createHost:()=>desktopHost},
    "./plugin-bridge.cjs":{startPluginBridge:async()=>{trace.bridges++;return {file};}},
  };
  const mod={exports:{}};
  async function fetch(local, options={}){
    try{
      assert.equal(local.startsWith(url+"/mcp-servers"),true);
      const method=options.method||"GET";
      const endpoint=local.slice(url.length);
      const body=options.body&&JSON.parse(options.body);
      trace.requests.push(method+" "+endpoint);
      const payload=await serve(method,endpoint,body);
      return {ok:true,status:200,json:async()=>structuredClone(payload)};
    }catch(e){
      trace.unexpected.push(String(e.message));
      throw e;
    }
  }
  vm.runInNewContext(source,{module:mod,__dirname:desktop,process:{execPath:command},
    require:key=>{assert.ok(Object.hasOwn(bindings,key),key);return bindings[key];},fetch,
  },{timeout:3000,filename:"desktop-plugins.cjs"});
  const {syncPluginConnector:sync}=mod.exports({
    port:19864,backend:{ready:()=>trace.online},log(){},logErr:(label,msg)=>trace.errors.push(String(msg)),
  });
  return {trace,sync};
}
function backend(initial=[], fault=""){
  const db=structuredClone(initial);
  const counts={create:0,patch:0,refresh:0,summary:0,detail:0,full:0};
  const hold=Promise.withResolvers();
  const started=Promise.withResolvers();
  const ctx=instance(async(method, route, data)=>{
    const id=db[0]?.id;
    if(method==="GET" && route==="/mcp-servers?source=plugin"){
      counts.full++;
      return structuredClone(db);
    }
    if(method==="GET" && route==="/mcp-servers?source=plugin&summary=true"){
      counts.summary++;
      if(fault==="missing-list")return null;
      if(fault==="hold" && counts.summary===1){started.resolve();await hold.promise;}
      return db.map(({id,name,source,transport,is_active})=>({id,name,source,transport,is_active}));
    }
    if(method==="GET" && route==="/mcp-servers?source=plugin&id="+id){
      counts.detail++;
      if(fault==="missing-detail")return [];
      if(fault==="wrong-detail")return [{...db[0],id:id+5}];
      if(fault==="changed-status")return [{...db[0],is_active:!db[0].is_active}];
      return [db[0]];
    }
    if(method==="POST"&&route==="/mcp-servers"){
      assert.deepEqual(data,seed);
      counts.create++;
      const saved={...data,id:71};
      if(fault!=="not-saved" && !db.length)db.push(saved);
      return fault==="active-create"?{...saved,is_active:true}:saved;
    }
    if(method==="PATCH"&&route==="/mcp-servers/"+id){
      counts.patch++;
      assert.ok(["args","command","env"].every(key=>!Object.hasOwn(data,key)||JSON.stringify(data[key])===JSON.stringify(want[key])));
      assert.equal(Object.hasOwn(data,"is_active"),false);
      Object.assign(db[0],data);
      return fault==="bad-update"?{...db[0],id:999}:db[0];
    }
    if(method==="POST"&&route==="/mcp-servers/"+id+"/refresh-tools"){
      counts.refresh++;
      return {ok:true, tools:[]};
    }
    throw new Error("未知测试路线 "+method+" "+route);
  });
  return {...ctx,counts,db,hold,started};
}

async function run(before){
  const item={id:71,...seed};
  const race=backend();
  await Promise.all(Array.from({length:18},()=>race.sync()));
  const bad=backend([item,{...item,id:72}].map(r=>({...r,command:"previous.invalid"})));
  await bad.sync();
  const absent=backend([],"active-create");
  await absent.sync();
  const report={before,code:createHash("sha256").update(source).digest("hex"),
    burst:race.counts,bridges:race.trace.bridges,duplicateEdits:bad.counts.patch,
    refreshedUnexpectedActive:absent.counts.refresh};
  for (const x of [race,bad,absent]) assert.deepEqual(x.trace.unexpected,[]);
  if(before){
    assert.ok(report.bridges>1 && race.counts.create>1 && bad.counts.patch===1 && absent.counts.refresh===1);
    return report;
  }
  assert.equal(report.bridges,1);
  assert.equal(race.counts.create,1);
  assert.equal(race.counts.full,0);
  assert.equal(bad.counts.patch,0);
  assert.equal(absent.counts.refresh,0);
  const active=backend([{...item,is_active:true}],"hold");
  const pending=active.sync();
  await active.started.promise;
  const queued=Array.from({length:22},()=>active.sync());
  active.hold.resolve();
  await Promise.all([pending,...queued]);
  assert.equal(active.trace.bridges,1);
  assert.equal(active.counts.summary,2);
  assert.ok(active.counts.refresh>=1&&active.counts.refresh<=2);
  assert.equal(active.counts.patch,0);
  assert.deepEqual(active.trace.unexpected,[]);
  const prior=backend([{...item,command:"previous.invalid"}]);
  await prior.sync();
  assert.equal(prior.counts.patch,1);
  assert.equal(prior.counts.refresh,0);
  assert.equal(prior.db[0].command,command);
  assert.deepEqual(prior.trace.unexpected,[]);
  const offline=backend();
  offline.trace.online=false;
  await offline.sync();
  assert.equal(offline.trace.bridges,0);
  assert.deepEqual(offline.trace.requests,[]);
  const cases=[
    ["missing-list",[]],["not-saved",[]],
    ["missing-detail",[item]],["wrong-detail",[item]],["changed-status",[item]],
    ["bad-update",[{...item,command:"previous.invalid",is_active:true}]],
    ["not-plugin",[{...item,source:"custom"}]],["not-stdio",[{...item,transport:"http"}]],
    ["bad-row",[{...item,id:"71"}]],["other-file",[{...item,args:["unrelated","example"]}]],
    ["missing-entry",[{...item,command:null,args:null}]],
  ];
  for(const [label,rows] of cases){
    const test=backend(rows,label);
    await test.sync();
    assert.deepEqual(test.trace.unexpected,[],label);
    assert.equal(test.counts.refresh,0,label);
    assert.equal(test.counts.patch,Number(label==="bad-update"),label);
    assert.equal(test.counts.create,Number(label==="not-saved"),label);
    assert.ok(test.trace.errors.length,label);
  }
  return {...report,active:active.counts,guarded:cases.length,repair:prior.counts};
}

module.exports={ instance, seed, want };
if(require.main===module)run(process.argv.includes("--before")).then(out=>console.log(JSON.stringify(out)),e=>{
  console.error(e);
  process.exitCode=1;
});
