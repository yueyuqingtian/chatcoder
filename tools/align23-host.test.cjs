"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const {EventEmitter}=require("node:events");
const {createHash}=require("node:crypto");
const ops=require("../electron/native-operations.cjs");
const {mountNative}=require("../electron/native-assets.cjs");

test("终端工作目录不经过命令文本，进程失败不能返回成功",async()=>{
  const dir=path.join(__dirname,"一个项目 & ' (附录) ; #");
  const calls=[];
  await ops.terminal(dir,()=>true,async(exe,args,cwd)=>{
    calls.push(exe);assert.equal(cwd,dir);
    if(process.platform==="win32")assert.equal(args.some(x=>x.includes(dir)),false);
    return {ok:true};
  });
  assert.equal(calls.length,1);
  const result=await ops.launch(path.resolve("fake.exe"),["file"],dir,false,(_file,_args,o)=>{
    assert.equal(o.shell,false);assert.equal(o.cwd,dir);
    const child=new EventEmitter();process.nextTick(()=>child.emit("error",Error("未启动")));return child;
  });
  assert.deepEqual(result,{ok:false,error:"未启动"});
  assert.throws(()=>ops.normalizeLocal("relative"));
});

test("浏览器截图与调用只认当前主文档的指定浏览器分区和来宾身份",()=>{
  const session={}, owner={mainFrame:{},isDestroyed:()=>false},win={webContents:owner,isDestroyed:()=>false};
  let guest={getURL:()=>"https://example.invalid",getType:()=>"webview",isDestroyed:()=>false,
    mainFrame:{},session,hostWebContents:owner};
  const source={sender:owner,senderFrame:owner.mainFrame};
  let live=true;
  const guard=ops.browserBoundary({mainWindow:win,allowedSender:()=>true,captureSender:()=>()=>live},
    {session:{fromPartition:name=>name==="persist:native-browser"?session:null},webContents:{fromId:()=>guest}});
  assert(!guard.target(source,null));
  assert(!guard.target({...source,senderFrame:{}},8));
  const before=guard.target(source,8);assert(before.current());
  guest.mainFrame={};assert(!before.current());
  const other=guard.target(source,8);guest={...guest};assert(!other.current());
  guest.session={};assert(!guard.target(source,8));
  guest.session=session;live=false;assert(!guard.target(source,8));
});

test("主窗口和两个独立分区执行权限决定，生产 CSP 只允许经核对的首屏脚本",async()=>{
  const lanes=new Map();
  function lane(name){
    let check,ask,handle;
    const obj={setPermissionCheckHandler(f){check=f;},setPermissionRequestHandler(f){ask=f;},
      protocol:{handle(_scheme,f){handle=f;}},webRequest:{onBeforeRequest(){},onBeforeSendHeaders(){}},
      verify(){assert.equal(check({},"camera"),false);let ok;ask({},"media",value=>ok=value);assert.equal(ok,false);},
      load:()=>handle({url:"chatcoder-ui://workspace/index.html",method:"GET"})};
    lanes.set(name,obj);return obj;
  }
  const frontend=path.resolve(__dirname,"../frontend");
  const ui=lane("default");
  mountNative({electron:{session:{defaultSession:ui,fromPartition:lane},net:{fetch:async()=>new Response("ok")}},
    runtime:{getPort:()=>31499},frontend});
  assert.equal(lanes.size,3);
  for(const item of lanes.values())item.verify();
  const csp=(await ui.load()).headers.get("Content-Security-Policy");
  const scripts=csp.split(";").find(x=>x.includes("script-src"));
  assert(!scripts.includes("unsafe-inline"));
  const html=fs.readFileSync(path.join(frontend,"index.html"),"utf8").replace(/\r\n?/g,"\n");
  for(const match of html.matchAll(/<script>([\s\S]+?)<\/script>/g)){
    assert(scripts.includes("sha256-"+createHash("sha256").update(match[1]).digest("base64")));
  }
});

test("微应用外壳仅暴露全屏调用与订阅",()=>{
  let bridge;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../electron/native-microapp-preload.cjs"),"utf8"),
    {require:id=>{assert.equal(id,"electron");return {contextBridge:{exposeInMainWorld:(_,value)=>{bridge=value;}}};}});
  assert.deepEqual(Object.keys(bridge).sort(),["onMicroAppWindowFullscreen","toggleMicroAppWindowFullscreen"]);
});
