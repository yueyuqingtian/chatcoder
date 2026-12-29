import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {outputFiles}=require("esbuild").buildSync({entryPoints:[fileURLToPath(new URL("../src/core/sheetTiles.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022"});
const {axis,columnName,cover,SheetTiles}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const block=(row,col=0)=>({row,col,key:row+":"+col});
const tile=(more={})=>({cells:[],widths:{},heights:{},merges:[],...more});

test("百万行仅以例外高度定位；边界按左闭右开，不丢末行和跨块合并区",()=>{
  const y=axis(1048576,28,new Map([[0,42],[25,44],[120000,29]]));
  assert.equal(y.total,1048576*28+31);
  for(const i of [0,1,24,25,26,199,200,120000,1048575]){
    assert.equal(y.locate(y.at(i)),i);
    assert.equal(y.locate(y.at(i+1)-0.01),i);
  }
  assert.equal(y.window(y.total-1,100,5).at(-1).index,1048575);
  const x=axis(2048,96,new Map([[0,148]]));
  assert.deepEqual(cover(y.window(y.at(199),42,0),x.window(x.at(49),125,0)),
    [block(0),block(0,50),block(200),block(200,50)]);
  assert.deepEqual(cover([],x.window(1,48,0)),[]);
  assert.equal(columnName(16383),"XFD");
});

test("同块去重，已离开块晚到不回写；快速滚回允许重新请求",async()=>{
  const jobs=[],ticks=[];
  const store=new SheetTiles((row,col,signal)=>new Promise(resolve=>jobs.push({row,col,signal,resolve})),v=>ticks.push(v));
  store.update([block(0)]);store.update([block(0)]);
  assert.equal(jobs.length,1);
  store.update([block(200)]);
  assert.equal(jobs[0].signal.aborted,true);
  store.update([block(0)]);
  jobs[0].resolve(tile({heights:{0:42}})); jobs[1].resolve(tile({widths:{0:44}}));
  await flush();assert.equal(ticks.length,0);
  jobs[2].resolve(tile({heights:{25:42}}));
  await flush();assert.equal(store.loaded.size,1);assert.deepEqual([...store.heights],[[25,42]]);
  assert.equal(store.widths.size,0);
  store.update([block(400)]);store.clear();jobs[3].resolve(tile());await flush();
  assert.equal(store.loaded.size,0);assert.equal(ticks.length,1);
});

test("密集旧响应跳过真正空格，保留文字、样式、跨块锚点和稀疏轨道；驱逐后偏移不变",async()=>{
  const store=new SheetTiles(async row=>tile({
    heights:{[row+25]:42,[row+26]:28},widths:{0:132,1:96},
    merges:[[row-2,1,row+2,3]],
    cells:[
      {row,col:0,text:"",style:{}},
      {row,col:1,text:"",style:{backgroundColor:"#cde"}},
      {row:row-2,col:1,text:"合并区",style:{}},
    ],
  }),()=>{});
  for(let i=1;i<=24;i++){store.update([block(i*200)]);await flush();}
  assert.equal(store.loaded.size,12);assert.equal(store.loaded.has("200:0"),false);
  assert.equal(store.widths.size,1);assert.equal(store.heights.size,24);
  assert.equal(axis(5000,28,store.heights).total,5000*28+24*14);
  const data=store.loaded.get("4800:0");
  assert.equal(data.cells.size,2);assert.equal(data.cells.get("4798:1").text,"合并区");
  assert.equal(data.cells.get("4800:1").style.backgroundColor,"#cde");
});

test("并发上限、失败后由用户重试；画面大于缓存时不淘汰当前可见块",async()=>{
  let inflight=0,peak=0,calls=0;
  const store=new SheetTiles(async(row)=>{
    calls++;peak=Math.max(peak,++inflight);await flush();inflight--;
    if(row===0&&calls<5)throw Error("fixture");return tile();
  },()=>{},4,2);
  const batch=Array.from({length:7},(_,i)=>block(i*200));
  store.update(batch);
  for(let i=0;i<6;i++)await flush();
  assert.equal(peak,2);assert.equal(calls,7);assert.equal(store.failures.size,1);
  store.update(batch);await flush();assert.equal(calls,7);
  store.retry();await flush();await flush();
  assert.equal(calls,8);assert.equal(store.loaded.size,7);
  store.update([batch[0]]);assert.equal(store.loaded.size,4);assert(store.loaded.has("0:0"));
});
