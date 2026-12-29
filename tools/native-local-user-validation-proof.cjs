"use strict";
// Exact inputs for the deliberately unqualified, build-only validation lane.
// No filesystem writes, product starts or fallback to release receipts here.
const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const WORKER="--stage-local-user-validation";
const GRAPH="desktop-vue-local-user-validation";
const QUALIFICATION="not_runtime_qualified";
const RUST="native-local-build-only";
const REPORT="native-local-user-validation-win-unpacked";
const BINARY="chatcoder-native/chatcoder-server-rs.exe";
const SHA=/^[a-f0-9]{64}$/;
const cleanPart=/^[^\x00-\x1f<>:"|?*\\/]+$/;
const hash=b=>crypto.createHash("sha256").update(b).digest("hex");
function relative(rel) {
  return typeof rel==="string"&&rel.length>0&&rel.length<450&&rel.split("/").every(n=>
    cleanPart.test(n)&&n!=="."&&n!==".."&&!/^[. ]|[. ]$/.test(n));
}
function exactFile(filename) {
  const st=fs.lstatSync(filename);
  assert(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1,"材料必须是独立普通文件");
  assert.equal(fs.realpathSync.native(filename).toLowerCase(),path.resolve(filename).toLowerCase(),"材料文件禁止链接");
  return st;
}
function exactDir(filename) {
  const st=fs.lstatSync(filename);
  assert(st.isDirectory()&&!st.isSymbolicLink(),"材料目录必须是普通目录");
  assert.equal(fs.realpathSync.native(filename).toLowerCase(),path.resolve(filename).toLowerCase(),"材料目录禁止链接");
}
function material(stage,parent,pattern) {
  assert(path.isAbsolute(parent)&&path.dirname(stage)===parent&&pattern.test(path.basename(stage)),"本地验证材料不在独立临时目录");
  exactDir(stage);
}
function filePin(root,rel) {
  assert(relative(rel),"材料路径不是安全相对路径");
  const file=path.join(root,...rel.split("/"));
  exactFile(file);
  return hash(fs.readFileSync(file));
}
function frontend(root,graph,review) {
  assert.equal(graph.qualification,QUALIFICATION);
  assert.equal(graph.kind,GRAPH);
  assert(Array.isArray(graph.files)&&graph.files.length>=3&&graph.files.length<=10000);
  const allowed=/^(?:(?:frontend|client|packages\/shared)\/src\/|frontend\/(?:index|pet|microapp)\.html$)/;
  assert.equal(review.qualification,QUALIFICATION);
  assert.equal(review.sourceCheckoutVerified,true);
  const names=new Set(), reported=[];
  for(const row of graph.files){
    assert(Array.isArray(row)&&row.length===2);
    const [rel,pin]=row;
    assert(relative(rel)&&allowed.test(rel)&&SHA.test(pin)&&!names.has(rel.toLowerCase()),"本地图含意外或重复模块");
    names.add(rel.toLowerCase());
    assert.equal(filePin(root,rel),pin,"本地 Vue 构建图与当前源码不同");
    if(/\.[cm]?[jt]s$/.test(rel)){
      const lines=fs.readFileSync(path.join(root,...rel.split("/")),"utf8").replace(/\r?\n$/,"").split(/\r?\n/).length;
      if(lines>800){
        assert(rel==="frontend/src/native/conversation.ts"&&lines<=1600,"本地 Vue 候选不接受未登记的尺寸例外");
        reported.push({file:rel,lines});
      }
    }
  }
  for(const f of ["index","microapp","pet"])assert(names.has("frontend/"+f+".html"),"本地图不含真实入口源码");
  assert.deepEqual(graph.sourceSizeExceptions,reported);
  assert.deepEqual(review.sourceSizeExceptions,reported);
}
function sourceListing(root) {
  const baseline=["package.json","server-rs/Cargo.toml","server-rs/Cargo.lock","server-rs/contracts.tsv"];
  function scan(rel,ext,depth=0){
    assert(depth<=12,"过深的 Rust 源目录");
    const dir=path.join(root,rel);
    exactDir(dir);
    for(const name of fs.readdirSync(dir)){
      assert(/^[\w.-]+$/.test(name)&&!name.startsWith("."));
      const child=rel+"/"+name, filename=path.join(root,...child.split("/"));
      const st=fs.lstatSync(filename);
      if(st.isDirectory()&&!st.isSymbolicLink())scan(child,ext,depth+1);
      else{
        assert(name.endsWith(ext),"Rust 构建源存在未识别文件");
        exactFile(filename);
        baseline.push(child);
      }
    }
  }
  scan("server-rs/src",".rs");
  scan("server-rs/sql",".sql");
  scan("server-rs/assets",".json");
  assert(!fs.existsSync(path.join(root,"server-rs","build.rs")),"Rust 根出现未登记构建脚本");
  assert(baseline.length<=10000);
  const rows=baseline.sort().map(rel=>filePin(root,rel)+"  "+rel+"\n");
  return {count:rows.length, bytes:Buffer.from(rows.join(""))};
}
function amd64(file) {
  const st=exactFile(file);
  assert(st.size>=512,"Rust EXE 不完整");
  const fd=fs.openSync(file,"r");
  try{
    const head=Buffer.alloc(64);
    assert.equal(fs.readSync(fd,head,0,head.length,0),head.length);
    assert.equal(head.readUInt16LE(0),0x5a4d);
    const off=head.readUInt32LE(60);
    assert(off>=64&&off<=st.size-26,"Rust PE 头损坏");
    const pe=Buffer.alloc(26);
    assert.equal(fs.readSync(fd,pe,0,pe.length,off),pe.length);
    assert.equal(pe.readUInt32LE(0),0x4550);
    assert.equal(pe.readUInt16LE(4),0x8664);
    assert((pe.readUInt16LE(22)&0x2002)===2,"Rust 条目不是 Windows x64 EXE");
    assert.equal(pe.readUInt16LE(24),0x20b);
  }finally{fs.closeSync(fd);}
}
function backend(root,dist,manifestPin,hashFile) {
  assert(SHA.test(manifestPin));
  const parent=path.dirname(dist), receipt=path.join(parent,"local-rust-build.json"), listing=path.join(parent,"local-rust-sources.sha256");
  exactFile(receipt);
  const manifest=fs.readFileSync(receipt);
  assert.equal(hash(manifest),manifestPin,"本地 Rust 编译收据不匹配");
  const api=JSON.parse(manifest);
  assert.equal(api.format,1);
  assert.equal(api.kind,RUST);
  assert.equal(api.qualification,QUALIFICATION);
  assert.equal(api.target,"x86_64-pc-windows-msvc");
  assert(SHA.test(api.source_fingerprint));
  assert.equal(api.manifest_sha256,api.source_fingerprint);
  assert.equal(api.producer_sha256,filePin(root,"tools/build-native-local-user-validation.cjs"),"本地 Rust 编译工具源码已变");
  assert.equal(api.cargo_lock_sha256,filePin(root,"server-rs/Cargo.lock"),"本地 Rust 依赖锁已变");
  assert(typeof api.toolchain?.id==="string"&&api.toolchain.id.length>0&&
    [api.toolchain.cargo_sha256,api.toolchain.rustc_sha256,api.toolchain.linker_sha256].every(v=>SHA.test(v)),
  "缺少本地编译器指纹");
  exactFile(listing);
  const {bytes,count}=sourceListing(root);
  assert.equal(api.source_count,count);
  assert.equal(hash(bytes),api.source_fingerprint);
  assert(fs.readFileSync(listing).equals(bytes),"当前 Rust 与本地编译时源码不同");
  assert.deepEqual(Object.keys(api.files),[BINARY]);
  assert(SHA.test(api.files[BINARY]));
  const exe=path.join(dist,...BINARY.split("/"));
  amd64(exe);
  assert.equal(hashFile(exe),api.files[BINARY],"本地 Rust EXE 不匹配");
  return {api,receipt,listing};
}
module.exports={WORKER,GRAPH,QUALIFICATION,RUST,REPORT,frontend,backend,material};
