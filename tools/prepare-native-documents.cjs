// 外置一次性合成夹具，不是安装、迁移或自动构建入口。只在新的 TEMP 根生成独立副本。
// 运行 node tools/prepare-native-documents.cjs <RC2 snapshot/server-rs>。没有 git apply，不改输入。
"use strict";
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const sha=b=>createHash("sha256").update(b).digest("hex");
const source=fs.realpathSync.native(process.argv[2]);
const qa=path.join(__dirname,"backend-qa","document-lab");
const docs=path.join(__dirname,"..","docs","refactor-handoffs","backend");
const tmp=fs.realpathSync.native(os.tmpdir());
function plain(file) {
  const stat=fs.lstatSync(file);
  assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  return fs.readFileSync(file);
}
function checked(root,name,proof) {
  assert(/^[a-zA-Z0-9_./-]+$/.test(name)&&name.split("/").every(p=>p && p!=="." && p!==".."));
  const file=path.join(root,name);
  assert.equal(fs.realpathSync.native(file),file);
  const data=plain(file);
  assert.equal(sha(data),proof,"输入指纹不匹配："+name);
  return data;
}
const sources=checked(docs,"157-sources.sha256","31388985ead881a712acf441be6f9ea7df6d3012d5ccd7405d4233193a99a506");
const meta=JSON.parse(checked(docs,"157-evidence.json","c4330837c08d3561c417fd9543bf07c241e0bbef3deabfd93d7fb395fa8e85e4"));
const files=new Map();
for(const line of sources.toString().trimEnd().split("\n")) {
  const [hash,name]=line.split("  ");
  files.set("server-rs/"+name,checked(source,name,hash));
}
assert.equal(files.size,170);
for(const name of ["bench-native-only.cjs","backend-qa/native-capabilities.cjs","backend-qa/native-text-paths.cjs",
  "backend-qa/native-protocols.cjs","backend-qa/native-selected-refs.cjs"]) {
  files.set("tools/"+name,checked(__dirname,name,meta.qa[name]));
}
// 补丁仅作用于预先核对过的 8 个副本。逐块要求唯一原文匹配，不容忍猜测上下文。
const edits=JSON.parse(plain(path.join(qa,"inputs.json")));
assert.equal(edits.length,8);
for(const {name,before,after,changes} of edits) {
  assert.equal(sha(files.get(name)),before);
  let text=files.get(name).toString("utf8").replaceAll("\r\n","\n");
  for(const [from,to] of changes) {
    const pieces=text.split(from);
    assert.equal(pieces.length,2,name+": 此段不是同版唯一原文");
    text=pieces.join(to);
  }
  files.set(name,Buffer.from(text));
  assert.equal(sha(files.get(name)),after);
}
for(const [name,basename] of [["server-rs/src/desktop_documents.rs","desktop_documents.rs"],
                              ["tools/backend-qa/native-documents.cjs","native-documents.cjs"]]) {
  assert(!files.has(name));
  files.set(name,plain(path.join(qa,basename)));
}
const inventory=Array.from(files,([name,b])=>sha(b)+"  "+name+"\n").sort().join("");
assert.equal(sha(inventory),"7ceb7a9346bd4e86c670a184525af0714b6fc2f8416d1d77a8e7cdaccdb78ee8");
const lab=fs.mkdtempSync(path.join(tmp,"chatcoder-documents-only-"));
assert.equal(path.dirname(fs.realpathSync.native(lab)),tmp);
for(const [name,data] of files) {
  const file=path.join(lab,name);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  assert.equal(fs.realpathSync.native(path.dirname(file)),path.dirname(file));
  fs.writeFileSync(file,data,{flag:"wx"});
}
fs.writeFileSync(path.join(lab,"SYNTHETIC-ONLY.sha256"),inventory,{flag:"wx"});
console.log(JSON.stringify({lab,files:files.size,sha256:sha(inventory),kind:"synthetic-only",eligibleForPackaging:false}));
