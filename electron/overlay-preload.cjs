"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("overlayAPI", {
  setInteractive: (flag) => ipcRenderer.send("overlay:interactive", !!flag),
  sendAction: (action) => ipcRenderer.send("overlay:action", action || {}),
  transcribe: (payload) => ipcRenderer.invoke("overlay:transcribe", payload || {}),
  onState: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on("overlay:state", h);
    return () => ipcRenderer.removeListener("overlay:state", h);
  },
  onToggleVoice: (cb) => {
    const h = () => cb();
    ipcRenderer.on("overlay:toggle-voice", h);
    return () => ipcRenderer.removeListener("overlay:toggle-voice", h);
  },
  onVoicePrefs: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on("overlay:voice-prefs", h);
    return () => ipcRenderer.removeListener("overlay:voice-prefs", h);
  },
});
