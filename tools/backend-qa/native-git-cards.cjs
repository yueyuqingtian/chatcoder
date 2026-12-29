"use strict";
// 调用方只传递刚创建的合成临时根和固定 Git；无远程、插件、用户目录。
const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");

function create({run,dir,repo}) {
  function setup(folder,{empty=false,stage=false,dirty=false,loose=false}={}) {
    const file=path.join(folder,"entry.txt");
    run("-C",folder,"init","--quiet","--initial-branch=main");
    if(!empty||stage) {
      fs.writeFileSync(file,"line\n",{flag:"wx"});
      run("-C",folder,"add","--","entry.txt");
    }
    if(!empty)run("-C",folder,"commit","--quiet","-m","first");
    if(dirty)fs.writeFileSync(file,"changed\nsecond\n");
    if(loose) {
      fs.writeFileSync(path.join(folder,"中文.txt"),"一\n二",{flag:"wx"});
      fs.writeFileSync(path.join(folder,"binary.dat"),Buffer.from([0,1,2]),{flag:"wx"});
    }
    return folder;
  }
  const many=dir("many");
  const children=["a","b","c"].map(letter=>{
    const p=path.join(many,letter);fs.mkdirSync(p);
    return setup(p);
  });
  const cases={clean:repo,untracked:setup(dir("untracked"),{loose:true}),
    mixed:setup(dir("mixed"),{dirty:true,loose:true}),many,
    tracked:setup(dir("tracked"),{dirty:true}),empty:setup(dir("empty"),{empty:true}),
    staged:setup(dir("staged"),{empty:true,stage:true,dirty:true})};
  cases.detached=setup(dir("detached"));
  run("-C",cases.detached,"switch","--quiet","--detach");
  const hidden=cases.hidden=setup(dir("hidden"));
  fs.mkdirSync(path.join(hidden,".chatcoder"));
  const inside=path.join(hidden,".chatcoder","tracked.txt");
  fs.writeFileSync(inside,"before\n",{flag:"wx"});
  run("-C",hidden,"add","--",".chatcoder/");
  run("-C",hidden,"commit","--quiet","-m","tracked preferences");
  fs.writeFileSync(inside,"after\n");
  const state=()=>[...children,...Object.values(cases).filter(p=>p!==many)].map(p=>[
    run("-C",p,"status","--porcelain=v2","--branch"),run("-C",p,"ls-files","--stage")]);
  return {cases,state};
}

async function measure({check,commands,api,report,count,stats,refs}){
  const cases=refs.cards.cases;
  const expected={clean:[0,0,0],untracked:[2,2,0],mixed:[3,4,1],many:[0,0,0],tracked:[1,2,1],
    empty:[0,0,0],staged:[1,3,1],detached:[0,0,0],hidden:[1,1,1]};
  for(const [label,folder] of Object.entries(cases)){
    const project=(await api("projects",{name:label,path:folder})).body.id;
    assert(Number.isInteger(project));
    const call=()=>check(label,"diff-stat?",200,project);
    const before=await commands();
    const first=await call();
    const {files,additions,deletions,repos}=first.body;
    assert.deepEqual([files,additions,deletions],expected[label],label+" totals");
    assert.equal(repos.length,label==="many"?3:1);
    assert(repos.every(r=>!Object.hasOwn(r,"skip_numstat")));
    const middle=await commands();
    const data=report[label]={firstMs:Math.round(first.ms),processes:middle-before};
    if(label==="detached")assert.equal(repos[0].detached,true);
    if(["empty","staged","tracked","detached","hidden"].includes(label))continue;
    const hot=[],four=[];
    for(let i=0;i<count;i++)hot.push((await call()).ms);
    for(let i=0;i<count/4;i++)four.push(...(await Promise.all(Array.from({length:4},call))).map(r=>r.ms));
    assert.equal((await commands())-middle,2*count*data.processes,label+" process accounting");
    data.hot=stats(hot);data.four=stats(four);
  }
  return report;
}
module.exports={create,measure};
