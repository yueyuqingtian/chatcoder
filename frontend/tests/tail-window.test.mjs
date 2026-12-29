import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json", import.meta.url));
const { outputFiles } = require("esbuild").buildSync({
  stdin:{contents:'export * from "./flowGeometry";export * from "./tailBatch";',
    resolveDir:fileURLToPath(new URL("../../client/src/perf/",import.meta.url))},
  bundle:true, write:false, format:"esm", platform:"node", target:"es2022"
});
const {alignMountedTail,observeTailBatch,notifyTailBatch}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

function fixture(){
  const seen=[],changes=[];
  const root={isConnected:true,clientWidth:1280,clientHeight:697,contains: node=>node.mine};
  const rows=[171,194,194,194,194,194,194,194].map((size,i)=>({key:"k"+i,index:i+42,size}));
  const elementsCache=new Map(rows.map(({key,index})=>[key,{
    key,index,mine:true,isConnected:true,height:194,
    get offsetHeight(){seen.push(["read",index]);return this.height;}
  }]));
  const list={
    getVirtualItems:()=>rows, elementsCache, indexFromElement:node=>node.index,
    resizeItem(index,size){seen.push(["write",index]);changes.push([index,size]);rows[index-42].size=size;}
  };
  return {root,list,seen,changes,nodes:[...elementsCache.values()]};
}

test("首个尾窗只修正已经装入且实测与估高不同的项",()=>{
  const {root,list,seen,changes,nodes}=fixture();
  nodes[3].height=238;
  nodes[4].height=193;
  assert.equal(alignMountedTail(root,list),2);
  assert.deepEqual(changes,[[42,194],[45,238]]);
  assert.deepEqual(seen.map(([op])=>op),[...Array(8).fill("read"),"write","write"]);
  assert.equal(alignMountedTail(root,list),0);
  assert.equal(changes.length,2);
});

test("首窗不采纳隐藏、被替代、被删除、零占位或另一根节点的尺寸",()=>{
  const {root,list,seen,changes,nodes}=fixture();
  root.clientWidth=0;
  assert.equal(alignMountedTail(root,list),0);
  root.clientWidth=244;
  root.isConnected=false;
  assert.equal(alignMountedTail(root,list),0);
  assert.deepEqual(seen,[]);
  root.isConnected=true;
  nodes.forEach(n=>n.height=260);
  nodes[0].index=44;
  nodes[1].isConnected=false;
  nodes[2].mine=false;
  nodes[3].height=0;
  nodes[4].height=NaN;
  list.elementsCache.delete("k5");
  assert.equal(alignMountedTail(root,list),2);
  assert.deepEqual(changes,[[48,260],[49,260]]);
});

test("同一批 2,000 次正文挂载每个视窗只回读一次；卸载和复用不串窗",async()=>{
  const a={},b={};
  const first={closest:()=>a},other={closest:()=>b};
  const calls=[];
  const leave=observeTailBatch(a,()=>calls.push("old"));
  const release=observeTailBatch(b,()=>calls.push("other"));
  for(let i=0;i<2000;i++){notifyTailBatch(first);notifyTailBatch(other);}
  const next=observeTailBatch(a,()=>calls.push("new"));
  leave();
  notifyTailBatch(first);
  assert.deepEqual(calls,[]);
  await Promise.resolve();
  assert.deepEqual(calls,["other","new"]);
  notifyTailBatch(other);notifyTailBatch(first);notifyTailBatch({closest:()=>null});
  release();next();
  await Promise.resolve();
  assert.deepEqual(calls,["other","new"]);
});
