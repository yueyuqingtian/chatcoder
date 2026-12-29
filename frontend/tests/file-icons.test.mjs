/** 来自同个 generator 的通用字形和完整表；不得因分块遗漏旧映射或改变公开同步键。 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {buildSync}=require("esbuild");
const dir=fileURLToPath(new URL("../../client/src/components/iconkit/",import.meta.url));
const code=buildSync({
  stdin:{contents:[
    'export * from "./fileIconData"',
    'export * from "./fileIconTable"',
    'export { baseName } from "./fileNames"',
    'export { readGlyph, observeGlyph, neutral } from "./fileGlyphClient"',
  ].join(";"),loader:"ts",resolveDir:dir},
  bundle:true,format:"esm",platform:"node",write:false,target:"node22",
}).outputFiles[0].contents;
const data=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

test("通用文件、文件夹及展开文件夹占位等于生成器原始数据；加载后移交一次且能撤回订阅",async()=>{
  const {FILE_ICON_BODIES:bodies,neutral,observeGlyph,readGlyph}=data;
  assert.equal(readGlyph(),neutral);
  for(const [key,dir,open] of [["file",false,false],["folder-base",true,false],["folder-base-open",true,true]])
    assert.deepEqual(neutral("path",dir,open),bodies[key]);
  const updates=[];
  const stop=observeGlyph(()=>updates.push(readGlyph()));
  const late=[];
  const cancel=observeGlyph(()=>late.push(readGlyph()));
  cancel();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(updates.filter(draw=>draw!==neutral).length,1);
  assert.deepEqual(late,[]);
  assert.deepEqual(readGlyph()("index.ts",false,false),bodies[data.FILE_EXT_MAP.ts]);
  stop();stop();
});

test("文件名、复合和单后缀、目录展开、Windows 路径、普通对象内置键均有稳定 SVG 结果",()=>{
  const {glyph,fileIconKey,folderIconKey,baseName,FILE_ICON_BODIES:bodies,
    FILE_NAME_MAP:names,FILE_EXT_MAP:ext,FOLDER_NAME_MAP:folders}=data;
  assert.equal(baseName("D:\\work\\示意\\demo.ts"),"demo.ts");
  for(const [name,key] of Object.entries(names)) assert.equal(fileIconKey("D:/a/"+name.toUpperCase()),key,name);
  for(const [s,key] of Object.entries(ext)) {
    const match=fileIconKey("normal."+s);
    assert(Object.hasOwn(bodies,match),s);
    if(!s.includes("."))assert.equal(match,key,s);
  }
  for(const [name,key] of Object.entries(folders)) {
    assert.equal(folderIconKey(name+"/",false),key);
    assert.deepEqual(glyph(name,true,true),bodies[key+"-open"]??bodies.file,name);
  }
  assert.equal(fileIconKey("A.d.ts"),"typescript-def");
  assert.equal(fileIconKey("A.test.tsx"),"test-ts");
  for(const name of ["constructor","__proto__","file.constructor","<xml>","not/a/thing.zzz"]) {
    assert.equal(fileIconKey(name),"file",name);
    assert.deepEqual(glyph(name,false,false),bodies.file);
  }
});
