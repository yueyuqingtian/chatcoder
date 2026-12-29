import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const esbuild=require("esbuild");
const load=async raw=>import("data:text/javascript;base64,"+Buffer.from(raw).toString("base64"));
const modern=esbuild.buildSync({entryPoints:[fileURLToPath(new URL("../src/core/rollbackRows.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022"});
const {rollbackRows}=await load(modern.outputFiles[0].contents);

// 只提取保留的旧壳纯函数，不启动 React、不接 store、用户目录或撤销命令。
const old=readFileSync(new URL("../../client/src/components/chat/RollbackConfirmModal.tsx",import.meta.url),"utf8");
const source=old.slice(old.indexOf("function diffLines("),old.indexOf("function FileDiff("));
const {diffLines}=await load(esbuild.transformSync("export "+source,{loader:"ts",format:"esm",target:"es2022"}).code);

test("普通、极端长宽比、重复行、空白行和位置退化结果与旧壳逐行一致",()=>{
  let seed=5161;
  const random=n=>(seed=(Math.imul(1664525,seed)+1013904223)>>>0)%n;
  const abc=[""," a ","b","字","✅","同","同","\r"];
  const text=n=>Array.from({length:n},()=>abc[random(abc.length)]).join("\n");
  for(const [n,m] of [[0,0],[1,0],[0,1],[1,90_000],[250,400],[251,400],[500,800],
    ...Array.from({length:96},()=>[random(125),random(121)])]){
    const before=text(n),after=text(m);
    assert.deepEqual(rollbackRows({before,after}),diffLines(before,after));
  }
  assert.deepEqual(rollbackRows({before:null,after:null}),diffLines("",""));
});
