"use strict";
// plan-align23-2 微应用独立窗口无需访问主工作台的文件、终端、账号或插件设置。
const {ipcRenderer,contextBridge}=require("electron");
contextBridge.exposeInMainWorld("chatcoderAPI",{
  toggleMicroAppWindowFullscreen:()=>ipcRenderer.invoke("microapp:windowFullscreenToggle"),
  onMicroAppWindowFullscreen(cb){
    if(typeof cb!=="function")return ()=>{};
    const receive=(_event,enabled)=>cb(enabled===true);
    ipcRenderer.on("microapp:windowFullscreen",receive);
    return ()=>ipcRenderer.removeListener("microapp:windowFullscreen",receive);
  },
});
