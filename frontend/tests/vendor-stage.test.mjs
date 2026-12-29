/** 不运行任何插件；只校验受审厂商包的静态依赖和 ASAR 核验失败路径。 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import tools from "../scripts/vendor-evidence.cjs";
const versions={
  "@deepseek-ai/cordis":"4.0.4",
  "@deepseek-ai/cordis-plugin-loader":"1.0.5",
  "@deepseek-ai/cordis-plugin-include":"1.0.9",
  semver:"7.6.0","js-yaml":"4.1.0",
};
const sha=data=>createHash("sha256").update(data).digest("hex");
function fixture() {
  const lock={lockfileVersion:3, packages:{"":{dependencies:{...versions}}}};
  for(const [name,version] of Object.entries(versions))
    lock.packages["node_modules/"+name]={version,integrity:"sha512-test"};
  return lock;
}
test("缺少实际宿主目录入口、锁不匹配、不指向已锁包时均不可发版",()=>{
  const manifest={dependencies:versions};
  assert.equal(tools.dependencies(manifest,fixture()).size,5);
  for(const name of Object.keys(versions)) {
    const lock=fixture();
    delete lock.packages["node_modules/"+name];
    assert.throws(()=>tools.dependencies(manifest,lock),/入口版本/);
  }
  const wrong=fixture();
  wrong.packages["node_modules/@deepseek-ai/cordis"].version="3.0.0";
  assert.throws(()=>tools.dependencies(manifest,wrong),/入口版本/);
  const linked=fixture();
  linked.packages["node_modules/semver"].link=true;
  assert.throws(()=>tools.dependencies(manifest,linked),/普通包/);
  assert.throws(()=>tools.dependencies({dependencies:{}},fixture()),/清单与锁/);
});
test("ASAR 必须逐项比对指纹；仅有直接入口、传递依赖缺失也不通过",()=>{
  const required=new Map([["entry.js",sha("a")],["child/lib.js",sha("b")]]);
  const fixture={required,versions,lockSha256:"qa"};
  const ok=tools.packed(fixture,file=>Buffer.from(file==="entry.js"?"a":"b"));
  assert.equal(ok.files,2);
  assert.equal(ok.packages,5);
  assert.throws(()=>tools.packed(fixture,file=>file==="entry.js"?"a":null),/丢失/);
  assert.throws(()=>tools.packed(fixture,()=>"a"),/不一致/);
});
