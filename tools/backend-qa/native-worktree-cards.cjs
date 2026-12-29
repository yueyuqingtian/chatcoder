"use strict";
// 真实 HTTP 创建；关闭后每轮只读重新打开同一独立档案，既不读取用户目录也不依赖系统 Python。
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");

async function test({repo,dir,run,meta,measure,count,requested}) {
  run("init","--initial-branch=main","--quiet");
  fs.writeFileSync(path.join(repo,".gitignore"),".chatcoder/\n");
  fs.writeFileSync(path.join(repo,"file.txt"),"fixture\n");
  run("add","--all");run("commit","--quiet","-m","base");
  const root=dir("desktop");
  const env={CHATCODER_WORKTREE_ROOT:repo,CHATCODER_WORKTREE_DATABASE:path.join(root,"chatcoder.sqlite3")};
  const children=[];
  let parent;
  async function setup(api,phase) {
    if(phase===1){
      const project=await api("projects",{name:"Fixture",path:repo});
      assert.equal(project.status,200);parent=project.body.id;
      assert(Number.isInteger(parent));
    }
    async function add(name){
      const response=await api("projects/"+parent+"/worktrees",{name,branch:"local/"+name,repos:[repo]});
      assert.equal(response.status,200,"create "+name+" "+response.body.detail);
      const {ok,count,project_id:id,path:link}=response.body;
      assert.equal(ok,true);assert.equal(count,1);assert(Number.isInteger(id));
      assert.equal(link,path.join(repo,".chatcoder","worktrees",name));
      assert.equal(fs.realpathSync(link),link);
      children.push({id,link});
      return link;
    }
    if(phase===1){
      const pathA=await add("alpha");
      run("-C",pathA,"commit","--quiet","--allow-empty","-m","on-member");
      run("commit","--quiet","--allow-empty","-m","on-main");
    }else{
      const pathB=await add("beta");
      run("-C",pathB,"switch","--detach","--quiet","HEAD^");
      fs.writeFileSync(path.join(pathB,"extra.txt"),"untracked\n");
      await add("gamma");
    }
  }
  function state(){
    return [meta(),children.map(({link})=>[
      run("-C",link,"status","--porcelain=v2","--branch"),
      run("-C",link,"rev-parse","HEAD"),
      fs.readFileSync(path.join(repo,".git","worktrees",path.basename(link),"index")).toString("hex")
    ])];
  }
  async function probe({api,commands,report,stats}) {
    const route="projects/"+parent+"/worktrees";
    function receipt(name,r,expect=200){
      assert.equal(r.status,expect,name);
      const item={status:r.status,sha:r.hash,n:r.size};
      if(report.receipt[name])assert.deepEqual(item,report.receipt[name]);
      else report.receipt[name]=item;
      report.samples++;
      return r;
    }
    const check=async()=>receipt("list",await api(route));
    const init=await commands(),first=await check();
    assert.deepEqual(first.body.map(v=>v.id),children.map(v=>v.id));
    const expected=[[1,1,false,"local/alpha"],[0,1,true,null],[0,0,false,"local/gamma"]];
    for(const [idx,row] of first.body.entries()){
      assert.equal(row.repos.length,1);
      const r=row.repos[0];
      assert.deepEqual([r.ahead,r.behind,r.dirty,r.branch],expected[idx]);
      assert.deepEqual([row.ahead,row.behind,row.dirty],expected[idx].slice(0,3));
    }
    const after=await commands(),serial=[],two=[];
    for(let i=0;i<count;i++)serial.push((await check()).ms);
    for(let i=0;i<count/2;i++){
      const responses=await Promise.all([check(),check()]);
      two.push(...responses.map(r=>r.ms));
    }
    const total=await commands();
    assert.equal(total-after,2*count*(after-init),"process count drift");
    report.list={firstMs:Math.round(first.ms),processes:after-init,hot:stats(serial),two:stats(two)};
    for(const [idx,child] of children.entries()){
      const route="projects/worktrees/"+child.id+"/repos";
      const r=receipt("repos"+idx,await api(route));
      assert.equal(r.body.length,1);
      assert.equal(r.body[0].branch,expected[idx][3]);
      assert.equal(r.body[0].dirty,expected[idx][2]);
      assert(!("ahead" in r.body[0]));
    }
    receipt("empty",await api("projects/999999/worktrees"));
    receipt("missing",await api("projects/worktrees/999999/repos"),400);
    const peak=await Promise.all(Array.from({length:4},()=>api(route)));
    assert.deepEqual(peak.map(r=>r.status).sort(),[200,200,429,429]);
    for(const r of peak)r.status===200?receipt("list",r):receipt("busy",r,429);
    return report;
  }
  const fixture={root,env,setup,probe},phases=[];
  for(const phase of [1,3]){
    if(phase===3&&requested===1)break;
    await measure(0,-1,{fixture,phase});
    const before=state();
    if(requested!==phase&&requested!==0)continue;
    const trials=[];
    for(const [slot,index] of [0,1,1,0].entries()){
      const report=await measure(index,slot,{fixture,phase});
      assert.deepEqual(state(),before);
      if(trials.length)assert.deepEqual(report.receipt,trials[0].receipt);
      console.log(phase,report.side,report.samples,JSON.stringify(report.list));
      trials.push(report);
    }
    phases.push({phase,trials});
  }
  console.log("WIRE_JSON="+JSON.stringify({mode:"worktrees",git:run("--version"),rounds:count,phases}));
}
module.exports={test};
