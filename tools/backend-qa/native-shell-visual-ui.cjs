"use strict";

// RC4 visual fixture. Fixed local JSON for views only, no Rust, repo, app
// invocation, model, real user profile, or outbound service. Browser guards
// narrow the app lane; an independently verified process-tree egress fence
// and private TEMP ACL are still mandatory for the supervisor.
const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
// Compare physical release bytes in both the supervisor and Electron child.
// Electron otherwise treats default_app.asar as a virtual directory.
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const ROOT = path.resolve(__dirname, "..", "..");
const STAGE = path.join(ROOT, ".pack-chatcoder-dec22-20261222-0248-rc1", "vue-rc4");
const DIST = path.join(STAGE, "dist");
const EXE = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const MOUNT = path.join(ROOT, "electron", "native-assets.cjs");
const hostImports=Object.freeze({
  "native-runtime.cjs":"b6b501789d24faa5dfffd4c1bb06fe881314f06929c892ed4b2d278ecd80bd38",
  "native-project-source.cjs":"03dea57286cc938de907fd51c26dbbbf32fc442affd96552e3d4e760a9ed5b5b",
  "native-workbench-pipe.cjs":"6973e25c580ba273afe5b180fc56ac6ccdb8b313bdf7322fa51929198555c0aa",
});
const PRELOAD = path.join(ROOT, "electron", "preload.cjs");
const GRAPH = path.join(STAGE, "native-graph.json");
const self = path.join(__dirname, "native-shell-visual-ui.cjs");
const HASH = Object.freeze({
  exe: "bd14928e0728366fd3f41499cb398ff3f4304dab259a3e605077899a6f8c748e",
  electronTree: "09f23e9ff8cc5ae05f43214ddc63b2d021d3d45d5cf2deff254478db1def0306",
  mount: "be3bc1901b07578e7d355fc3f5deaaa93c3d27cebf5a0981533fdf584fa8ed97",
  preload: "ec1d75bf0892088eb035f75a1a5c805f6636566fa58d31434253dfc2e4b0c5f5",
  graph: "def2ddf533e6eca0e3860fd212619e74dfdbb0c0efb8dd0e55dea2d1c579b1e8",
  index: "34e4b91b2d4be877c8894b7dc8adc6910c6aed7bb3f47f659282cd85626bb68a",
  source: "ec7ce399c1f9e586f56c4ea12ff7e183de5fdbc6f0e9a14e588773e5658b9afd",
  tree: "5898043e476a9263f6dfa74e9ea59fe17fb2438013e4dde3dbe5855f65fb7806",
});
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const lc = v => v.toLowerCase();
const eq = (a,b) => lc(a) === lc(b);
const isBelow = (a,b) => {
  const rel = path.relative(b,a);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};
function exact(p, kind) {
  assert(typeof p === "string" && /^[a-z]:\\[^\\]/i.test(p) && eq(path.resolve(p),p), "expected canonical drive path");
  assert(eq(fs.realpathSync.native(p),p), "fixture path is redirected");
  for(let at=p;path.dirname(at)!==at;at=path.dirname(at))assert(!fs.lstatSync(at).isSymbolicLink(),"redirected ancestor");
  const st=fs.lstatSync(p);
  assert(kind==="file"?st.isFile():st.isDirectory(),"fixture path kind");
  return p;
}
const checked = (p,h) => assert.equal(digest(fs.readFileSync(exact(p,"file"))),h,"fixture bytes changed: "+path.basename(p));
function verify() {
  assert(process.platform==="win32" && eq(ROOT,"D:\\myProject\\chatcoder"),"wrong host checkout");
  exact(self,"file");
  checked(EXE,HASH.exe);checked(MOUNT,HASH.mount);checked(PRELOAD,HASH.preload);checked(GRAPH,HASH.graph);
  for(const [name,h] of Object.entries(hostImports))checked(path.join(ROOT,"electron",name),h);
  checked(path.join(DIST,"index.html"),HASH.index);
  const graph=JSON.parse(fs.readFileSync(GRAPH,"utf8"));
  assert.equal(graph.sourceSha256,HASH.source);assert.deepEqual(graph.react,[]);
  function tree(root,count,expected) {
    const rows=[];
    function walk(dir) {
    exact(dir,"dir");
    for(const n of fs.readdirSync(dir)) {
      const p=path.join(dir,n),st=fs.lstatSync(p);
      assert(!st.isSymbolicLink(),"fixture asset links are forbidden");
      if(st.isDirectory())walk(p);
      else {
        exact(p,"file");
        rows.push([path.relative(root,p).split(path.sep).join("/"),digest(fs.readFileSync(p))]);
      }
    }
    }
    walk(root);rows.sort(([a],[b])=>a===b?0:a<b?-1:1);
    assert.equal(rows.length,count);
    assert.equal(digest(rows.map(([n,h])=>n+"\0"+h+"\n").join("")),expected,"frozen tree changed");
  }
  tree(DIST,601,HASH.tree);
  tree(path.dirname(EXE),73,HASH.electronTree);
}
function privateTemp() {
  const t=exact(process.env.TEMP,"dir");
  assert(eq(t,exact(process.env.TMP,"dir"))&&eq(t,exact(os.tmpdir(),"dir")));
  assert.equal(lc(path.basename(t)),"chatcoder-dec22-isolated","requires private supervised fixture TEMP");
  assert(!eq(t,ROOT)&&!isBelow(t,ROOT)&&!isBelow(ROOT,t),"fixture TEMP overlaps checkout");
  return t;
}
const childFlag="--dec22-shell-visual-child";
const resolver="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost";
const switches=["disable-background-networking","disable-component-update","disable-sync","no-first-run",
  "no-proxy-server","disable-quic","force-webrtc-ip-handling-policy=disable_non_proxied_udp","host-resolver-rules="+resolver];
function parent() {
  assert(require.main===module&&process.argv.length===2,"no CLI overrides");
  verify();
  const t=privateTemp(), home=exact(fs.mkdtempSync(path.join(t,"dec22-shell-visual-")),"dir");
  assert(eq(path.dirname(home),t));
  const mkdir=n=>{
    assert(/^[a-z][a-z-]*$/.test(n),"expected fixed child directory name");
    const dst=path.join(home,n);
    assert(eq(path.dirname(dst),home),"fixture subdirectory escaped its root");
    fs.mkdirSync(dst);
    return exact(dst,"dir");
  };
  const windows=exact("C:\\Windows","dir");
  const env={SystemRoot:windows,WINDIR:windows,PATH:mkdir("empty-path"),
    TEMP:home,TMP:home,HOME:mkdir("home"),USERPROFILE:mkdir("user"),APPDATA:mkdir("appdata"),
    LOCALAPPDATA:mkdir("local"),DEC22_VISUAL_PARENT:t};
  const child=spawn(EXE,[self,...switches.map(x=>"--"+x),"--user-data-dir="+mkdir("chromium"),childFlag],
    {cwd:home,env,windowsHide:true,stdio:"inherit"});
  const timer=setTimeout(()=>{
    console.error("HOLD: isolated visual fixture exceeded its deadline");
    if(child.exitCode===null&&child.signalCode===null)child.kill();
  },95_000);
  child.once("error",()=>{clearTimeout(timer);process.exitCode=1;});
  child.once("exit",code=>{clearTimeout(timer);process.exitCode=code??1;});
}

const date="2026-12-21T19:00:00Z";
const projects=[11,12,13].map((id,i)=>({id,name:["Fixture Alpha","Fixture Beta","Fixture Archive"][i],
  path:"Q:/__dec22_visual_display_only__/"+id,icon:"folder",archived:id===13,pinned:false,
  rules_docs:null,auto_scan_rules:false,created_at:date,updated_at:date}));
const sessions=projects.map((p,i)=>({id:31+i,project_id:p.id,title:
  ["Fixture Git Session","Fixture Neighbor","Fixture Archived Session"][i],
  status:p.archived?"archived":"active",model_id:null,created_at:date,updated_at:date,
  side_kind:null,side_parent_id:null,has_running:false,permission_mode:"readonly",approval_mode:"ask"}));
const repo={rel:"",name:"Synthetic root (no Git repository)",branch:"fixture-main",oid:"1".repeat(40),
  detached:false,ahead:0,behind:0,files:0,additions:0,deletions:0};
const branches={
  local:[{name:"fixture-main",current:true,date},{name:"fixture-local",current:false,date}],
  remote:[{name:"origin/HEAD",date},{name:"origin/fixture-main",date},{name:"origin/fixture-remote",date}],
};
const page={items:[],has_before:false,has_after:false,before_id:null,after_id:null,revision:0,boundary_turn_ids:[]};
const globals={tool_card_default_form:"expanded",tool_card_section_defaults:{git:true}};
const empty=new Set(["/api/models","/api/providers","/api/skills","/api/sessions/subsession-index","/api/sessions/31/side-sessions",
  "/api/turns/sessions/31","/api/turns/sessions/31/tasks","/api/turns/sessions/31/subagents",
  "/api/sessions/31/workflows","/api/approvals/pending","/api/sessions/unread"]);
const sockets=new Set(["/ws/global","/ws/sessions/31"]);
const pairs=q=>[...q.entries()].sort((a,b)=>a[0].localeCompare(b[0]));
function data(u) {
  const q=u.searchParams,p=u.pathname;
  if(p==="/api/projects"){
    assert(q.size===0||q.size===1&&q.get("include_archived")==="true");
    return q.size?projects:projects.slice(0,2);
  }
  if(p==="/api/sessions"){
    if(q.has("archived_only")){
      assert.deepEqual(pairs(q),[["archived_only","true"],["include_archived","true"]]);return [sessions[2]];
    }
    assert(q.size===0||q.size===1&&["11","12"].includes(q.get("project_id")));
    return sessions.filter(s=>s.status==="active"&&(!q.size||String(s.project_id)===q.get("project_id")));
  }
  if(p==="/api/sessions/31"){assert.equal(q.size,0);return sessions[0];}
  if(p==="/api/settings/global")return globals;
  if(p==="/api/usage/stats")return {daily_all:[],daily:[],models:[],total:{},summary:{}};
  if(p==="/api/git/diff-stat"||p==="/api/git/branches"){
    assert.deepEqual(pairs(q),[["project_id","11"],["session_id","31"]]);
    return p.endsWith("diff-stat")?{files:0,additions:0,deletions:0,repos:[repo]}:branches;
  }
  if(p==="/api/turns/sessions/31/messages/page"){
    assert([...q].every(([k,v])=>k==="limit"&&/^\d{1,3}$/.test(v)));
    return page;
  }
  if(p==="/api/sessions/31/bg-processes")return {items:[]};
  if(empty.has(p))return [];
}
function localPort(origin) {
  const key=randomBytes(32).toString("hex"), reads=[], denials=[], attempts=[], socketRefusals=[];
  let port=0,batches=0;
  const write=(res,status,data)=>{
    res.writeHead(status,{"access-control-allow-origin":origin,"access-control-allow-methods":"GET,POST,OPTIONS",
      "access-control-allow-headers":"content-type,x-chatcoder-desktop,x-chatcoder-snapshot",
      "content-type":"application/json","cache-control":"no-store"});
    res.end(JSON.stringify(data));
  };
  function loop(req) {
    assert(req.socket.remoteAddress==="127.0.0.1"&&req.socket.localAddress==="127.0.0.1"&&
      req.socket.localPort===port&&req.headers.host==="127.0.0.1:"+port);
    assert(!Object.keys(req.headers).some(k=>k.startsWith("x-forwarded-")));
    assert(!req.headers.forwarded&&!req.headers.authorization&&!req.headers.cookie&&!req.headers["proxy-authorization"]);
    assert(typeof req.url==="string"&&/^\/(?:api|ws)\//.test(req.url)&&req.url.length<2048);
    const u=new URL(req.url,"http://127.0.0.1:"+port);
    assert(!u.username&&!u.password&&!u.hash&&u.hostname==="127.0.0.1"&&u.port===String(port));
    // Some Chromium same-host requests (including WS) may carry no origin;
    // the duplicated host/token checks are always applied to actual reads.
    assert(req.headers.origin===undefined||req.headers.origin===origin);
    return u;
  }
  function consume(u) {
    const out=data(u);
    if(out!==undefined)reads.push([u.pathname,u.search]);
    else denials.push(["unknown-read-not-forwarded",u.pathname]);
    assert(reads.length<=256&&denials.length<=128,"fixture request limit");
    return out;
  }
  const srv=http.createServer({requestTimeout:7000,maxHeaderSize:8192},async(req,res)=>{
    try{
      const u=loop(req);
      if(req.method==="OPTIONS"){
        assert.equal(req.headers.origin,origin);
        assert(["GET","POST"].includes(req.headers["access-control-request-method"]));
        if(req.headers["access-control-request-method"]==="POST")assert(u.pathname==="/api/batch"&&!u.search);
        return write(res,200,{});
      }
      assert.equal(req.headers["x-chatcoder-desktop"],key);
      if(req.method==="GET"&&u.pathname.startsWith("/api/")){
        const v=consume(u);
        return write(res,v===undefined?404:200,v??{error:{code:"fixture_read_unavailable"}});
      }
      if(req.method==="POST"&&u.pathname==="/api/batch"&&!u.search){
        assert.equal(req.headers["content-type"]?.split(";")[0],"application/json");
        const parts=[];let size=0;
        for await (const b of req){size+=b.length;assert(size<=8192);parts.push(b);}
        const request=JSON.parse(Buffer.concat(parts).toString("utf8"));
        assert(request&&Object.keys(request).length===1&&Array.isArray(request.requests)&&request.requests.length<=12);
        const ids=new Set();
        const results=request.requests.map(item=>{
          assert(item&&Object.keys(item).every(k=>["id","path","query"].includes(k)));
          assert(typeof item.id==="string"&&/^\d{1,2}$/.test(item.id)&&!ids.has(item.id));
          ids.add(item.id);
          assert(typeof item.path==="string"&&/^\/api\/[a-z][a-z0-9/-]{0,100}$/.test(item.path));
          const target=new URL(item.path,"http://127.0.0.1:"+port);
          if(item.query!==undefined){
            assert(item.query&&typeof item.query==="object"&&!Array.isArray(item.query)&&Object.keys(item.query).length<=5);
            for(const [k,v] of Object.entries(item.query)){
              assert(/^[a-z_]{1,30}$/.test(k)&&typeof v==="string"&&/^[a-zA-Z0-9_-]{1,40}$/.test(v));
              target.searchParams.set(k,v);
            }
          }
          const out=consume(target);
          return out===undefined?{id:item.id,status:404,ok:false,error:{code:"fixture_read_unavailable"}}:
            {id:item.id,status:200,ok:true,body:out};
        });
        batches++;return write(res,200,{results});
      }
      attempts.push([req.method,u.pathname]);return write(res,405,{error:{code:"fixture_mutation_forbidden"}});
    }catch{
      attempts.push(["boundary-rejected"]);
      if(!res.headersSent)write(res,403,{error:{code:"fixture_boundary"}});
      else res.destroy();
    }
  });
  srv.on("upgrade",(req,socket)=>{
    try {
      const u=loop(req);
      assert(req.method==="GET"&&!u.search&&sockets.has(u.pathname));
      assert.equal(req.headers["x-chatcoder-desktop"],key);
      socketRefusals.push(u.pathname);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }catch{attempts.push(["unpermitted-ws"]);socket.destroy();}
  });
  return {reads,denials,attempts,socketRefusals,batches:()=>batches,
    runtime:{getPort:()=>port,headers:()=>({"x-chatcoder-desktop":key})},
    async start(){srv.listen(0,"127.0.0.1");await once(srv,"listening");port=srv.address().port;},
    async stop(){srv.closeAllConnections();if(srv.listening)await new Promise(resolve=>srv.close(resolve));}};
}

const needFolder="M2.5 6.5a2.5 2.5 0 0 1 2.5-2.5h4l3 3h7A2.5 2.5 0 0 1 21.5 9.5V17a3 3 0 0 1-3 3h-13a3 3 0 0 1-3-3Z";
const needMessage="M8 20l-5 2 1.3-5A9.3 9.3 0 1 1 8 20ZM8.5 10h7M8.5 14h4";
const shellSel=".wb-shell[data-native-shell=vue]";
const projectSel=".wb-home .es-sub-ws .desk-project-picker";
const menuSel=".desk-project-pop .cc-ws-pop";
const archSel=".sb-archived-toggle";
const headingSel=".titlebar-folder-combo";
const gitSel=".tcard-shell .tcard-branch-row";
const branchSel=".cc-session-branches[role=dialog]";
async function checkViews(win,origin,result) {
  const wc=win.webContents,cd=wc.debugger,url=origin+"/index.html";
  cd.attach("1.3");
  const active=()=>!win.isDestroyed()&&!win.isVisible()&&win.webContents===wc&&wc.getURL()===url&&
    !wc.isOffscreen()&&wc.getType()==="window"&&cd.isAttached();
  const cmd=(method,args={})=>{assert(active(),"fixture document identity changed");return cd.sendCommand(method,args);};
  const run=(fn,...args)=>{
    assert(active(),"fixture document identity changed");
    const code="("+fn.toString()+")(..."+JSON.stringify(args)+")";
    return wc.executeJavaScript(code,false);
  };
  let inputId=0;
  async function maybe(label,fn,attempts=115){
    for(let i=0;i<attempts;i++){const x=await fn();if(x)return x;await delay(55);}
    throw Error("HOLD: "+label+" not observed");
  }
  const visible=selector=>run(sel=>Array.from(document.querySelectorAll(sel)).some(e=>{
    const r=e.getBoundingClientRect(),s=getComputedStyle(e);
    return r.width>1&&r.height>1&&s.visibility==="visible"&&!e.closest("[inert],[hidden]");
  }),selector);
  const ready=selector=>maybe(selector,()=>visible(selector));
  const settledClosed=selector=>maybe(selector+" closure",async()=>!await visible(selector));
  const exactFocus=selector=>run(sel=>document.hasFocus()&&document.visibilityState==="visible"&&document.activeElement?.matches(sel),selector);
  const focusState=sel=>run(selector=>({
    documentFocused:document.hasFocus(),visibility:document.visibilityState,
    inputActive:!!document.activeElement?.matches(selector),activeTag:document.activeElement?.tagName??null,
  }),sel);
  async function click(selector,branchLabel=null){
    const watchId=++inputId;
    try{
      let point=await maybe(selector+" unique hit-test",()=>run((sel,id,label)=>{
        const matches=[...document.querySelectorAll(sel)].filter(e=>label===null||
          (e.matches('button[aria-haspopup="listbox"][aria-expanded="false"]')&&
            e.querySelector(".tcard-row-text")?.textContent.trim()===label));
        if(label!==null&&matches.length!==1)return null;
        const eligible=e=>e.isConnected&&!e.matches("[disabled],[aria-disabled=true]")&&
          !e.closest("[hidden],[inert]")&&getComputedStyle(e).visibility==="visible";
        function hit(e,x,y){return eligible(e)&&e.contains(document.elementFromPoint(x,y));}
        function position(e){
          if(!eligible(e))return null;
          const r=e.getBoundingClientRect();
          if(r.width<=1||r.height<=1)return null;
          const l=Math.max(1,r.left),t=Math.max(1,r.top),rr=Math.min(innerWidth-1,r.right),bb=Math.min(innerHeight-1,r.bottom);
          if(rr-l<2||bb-t<2)return null;
          for(const [u,v] of [[.5,.5],[.25,.5],[.75,.5],[.5,.33],[.5,.67]]){
            const x=Math.round(l+(rr-l)*u),y=Math.round(t+(bb-t)*v);
            if(hit(e,x,y))return {x,y};
          }
          return null;
        }
        for(const dest of matches){
          const point=position(dest);
          if(!point)continue;
          const same=()=>{
            if(label===null)return dest.matches(sel);
            const fresh=[...document.querySelectorAll(sel)].filter(e=>
              e.matches('button[aria-haspopup="listbox"][aria-expanded="false"]')&&
              e.querySelector(".tcard-row-text")?.textContent.trim()===label);
            return fresh.length===1&&fresh[0]===dest;
          };
          const prior=globalThis.__dec22VisualClick;
          if(prior)prior.stop();
          const input=new AbortController(),events=[];
          for(const name of ["pointerdown","pointerup","click"]){
            document.addEventListener(name,e=>{
              if(e.isTrusted&&dest.isConnected&&dest.contains(e.target)&&events.length<8)events.push(e.type);
            },{capture:true,passive:true,signal:input.signal});
          }
          const timer=setTimeout(()=>input.abort(),3000);
          globalThis.__dec22VisualClick={id,events,
            at:(x,y)=>same()&&hit(dest,x,y),position:()=>same()?position(dest):null,
            stop(){clearTimeout(timer);input.abort();}};
          return point;
        }
        return null;
      },selector,watchId,branchLabel));
      let confirmed=false;
      for(let i=0;i<(branchLabel===null?1:4);i++){
        await cmd("Input.dispatchMouseEvent",{type:"mouseMoved",...point,button:"none",buttons:0});
        const after=await run((id,{x,y})=>{
          const t=globalThis.__dec22VisualClick;
          return t?.id===id?{sameHit:t.at(x,y),next:t.position()}:null;
        },watchId,point);
        if(after?.sameHit){confirmed=true;break;}
        if(!after?.next)break;
        point=after.next;
      }
      assert(confirmed,"fixture hover lost the same selected control");
      await cmd("Input.dispatchMouseEvent",{type:"mousePressed",...point,button:"left",buttons:1,clickCount:1});
      await cmd("Input.dispatchMouseEvent",{type:"mouseReleased",...point,button:"left",buttons:0,clickCount:1});
      const actions=await maybe("trusted click on "+selector,()=>run(id=>{
        const t=globalThis.__dec22VisualClick;
        return t?.id===id&&t.events.includes("click")?t.events.slice():null;
      },watchId),35);
      assert.deepEqual(actions,["pointerdown","pointerup","click"]);
      (result.trustedClicks??=[]).push({selector,actions});
    }finally{
      if(active())await run(id=>{
        const t=globalThis.__dec22VisualClick;
        if(t?.id===id){t.stop();delete globalThis.__dec22VisualClick;}
      },watchId).catch(()=>{});
    }
  }
  async function key(name){
    assert(await run(()=>document.hasFocus()&&document.visibilityState==="visible"),"HOLD: no real document keyboard focus");
    assert(name==="Escape");
    const event={key:name,code:name,windowsVirtualKeyCode:27,nativeVirtualKeyCode:27};
    await cmd("Input.dispatchKeyEvent",{type:"rawKeyDown",...event});
    await cmd("Input.dispatchKeyEvent",{type:"keyUp",...event});
  }
  function geometry(pop,anchor){
    return run((p,a)=>{
      const e=document.querySelector(p),k=document.querySelector(a);
      const box=t=>{const r=t.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom];};
      const card=k?.closest(".tcard-shell");
      return e&&k&&{overlay:box(e),control:box(k),card:card?box(card):null,
        viewport:[innerWidth,innerHeight],dpr:devicePixelRatio};
    },pop,anchor);
  }
  function bounded(row){
    assert(row&&row.overlay.length===4&&row.overlay.every(Number.isFinite));
    const [l,t,r,b]=row.overlay,[w,h]=row.viewport;
    assert(l>=-1&&t>=-1&&r<=w+1&&b<=h+1&&l<r&&t<b,"overlay out of visible window");
  }
  function nonOverlap(box,other){
    const [l,t,r,b]=box,[x,y,X,Y]=other;
    return r<=x+1||X<=l+1||b<=y+1||Y<=t+1;
  }
  const activeProject=".sb-project[data-project-id='11']";
  const status=result.cases={};
  let phase=0;
  async function stage(name,inspect){
    try{
      if(phase++){
        win.setContentSize(1516,864);
        await win.loadURL(url);
        if(!cd.isAttached())cd.attach("1.3");
      }
      await cmd("Emulation.setFocusEmulationEnabled",{enabled:true});
      await maybe("hidden native document focus",()=>run(()=>document.hasFocus()&&document.visibilityState==="visible"),65);
      await ready(shellSel+"[data-route=home]");
      await maybe("fixed fixture projects committed to Vue",()=>run((a,b)=>{
        const p=document.querySelector(a),q=document.querySelector(b);
        return p?.textContent.trim()==="Fixture Alpha"&&q?.textContent.includes("Fixture Alpha")&&
          !p?.closest("[hidden],[inert]");
      },projectSel,activeProject));
      await inspect();
      status[name]={passed:true};
    }catch(e){status[name]={passed:false,reason:String(e.message).slice(0,260)};}
  }
  try{
    await stage("archive",async()=>{
      const activeGlyph=await run(sel=>document.querySelector(sel+" .proj-ic path")?.getAttribute("d"),activeProject);
      assert.equal(activeGlyph,needFolder);
      await click(archSel);
      const oldRow=".sb-archived-row[data-session-id='33'][data-project-id='13']";
      await ready(oldRow);
      const archived=await run(row=>{
        const e=document.querySelector(row),all=[...document.querySelectorAll(".sb-archived-project")];
        const group=all.find(n=>n.querySelector(".sb-archived-project-name")?.textContent.trim()==="Fixture Archive");
        let prior=e.previousElementSibling;while(prior&&!prior.matches(".sb-archived-project"))prior=prior.previousElementSibling;
        return {group:group?.textContent.trim(),child:e.querySelector(".sb-session-title")?.textContent.trim(),
          owner:prior===group,groupGlyph:group?.querySelector(".proj-ic path")?.getAttribute("d"),
          childGlyph:e.querySelector(".sb-session-slot .proj-ic path")?.getAttribute("d")};
      },oldRow);
      assert(archived.owner&&archived.group.startsWith("Fixture Archive")&&archived.child==="Fixture Archived Session");
      assert.equal(archived.groupGlyph,needFolder);
      assert.equal(archived.childGlyph,needMessage);
      await click(archSel);await settledClosed(oldRow);
      result.archive={archivedProject:13,archivedSession:33,groupGlyph:digest(archived.groupGlyph),
        sessionGlyph:digest(archived.childGlyph),normalProjectGlyph:digest(activeGlyph),restoreInvoked:false};
    });
    await stage("git",async()=>{
      const session=".sb-session[data-session-id='31'] .desk-open";
      if(!await visible(session))await click(activeProject+" .sb-project-name[aria-expanded='false']");
      await click(session);
      await ready(shellSel+"[data-route=chat]");
      async function branch(large){
        const cap=".tcard-capsule";
        await maybe("actual Git card",async()=>await visible(gitSel)||await visible(cap));
        if(!await visible(gitSel))await click(cap);
        await click(gitSel,"fixture-main");await ready(branchSel);
        await maybe("scoped local and remote branch list",()=>run(sel=>{
          const rows=[...document.querySelectorAll(sel+" [role=option]")];
          return rows.length===3&&rows[0].textContent.trim()==="fixture-main"&&rows[0].getAttribute("aria-selected")==="true"&&
            rows[0].disabled&&rows.slice(1).map(e=>e.textContent.trim()).join("|")==="fixture-local|origin/fixture-remote";
        },branchSel));
        await delay(240);
        const geo=await geometry(branchSel,gitSel);
        bounded(geo);
        assert(geo.card&&nonOverlap(geo.overlay,geo.control),"branch popup obscures its trigger");
        if(large)assert(geo.card[0]>=326&&geo.overlay[2]<=geo.card[0]+1,"wide menu must be left of card");
        else assert(nonOverlap(geo.overlay,geo.card)||geo.overlay[1]>=geo.control[3]-1,"unsafe narrow card overlap");
        const receipt=result[large?"gitWide":"gitNarrow"]={
          ...geo,placement:geo.overlay[2]<=geo.card[0]+1?"left":geo.overlay[0]>=geo.card[2]-1?"right":"below",
          scopedOptions:true,escapeClosed:false,triggerFocusRestored:false,
        };
        await key("Escape");await settledClosed(branchSel);receipt.escapeClosed=true;
        await maybe("restore branch trigger focus",()=>exactFocus(gitSel));receipt.triggerFocusRestored=true;
      }
      await branch(true);
      win.setContentSize(700,700);
      await maybe("real narrow Electron size",()=>run(()=>innerWidth===700));
      await branch(false);
    });
    await stage("appIcons",async()=>{
      await click(headingSel);
      const options=await maybe("three app menu glyphs",()=>run(()=>{
        const menus=[...document.querySelectorAll(".n-dropdown-menu")].filter(e=>e.getBoundingClientRect().height>1&&getComputedStyle(e).visibility==="visible");
        const wanted=["资源管理器","VS Code","Windows 终端"];
        for(const menu of menus){
          const rows=[...menu.querySelectorAll(".n-dropdown-option-body")].map(e=>({
            label:e.querySelector(".n-dropdown-option-body__label")?.textContent.trim(),
            svg:e.querySelector(".n-dropdown-option-body__prefix svg")?.getAttribute("viewBox"),
            paths:[...e.querySelectorAll(".n-dropdown-option-body__prefix svg path")].map(p=>[p.getAttribute("fill"),p.getAttribute("d")]),
          }));
          if(rows.map(r=>r.label).join("|")===wanted.join("|"))return rows;
        }
      }));
      assert(options.every(r=>r.svg==="0 0 24 24"&&r.paths.length===3&&r.paths.every(([c,d])=>c&&d)));
      assert.deepEqual(options.map(r=>r.paths[0][0]),["#F5BA31","#0066B8","#1C1C1C"]);
      assert.equal(new Set(options.map(r=>JSON.stringify(r.paths))).size,3);
      result.appIcons=options.map(r=>({label:r.label,fill:r.paths[0][0],pathSignature:digest(JSON.stringify(r.paths))}));
      result.appMenu={closedVia:null,selectionAttempted:false};
      const menu=".n-dropdown-menu";
      const canSendEscape=await run(()=>document.hasFocus()&&document.visibilityState==="visible");
      if(canSendEscape){
        await key("Escape");
        for(let i=0;i<8&&await visible(menu);i++)await delay(55);
        if(!await visible(menu)){result.appMenu.closedVia="escape";return;}
      }
      assert(await visible(menu),"HOLD: menu disappeared before a verifiable dismissal");
      // The heading spacer is neither the trigger (which could reopen) nor an app-launch row.
      await click(".titlebar > .titlebar-mid:empty");
      await settledClosed(menu);result.appMenu.closedVia="outside-pointer";

    });
    await stage("projectPicker",async()=>{
      await ready(projectSel);
      await click(projectSel);
      result.pickerOpen=await run((a,p)=>{
        const e=document.querySelector(a);
        return {expanded:e?.getAttribute("aria-expanded"),triggerReady:e?.textContent.trim()==="Fixture Alpha",
          exactMenu:document.querySelectorAll(p).length,rawMenu:document.querySelectorAll(".cc-ws-pop[role=dialog]").length};
      },projectSel,menuSel);
      await maybe("project selector opened",()=>run(a=>document.querySelector(a)?.getAttribute("aria-expanded")==="true",projectSel));
      await ready(menuSel);
      const search=menuSel+" input[role=combobox]";
      const project=result.project={colors:null,geometry:null,autoFocus:null,manualFocus:null,
        filtered:null,escapeClosed:false,triggerFocusRestored:false,switchedProject:false};
      const colors=await run(sel=>{
        const host=document.querySelector(sel+" .desk-project-search");
        const inner=host.querySelector(".n-input"),outer=getComputedStyle(host).backgroundColor;
        return {outer,inner:getComputedStyle(inner).backgroundColor,
          borders:[...inner.querySelectorAll(".n-input__border,.n-input__state-border")].map(x=>getComputedStyle(x).display),
          outline:getComputedStyle(host).outlineStyle};
      },menuSel);
      assert(!["transparent","rgba(0, 0, 0, 0)"].includes(colors.outer));
      assert(["transparent","rgba(0, 0, 0, 0)"].includes(colors.inner));
      assert(colors.borders.length>0&&colors.borders.every(x=>x==="none"));
      project.colors=colors;
      const homeGeometry=await geometry(menuSel,projectSel);bounded(homeGeometry);project.geometry=homeGeometry;
      for(let i=0;i<22;i++){
        project.autoFocus=await focusState(search);
        if(project.autoFocus.documentFocused&&project.autoFocus.visibility==="visible"&&project.autoFocus.inputActive)break;
        await delay(55);
      }
      const focused=state=>state.documentFocused&&state.visibility==="visible"&&state.inputActive;
      if(!focused(project.autoFocus)){
        await click(search);
        for(let i=0;i<20;i++){
          project.manualFocus=await focusState(search);
          if(focused(project.manualFocus))break;
          await delay(55);
        }
      }
      assert(focused(project.manualFocus??project.autoFocus),"HOLD: project input did not receive document and input focus");
      await cmd("Input.insertText",{text:"Fixture Beta"});
      await maybe("one filtered project",()=>run(sel=>{
        const e=document.querySelector(sel);
        const labels=[...e.querySelectorAll("[role=option]")].map(n=>n.textContent.trim());
        return e.querySelector('input[role="combobox"]')?.value==="Fixture Beta"&&labels.length===1&&
          labels[0].includes("Fixture Beta")&&!labels[0].includes("Fixture Alpha")?labels:null;
      },menuSel));
      project.filtered="Fixture Beta";
      await key("Escape");await settledClosed(menuSel);project.escapeClosed=true;
      await maybe("restore project picker focus",()=>exactFocus(projectSel));project.triggerFocusRestored=true;
      assert(focused(project.autoFocus),"HOLD: project auto-focus not observed; manual input preserved separate evidence");

    });
  }finally{
    if(active())await cmd("Emulation.setFocusEmulationEnabled",{enabled:false}).catch(()=>{});
    if(cd.isAttached())cd.detach();
  }
}

async function child() {
  // Electron's pinned default_app.asar loads the application by import(),
  // so Node's require.main identifies no CJS entry for this launch path.
  assert(process.defaultApp===true&&process.type==="browser","expected the development Electron application loader");
  assert(typeof process.argv[1]==="string"&&eq(exact(process.argv[1],"file"),self)&&eq(module.filename,self),
    "unexpected Electron application entry");
  assert(process.argv.at(-1)===childFlag&&process.argv.filter(a=>a===childFlag).length===1,
    "missing or repeated supervised fixture child flag");
  verify();
  assert(eq(exact(process.execPath,"file"),EXE));
  const home=exact(os.tmpdir(),"dir"),base=exact(process.env.DEC22_VISUAL_PARENT,"dir");
  assert(eq(home,process.env.TEMP)&&eq(home,process.env.TMP)&&eq(home,process.cwd()));
  assert(eq(path.dirname(home),base)&&lc(path.basename(base))==="chatcoder-dec22-isolated"&&
    /^dec22-shell-visual-[a-z0-9]+$/i.test(path.basename(home)));
  for(const key of ["HOME","USERPROFILE","APPDATA","LOCALAPPDATA","PATH"])
    assert(eq(path.dirname(exact(process.env[key],"dir")),home),"inherited real profile/path");
  const electron=require("electron"),{app,BrowserWindow,protocol,ipcMain}=electron;
  const {mountNative,origin,scheme}=require(MOUNT);
  assert(!app.isPackaged&&app.commandLine.getSwitchValue("host-resolver-rules")===resolver);
  for(const flag of switches)assert(app.commandLine.hasSwitch(flag.split("=")[0]),"missing safe Chromium flag");
  assert(eq(app.commandLine.getSwitchValue("user-data-dir"),path.join(home,"chromium")));
  for(const name of ["home","appData","userData","sessionData","logs","crashDumps"]){
    const dest=path.join(home,"isolated-"+name);
    fs.mkdirSync(dest);app.setPath(name,exact(dest,"dir"));
  }
  app.disableHardwareAcceleration();
  protocol.registerSchemesAsPrivileged([scheme]);
  const fixture=localPort(origin),blocked=[],unexpected=[];
  let win,failed,navAttempts=0;
  const result={case:"dec22-native-shell-visual",source:HASH.source,tree:HASH.tree,
    transport:"numeric localhost fixed JSON; no WS application messages",
    rust:false,externalAppsLaunched:false,installedHost:false,osEgressVerifiedByFixture:false,passed:false};
  try{
    await app.whenReady();await electron.session.defaultSession.setProxy({mode:"direct"});await fixture.start();
    const mount=mountNative({electron,runtime:fixture.runtime,frontend:DIST,fixtureLocalOnly:true,
      observe:(status,d)=>{if(status==="blocked")blocked.push([d.method,new URL(d.url).protocol,d.resourceType]);}});
    const allow=e=>!!win&&!win.isDestroyed()&&e.sender===win.webContents&&mount.allowedSender(e);
    ipcMain.on("window:chrome-sync-get",e=>{
      // This preload handshake is intentionally before document readiness,
      // but static chrome bits still belong to the one exact main renderer.
      if(!win||win.isDestroyed()||e.sender!==win.webContents||
        e.senderFrame!==win.webContents.mainFrame)unexpected.push("unowned chrome handshake");
      e.returnValue={maximized:false,nativeCorners:false};
    });
    ipcMain.handle("backend:getNativeCapabilities",e=>{
      assert(allow(e));return {isolated:true,git:true,protocols:[],checkModels:true,textUploads:false};
    });
    ipcMain.handle("backend:getPort",e=>{assert(allow(e));return fixture.runtime.getPort();});
    // No shell, project-source, terminal, extension, credential or model handler is registered.
    win=new BrowserWindow({width:1516,height:864,useContentSize:true,show:false,webPreferences:{
      preload:PRELOAD,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,
      backgroundThrottling:false,additionalArguments:["--chatcoder-isolated-profile"],
    }});
    const wc=win.webContents;
    mount.trust(win);
    wc.setWindowOpenHandler(()=>{navAttempts++;return {action:"deny"};});
    wc.on("will-navigate",(e,target)=>{if(target!==origin+"/index.html"){navAttempts++;e.preventDefault();}});
    wc.on("will-attach-webview",e=>{navAttempts++;e.preventDefault();});
    wc.on("render-process-gone",()=>unexpected.push("renderer process exited"));
    assert(!win.isVisible()&&!wc.isOffscreen()&&wc.getType()==="window");
    await win.loadURL(origin+"/index.html");
    await checkViews(win,origin,result);
    assert.equal(navAttempts,0);
    assert.deepEqual(unexpected,[]);
    assert.deepEqual(fixture.attempts,[]);
    const saw=(p,q)=>fixture.reads.some(([route,query])=>route===p&&(!q||query===q));
    assert(fixture.batches()>=1,"failed to observe the read-only batch");
    const partial=result.cases;
    if(partial.archive.passed&&(!saw("/api/projects","?include_archived=true")||
      !saw("/api/sessions","?include_archived=true&archived_only=true")))
      partial.archive={passed:false,reason:"archive visual state lacks real renderer fixture reads"};
    if(partial.git.passed&&(!saw("/api/git/diff-stat","?project_id=11&session_id=31")||
      fixture.reads.filter(([route])=>route==="/api/git/branches").length<2))
      partial.git={passed:false,reason:"Git visual state lacks scoped real renderer fixture reads"};
    result.passed=Object.values(partial).every(row=>row.passed);
    if(!result.passed)throw Error("HOLD: partial visual checks: "+
      Object.entries(partial).filter(([,r])=>!r.passed).map(([name])=>name).join(", "));
  }catch(error){failed=error;}
  finally{
    if(win&&!win.isDestroyed())win.destroy();
    await fixture.stop();
    verify();
    Object.assign(result,{requestCount:fixture.reads.length,blockedBrowser:blocked,closedWs:fixture.socketRefusals.length,
      unsupportedReads:fixture.denials,unexpectedMutationAttempts:fixture.attempts,navigationAttempts:navAttempts,
      ...(failed?{failure:String(failed.message).slice(0,300)}:{})});
    console.log(JSON.stringify(result));
    app.exit(failed?1:0);
  }
}

if(process.versions.electron){
  child().catch(e=>{console.error("HOLD: "+e.message);require("electron").app.exit(1);});
}else parent();
