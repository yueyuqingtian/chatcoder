import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../../client/package.json",import.meta.url));
const {buildSync}=require("esbuild");
async function load(part){
  const path=fileURLToPath(new URL("../../../client/src/components/worktree/MergeDialog."+part+".tsx",import.meta.url));
  const out=buildSync({entryPoints:[path],bundle:true,target:"es2022",format:"esm",write:false});
  return import("data:text/javascript;base64,"+Buffer.from(out.outputFiles[0].text).toString("base64"));
}
const {prepareMerge,mergeFailure}=await load("Check");
const {computeConflicts,parseConflictMarkers,applyHunks}=await load("shared");
const first={path:"a.md",status:"modified",has_auto_merge:true,merged:"初始"};
const last={path:"b.md",status:"added",has_auto_merge:false,merged:null,conflict:true};
const pack=(files,token="abc")=>({preview_id:token,ok:true,files});
const none=new Set();
test("整批检查：最后一项失败时不得产生部分写入列表，且原始内容不变",()=>{
  const files=Array.from({length:1000},(_,i)=>({...first,path:String(i)}));
  const before=JSON.stringify(files);
  for(const row of [last,{...first,binary:true},{...first,needs_manual:true},{...first,status:"renamed"},
      {...first,status:"copied"},{...first,path:"0"},{...first,path:""},{...first,merged:"初始\n<<<<<<< HEAD\n新内容"}]){
    const result=prepareMerge(pack([...files,row]),{},none);
    assert.equal(result.allowed,false);
    assert.deepEqual(result.files,[]);
    assert.equal(JSON.stringify(files),before);
  }
});
test("未选择、空串、空预览标识不能互相替代；清空是单独一次确认",()=>{
  const files=[first,last,{path:"old.txt",status:"deleted"}];
  assert.equal(prepareMerge(pack(files),{},none).allowed,false);
  assert.equal(prepareMerge(pack(files),{"b.md":""},none).allowed,false);
  assert.equal(prepareMerge(pack(files,"  "),{"b.md":"hello"},none).allowed,false);
  const result=prepareMerge(pack(files),{"b.md":""},new Set(["b.md"]));
  assert.equal(result.allowed,true);
  assert.deepEqual(result.files,[{path:"a.md",content:"初始"},{path:"b.md",content:"",allow_empty:true},
    {path:"old.txt",deleted:true}]);
  assert.deepEqual(prepareMerge(pack([{...first,merged:""}]),{},none).files,[{path:"a.md",content:""}]);
});
test("冲突标记与行号：双块、diff3 基线与纯文本回退",()=>{
  const block="<<<<<<< HEAD\n目标\n||||||| base\n旧\n=======\n来源\n>>>>>>> branch";
  const hunks=parseConflictMarkers(block+"\n普通行\n"+block);
  assert.equal(hunks.length,2);
  assert.deepEqual(hunks[0].oursLines,["目标"]);
  assert.deepEqual(hunks[0].theirsLines,["来源"]);
  assert.equal(hunks[1].startLine,8);
  assert.equal(computeConflicts("A\nB\nC","A\n1\nC","A\n2\nC").length,1);
});

test("仅删除、后端禁用与回执不明确时的保护",()=>{
  const deleted={path:"旧文件",status:"deleted"};
  const result=prepareMerge(pack([deleted]),{},none);
  assert.equal(result.allowed,true);
  assert.deepEqual(result.files,[{path:"旧文件",deleted:true}]);
  for(const changes of [{apply_disabled:"请核对状态"},{ok:false},{preview_id:undefined}]){
    assert.equal(prepareMerge({...pack([deleted]),...changes},{},none).allowed,false);
  }
  for(const merge_state of ["commit-uncertain","recovery-required"]){
    const error=Object.assign(new Error("示例恢复目录"),{detail:{merge_state}});
    assert.match(mergeFailure(error),/请勿重复提交.*保留恢复目录/);
    assert.match(mergeFailure(error),/示例恢复目录/);
  }
  assert.match(mergeFailure(new Error("连接暂时不可用")),/先核对文件/);
});

test("明文只允许精确源稿：拆分和多处全采纳，不猜测手改文本，不追加到文件末尾",()=>{
  const originals={base:"A\nB\nC\nD\nE",ours:"A\n1\nC\n2\nE",theirs:"A\n王\n陈\nC\n赵\nE"};
  const h=computeConflicts(originals.base,originals.ours,originals.theirs);
  assert.equal(h.length,2);
  assert.equal(applyHunks(originals.theirs,originals,h,x=>x.oursLines),originals.ours);
  assert.equal(applyHunks(originals.ours,originals,h,x=>x.theirsLines),originals.theirs);
  assert.equal(applyHunks("手改\nA\n1\nC\n2\nE",originals,h,x=>x.theirsLines),null);
  assert.equal(applyHunks(originals.base,originals,[h[1],h[0]],x=>x.theirsLines),null);
  assert.equal(computeConflicts("A","改动","改动").length,0);
});

test("CRLF 与不完整标记：只接受完整区段；单次替换不触碰相邻段落",()=>{
  const text="起\r\n<<<<<<< HEAD\r\n甲\r\n=======\r\n乙\r\n>>>>>>> tree\r\n终";
  const rows=parseConflictMarkers(text);
  assert.equal(rows.length,1);
  const block=rows.map(x=>({...x,_markerRange:[x.startLine,x.endLine]}));
  const values={base:"",ours:"",theirs:""};
  assert.equal(applyHunks(text,values,block,h=>h.theirsLines),"起\r\n乙\r\n终");
  assert.equal(parseConflictMarkers("<<<<<<< HEAD\n甲\n=======\n乙").length,0);
  assert.equal(parseConflictMarkers("<<<<<<< HEAD\n甲\n>>>>>>> tree").length,0);
});

test("交错的 750 个冲突，两侧各做一次对齐并整批精确替换",()=>{
  const make=prefix=>Array.from({length:750},(_,i)=>prefix+i+"\n锚点-"+i).join("\n");
  const values={base:make("原"),ours:make("左"),theirs:make("右")};
  const list=computeConflicts(values.base,values.ours,values.theirs);
  assert.equal(list.length,750);
  assert.equal(applyHunks(values.theirs,values,list,x=>x.oursLines),values.ours);
});
