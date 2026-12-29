// plan-flow22-1 用独立临时目录加载真实 Vue 组件，不启动生产桌面或真实后端。
import {build,loadConfigFromFile} from "vite";
import vue from "@vitejs/plugin-vue";
import {fileURLToPath} from "node:url";
import {join,resolve} from "node:path";
import {mkdtempSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
const root=fileURLToPath(new URL("../..",import.meta.url));
const dir=mkdtempSync(join(tmpdir(),"cc-flow22-ui-"));
console.log(dir);
const loaded=await loadConfigFromFile({command:"build",mode:"workbench"},join(root,"client/vite.native.config.ts"));
const resolver={name:"resolve-client",enforce:"pre",resolveId:loaded.config.plugins[0].resolveId};
await build({configFile:false,worker:{plugins:()=>[resolver]},define:loaded.config.define,root:join(root,"frontend"),base:"./",publicDir:false,plugins:[resolver,vue()],
  resolve:{alias:[
    {find:/^vue$/,replacement:resolve(root,"client/node_modules/vue/dist/vue.runtime.esm-bundler.js")},
    {find:/^naive-ui$/,replacement:resolve(root,"client/node_modules/naive-ui/es/index.mjs")},
    {find:/^@chatcoder\/shared$/,replacement:resolve(root,"packages/shared/src/index.ts")},
    {find:/^@chatcoder\/shared\/(.+)$/,replacement:resolve(root,"packages/shared/src/$1")},
    {find:/^@mermaid$/,replacement:resolve(root,"client/node_modules/mermaid/dist/mermaid.esm.min.mjs")}
  ]},build:{outDir:dir,emptyOutDir:false,minify:false,target:"esnext",cssCodeSplit:false,
    rollupOptions:{input:join(root,"frontend/tests/flow22-case.js"),output:{entryFileNames:"case.js",assetFileNames:"[name][extname]"}}}});
writeFileSync(join(dir,"index.html"),'<html lang="zh-CN"><meta charset="utf-8"><link href="style.css" rel="stylesheet"><div id="root"></div><script type="module" src="case.js"></script></html>');
// plan-flow22-1 让标注走桌面端真实访客和 IPC，独立分区仅可访问当次合成页。
writeFileSync(join(dir,"preload.cjs"),`
const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("chatcoderAPI",{
  browserAgentPrepare:id=>ipcRenderer.invoke("browserAgent:prepare",id),
  browserAgentExec:(id,op,args)=>ipcRenderer.invoke("browserAgent:exec",id,op,args),
});
contextBridge.exposeInMainWorld("fixture",{
  capture:name=>ipcRenderer.invoke("qa:capture",name),
  drag:(x,y,u,v)=>ipcRenderer.invoke("qa:drag",x,y,u,v),
  protect:flag=>ipcRenderer.invoke("qa:protect",flag),
  origin:process.argv.find(v=>v.startsWith("--sample-url=")).slice(13),
});
`);
writeFileSync(join(dir,"main.cjs"),`
const {app,BrowserWindow,ipcMain,session}=require("electron"),fs=require("node:fs"),path=require("node:path");
app.setPath("userData",path.join(__dirname,"profile"));
app.commandLine.appendSwitch("disable-background-networking");
app.whenReady().then(async()=>{
  const server=require("node:http").createServer((req,res)=>{
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
    res.end('<!doctype html><html><body style="margin:0;background:white"><div id="target" style="height:75px;background:#f6f8fb;padding-left:12px;line-height:75px">悬停区域</div><input type="password" style="display:block;height:45px"/><button id="second" style="height:40px;width:70%">第二处标注</button></body></html>');
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+server.address().port+"/";
  const partition=session.fromPartition("persist:native-browser");
  partition.webRequest.onBeforeRequest((r,cb)=>cb({cancel:!r.url.startsWith(url)}));
  session.defaultSession.webRequest.onBeforeRequest((r,cb)=>cb({cancel:! /^(file|blob|data):/.test(r.url)}));
  const w=new BrowserWindow({show:false,width:1280,height:820,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false,
    webviewTag:true,preload:path.join(__dirname,"preload.cjs"),additionalArguments:["--sample-url="+url]}});
  let protectedPage=false;
  const agent=require(${JSON.stringify(join(root,"electron/browser-agent.cjs"))})({getMainWindow:()=>w,log:console.log,logErr:console.error,
    browserVault:{isProtected:()=>protectedPage,isAgentGuest:()=>false}});
  agent.hookMainWindow(w.webContents);
  ipcMain.handle("qa:protect",(_,flag)=>{protectedPage=flag;});
  ipcMain.handle("qa:drag",async(e,x,y,u,v)=>{
    if(e.sender!==w.webContents)throw Error("仅允许本次测试窗口");
    const mouse=(type,a,b)=>w.webContents.sendInputEvent({type,x:Math.round(a),y:Math.round(b),button:"left",clickCount:1});
    mouse("mouseMove",x,y);
    mouse("mouseDown",x,y);
    mouse("mouseMove",u,v);
    mouse("mouseUp",u,v);
  });
  ipcMain.handle("qa:capture",async(e,name)=>{
    if(e.sender!==w.webContents||!/^[a-z]+$/.test(name))throw Error("无效截图名");
    fs.writeFileSync(path.join(__dirname,name+".png"),(await w.webContents.capturePage()).toPNG());
  });
  w.webContents.on("console-message",e=>console.log(e.message));
  await w.loadFile(path.join(__dirname,"index.html"));
  for(let n=0;n<350;n++){
    await new Promise(r=>setTimeout(r,100));
    let state=await w.webContents.executeJavaScript("window.qaState||''");
    if(state){
      fs.writeFileSync(path.join(__dirname,"view.png"),(await w.webContents.capturePage()).toPNG());
      console.log(state);
      app.exit(state==="PASS"?0:1);return;
    }
  }
  app.exit(2);
}).catch(err=>{console.error(err);app.exit(3)});
`);
const exe=join(root,"node_modules/electron/dist/electron.exe");
const r=spawnSync(exe,[join(dir,"main.cjs"),"--user-data-dir="+join(dir,"profile")],{windowsHide:true,timeout:45000,stdio:"inherit"});
process.exitCode=r.status??4;
