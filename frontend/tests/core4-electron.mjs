// plan-core4-1228：用独立 Electron 分区与真实 webview 测试原语。仅允许本次随机端口的合成网页。
import {createRequire} from "node:module";
import {writeFileSync,readFileSync,mkdtempSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
const root=fileURLToPath(new URL("../..",import.meta.url));
const {build}=createRequire(import.meta.resolve("vite"))("esbuild");
const stage=join(root,"tmp/core4-1228");
const base=process.argv.includes("--baseline"),prefix=base?join(stage,"pre-control"):root;
const mode=base?"before":"after";
const dir=mkdtempSync(join(stage,"guest-"));
const asset=path=>readFileSync(join(prefix,"server-rs/assets",path),"utf8");
const kit=base?asset("browser-kit.js"):"(()=>{if(window.__ccKit?.v===10)return 'present';\n"+["browser-kit.js","browser-kit-targets.js","browser-kit-observe.js"].map(asset).join("\n")+"\nreturn 'installed';})()";
const version=+kit.match(/const V = (\d+)/)[1];
await build({entryPoints:[join(root,"frontend/tests/core4-browse.ts")],outfile:join(dir,"entry.js"),write:true,platform:"browser",
  format:"iife",bundle:true,target:"es2022",define:{__BASE__:JSON.stringify(base),__KIT__:JSON.stringify(kit),__VERSION__:String(version),"process.env.NODE_ENV":'"production"'},
  plugins:base?[{name:"frozen-original",setup(b){b.onLoad({filter:/browserHost\.ts$/},()=>({contents:readFileSync(join(prefix,"frontend/src/native/browserHost.ts"),"utf8"),loader:"ts",resolveDir:join(root,"frontend/src/native")}));}}]:[]});
writeFileSync(join(dir,"index.html"),'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; script-src &apos;self&apos;; style-src &apos;unsafe-inline&apos;; frame-src http://127.0.0.1:*"><body style="margin:0"><script src="./entry.js"></script></body></html>');
writeFileSync(join(dir,"preload.cjs"),`
const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("chatcoderAPI",{
  browserAgentPrepare:id=>ipcRenderer.invoke("browserAgent:prepare",id),
  browserAgentExec:(id,op,args)=>ipcRenderer.invoke("browserAgent:exec",id,op,args),
});
contextBridge.exposeInMainWorld("fixture",{origin:process.argv.find(v=>v.startsWith("--sample-url=")).slice(13)});
`);
writeFileSync(join(dir,"sample.html"),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本地审批测试</title>
<style>body{padding:30px;font:16px system-ui;color:#182e4e}input,button{font:inherit;padding:10px 18px;margin:7px;background:white;border:1px solid #b2c4df;border-radius:8px}#apply{background:#144388;color:white}#output{color:#0a7349;font-weight:bold}#list{display:grid;grid-template-columns:repeat(6,minmax(0,1fr))}#choices{background:white}</style>
<h2>报表工作台</h2>
<label>查找项目<input id="project" /></label>
<button id="expand">选择分类</button><span id="choices"></span>
<button id="apply">预览报表</button>
<button disabled id="disabled">已锁定</button>
<p id="output" aria-live="polite">待选择</p>
<div id="list"></div>
<script>
const field=document.querySelector("#project"),choices=document.querySelector("#choices"),out=document.querySelector("#output");
window.hit=[];window.ready=false;
document.querySelector("#expand").onclick=()=>{hit.push("expand");setTimeout(()=>{
const b=document.createElement("button");b.id="option";b.innerText="项目进度";b.onclick=()=>{hit.push("option");window.ready=true;out.innerText="分类已选";};choices.replaceChildren(b);},65);};
document.querySelector("#apply").onclick=()=>{hit.push("apply");out.innerText=window.ready&&field.value==="蓝图"?"报表就绪":"无效配置";};
for(let i=0;i<84;i++){const b=document.createElement("button");b.textContent="查看分项 "+(i+1);document.querySelector("#list").appendChild(b);}
</script></html>`);
writeFileSync(join(dir,"main.cjs"),`
const {app,BrowserWindow,session}=require("electron"),fs=require("node:fs"),path=require("node:path");
app.setPath("userData",path.join(__dirname,"profile"));
app.commandLine.appendSwitch("disable-background-networking");
app.whenReady().then(async()=>{
  const server=require("node:http").createServer((req,res)=>{
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
    res.end(fs.readFileSync(path.join(__dirname,"sample.html")));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+server.address().port+"/";
  session.fromPartition("persist:native-browser").webRequest.onBeforeRequest((r,cb)=>cb({cancel:!r.url.startsWith(url)}));
  session.defaultSession.webRequest.onBeforeRequest((r,cb)=>cb({cancel:! /^(file|blob|data):/.test(r.url)}));
  const w=new BrowserWindow({show:false,width:1100,height:760,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false,
    webviewTag:true,preload:path.join(__dirname,"preload.cjs"),additionalArguments:["--sample-url="+url]}});
  const agent=require(${JSON.stringify(join(prefix,"electron/browser-agent.cjs"))})({getMainWindow:()=>w,log:()=>{},logErr:console.error,
    browserVault:{isProtected:()=>false,isAgentGuest:()=>false}});
  agent.hookMainWindow(w.webContents);
  w.webContents.on("console-message",e=>console.log(e.message));
  await w.loadFile(path.join(__dirname,"index.html"));
  for(let n=0;n<500;n++){
    await new Promise(r=>setTimeout(r,100));
    const result=await w.webContents.executeJavaScript("window.resultQA||null");
    if(result){
      fs.writeFileSync(path.join(__dirname,"../browser-${mode}.png"),(await w.webContents.capturePage()).toPNG());
      fs.writeFileSync(path.join(__dirname,"../browser-${mode}.json"),JSON.stringify(result,null,2));
      console.log(JSON.stringify(result));app.exit(result.ok?0:1);return;
    }
  }
  app.exit(2);
}).catch(err=>{console.error(err);app.exit(3)});
`);
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
const result=spawnSync(join(root,"node_modules/electron/dist/electron.exe"),[join(dir,"main.cjs"),"--user-data-dir="+join(dir,"profile")],
  {windowsHide:true,timeout:65000,stdio:"inherit",env});
process.exitCode=result.status??4;
