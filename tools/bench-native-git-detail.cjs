"use strict";
// 只读 HTTP 对照测试。新建临时 Git 仓库、隔离环境，服务无 Python / 账号 / 网络依赖。
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const http=require("node:http");
const {spawn,spawnSync}=require("node:child_process");
const {once}=require("node:events");
const {createHash,randomBytes}=require("node:crypto");
const {performance}=require("node:perf_hooks");
const assert=require("node:assert/strict");
const sha=data=>createHash("sha256").update(data).digest("hex");
const [,,exeA,hashA,exeB,hashB,gitArg,rounds="20",mode="details"]=process.argv;
const count=Number(rounds);
assert(["details","cards","worktrees","single","several","pin"].includes(mode));
const worktrees=["worktrees","single","several"].includes(mode)?require("./backend-qa/native-worktree-cards.cjs"):null;
const cards=mode==="cards"?require("./backend-qa/native-git-cards.cjs"):null;
assert.equal(process.platform,"win32");
assert([4,20,40].includes(count));
const binaries=[[exeA,hashA],[exeB,hashB]].map(([file,id])=>{
  const exe=fs.realpathSync(file);
  assert.equal(path.basename(exe),"chatcoder-server-rs.exe");
  assert.equal(sha(fs.readFileSync(exe)),id.toLowerCase());
  return {exe,id:id.toLowerCase()};
});
const git=fs.realpathSync(gitArg);
assert.equal(path.basename(git).toLowerCase(),"git.exe");
const gitHash=sha(fs.readFileSync(git));
const parent=fs.realpathSync(os.tmpdir());
const tmp=fs.mkdtempSync(path.join(parent,"chatcoder-detail-"));
assert.equal(path.dirname(fs.realpathSync(tmp)),parent);
function dir(name) {
  const folder=path.join(tmp,name);
  assert.equal(path.dirname(folder),tmp);
  fs.mkdirSync(folder);
  return folder;
}
const repo=dir("sample");
const home=dir("home");
const hooks=dir("hooks");
const origin="chatcoder-ui://workspace";
const env={
  PATH:path.dirname(git),SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
  TMP:tmp,TEMP:tmp,HOME:home,USERPROFILE:home,APPDATA:dir("appdata"),LOCALAPPDATA:dir("localapp"),
  GIT_AUTHOR_NAME:"Sample",GIT_COMMITTER_NAME:"Sample",GIT_AUTHOR_EMAIL:"sample@example.invalid",
  GIT_COMMITTER_EMAIL:"sample@example.invalid",GIT_AUTHOR_DATE:"2020-01-01T01:00:00Z",
  GIT_COMMITTER_DATE:"2020-01-01T01:00:00Z",GIT_ALLOW_PROTOCOL:"",GIT_CONFIG_NOSYSTEM:"1",
  GIT_CONFIG_GLOBAL:"NUL",GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1",
  GIT_CONFIG_COUNT:"4",GIT_CONFIG_KEY_0:"core.hooksPath",GIT_CONFIG_VALUE_0:hooks,
  GIT_CONFIG_KEY_1:"core.autocrlf",GIT_CONFIG_VALUE_1:"false",GIT_CONFIG_KEY_2:"core.fsmonitor",
  GIT_CONFIG_VALUE_2:"false",GIT_CONFIG_KEY_3:"maintenance.auto",GIT_CONFIG_VALUE_3:"false",
};
function run(...args){
  const p=spawnSync(git,["--no-optional-locks",...args],{env,cwd:repo,windowsHide:true,timeout:20000,input:""});
  assert(!p.error && p.status===0,"fixture git "+args[0]);
  return p.stdout.toString().trim();
}
function create(){
  const put=(n,t)=>{
    assert.equal(path.dirname(path.join(repo,n)),repo);
    fs.writeFileSync(path.join(repo,n),t);
  };
  const commit=msg=>{
    run("add","--all");
    run("commit","--quiet","--allow-empty","-m",msg);
    return run("rev-parse","HEAD");
  };
  run("init","--initial-branch=main","--quiet");
  put("中文 1.txt","test\n");put("blank.txt","");put("binary.dat",Buffer.from([0,1,2,3]));
  put("removed.txt","old-a\nold-b\n");
  const first=commit("root");
  put("中文 1.txt","changed\nmore\n");put("binary.dat",Buffer.from([0,1,2,4]));
  put("new.txt","新\n");fs.renameSync(path.join(repo,"removed.txt"),path.join(repo,"renamed.txt"));
  const changed=commit("修改\n\n第二行\u001f 不截断\n尾部");
  const empty=commit("empty");
  run("switch","--quiet","-c","side");
  put("side.txt","ok\n");
  commit("side");
  run("switch","--quiet","main");
  run("merge","--quiet","--no-ff","side","-m","merge");
  const merge=run("rev-parse","HEAD");
  run("update-index","--chmod=+x","--","new.txt");
  run("commit","--quiet","-m","mode-only");
  const modeOnly=run("rev-parse","HEAD");
  put("中文 1.txt","长行🙂".repeat(90000));
  run("stash","push","--quiet","-m","large");
  put("中文 1.txt","modified\n");put("binary.dat",Buffer.from([0,17,1]));
  put("untracked.txt","untracked\n");
  run("stash","push","--quiet","--include-untracked","-m","mixed");
  return {first,changed,empty,merge,modeOnly};
}
const meta=()=>[run("show-ref"),run("status","--porcelain"),sha(fs.readFileSync(path.join(repo,".git","index")))];
function stats(values){
  const ordered=values.toSorted((a,b)=>a-b);
  const at=q=>Math.round(ordered[Math.ceil(q*ordered.length)-1]*1000)/1000;
  return {n:values.length,p50:at(.5),p95:at(.95)};
}
async function measure(index,slot,refs) {
  const {exe,id}=binaries[index];
  const root=refs.fixture?.root??dir("profile"+slot);
  const init=worktrees?(slot===-1&&refs.phase===1):true;
  const token=randomBytes(32).toString("hex");
  const pin = refs.pin??{CHATCODER_DESKTOP_GIT:git,CHATCODER_DESKTOP_GIT_SHA256:gitHash};
  const child=spawn(exe,[init?"--init-empty":"--writable"],{cwd:tmp,windowsHide:true,stdio:["ignore","pipe","pipe"],env:{
    ...env,...pin,...(slot===-1?refs.fixture.env:{}),SERVER_PORT:"0",CHATCODER_DESKTOP_PROFILE:root,CHATCODER_DESKTOP_ORIGIN:origin,
    CHATCODER_DESKTOP_TOKEN:token,CHATCODER_USER_CONFIG:path.join(root,"settings.json"),
    CHATCODER_SQLITE:path.join(root,"chatcoder.sqlite3")}});
  const exited=once(child,"exit");
  try{
    child.stderr.resume();
    const ready=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("timeout")),16000);
      let buf="";
      child.stdout.on("data",b=>{
        buf+=b.toString();
        if(buf.includes("\n")){clearTimeout(timer);resolve(JSON.parse(buf.split("\n")[0]));}
      });
      child.once("exit",()=>{clearTimeout(timer);reject(Error("backend startup"))});
    });
    assert.equal(ready.pid,child.pid);
    assert.equal(ready.engine,"rust");
    function api(route,body=null){
      const t=performance.now();
      return new Promise((resolve,reject)=>{
        const data=body?Buffer.from(JSON.stringify(body)):null;
        const req=http.request({host:"127.0.0.1",port:ready.port,path:"/api/"+route,method:data?"POST":"GET",
          headers:{Origin:origin,"x-chatcoder-desktop":token,...(data?{"content-type":"application/json","content-length":data.length}:{})}},res=>{
          const chunks=[];
          res.on("error",reject).on("data",p=>chunks.push(p)).on("end",()=>{
            try{
              const ms=performance.now()-t;
              const raw=Buffer.concat(chunks);
              assert(!raw.includes(token));
              resolve({ms,status:res.statusCode,hash:sha(raw),size:raw.length,body:JSON.parse(raw)});
            }catch(e){reject(e)}
          });
        });
        req.setTimeout(20000,()=>req.destroy(Error("read timeout"))).on("error",reject).end(data);
      });
    }
    if(slot===-1)return await refs.fixture.setup(api,refs.phase);
    const pid=worktrees?0:(await api("projects",{name:"Fixture",path:repo})).body.id;
    assert(Number.isInteger(pid));
    const report={side:index?"B":"A",sha256:id,receipt:{},samples:0};
    const check=async(label,url,expected=200,project=pid)=>{
      const r=await api("git/"+url+"&project_id="+project);
      assert.equal(r.status,expected,label);
      const item={status:r.status,sha:r.hash,n:r.size};
      if(report.receipt[label])assert.deepEqual(item,report.receipt[label]);
      else report.receipt[label]=item;
      report.samples++;
      return r;
    };
    const commands=async()=>(await api("diagnostics/performance")).body.git.process_starts;
    if(mode==="pin"){
      const before=await commands();
      const results=[];
      for(const url of ["git/status?project_id="+pid,"git/diff-stat?project_id="+pid,"projects/"+pid+"/worktrees"]){
        const r=await api(url);
        results.push(r.status);
        if(refs.valid)assert.equal(r.status,200,url);
        else {
          assert.equal(r.status,503,url);
          assert.equal(r.body.error.code,"http_503");
          assert(r.body.error.message.includes("Git"));
        }
      }
      const starts=(await commands())-before;
      if(!refs.valid)assert.equal(starts,0);
      else assert(starts>0);
      assert.equal((await api("health")).status,200);
      return {results,starts};
    }
    if(worktrees)return await refs.fixture.probe({api,commands,report,stats});
    if(cards)return await cards.measure({check,commands,api,report,count,stats,refs});
    for(const [label,url] of [["change","commit?sha="+refs.changed],["stash","stash/show?index=0"]]){
      const init=await commands();
      const first=await check(label,url);
      if(label==="change"){
        assert(first.body.message.includes("\u001f 不截断"));
        assert(first.body.files.some(x=>x.path==="binary.dat"&&x.additions===null));
        assert(first.body.files.some(x=>x.path==="removed.txt"&&x.code==="D"));
      }else assert(first.body.patch.includes("untracked.txt"));
      const after=await commands();
      const serial=[],parallel=[];
      for(let i=0;i<count;i++)serial.push((await check(label,url)).ms);
      for(let i=0;i<count/4;i++){
        const responses=await Promise.all(Array.from({length:4},()=>check(label,url)));
        parallel.push(...responses.map(r=>r.ms));
      }
      const total=await commands();
      assert.equal(total-after,2*count*(after-init),"process accounting drift");
      report[label]={firstMs:Math.round(first.ms),processes:after-init,hot:stats(serial),four:stats(parallel)};
    }
    for(const k of ["first","empty","merge","modeOnly"]) {
      const r=await check(k,"commit?sha="+refs[k]);
      if(k==="merge")assert.equal(r.body.merge,true);
      if(k==="modeOnly")assert.deepEqual(r.body.files,[{path:"new.txt",code:"M",additions:0,deletions:0}]);
      if(k==="empty")assert.equal(r.body.files.length,0);
    }
    const short=await check("short","commit?sha="+refs.changed.slice(0,10).toUpperCase());
    assert.equal(short.hash,report.receipt.change.sha);
    const long=await check("long","stash/show?index=1");
    assert.equal(long.body.truncated,true);
    await check("absent","stash/show?index=9",400);
    await check("unknown","commit?sha="+"e".repeat(40),400);
    await check("invalid","commit?sha=bad-sha",400);
    await check("project","stash/show?index=0",404,214748364);
    return report;
  }finally{child.kill();await exited;}
}
async function main(){
  if(mode==="pin"){
    assert.equal(hashA,hashB);
    create();
    const before=meta(),trials=[];
    // Even though PATH contains the fixture Git, explicit desktop authorization is mandatory.
    for(const [label,exePath,hash] of [
      ["absent"], ["missing-path",undefined,gitHash], ["missing-hash",git],
      ["relative","git.exe",gitHash], ["wrong",git,"0".repeat(64)],
      ["uppercase",git,gitHash.toUpperCase()], ["valid",git,gitHash],
    ]){
      const pin={};
      if(exePath)pin.CHATCODER_DESKTOP_GIT=exePath;
      if(hash)pin.CHATCODER_DESKTOP_GIT_SHA256=hash;
      const r=await measure(0,trials.length,{pin,valid:label==="valid"});
      trials.push({label,...r});
      assert.deepEqual(meta(),before);
    }
    console.log("WIRE_JSON="+JSON.stringify({mode,sha256:hashA,git:run("--version"),gitHash,trials}));
    return;
  }
  if(worktrees)return await worktrees.test({repo,dir,run,meta,measure,count,requested:mode==="single"?1:mode==="several"?3:0});
  const refs=create(),before=meta(),trials=[];
  if(cards)refs.cards=cards.create({run,dir,repo});
  const state=refs.cards?.state();
  for(const [slot,index] of [0,1,1,0].entries()){
    const trial=await measure(index,slot,refs);
    assert.deepEqual(meta(),before);
    if(cards)assert.deepEqual(refs.cards.state(),state);
    if(trials.length)assert.deepEqual(trial.receipt,trials[0].receipt);
    console.log(trial.side,trial.samples,JSON.stringify(cards?[trial.clean,trial.untracked,trial.mixed,trial.many]:[trial.change,trial.stash]));
    trials.push(trial);
  }
  const summary={mode,git:run("--version"),rounds:count,trials};
  console.log("WIRE_JSON="+JSON.stringify(summary));
}
main().catch(e=>{console.error(e.stack);process.exitCode=1;});
