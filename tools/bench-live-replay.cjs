// 同一 Rust 测试进程中验证在线、断线、重新连接、重启后持久化与实际取消。
const { fixture, digest } = require("./bench-replay.cjs");
const { spawn } = require("node:child_process");
const fs=require("node:fs");
const path=require("node:path");
const {once}=require("node:events");
const os=require("node:os");
const assert=require("node:assert/strict");
const {setTimeout:sleep}=require("node:timers/promises");
const readline=require("node:readline");

const data=fixture();
function deadline(work,name,ms=20000){
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(name+" 超时")),ms);});
  return Promise.race([work,timeout]).finally(()=>clearTimeout(timer));
}

async function server(exe,dir,fresh,action) {
  const database=path.join(dir,"synthetic.db");
  const args=fresh?["--init-empty","--bench-replay"]:[];
  const child=spawn(exe,args,{cwd:dir,env:{SERVER_PORT:"0",CHATCODER_SQLITE:database,PATH:process.env.PATH,
    SYSTEMROOT:process.env.SYSTEMROOT,TEMP:dir,TMP:dir,USERPROFILE:dir,HOME:dir},windowsHide:true,stdio:["pipe","pipe","pipe"]});
  const output=readline.createInterface({input:child.stdout});
  let log="";
  child.stderr.on("data",raw=>{log=(log+raw.toString("utf8")).slice(-1200)});
  child.stdin.on("error",()=>{});
  const ready=new Promise((resolve,reject)=>{
    output.once("line",line=>{try{ resolve(JSON.parse(line)) }catch(e){ reject(e) }});
    child.once("error",reject);
    child.once("exit",code=>reject(new Error("Rust 未就绪 "+code+": "+log)));
  });
  try {
    if(fresh)child.stdin.write(JSON.stringify(data)+"\n");
    const info=await deadline(ready,"测试实例");
    assert.equal(info.event,"ready");assert.equal(info.pid,child.pid);assert.equal(info.engine,"rust");
    const base="http://127.0.0.1:"+info.port;
    const api=async url=>{
      const reply=await fetch(base+"/api/"+url,{signal:AbortSignal.timeout(10000)});
      assert.equal(reply.status,200,url);return reply.json();
    };
    assert.equal((await api("health")).pid,child.pid);
    return await action({api,ws:"ws://127.0.0.1:"+info.port+"/ws/sessions/"+data.sessionId,
      begin:()=>child.stdin.end("start\n")});
  } finally {
    output.close();
    if(child.exitCode==null && child.signalCode==null) {
      const exit=once(child,"exit");child.kill();await deadline(exit,"退出",5000);
    }
  }
}

async function subscribe(url,last=0) {
  const messages=[];
  const socket=new WebSocket(url);
  const write=(event,payload)=>socket.send(JSON.stringify({event,payload}));
  await deadline(new Promise((resolve,reject)=>{
    socket.addEventListener("error",()=>reject(Error("WS 连接失败")));
    socket.addEventListener("open",()=>write("sync.request",{last_seq:last}));
    socket.addEventListener("message",ev=>{
      const item=JSON.parse(ev.data);
      messages.push(item);
      if(item.event==="sync.response")resolve();
    });
  }),"连接握手");
  const ack=messages.pop();
  return {socket,messages,write,ack};
}

async function waitEnd(feed) {
  const start=performance.now();
  while(!feed.messages.some(e=>e.event==="session.completed")){
    if(feed.socket.readyState>1||performance.now()-start>12000)throw Error("未收到最终帧");
    await sleep(15);
  }
}
async function play(exe,dir,hooks){
  const transcript="turns/sessions/"+data.sessionId+"/messages";
  const outcome=await server(exe,dir,true,async({api,ws,begin})=>{
    const original=await api(transcript);assert.equal(digest(original),data.digest);
    const online=await subscribe(ws);const leaving=await subscribe(ws);
    let cutoff;
    leaving.socket.addEventListener("message",()=>{
      const m=leaving.messages.at(-1);
      if(m.seq>=14&&!cutoff){cutoff=m.seq;leaving.socket.close()}
    });
    await hooks?.prepare?.(ws,{...data,messages:original});
    const start=performance.now();begin();
    await waitEnd(online);
    const elapsedMs=Number((performance.now()-start).toFixed(1));
    const input=online.messages.filter(e=>e.event==="token.delta"||e.event==="tool.result");
    assert.equal(input.length,data.events.length);
    const eventDigest=digest(input.map((frame,n)=>({...frame,seq:n+1,at_ms:data.events[n].at_ms})));
    assert.equal(eventDigest,data.eventDigest);
    const sequenced=online.messages.filter(e=>e.seq);
    sequenced.forEach((e,n)=>assert.equal(e.seq,n+1));
    assert.equal(cutoff,14);
    const reconnect=await subscribe(ws,cutoff);
    assert.deepEqual(reconnect.messages,sequenced.slice(cutoff));
    const cursor=reconnect.ack.payload.current_seq;
    assert.equal(cursor,sequenced.length);
    assert.equal(reconnect.ack.payload.reset_required,false);
    const dup=await subscribe(ws,cursor);
    assert.deepEqual(dup.messages,[]);
    const authoritative=await api(transcript);
    assert.equal(digest(authoritative),data.finalDigest);
    assert.deepEqual(online.messages.filter(e=>e.event==="message.created").map(e=>e.payload.msg),data.finalMessages);
    const ui=await hooks?.finish?.();
    for(const c of [online,leaving,reconnect,dup])c.socket.close();
    return {version:data.version,elapsedMs,initialCount:original.length,events:input.length,durable:sequenced.length,
      replay:reconnect.messages.length,duplicates:dup.messages.length,finalCount:authoritative.length,
      digest:data.digest,eventDigest,finalDigest:digest(authoritative),cursor,ui};
  });
  await server(exe,dir,false,async({api,ws})=>{
    const after=await api(transcript);
    assert.equal(digest(after),data.finalDigest);
    const reset=await subscribe(ws,outcome.cursor);
    assert.equal(reset.ack.payload.reset_required,true);reset.socket.close();
    outcome.afterRestart=digest(after);outcome.resetRequired=true;
  });
  return outcome;
}

async function cancel(exe,dir) {
  return server(exe,dir,true,async({api,ws,begin})=>{
    const stream=await subscribe(ws);
    let at;
    stream.socket.addEventListener("message",()=>{
      if(stream.messages.at(-1).event==="tool.result"&&!at){
        at=performance.now();
        stream.write("cancel",{turn_id:201});
      }
    });
    begin();await waitEnd(stream);
    const ms=Number((performance.now()-at).toFixed(1));
    assert.ok(stream.messages.some(e=>e.event==="ack"&&e.payload.ref==="cancel:201"&&e.payload.ok));
    const t=await api("turns/sessions/"+data.sessionId);
    assert.equal(t[0].status,"cancelled");
    const transcript=await api("turns/sessions/"+data.sessionId+"/messages");
    assert.notEqual(digest(transcript),data.finalDigest);
    const tokens=stream.messages.filter(e=>e.event==="token.delta").map(e=>e.payload.delta).join("");
    assert.equal(transcript.at(-1).content.text,tokens);
    assert.ok(tokens.length>0&&tokens.length<1260);
    stream.socket.close();
    return {cancelMs:ms,status:t[0].status,retainedTokens:tokens.length/2};
  });
}
async function run(exe,root,hooks){
  const playRoot=path.join(root,"complete");fs.mkdirSync(playRoot);
  const stopRoot=path.join(root,"cancel");fs.mkdirSync(stopRoot);
  const result={...(await play(exe,playRoot,hooks)),...(await cancel(exe,stopRoot))};
  fs.writeFileSync(path.join(root,"replay-result.json"),JSON.stringify(result,null,2)+"\n");
  return result;
}
if(require.main===module){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"chatcoder-replay-"));
  const build=process.env.CARGO_TARGET_DIR || path.resolve(__dirname,"../server-rs/target");
  const exe=path.resolve(build,"release","chatcoder-server-rs"+(process.platform==="win32"?".exe":""));
  console.log("合成回放目录：",root);
  run(exe,root).then(result=>console.log(JSON.stringify(result))).catch(e=>{console.error(e.message.slice(0,500));process.exitCode=1});
}
module.exports={run,deadline};
