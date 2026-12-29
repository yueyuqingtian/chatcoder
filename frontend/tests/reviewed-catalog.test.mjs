import {test} from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { reviewCatalog, reviewedInputs } from "../scripts/check-reviewed.mjs";

const protocol="dsh-v0.3.0-rc.2";
const table='import { registration as a } from "./reviewed/sample"; export const reviewedPackages=Object.freeze([a]);';
const callback='factory(){ throw new Error("审计不应该调用任何代码"); }';
const provider="@deepseek-ai/dsh-client-ui-plugin-manager";
const pkg="@example/reader";
const entry=`export const registration={
  bundles:[{pkg:"${pkg}",version:"2.1.3",rows:[{id:"font",label:"字号"}]}],
  addon:{manifest:{name:"${pkg}",exports:{"./client":"./web/view.js"},
    dsh:{client:{platform:"web",inject:["${provider}"]}}},
    grants:[{name:"plugins.bundle.config",key:"${pkg}"},{name:"plugins.row.config",key:"${pkg}#font"}],
    ${callback}
  },
};`;
const file="reviewed/sample.ts";
const approval={file,pkg,version:"2.1.3",slots:["plugins.bundle.config:"+pkg,"plugins.row.config:"+pkg+"#font"],
  sha256:createHash("sha256").update(entry).digest("hex")};

function check(reg=table,body=entry,entries=[approval]) {
  const files={"reviewed-lock.json":JSON.stringify({protocol,entries}),"ReviewedPackages.ts":reg,[file]:body};
  return reviewCatalog(name=>{
    assert(Object.hasOwn(files,name),"读取的不是受控测试文件");
    return Buffer.from(files[name]);
  });
}

test("仅解析静态声明，读取真实发行清单，空表不是一个已接入的包",()=>{
  assert.deepEqual(check(),{protocol,registrations:1,slots:2});
  assert.deepEqual(check("export const reviewedPackages=Object.freeze([]);","",[]),{protocol,registrations:0,slots:0});
  const result=reviewedInputs();
  assert.equal(result.protocol,protocol);
  assert.match(result.sha256,/^[0-9a-f]{64}$/);
  assert.throws(()=>reviewedInputs([]),/偏离/);
});
test("不从安装目录、外部源、条件分支、测试表或多余运行代码构建授权",()=>{
  for(const altered of [
    table.replace("./reviewed/sample","../incoming/sample"),
    table.replace("./reviewed/sample","https://example.invalid/index"),
    table.replace("[a]","[a,a]"),table.replace("[a]","[load(a)]"),table.replace("[a]","[...window.entries]"),
    table+"\ninitialize();",
  ])assert.throws(()=>check(altered));
  assert.throws(()=>check(table,entry.replaceAll(pkg,"@chatcoder-qa/example")),/测试包/);
});
test("静态链接也须同时满足文件摘要、版本、位置、依赖、包与配置行的准确绑定",()=>{
  assert.throws(()=>check(table,entry+"\n"),/摘要/);
  assert.throws(()=>check(table,entry,[]),/人工审阅/);
  assert.throws(()=>check(table,entry.replace("2.1.3","^2.1.3")),/确切/);
  assert.throws(()=>check(table,entry.replace("./web/view.js","./../view.js")),/出口/);
  assert.throws(()=>check(table,entry.replace(provider,"react")),/依赖/);
  assert.throws(()=>check(table,entry.replace("#font","#other")),/越界/);
  assert.throws(()=>check(table,entry.replace("key:\""+pkg+"\"",'key:"other"')),/越界/);
  assert.throws(()=>check(table,entry.replace(callback,"factory:loadFactory()")),/工厂/);
});
