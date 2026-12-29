import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {buildSync}=require("esbuild");
const src=fileURLToPath(new URL("../src/plugins/harness/inspect.ts",import.meta.url));
const {outputFiles}=buildSync({entryPoints:[src],bundle:true,write:false,platform:"browser",format:"esm"});
const {readManifest}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

test("配置层有序且不把路径当作可执行入口",()=>{
  const profile=readManifest(JSON.stringify({name:"p",dsh:{profile:{bundles:["a","@example/b"]}}}));
  assert.deepEqual(profile.layers,["a","@example/b"]);
  const bundle=patch=>readManifest(JSON.stringify({name:"custom",dsh:{bundle:{patch}}}));
  assert.deepEqual(bundle(["./cordis.patch.yml","./layers/second.patch.yml"]).layers,["./cordis.patch.yml","./layers/second.patch.yml"]);
  for(const path of ["../secret.yml","./nested/../../secret.yml","file:///tmp/x.yml","./x.js","./%2e%2e/x.yml",[1]])assert.throws(()=>bundle(path));
});
test("本地配置档：不需发布身份、缺省无配置层，空名和混合入口不得借此绕过包校验",()=>{
  const profile={profile:{bundles:["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]}};
  const inspect=data=>readManifest(JSON.stringify(data));
  const result=inspect({private:true,dsh:profile});
  assert.equal(result.name,"本地配置档（未命名）");
  assert.deepEqual(result.bundles,profile.profile.bundles);
  assert.deepEqual(result.contracts,[]);
  assert.equal(result.web,false);
  assert.deepEqual(inspect({dsh:{profile:{}}}).layers,[]);
  for(const invalid of [
    {name:"",dsh:profile},{name:null,dsh:profile},{name:"../bad",dsh:profile},
    {dsh:{profile:{bundles:null}}},{dsh:{profile:{bundles:["../bad"]}}},
    {dsh:{...profile,bundle:{patch:"./a.yml"}}},{dsh:{...profile,client:{platform:"web"}}},
    {dsh:{...profile,other:{}}},{dsh:{}},
  ])assert.throws(()=>inspect(invalid));
});

test("范围按 engines.dsh 优先，未声明则检查 dsh 同级依赖",()=>{
  const manifest={name:"test",peerDependencies:{"@deepseek-ai/dsh":"0.3.0-rc.2"},dsh:{bundle:{patch:"./a.yml"}}};
  assert.deepEqual(readManifest(JSON.stringify(manifest)).compatibility.map(v=>v.missing.length),[0,1]);
  manifest.engines={dsh:">=0.3.0-rc.3 <0.4.0"};
  assert.deepEqual(readManifest(JSON.stringify(manifest)).compatibility.map(v=>v.missing.length),[1,0]);
  delete manifest.engines;
  manifest.peerDependencies["@deepseek-ai/dsh"]="workspace:^";
  assert.deepEqual(readManifest(JSON.stringify(manifest)).compatibility.map(v=>v.missing.length),[0,0]);
  manifest.engines={dsh:"not-a-range"};
  assert.deepEqual(readManifest(JSON.stringify(manifest)).compatibility.map(v=>v.missing.length),[1,1]);
});
test("有 React 或未知实现时仍只返回元数据",()=>{
  const raw={name:"custom",scripts:{postinstall:"do-not-execute"},exports:{"./client":"./lib/client.js"},
    dsh:{client:{platform:"web",inject:["@deepseek-ai/dsh-client-ui-sidebar-right"],external:["react"]}}};
  const decoded=readManifest(JSON.stringify(raw));
  assert.deepEqual(decoded.slots,["sidebar.right.tab.guide.actions"]);
  assert.equal(decoded.react,true);
  assert.ok(!JSON.stringify(decoded).includes("do-not-execute"));
  raw.exports["./client"]="../client.js";
  assert.throws(()=>readManifest(JSON.stringify(raw)));
});

if(process.env.CHATCODER_HARNESS_SAMPLES){
  const pins=JSON.parse(readFileSync(new URL("../../docs/refactor-handoffs/kernel/harness-sources.json",import.meta.url),"utf8"));
  assert.equal(pins.files.length,28);
  for(const [rc,path,hash,blob] of pins.files){
    test("固定清单与源码 rc."+rc+" "+path,()=>{
      const bytes=readFileSync(resolve(process.env.CHATCODER_HARNESS_SAMPLES,"dsh-"+rc,path));
      assert.equal(createHash("sha256").update(bytes).digest("hex"),hash);
      assert.equal(createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex"),blob);
      if(path.endsWith("package.json")){
        const result=readManifest(bytes.toString("utf8"));
        assert.equal(result.version,"0.3.0-rc."+rc);
        if(path.includes("/client/")){
          assert.equal(result.react,true);assert.equal(result.slots.length,1);
        }else assert.ok(result.layers.length>0);
      }
      if(path.endsWith("/app-boot/src/profile.ts")){
        const contract=bytes.toString("utf8");
        assert.ok(contract.includes("export type ProfileManifest = Partial<DshPackageManifest>"));
        assert.ok(contract.includes("const bundles = manifest.dsh?.profile?.bundles ?? []"));
      }
      if(path.endsWith("/slots.ts")){
        const key=path.includes("sidebar-right")?"sidebar.right.tab.guide.actions":"sidebar.panellist.actions";
        assert.ok(bytes.toString("utf8").includes("'"+key+"': { kind: 'list'; scope: 'root'"));
      }
    });
  }
}
