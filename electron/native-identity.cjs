"use strict";
// 固定候选身份由封装清单决定，不能通过 argv 的路径、环境变量或渲染进程指定。
const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");
const modes=Object.freeze({
  // plan-r0108-1：正式发布通道沿用 v0.10.7 的 appId/productName，确保 NSIS GUID 一致、覆盖升级自动继承安装目录并启用自动更新。
  release:Object.freeze({profile:"release",appId:"com.chatcoder.desktop",name:"chatcoder",
    packageName:"chatcoder",isRelease:true}),
  un8:Object.freeze({profile:"native-un8-20261222-1140",appId:"com.chatcoder.native.un8r20261222a",
    name:"ChatCoder Native UN8",folder:"ChatCoder Native UN8 20261222-1140",packageName:"chatcoder-native-un8-20261222-1140",
    candidate:"chatcoder-native-un8-20261222-1140"}),
  preview:Object.freeze({profile:undefined,appId:"com.chatcoder.native",name:"ChatCoder Native",
    packageName:"chatcoder-vue-rust"}),
  daily:Object.freeze({profile:"daily-20261217a",flag:"--daily-20261217a",appId:"com.chatcoder.dailycandidate.20261217a",
    name:"ChatCoder Daily Candidate",folder:"ChatCoder Daily Candidate 20261217A",
    packageName:"chatcoder-daily-candidate-20261217a",candidate:"chatcoder-candidate-daily-20261217a"}),
  userValidation:Object.freeze({profile:"user-validation-20261218a",flag:"--user-validation-20261218a",
    appId:"com.chatcoder.uservalidation.20261218a",name:"ChatCoder User Validation",
    folder:"ChatCoder User Validation 20261218A",packageName:"chatcoder-user-validation-20261218a",
    candidate:"chatcoder-candidate-user-validation-20261218a"}),
  // The delivered local profile remains identifiable and statically verifiable, not a fresh build target.
  localUserValidation:Object.freeze({profile:"local-user-validation-20261218a",flag:"--local-user-validation-20261218a",
    appId:"com.chatcoder.localuservalidation.20261218a",name:"ChatCoder Local User Validation",
    folder:"ChatCoder Local User Validation 20261218A",packageName:"chatcoder-local-user-validation-20261218a",
    candidate:"chatcoder-local-candidate-user-validation-20261218a"}),
  localUserValidationNext:Object.freeze({profile:"local-user-validation-20261219b",flag:"--local-user-validation-20261219b",
    appId:"com.chatcoder.localuservalidation.20261219b",name:"ChatCoder Local User Validation",
    folder:"ChatCoder Local User Validation 20261219B",packageName:"chatcoder-local-user-validation-20261219b",
    candidate:"chatcoder-local-candidate-user-validation-20261219b"}),
});
function profileSpec(key){
  if(key===undefined)return modes.preview;
  const mode=Object.values(modes).find(spec=>spec.profile===key);
  if(!mode)throw Error("未知桌面数据档案");
  return mode;
}
function isLocalUserValidation(mode){
  return mode===modes.localUserValidation || mode===modes.localUserValidationNext;
}
function candidateMatches(mode, basename){
  // On Windows a different case can still address the same physical directory.
  // Only the selected named package may use its canonical reserved stage name.
  const reserved=Object.values(modes).find(spec=>spec.candidate===basename.toLowerCase());
  return reserved ? mode===reserved && basename===reserved.candidate : mode.candidate===undefined;
}
// plan-auth23-2 UN8 沿用首发档案标记，应用与后端本身仍由当前构建摘要核验。
function bindUn8Profile(parent){
  return bindDailyProfile(parent,{
    profile:modes.un8.profile,
    sourceSha256:"9c42830d81949fbe52e26127e999c99b0630aed4d35ecd940287b0849e60db2f",
    revision:"78d58543a1429e1894965dc2d7797cbecbbba5c0c4473fa9f864ab8cbc8d32bf",
  });
}
function bindDailyProfile(parent,meta){
  const spec=profileSpec(meta.profile);
  assert(spec.folder&&/^[a-f0-9]{64}$/.test(meta.sourceSha256)&&/^[a-f0-9]{64}$/.test(meta.revision));
  const base=fs.realpathSync.native(parent);
  assert.equal(base.toLowerCase(),path.resolve(parent).toLowerCase(),"独立档案根不能是链接");
  const folder=path.join(parent,spec.folder);
  const anchor=path.join(folder,"profile-identity.json");
  const bytes=Buffer.from(JSON.stringify({profile:spec.profile,revision:meta.revision,sourceSha256:meta.sourceSha256})+"\n");
  let first=false;
  try{fs.mkdirSync(folder);first=true;}
  catch(e){if(e.code!=="EEXIST")throw e;}
  const stat=fs.lstatSync(folder);
  assert(stat.isDirectory()&&!stat.isSymbolicLink());
  assert.equal(fs.realpathSync.native(folder).toLowerCase(),folder.toLowerCase(),"独立档案不能是链接");
  if(first)fs.writeFileSync(anchor,bytes,{flag:"wx"});
  let marker;
  try{marker=fs.lstatSync(anchor);}catch{throw Error("独立候选目录已有内容但未绑定此版本，停止启动");}
  assert(marker.isFile()&&!marker.isSymbolicLink()&&marker.nlink===1&&marker.size===bytes.length&&
    fs.readFileSync(anchor).equals(bytes),"独立候选档案身份不符，停止启动且不使用旧档");
  return folder;
}
module.exports={bindUn8Profile,modes,profileSpec,isLocalUserValidation,candidateMatches,bindDailyProfile};
