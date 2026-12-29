"use strict";
const assert=require("node:assert/strict");
const test=require("node:test");
const {EventEmitter}=require("node:events");
const {projectSourcePipe}=require("./native-project-source.cjs");

const id="0123456789abcdef0123456789abcdef",proof="b".repeat(64);
const local="D:\\fixture\\project";
function fake(options={}){
  const frames=[];
  const stdout=new EventEmitter();
  const stdin=Object.assign(new EventEmitter(),{writable:true,destroyed:false,
    write(frame,done){frames.push(JSON.parse(frame));done();},
    destroy(){this.destroyed=true;this.emit("close");},
  });
  const child=Object.assign(new EventEmitter(),{stdout,stdin,exitCode:null,signalCode:null});
  const pipe=projectSourcePipe(child,{newId:()=>id,shutdownProof:proof,...options});
  const raw=data=>stdout.emit("data",Buffer.from(data));
  const reply=data=>raw(JSON.stringify(data)+"\n");
  const receipt=(patch={})=>({event:"host_shutdown",version:1,request_id:id,status:"sealed",...patch});
  function exit(code=0,signal=null){
    child.exitCode=code;child.signalCode=signal;
    child.emit("exit",code,signal);
  }
  function close(){
    stdout.emit("end");stdout.emit("close");
    child.emit("close",child.exitCode,child.signalCode);
  }
  return {pipe,child,frames,raw,reply,receipt,exit,close};
}

test("private one-shot close can consume buffered seal after exit, but settles only on normal child close",async t=>{
  const f=fake({projectEnabled:false});t.after(f.pipe.close);
  assert.equal(f.pipe.available(),false);
  assert.equal(await f.pipe.probe(local),null);
  const result=f.pipe.beginHostShutdown();
  assert.deepEqual(f.frames,[{op:"host_shutdown",version:1,request_id:id,proof}]);
  assert.equal(f.pipe.beginHostShutdown(),null);
  assert.equal(await f.pipe.probe(local),null);
  let settled=false;
  void result.then(()=>{settled=true;});
  f.exit();
  const line=JSON.stringify(f.receipt())+"\n";
  f.raw(line.slice(0,17));f.raw(line.slice(17));
  await Promise.resolve();
  assert.equal(settled,false);
  f.close();
  assert.equal(await result,true);
});

test("bad, incomplete or replayed reply and abnormal exit never count as sealed exit",async t=>{
  const cases=[
    f=>f.reply(f.receipt({status:"accepted"})),
    f=>f.reply(f.receipt({request_id:"e".repeat(32)})),
    f=>f.reply(f.receipt({state:"extra"})),
    f=>f.raw(JSON.stringify(f.receipt()).replace("\"version\":1","\"version\":1,\"version\":1")+"\n"),
    f=>f.raw(JSON.stringify(f.receipt())),
    f=>{f.reply(f.receipt());f.reply(f.receipt());},
    f=>{f.reply(f.receipt());f.exit(null,"SIGTERM");},
    f=>{f.reply(f.receipt());f.exit(1,null);},
    ()=>{},
  ];
  for(const send of cases){
    const f=fake();t.after(f.pipe.close);
    const result=f.pipe.beginHostShutdown();
    send(f);
    if(f.child.exitCode===null&&f.child.signalCode===null)f.exit();
    f.close();
    assert.equal(await result,false);
    assert.equal(f.frames.length,1);
  }
});

test("old negotiation and busy (even abandoned) project frame don't issue a shutdown",async t=>{
  const old=fake({shutdownProof:undefined});t.after(old.pipe.close);
  assert.equal(old.pipe.beginHostShutdown(),null);
  const project=old.pipe.probe(local);
  assert.deepEqual(old.frames,[{op:"project_root_probe",request_id:id,root:local}]);
  old.reply({event:"project_root_probe",request_id:id,status:"matched",project_id:42,root_fingerprint:"a".repeat(64)});
  assert.deepEqual(await project,{projectId:42,fingerprint:"a".repeat(64)});

  const busy=fake(),cancel=new AbortController();t.after(busy.pipe.close);
  const queued=busy.pipe.probe(local,cancel.signal);
  cancel.abort();
  assert.equal(await queued,null);
  assert.equal(busy.pipe.beginHostShutdown(),null);
  assert.equal(busy.frames.length,1);
});
