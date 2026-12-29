import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPureTS } from "./load-pure-ts.mjs";
const {sessionChoice,confirmChoice}=await loadPureTS("core/sessionReference.ts");
const row={id:219,title:"第二页的会话",project_id:8,status:"active",side_kind:null};
const selected={kind:"session",value:"219",label:"第二页的会话"};
test("跨项目与归档必须明确开启，二次确认绑定显示名称、归属与归档状态",()=>{
  const target={...row,project_name:"另一个仓库",project_id:9,status:"archived"};
  assert.equal(sessionChoice(target,8,14,{allProjects:true,archived:false}),undefined);
  assert.equal(sessionChoice(target,8,14,{allProjects:false,archived:true}),undefined);
  const choice=sessionChoice(target,8,14,{allProjects:true,archived:true});
  assert.deepEqual(choice,{...selected,project_label:target.project_name,target_project_id:9,archived:true});
  assert.deepEqual(confirmChoice([target],8,14,choice),choice);
  for(const diff of [{status:"active"},{project_id:10},{project_name:"已更名"},{side_kind:"bot"}]){
    assert.equal(confirmChoice([{...target,...diff}],8,14,choice),undefined);
  }
});
test("exact scoped candidate, including later pages absent from the sidebar",()=>{
  assert.deepEqual(sessionChoice(row,8,14),selected);
  assert.deepEqual(confirmChoice([{...row,id:113,title:"219"},row],8,14,selected),selected);
  assert.equal(sessionChoice({...row,title:null},8,null).label,"未命名会话");
});
test("stale, foreign, archived, bot, current and malformed candidates never become references",()=>{
  for(const changed of [
    {...row,id:220},{...row,title:"已改名"},{...row,project_id:1},{...row,status:"archived"},
    {...row,side_kind:"bot"},{...row,status:undefined},{...row,side_kind:undefined},{...row,title:42},null]) {
    assert.equal(confirmChoice([changed],8,14,selected),undefined);
  }
  assert.equal(confirmChoice([row,row],8,14,selected),undefined);
  assert.equal(confirmChoice([row],8,219,selected),undefined);
  assert.equal(confirmChoice([row],9,14,selected),undefined);
  assert.equal(confirmChoice({},8,14,selected),undefined);
});

test("中文、邮箱、光标位于既有路径中段和敏感配置的行为",async()=>{
  const {createRequire}=await import("node:module");
  const {fileURLToPath}=await import("node:url");
  const {build}=createRequire(import.meta.resolve("vite"))("esbuild");
  const {outputFiles}=await build({entryPoints:[fileURLToPath(new URL("../src/native/references.ts",import.meta.url))],
    bundle:true,platform:"node",format:"esm",write:false,loader:{".css":"empty"}});
  const {matchAtTrigger:match,replaceAtToken:replace,referencePath:path}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
  const value="分析@src/file.ts 后文";
  const token=match(value,6);
  assert.deepEqual(token,{start:2,end:14,query:"src"});
  assert.deepEqual(replace(value,token.start,token.end),{text:"分析 后文",caret:2});
  for(const text of ["mail@x.cn","/task@x","$skill@x","@@","@a "])assert.equal(match(text,text.length),null);
  for(const text of [".github/workflows/build.yml",".eslintrc.json",".gitignore","src/中文.ts"])assert.equal(path(text),text);
  for(const text of ["..","a/./b","a/.GIT/config",".env.local","x/.npmrc","x/key.PEM","D:/a","a/id_rsa"])assert.equal(path(text),undefined);
});
