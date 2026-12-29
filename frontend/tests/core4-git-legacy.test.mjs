// plan-core4-1228：模拟整包补丁，确保传统宿主精确核对文件名与截断边界。
import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
const {buildSync}=createRequire(import.meta.resolve("vite"))("esbuild");
const file=fileURLToPath(new URL("../src/panels/git/stashPatch.ts",import.meta.url));
const js=buildSync({entryPoints:[file],write:false,bundle:true,format:"esm",platform:"node"}).outputFiles[0].contents;
const {selectStashPatch:select}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));
const head="diff --git a/docs/file name.md b/docs/file name.md\n--- a/docs/file name.md\n+++ b/docs/file name.md\n@@ -1 +1 @@\n-旧值\n+第一份\n";
const middle='diff --git "a/\\346\\226\\207.ts" "b/\\346\\226\\207.ts"\nnew file mode 100644\n--- /dev/null\n+++ "b/\\346\\226\\207.ts"\n@@ -0,0 +1 @@\n+第二份\n';
const last="diff --git a/file.md b/file.md\n--- a/file.md\n+++ b/file.md\n@@ -1 +1 @@\n-第三份";
test("贮藏按含空格和 Git 引号的中文路径定位，不把末尾截断带到前面文件",()=>{
  const all=head+middle+last;
  const first=select(all,"docs/file name.md",true);
  assert.equal(first.text,head);
  assert.equal(first.truncated,false);
  assert.deepEqual(select(all,"文.ts",true),{path:"文.ts",binary:false,truncated:false,new:true,text:middle});
  assert.equal(select(all,"file.md",true).truncated,true);
  assert.equal(select(all,null,true).text,all);
  assert.equal(select(all,"other.md",true),undefined);
});
test("同一文件多份内容不能按位置盲取，重命名与二进制可独立查看",()=>{
  assert.equal(select(head+head,"docs/file name.md",false),undefined);
  const renamed="diff --git a/old.md b/new.md\nsimilarity index 100%\nrename from old.md\nrename to new.md\n";
  assert.equal(select(renamed,"new.md",false).text,renamed);
  const binary="diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n";
  assert.equal(select(binary,"a.png",false).binary,true);
});
