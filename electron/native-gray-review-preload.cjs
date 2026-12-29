"use strict";
// Only these three local, read-only values cross the isolated main frame.
const {contextBridge,ipcRenderer}=require("electron");
const bridge=Object.freeze({
  getBackendPort:()=>ipcRenderer.invoke("gray-review:facade-port"),
  getNativeCapabilities:()=>ipcRenderer.invoke("gray-review:capabilities"),
  getAppVersion:()=>ipcRenderer.invoke("gray-review:version"),
});
if(process.isMainFrame===true)contextBridge.exposeInMainWorld("chatcoderAPI",bridge);
