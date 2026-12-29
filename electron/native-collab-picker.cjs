"use strict";
// plan-co2d-1 路径由当前主窗口单选，渲染进程不能指定程序、过滤器或调用参数。
const fs=require("node:fs/promises");
const path=require("node:path");
function installCollabPicker({ipcMain,dialog,captureMain,mainWindow,load,save}){
  const busy=new Set();
  for(const reset of [false,true]){
    ipcMain.handle(reset?"collab:resetProgram":"collab:chooseProgram",async(event,tool,...args)=>{
      const valid=captureMain(event),owner=mainWindow();
      const current=()=>valid?.()&&mainWindow()===owner&&!owner.isDestroyed();
      if(!current()||args.length||!["codex","antigravity"].includes(tool))return {status:"unsupported"};
      if(busy.has(tool))return {status:"cancelled"};
      busy.add(tool);
      try{
        const name=tool==="codex"?"codex":"agy";
        const previous=(await load())["collab_"+name+"_path"]||"";
        if(!current())return {status:"cancelled"};
        let target="";
        if(!reset){
          const windows=process.platform==="win32";
          const picked=await dialog.showOpenDialog(owner,{
            title:"选择 "+(tool==="codex"?"Codex":"Antigravity")+" 命令行程序",
            properties:["openFile"],defaultPath:previous?path.dirname(previous):undefined,
            filters:windows?[{name:"应用程序",extensions:["exe"]}]:[{name:"可执行文件",extensions:["*"]}],
          });
          if(!current()||picked.canceled)return {status:"cancelled"};
          if(picked.filePaths?.length!==1)return {status:"invalid"};
          const file=picked.filePaths[0];
          const expected=name+(windows?".exe":"");
          if(!path.isAbsolute(file)||path.basename(file).toLowerCase()!==expected||/[\x00-\x1f]/.test(file)
              ||!(await fs.lstat(file)).isFile())return {status:"invalid"};
          target=await fs.realpath(file);
          if(path.basename(target).toLowerCase()!==expected)return {status:"invalid"};
          if(!windows)await fs.access(target,fs.constants.X_OK);
        }
        if(!current())return {status:"cancelled"};
        const result=await save(tool,target,previous);
        return current()?result:{status:"cancelled"};
      }catch{return {status:"failed"};}
      finally{busy.delete(tool);}
    });
  }
}
module.exports={installCollabPicker};
