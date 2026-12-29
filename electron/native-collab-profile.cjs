"use strict";
// plan-co2d-1 先校验桌面包，再由 Rust 持有资料锁只读复制，旧目录始终可回退。
const fs=require("node:fs");
const path=require("node:path");
const {execFile}=require("node:child_process");
const {promisify}=require("node:util");
const {createHash}=require("node:crypto");
const next="rust-profile-collab-v2";
async function chooseProfile({home,exe,expected,dialog,owner}){
  const source=path.join(home,"rust-profile"),target=path.join(home,next);
  if(fs.existsSync(target)){
    if(!fs.lstatSync(target).isDirectory()||!fs.existsSync(path.join(target,"chatcoder.sqlite3")))throw Error("升级副本不完整，未启动，请核对独立资料目录");
    return next;
  }
  if(!fs.existsSync(path.join(source,"chatcoder.sqlite3")))return "rust-profile";
  const run=async flag=>{
    if(!/^[a-f0-9]{64}$/.test(expected)||!path.isAbsolute(exe)||path.basename(exe)!=="chatcoder-server-rs.exe"||
      fs.realpathSync.native(exe).toLowerCase()!==exe.toLowerCase()||
      createHash("sha256").update(fs.readFileSync(exe)).digest("hex")!==expected)throw Error("后端身份不匹配");
    const {stdout}=await promisify(execFile)(exe,[flag],{cwd:home,windowsHide:true,timeout:300000,maxBuffer:4096,
      env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,CHATCODER_DESKTOP_PROFILE:source}});
    return JSON.parse(stdout).state;
  };
  if(await run("--collab-profile-check")==="current")return "rust-profile";
  const choice=await dialog.showMessageBox(owner,{type:"question",title:"启用新版协作",message:"创建资料副本并启用新版协作？",
    detail:"将复制旧版 Rust 桌面资料，在副本中升级并核对数据。旧目录保留，之后的新消息只写入副本。选择稍后可继续使用原版协作。请先确认没有其他窗口正在使用这份资料。",
    buttons:["创建副本并使用","稍后"],defaultId:0,cancelId:1,noLink:true});
  if(choice.response!==0)return "rust-profile";
  if(await run("--collab-profile-copy")!=="copied")throw Error("资料副本未通过核对，原目录已保留");
  return next;
}
module.exports={chooseProfile};
