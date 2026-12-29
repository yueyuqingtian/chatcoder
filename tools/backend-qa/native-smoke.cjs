"use strict";
// 仅接受已锁的解包目录，验证程序和资源后使用隔离的 HOME/APPDATA/Chromium 启动两次；不安装不更新。
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {spawn}=require("node:child_process");
const {once}=require("node:events");
const assert=require("node:assert/strict");
const {verify}=require("../../frontend/scripts/link-native.cjs");
const temp=fs.realpathSync.native(os.tmpdir());
const args=process.argv.slice(2);
assert.equal(args.length,4);
assert(process.platform==="win32");
assert(!temp.toLowerCase().startsWith(path.resolve(__dirname,"../..").toLowerCase()+path.sep));
const record=verify(...args);
const home=fs.mkdtempSync(path.join(temp,"chatcoder-native-check-"));
const sub=name=>{const d=path.join(home,name);fs.mkdirSync(d);return d;};
const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
  PATH:path.join(process.env.SystemRoot,"System32"),TMP:home,TEMP:home,USERPROFILE:sub("user"),
  APPDATA:sub("roaming"),LOCALAPPDATA:sub("local")};
env.HOME=env.USERPROFILE;
const chrome=sub("bootstrap");
fs.writeFileSync(path.join(home,"check.json"),JSON.stringify({revision:record.revision,sourceSha256:record.sourceSha256}),{flag:"wx"});
console.log("evidence",home);
async function run(n){
  if(n===2)assert.deepEqual(verify(...args),record);
  const argv=["--chatcoder-native-check","--disable-background-networking","--disable-component-update",
    "--no-first-run","--disable-sync","--user-data-dir="+chrome];
  if(n===2)argv.push("--chatcoder-reopen");
  const child=spawn(record.exe,argv,{windowsHide:true,env,cwd:home,stdio:["ignore","ignore","pipe"]});
  let last="";
  child.stderr.on("data",chunk=>{last=(last+String(chunk).replaceAll(home,"<QA>")).slice(-520);});
  const timeout=setTimeout(()=>{if(child.exitCode===null&&!child.signalCode)child.kill();},75000);
  try{
    const [code]=await once(child,"exit");
    const f=path.join(home,n===1?"first.json":"second.json");
    if(!fs.existsSync(f))throw Error("没有启动回执："+code+" "+last);
    const data=JSON.parse(fs.readFileSync(f,"utf8"));
    console.log("run",n,JSON.stringify(data));
    assert.equal(code,0);assert.equal(data.pass,true);
    assert.equal(data.entry,"app.asar/native-main");
    assert.equal(data.engine,"rust");
    assert.equal(data.revision,record.revision);
    assert.equal(data.sourceSha256,record.sourceSha256);
    assert.equal(data.mode,n===1?"--init-empty":"--writable");
    assert.equal(data.blocked,0);assert.equal(data.consoleErrors,0);
    assert(data.checks.includes("settings")&&data.checks.includes("ws-101")&&data.checks.includes("ipc-port"));
    assert(data.checks.includes("profile-visible")&&data.checks.includes("profile-details"));
    assert(Number.isSafeInteger(data.pid)&&data.pid>0);
    assert.throws(()=>process.kill(data.pid,0),e=>e.code==="ESRCH","窗口退出后端进程仍在");
  }finally{clearTimeout(timeout);}
}
run(1).then(()=>run(2)).then(()=>{
  fs.writeFileSync(path.join(home,"summary.json"),JSON.stringify(record,null,2),{flag:"wx"});
  console.log("PASS",record.candidate);
}).catch(e=>{console.error(e.message.slice(0,580));process.exitCode=1;});
