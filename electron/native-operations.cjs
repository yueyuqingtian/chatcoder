"use strict";
// plan-align23-2 目录只作为进程工作目录传递，启动回执由系统进程事件确认。
const path=require("node:path");
const fs=require("node:fs");
function normalizeLocal(value){
  if(typeof value!=="string"||!path.isAbsolute(value)||/[\0-\x1f]/u.test(value)||
    (process.platform==="win32"&&(!/^[a-z]:[\\/]/i.test(value)||value.slice(2).includes(":"))))
    throw Error("请选择本地绝对路径");
  return path.normalize(value);
}
function existing(value){
  const file=normalizeLocal(value);
  const stat=fs.statSync(file);
  if(!stat.isFile()&&!stat.isDirectory())throw Error("目标不是文件或目录");
  return {file,folder:stat.isDirectory(),dir:stat.isDirectory()?file:path.dirname(file)};
}
function launch(exe,args,cwd,visible=false,spawn=require("node:child_process").spawn,extraEnv){
  if(!path.isAbsolute(exe)||process.platform==="win32"&&!/\.exe$/i.test(exe))
    return Promise.resolve({ok:false,error:"请指定应用程序可执行文件"});
  return new Promise(resolve=>{
    try{
      const env=extraEnv?{...process.env,...extraEnv}:process.env;
      const child=spawn(exe,args,{cwd,env,detached:true,windowsHide:!visible,shell:false,stdio:"ignore"});
      child.once("error",err=>resolve({ok:false,error:err.message}));
      child.once("spawn",()=>{child.unref();resolve({ok:true,launcher:exe});});
    }catch(err){resolve({ok:false,error:err.message});}
  });
}
async function terminal(dir,current=()=>true,run=launch){
  if(!current())return {ok:false,error:"窗口已关闭"};
  const targetDir=path.normalize(dir);
  if(process.platform==="win32"){
    const wt=process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,"Microsoft","WindowsApps","wt.exe");
    if(wt){
      // plan-fix24-7：Windows 11 的 WindowsApps\wt.exe 是应用执行别名，fs.statSync 会抛 EACCES 致 existsSync 为 false；
      // 跳过 existsSync 直接尝试启动并显式传 -d <父目录>，失败再回退可见的 PowerShell 窗口。
      const result=await run(wt,["-d",targetDir],targetDir,true);
      if(result.ok||!current())return result;
    }
    const psExe=path.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    // plan-fix24-7：不能直接 detached:true 拉起 powershell.exe（Windows 会附带 DETACHED_PROCESS 阻止创建控制台窗口）；
    // 通过 Start-Process 启动可见的新终端窗口，并用环境变量传目录避免特殊字符转义问题。
    return run(psExe,["-NoLogo","-NoProfile","-WindowStyle","Hidden","-Command",
      "Start-Process -FilePath 'powershell.exe' -WorkingDirectory $env:CHATCODER_TERM_DIR -ArgumentList '-NoLogo','-NoProfile','-NoExit'"],
      targetDir,false,undefined,{CHATCODER_TERM_DIR:targetDir});
  }
  if(process.platform==="darwin")return run("/usr/bin/open",["-a","Terminal",targetDir],targetDir,true);
  const exe=["/usr/bin/x-terminal-emulator","/usr/bin/gnome-terminal","/usr/bin/xterm"].find(x=>fs.existsSync(x));
  return exe?run(exe,[],targetDir,true):{ok:false,error:"未找到终端应用"};
}
function browserBoundary(host,electron){
  function current(event){
    const win=host.mainWindow, wc=win?.webContents;
    if(!wc||win.isDestroyed()||event.sender!==wc||!event.senderFrame||event.senderFrame!==wc.mainFrame)return;
    const frame=event.senderFrame;
    const same=host.allowedSender?host.captureSender?.(event,"index.html"):()=>true;
    if(!same?.())return;
    return ()=>host.mainWindow===win&&!win.isDestroyed()&&!wc.isDestroyed()&&frame===wc.mainFrame&&same();
  }
  function allowedGuest(wc){
    try{
      const owner=host.mainWindow;
      return !!wc&&!wc.isDestroyed()&&!!owner&&!owner.isDestroyed()&&wc.getType()==="webview"&&
        wc.hostWebContents===owner.webContents&&(!host.allowedSender||
          wc.session===electron.session.fromPartition("persist:native-browser")&&/^https?:\/\//i.test(wc.getURL()));
    }catch{return false;}
  }
  function target(event,id){
    const same=current(event);
    if(!same||!Number.isSafeInteger(id)||id<=0)return;
    const wc=electron.webContents.fromId(id);
    if(!allowedGuest(wc))return;
    const frame=wc.mainFrame,url=wc.getURL();
    return {wc,current:()=>same()&&allowedGuest(wc)&&wc.mainFrame===frame&&wc.getURL()===url&&electron.webContents.fromId(id)===wc};
  }
  return {current,allowedGuest,target};
}
module.exports={normalizeLocal,existing,launch,terminal,browserBoundary};
