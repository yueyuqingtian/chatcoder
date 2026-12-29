"use strict";
// 将实际 exe --routes 与旧矩阵相交。历史样本仅作差额定位，绝不冒作本次业务验活。
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {spawnSync} = require("node:child_process");
const assert = require("node:assert/strict");
const base = path.resolve(__dirname,"..");
const docs = path.join(base,"docs/refactor-handoffs/backend");
const sha = data=>createHash("sha256").update(data).digest("hex");
const rows = file=>fs.readFileSync(file,"utf8").replace(/^\uFEFF/,"").trimEnd().split(/\r?\n/);
const fileArg = process.argv[2];
assert(fileArg && process.argv[3] && process.argv.length<=5);
const exe = fs.realpathSync(fileArg);
assert.equal(path.basename(exe),"chatcoder-server-rs.exe");
const sha256=sha(fs.readFileSync(exe));
assert.equal(sha256,process.argv[3].toLowerCase());
const cmd = spawnSync(exe,["--routes"],{cwd:path.dirname(exe),windowsHide:true,encoding:"utf8",
  timeout:8000,env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,PATH:""}});
assert.equal(cmd.status,0);
const actual=JSON.parse(cmd.stdout);
assert.equal(actual.engine,"rust");
function unique(items) {
  const set=new Set(items);
  assert.equal(set.size,items.length);
  return set;
}
function key(row) {
  assert(row && typeof row==="object" && !Array.isArray(row),"无效路由条目");
  const {method,path:route}=row;
  assert(["GET","PUT","POST","PATCH","DELETE","WS"].includes(method),"无效路由方法");
  assert(typeof route==="string" && route.startsWith(method==="WS"?"/ws/":"/api/") &&
    !/\s/.test(route),"无效路由模板");
  return method+" "+route;
}
assert(Array.isArray(actual.routes) && Array.isArray(actual.extensions),"无效路由清单");
const reference=unique(rows(path.join(base,"server-rs/contracts.tsv")).slice(1).map(line=>{
  const [method,p]=line.split("\t");return method+" "+p;
}));
const core=unique(actual.routes.map(key));
const extras=unique(actual.extensions.map(key));
assert.equal(reference.size,406);
assert.equal(actual.reference,406);
assert.equal(actual.registered,core.size);
for(const k of core) assert(reference.has(k),k);
for(const k of extras) assert(!reference.has(k),k);
const legend = new Map();
const records=rows(path.join(docs,"138-supplement.csv"));
assert(records[0].startsWith("方法,模板,分组,服务形态,主差分样本,验收证据,权限或环境边界,"));
for(const line of records.slice(1)){
  // 历史前七个 UTF-8 列无引号和半角逗号。第 8 列起为聚合值与带引号 JSON，不解析。
  const cols=line.split(",",8);
  assert(cols.slice(0,7).every(x=>!x.includes('"')) && (/^\d+$/.test(cols[7]) || (cols[7]==="" && cols[3]==="扩展")));
  const [verb,p,group,kind,,evidence,limit]=cols;
  const k=verb+" "+p;
  assert(!legend.has(k));
  legend.set(k,{group,kind,evidence,limit});
}
assert.equal(legend.size,403);
// 当代 Rust 专有登记说明，不是历史矩阵的增补，也不提供行为或本件测试凭证。
const nativeExtensionNotes=Object.freeze({
  "POST /api/projects/worktrees/{worktree_project_id}/merge/file-readonly":Object.freeze({
    group:"projects",limit:"仅受管本机工作树的已提交 HEAD 和共同祖先只读对照；不读未提交文件，不执行合并",
  }),
  "GET /api/turns/{turn_id}/changes/saved-call":Object.freeze({
    group:"turns",limit:"仅活动项目主线终态工具调用的一项已保存文本差异；不读实时文件，不执行 Git 或恢复",
  }),
  "POST /api/batch":Object.freeze({
    group:"batch",limit:"仅放行显式白名单只读 GET/HEAD 子请求并按外层可信作用域逐项鉴权；禁递归、写操作与调试路由",
  }),
});
for(const k of Object.keys(nativeExtensionNotes)) assert(!reference.has(k)&&!legend.has(k),k);
for(const k of extras) assert(legend.get(k)?.kind==="扩展"||Object.hasOwn(nativeExtensionNotes,k),k);
const output=[["method","path","分组","本件注册状态","历史服务模式","历史证据_非本件复测","权限或环境边界","二进制SHA256"]];
const stats={};const absent={};
for(const k of [...reference,...extras].sort()){
  const [verb,route]=k.split(" ");
  const prev=legend.get(k);
  const note=extras.has(k)&&Object.hasOwn(nativeExtensionNotes,k)?nativeExtensionNotes[k]:undefined;
  if (verb!=="WS") assert(prev||note,k);
  const registered=core.has(k)||extras.has(k);
  let state,limit=note?.limit||prev?.limit||"";
  if(!registered) {
    state="未注册_无回退";
    const group=prev?.group||"ws";
    absent[group]=(absent[group]||0)+1;
    if(group==="debug") limit="需真实的宿主调试附加、断点和生命周期；空列表或未连接不计作实现";
    if(group==="sessions") limit="需本机任务生产者与会话级所有权；不得用全局进程列表代替";
    if(group==="db") limit="需受权 MySQL / PostgreSQL / SQL Server 测试库，非 SQLite";
    if(group==="collaboration") limit="需要账号登录或激活、协作状态续接，不向已有账号写入";
  } else if(verb==="WS") state="原生WS";
  else if(note) state="原生扩展_待同源验证";
  else if(extras.has(k)) state="原生扩展";
  else if(prev.kind==="原服务专属") state="新注册_待同源回放";
  else if(prev.kind==="原生候选") state="原生候选";
  else state=prev.evidence.startsWith("仅")?"仅拒绝或禁用":"受限原生";
  stats[state]=(stats[state]||0)+1;
  output.push([verb,route,note?.group||prev?.group||"ws",state,prev?.kind||"",prev?.evidence||"",limit,sha256]);
}
for(const k of legend.keys()) assert(reference.has(k)||extras.has(k));
const result=output.map(row=>row.map(value=>'"'+value.replaceAll('"','""')+'"').join(",")).join("\n")+"\n";
const summary={sha256,rows:output.length-1,sha256Csv:sha(result),stats,absent};
console.log(JSON.stringify(summary));
if(process.argv[4]) {
  assert(/^\d{3}-rust-matrix\.csv$/.test(process.argv[4]));
  fs.writeFileSync(path.join(docs,process.argv[4]),result,{flag:"wx",encoding:"utf8"});
}
