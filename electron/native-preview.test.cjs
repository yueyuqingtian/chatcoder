"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { pathToFileURL }=require("node:url");
const path=require("node:path");
const { select, resolveAsset } = require("./native-preview.cjs");
test("默认未开启；离线启动同时需要打包态、显式参数与独立标志", () => {
  const packaged={isPackaged:true}, env={CHATCODER_DESKTOP_PREVIEW:"rust-synthetic"};
  const argv=["--chatcoder-native-preview"];
  assert.equal(select(packaged,{},[]),false);
  assert.throws(()=>select(packaged,env,[]));
  assert.throws(()=>select(packaged,{},argv));
  assert.throws(()=>select({isPackaged:false},env,argv));
  assert.equal(select(packaged,env,argv),true);
});
test("仅解析正式前端入口和相邻构建资源；无通配目录和文件来源",async()=>{
  const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"chatcoder-ui-"));
  fs.mkdirSync(path.join(root,"assets"));
  for(const filename of ["index.html","assets/sample.js","other.html","assets/.env.test"]){
    fs.writeFileSync(path.join(root,filename),"synthetic");
  }
  const base="chatcoder-ui://workspace";
  for(const filename of ["index.html","assets/sample.js"]){
    assert.equal(await resolveAsset(root,base+"/"+filename+"?v=1"),pathToFileURL(fs.realpathSync.native(path.join(root,filename))).href);
  }
  for(const url of [base+"/other.html",base+"/assets/.env.test",base+"/assets",base+"/assets/missing.png",
    "file:///index.html","chatcoder-ui://other/index.html","chatcoder-ui://workspace:4000/index.html"]){
    await assert.rejects(resolveAsset(root,url));
  }
});
