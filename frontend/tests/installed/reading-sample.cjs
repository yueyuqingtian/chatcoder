"use strict";
// 此目录必须是本测试新建的临时目录；不读用户插件库，不安装或解析第三方代码。
const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");
module.exports=function prepareSample(scratch,fixture,runtime){
  assert.equal(path.dirname(fixture),scratch);
  assert.equal(fs.realpathSync(fixture),fixture);
  assert.deepEqual(fs.readdirSync(fixture),[]);
  const name = "@chatcoder-qa/chapter-count";
  const protocol = "0.2.0-rc.2";
  assert.equal(runtime.HOST_DSH_VERSION,protocol);
  const pkg = path.join(scratch, "source");
  const target = path.join(fixture, runtime.safeDirName(name));
  assert.equal(path.dirname(target),fs.realpathSync(fixture));
  assert.equal(fs.existsSync(target),false);
  fs.mkdirSync(pkg);
  const write = (file, content) => fs.writeFileSync(path.join(pkg,file),content,{flag:"wx"});
  write("package.json",JSON.stringify({
    name, version:"1.2.3", description:"校对章节数量", engines:{dsh:protocol},
    dsh:{ bundle:{ patch:"reading.yml" },client:{platform:"web",inject:[]} },
    exports:{"./client":"./client.mjs"},
  }));
  write("client.mjs","// 界面仅声明，不载入。\n");
  write("reading.yml", JSON.stringify([
    { id:"reading", name:"./reading.mjs", inject:["chatcoderHost"], config:{unit:"章"} },
  ]));
  write("reading.mjs", [
    'export const inject = ["chatcoderHost"];',
    'export function apply(ctx, config) {',
    '  const stop = ctx.chatcoderHost.registerTool({',
    '    name: "chapterCount", description:"计算章数", risk:"low",',
    '    parameters:{type:"object",properties:{headers:{type:"array",items:{type:"string"}}}},',
    '    execute:({headers}) => String(headers.length) + config.unit,',
    '  });',
    '  ctx.chatcoderHost.notify("已读入计数工具");',
    '  return stop;',
    '}',
    'export default { inject, apply };',
  ].join("\n"));
  const manifest=JSON.parse(fs.readFileSync(path.join(pkg,"package.json"),"utf8"));
  assert.equal(runtime.validatePackage(manifest,pkg).length,1);
  assert.throws(()=>runtime.validatePackage({...manifest,engines:{dsh:"0.3.0-rc.2"}},pkg),
    /0\.3\.0-rc\.2.*0\.2\.0-rc\.2/);
  return {name,protocol,pkg,target};
};

function useLocalModule(pkg) {
  const moduleDir = path.join(pkg, "node_modules", "@chatcoder-qa", "reading-module");
  fs.mkdirSync(moduleDir, { recursive: true });
  const module = "@chatcoder-qa/reading-module";
  fs.copyFileSync(path.join(pkg,"reading.mjs"),path.join(moduleDir,"index.mjs"),fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(path.join(moduleDir,"package.json"),JSON.stringify({
    name:module,version:"1.0.0",type:"module",
    exports:{ ".":{ import:"./index.mjs" }, "./count":{ node:{ import:"./index.mjs" } } },
  }),{flag:"wx"});
  const file=path.join(pkg,"package.json");
  const meta=JSON.parse(fs.readFileSync(file,"utf8"));
  meta.dependencies={ [module]: "1.0.0" };
  fs.writeFileSync(file,JSON.stringify(meta));
  const patch=path.join(pkg,"reading.yml");
  const content=JSON.parse(fs.readFileSync(patch,"utf8"));
  content[0].name=module;
  fs.writeFileSync(patch,JSON.stringify(content));
  return function chooseSubpath(){
    content[0].name=module+"/count";
    fs.writeFileSync(patch,JSON.stringify(content));
  };
}
module.exports.useLocalModule = useLocalModule;
