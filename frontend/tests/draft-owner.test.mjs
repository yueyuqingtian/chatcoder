import {test} from "node:test";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {outputFiles}=require("esbuild").buildSync({
  entryPoints:[fileURLToPath(new URL("../../client/src/store/drafts.ts",import.meta.url))],
  bundle:true,platform:"node",format:"esm",target:"es2022",write:false,
});
const {claimDraft,draftOwner,useDraftsStore}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const {patchDraft,clearDraft,getDraft}=useDraftsStore.getState();

test("草稿从旧格式迁移；同一时刻不同编码不清空，子毫秒不同则隔离",()=>{
  patchDraft("1",{text:"草稿",refs:[{kind:"file",value:"a.md",label:"a.md"}]});
  claimDraft(1,"2024-01-02 10:11:12.123400");
  const owns=draftOwner("1");
  assert.equal(owns(),true);
  assert.equal(getDraft("1").text,"草稿");
  claimDraft(1,"2024-01-02T18:11:12.123400+08:00");
  assert.equal(owns(),true);
  assert.equal(getDraft("1").refs.length,1);
  const snapshot=JSON.parse(JSON.stringify(getDraft("1")));
  assert(!("ticket" in snapshot));
  claimDraft(1,"2024-01-02T10:11:12.123401Z");
  assert.equal(owns(),false);
  assert.equal(getDraft("1").text,"");
  assert.deepEqual(getDraft("1").refs,[]);
  assert.equal(getDraft("prior:1").text,"草稿");
});
test("已知新建时，即使同秒复用也拒收上一代回执；不同 ID 和首页不受影响",()=>{
  patchDraft("home",{text:"首页"});
  const at="2024-02-05T02:04:00Z";
  claimDraft(3,at);
  patchDraft("3",{text:"上一代"});
  const old=draftOwner("3");
  claimDraft(7,at);
  const neighbor=draftOwner("7");
  claimDraft(3,at,true);
  assert(!old()&&neighbor());
  assert.equal(getDraft("3").text,"");
  assert.equal(getDraft("home").text,"首页");
  const current=draftOwner("3");
  clearDraft("3");
  assert(!current());
});
test("旧版无标签稿仅在创建时间明确较晚时隔离",()=>{
  patchDraft("5",{text:"本地"});
  claimDraft(5,new Date(Date.now()+90_000).toISOString());
  assert.equal(getDraft("5").text,"");
  assert.equal(getDraft("prior:5").text,"本地");
  patchDraft("6",{text:"无时间"});
  claimDraft(6,null);
  assert.equal(getDraft("6").text,"无时间");
});