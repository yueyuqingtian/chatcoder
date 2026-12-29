import {test} from "node:test";
import {strict as assert} from "node:assert";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
function local(path,deps={}){
  const source=readFileSync(new URL(path,import.meta.url),"utf8");
  const {code}=require("esbuild").transformSync(source,{loader:"ts",format:"cjs",target:"es2022"});
  const module={exports:{}};
  new Function("module","exports","require",code)(module,module.exports,name=>{
    assert.ok(Object.hasOwn(deps,name),"意外依赖："+name);
    return deps[name];
  });
  return module.exports;
}
const {microRows,microLookup}=local("../src/market/microCatalog.ts");
const {cardSlice,initialGrid,observeCardGrid}=local("../src/market/cardLayout.ts");
function store(){
  const queue=[];
  const api={listMicroApps:()=>new Promise((ok,fail)=>queue.push({ok,fail}))};
  return {queue,...local("../../client/src/store/microapps.ts",{"../api/client":{api},zustand:require("zustand")})};
}
const note=(id=1,version="1.0.0")=>({appId:"notes-"+id,version,name:"便笺"+id});

test("微应用：300 次并发入口只读一次，写后新请求先到，迟来的旧目录不得覆盖菜单",async()=>{
  const {reloadMicroApps,queue,useMicroAppsStore,installedVersion}=store();
  const root=()=>useMicroAppsStore.getState();
  const reads=Array.from({length:300},()=>root().refreshIfStale());
  await Promise.resolve();
  assert.equal(queue.length,1);
  const second=reloadMicroApps(true);
  await Promise.resolve();
  assert.equal(queue.length,2);
  const now={...note(1,"2.0.0"),installedVersions:["1.0.0","2.0.0"]};
  queue[1].ok({apps:[now]});
  assert.deepEqual(await second,[now]);
  queue[0].ok({apps:[note()]});
  await Promise.all(reads);
  assert.equal(root().resolve("notes-1"),now);
  assert(!!root().loaded&&!root().loading);
  assert(installedVersion(root().items,"notes-1","1.0.0"));
  assert(!installedVersion(root().items,"notes-2","1.0.0"));
  await root().refreshIfStale();
  assert.equal(queue.length,2);
});

test("微应用：旧目录先失败仍跟随在途新结果；格式不完整的非空回执不进入缓存",async()=>{
  const {queue,reloadMicroApps,useMicroAppsStore}=store();
  const prior=reloadMicroApps(),latest=reloadMicroApps(true);
  await Promise.resolve();
  queue[0].fail(new Error("先前读取失败"));
  await Promise.resolve();
  assert.equal(useMicroAppsStore.getState().loading,true);
  queue[1].ok({apps:[note(3)]});
  assert.deepEqual(await prior,await latest);
  const malformed=reloadMicroApps(true);
  await Promise.resolve();
  queue[2].ok({apps:[{appId:"missing"}]});
  await assert.rejects(malformed,/格式/);
  assert.equal(useMicroAppsStore.getState().loaded,false);
  const retry=reloadMicroApps();
  await Promise.resolve();
  queue[3].ok({apps:[]});
  assert.deepEqual(await retry,[]);
  assert.equal(useMicroAppsStore.getState().loaded,true);
});

test("微应用：按应用与版本去重；外置入口保留，来源异常回退，搜索不区分大小写",()=>{
  const items=[{...note(),origin:{source:"other"},description:"aBcDeF",perms:["view",null]}];
  const external=[{id:note().appId,name:"独立",valid:false,problems:["缺入口"]}];
  const remote=[note(),note(1,"1.0.2"),note(2),note(2),null];
  const list=microRows(items,external,remote);
  assert.equal(list.length,4);
  assert.deepEqual(list.map(x=>x.source),["local","local","community","community"]);
  assert.deepEqual(list[0].perms,["view"]);assert(list[0].published);
  assert(list[1].external);assert.equal(list[1].description,"缺入口");
  const lookup=microLookup(list);
  assert.deepEqual(lookup(" ABCd "),[list[0]]);
  assert.equal(lookup("notes-1").length,3);
  assert.equal(lookup(" "),list);
  const many=Array.from({length:15000},(_,i)=>note(i));
  assert.equal(microRows(many,[],many).length,15000);
});

test("卡片窗口：四档宽度的首尾和负偏移，十万条只挂载视图及缓冲",()=>{
  for(const columns of [1,2,4,8])for(const count of [0,1,72,73,100001]){
    for(const first of [-4,0,127,100002]){
      const options={...initialGrid,columns,first};
      const {start,end,before,after}=cardSlice(count,options);
      assert(start>=0&&end<=count&&end>=start);
      assert.equal(start%columns,0);
      assert.equal(before+after+Math.ceil((end-start)/columns)*options.stride,Math.ceil(count/columns)*options.stride);
      if(count>72)assert(end-start<=(options.visible+8)*columns);
      if(first<0)assert.equal(start,0);
      if(first>=count)assert.equal(end,count);
    }
  }
  assert.equal(typeof observeCardGrid,"function");
});
