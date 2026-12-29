"use strict";
// Fixed, serial release QA. Plan mode only reads files; --run is for the agreed isolated test window.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");
const {spawnSync}=require("node:child_process");
const repo=path.resolve(__dirname,"../..");
function sha(file){return createHash("sha256").update(fs.readFileSync(file)).digest("hex");}
function read(file){return JSON.parse(fs.readFileSync(file,"utf8"));}
function actual(file,kind){
  assert(path.isAbsolute(file),kind+" must be absolute");
  const stat=fs.lstatSync(file), final=fs.realpathSync.native(file);
  assert(!stat.isSymbolicLink()&&final.toLowerCase()===path.resolve(file).toLowerCase(),kind+" cannot use a link");
  assert(kind==="file"?stat.isFile():stat.isDirectory(),kind+" is not readable");
  return final;
}
function inside(child,parent){
  const rel=path.relative(parent,child);
  return rel!==""&&!rel.startsWith(".."+path.sep)&&rel!==".."&&!path.isAbsolute(rel);
}
function argSig(value){assert(/^[a-f0-9]{64}$/.test(value??""),"invalid SHA-256");return value;}
function selection(batch){
  const decisions=[["replay",55,30],["queue",7,34],["ownership",2,27],["retry",2,11],["all",7,38]]
    .map(([test,calls,minimum])=>({test,driver:"native-decisions.cjs",case:test,calls,minimum}));
  const windows=[
    {test:"window",driver:"native-window.cjs",calls:1,minimum:14},
    {test:"closed",driver:"native-window.cjs",case:"--closed",calls:0,minimum:14},
  ];
  const managed=batch!=="baseline"?[
    {test:"managed",driver:"native-decisions.cjs",case:"managed",marker:"managed-owned-worker-stopped",calls:0,minimum:12},
  ]:[];
  return [...decisions,...windows,...managed];
}
function browsers(batch){
  const specs=[
    ["window-replay",15],["turn-context",13],["owner",1],["submit-order",7],
    ["retry",9,["--strict-source"]],["queue",10,["--switch","--reverse"]],
    ["regenerate",3,["--isolated"],"native-regenerate-isolated.json"],
    ["regenerate-controls",5,["--controls"],"native-regenerate-controls.json"],
  ];
  const native=specs.map(([name,rows,flags=[],result])=>({
    test:"browser-"+name,driver:"frontend/tests/native-"+name.replace(/-controls$/,"")+".browser.py",
    flags,rows,result:result??("native-"+name+".json"),mock:true,
  }));
  const managed={test:"browser-managed-negative",driver:"frontend/tests/native-managed-negative.browser.py",
    flags:[],rows:12,result:"result.json",mock:true,managed:true};
  const l1={test:"browser-l1-contract",driver:"frontend/tests/native-local-first.browser.py",flags:[],
    rows:9,result:"result.json",mock:true,managed:true};
  return [...native,...(batch!=="baseline"?[managed]:[]),...(batch==="l1"?[l1]:[])];
}
function verifyBrowser(job,dir){
  const file=actual(path.join(dir,"artifact",job.result),"file");
  const parsed=read(file);
  const rows=job.managed?parsed.fixtures:Array.isArray(parsed)?parsed:[parsed];
  assert.equal(rows.length,job.rows);
  if(job.managed)assert.equal(parsed.passed,true);
  for(const row of rows){
    assert(!(row.errors??[]).length&&!(row.blocked??[]).length);
    if(job.managed)assert.equal(row.pass,true);
    if(row.checks)assert(Object.values(row.checks).every(v=>v===true));
  }
  return {receipt:path.relative(dir,file),sha256:sha(file),rows:rows.length};
}
function verifyFrontend(stage,source,auditSHA){
  const graphFile=actual(path.join(stage,"native-graph.json"),"file");
  const auditFile=actual(path.join(stage,"graph-audit.json"),"file");
  assert.equal(sha(auditFile),auditSHA,"frontend audit SHA");
  const graph=read(graphFile), audit=read(auditFile).release;
  assert.equal(graph.kind,"desktop-vue");
  assert.equal(graph.sourceSha256,source);
  assert.deepEqual(graph.react,[]);
  assert.equal(audit?.type,"desktop-vue");
  assert.equal(audit.input,source);
  assert.equal(sha(graphFile),audit.manifest);
  assert.deepEqual(audit.mainEntries,["index.html","microapp.html","pet.html"]);
  const assets=Object.entries(audit.assets);
  assert(assets.length>=3&&assets.length<=5000,"invalid audit list");
  const dist=actual(path.join(stage,"dist"),"directory");
  const names=new Set();
  for(const [name,digest] of assets){
    assert(/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+$/.test(name)&&
      !name.split("/").some(p=>p.startsWith(".")),"invalid asset path");
    assert.equal(sha(actual(path.join(dist,name),"file")),argSig(digest),name);
    names.add(name);
  }
  for(const key of audit.mainEntries)assert(names.has(key),"missing "+key);
  for(const chunk of graph.chunks)assert.equal(audit.assets[chunk.file],chunk.sha,"graph chunk mismatch");
  let observed=0;
  for(const f of fs.readdirSync(dist,{recursive:true,withFileTypes:true})){
    if(f.isDirectory())continue;
    assert(f.isFile()&&names.has(path.relative(dist,path.join(f.parentPath,f.name)).split(path.sep).join("/")),"unexpected resource");
    observed++;
  }
  assert.equal(observed,assets.length);
  return assets.length;
}
function verifyReceipt(job,dir,source,revision){
  const names=fs.readdirSync(dir).filter(x=>/^native-(?:window|decisions)-[A-Za-z0-9]+$/.test(x));
  assert.equal(names.length,1,"suite did not create one isolated profile");
  const folder=actual(path.join(dir,names[0]),"directory");
  const f=actual(path.join(folder,"receipt.json"),"file");
  const r=read(f);
  for(const [k,v] of Object.entries({source,revision,pass:true,calls:job.calls}))assert.equal(r[k],v,k);
  if(job.driver==="native-decisions.cjs")assert.equal(r.selected,job.case);
  assert(Array.isArray(r.checks)&&r.checks.length>=job.minimum&&r.checks.every(x=>typeof x==="string"));
  if(job.marker)assert(r.checks.includes(job.marker),job.marker);
  assert.deepEqual(r.errors,[]);
  assert.deepEqual(r.blocked,[]);
  assert(r.allowed.some(row=>row[1]==="/api/settings/global"),"no real HTTP marker");
  if(job.test!=="closed")assert(r.allowed.some(row=>row[1].startsWith("/ws/sessions/")),"no real WS marker");
  if(job.test==="managed"||job.test==="closed"){
    assert(!r.responses.some(row=>row[0]==="POST"&&row[1]==="/api/turns"),"unexpected generation");
  }
  const file=path.join(dir,"session.log");
  const warnings=[...fs.readFileSync(file,"utf8").matchAll(/No handler registered for 'browserAgent:exec'/g)].length;
  return {receipt:path.relative(dir,f),sha256:sha(f),checks:r.checks.length,modelCalls:r.calls,knownDevIpcWarnings:warnings};
}
function main(){
  const [action,batch,qaArg,stageArg,source,auditSHA,exeArg,revision]=process.argv.slice(2);
  if(process.argv.length!==10||!["--plan","--run"].includes(action)||!["baseline","managed","l1"].includes(batch))
    throw Error("usage: node native-unified.cjs <--plan|--run> <baseline|managed|l1> QA_ROOT STAGE SOURCE_SHA AUDIT_SHA RUST_EXE RUST_SHA");
  assert(process.platform==="win32"&&process.versions.node.split(".")[0]>=22,"expected Windows Node >=22");
  const qa=actual(qaArg,"directory"), stage=actual(stageArg,"directory"), exe=actual(exeArg,"file");
  assert(qa.split(path.sep).some(d=>/^chatcoder-qa-[a-z0-9-]+$/i.test(d))&&!inside(qa,repo)&&qa!==repo,"choose reserved QA tree");
  assert(inside(stage,qa)&&inside(exe,qa),"stage and executable need to be in the reserved QA tree");
  assert.equal(path.basename(exe),"chatcoder-server-rs.exe");
  assert.equal(sha(exe),argSig(revision),"Rust executable SHA");
  const assets=verifyFrontend(stage,argSig(source),argSig(auditSHA));
  const jobs=[...selection(batch),...browsers(batch)];
  const evidence={mode:batch,source,auditSHA,revision,assets,runner:sha(__filename),
    scope:"development Electron with genuine Rust HTTP/WS in fresh isolated profiles; no installed app or real model",jobs:[]};
  const execPath=f=>f.includes("/")?path.join(repo,f):path.join(__dirname,f);
  const adapterInputs=["frontend/tests/sessions.browser.py","frontend/tests/design/native-tools.browser.py","frontend/tests/design/native-pages.browser.py"];
  const driverIds=Object.fromEntries([...new Set([...jobs.map(j=>j.driver),...adapterInputs])].map(f=>[f,sha(execPath(f))]));
  evidence.drivers=driverIds;
  if(batch!=="baseline"){
    const f=path.join(__dirname,"native-managed.cjs");
    assert(fs.existsSync(f),"managed fixture driver missing; not counted");
    evidence.drivers[path.basename(f)]=sha(f);
  }
  if(action==="--plan"){console.log(JSON.stringify({...evidence,jobs},null,2));return;}
  const python=actual(process.env.CHATCODER_QA_PYTHON??"","file");
  assert(/^python(?:3(?:\.[0-9]+)?)?\.exe$/i.test(path.basename(python)),"unsupported Python test executable");
  const out=fs.mkdtempSync(path.join(qa,"native-unified-"));
  try{
    for(const job of jobs){
      assert.equal(sha(exe),revision);
      assert.equal(sha(path.join(stage,"graph-audit.json")),auditSHA);
      for(const [file,expected] of Object.entries(evidence.drivers))
        assert.equal(sha(execPath(file)),expected,"test driver changed");
      const dir=path.join(out,job.test);fs.mkdirSync(dir);
      const log=fs.openSync(path.join(dir,"session.log"),"wx");
      let child;
      try{
        // The existing drivers generate their own explicit HOME/APPDATA, loopback allowlists and desktop tokens.
        const args=job.mock?["-B","-X","utf8",execPath(job.driver),path.join(stage,"dist"),path.join(dir,"artifact"),...job.flags]:
          [execPath(job.driver),stage,source,exe,revision,...(job.case?[job.case]:[])];
        child=spawnSync(job.mock?python:process.execPath,args,{cwd:repo,env:{...process.env,TEMP:dir,TMP:dir,TMPDIR:dir},
          windowsHide:true,stdio:["ignore",log,log]});
      }finally{fs.closeSync(log);}
      const item={test:job.test,exit:child.status,pass:false};
      try{
        assert.ifError(child.error);
        assert.equal(child.status,0,"test driver exit not zero");
        Object.assign(item,job.mock?verifyBrowser(job,dir):verifyReceipt(job,dir,source,revision),{pass:true});
      }catch(error){item.failure=String(error.message).slice(0,180);}
      evidence.jobs.push(item);
      console.log(job.test,item.pass?"PASS":"FAIL");
    }
    evidence.pass=evidence.jobs.length===jobs.length&&evidence.jobs.every(j=>j.pass);
  }finally{
    fs.writeFileSync(path.join(out,"unified.json"),JSON.stringify(evidence,null,2)+"\n",{flag:"wx"});
    console.log("evidence",out);
  }
  if(!evidence.pass)process.exitCode=1;
}
try{main();}catch(error){console.error(error.message);process.exitCode=1;}

