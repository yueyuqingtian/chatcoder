import test from "node:test";
import assert from "node:assert/strict";
import { SessionCursor } from "../../client/src/api/sessionCursor.ts";
import { WsClient } from "../../client/src/api/ws.ts";

const frame=(event,seq,payload={})=>({event,seq,payload});
const msg=(seq)=>frame("tool.output",seq,{session_id:1,turn_id:2});
const ack=(last,current,count,reset,gen)=>frame("sync.response",0,{
  last_seq:last,current_seq:current,count,reset_required:reset,...(gen===undefined?{}:{cursor_generation:gen}),
});
const setup=()=>{
  const cursor=new SessionCursor(),out=[];
  let a;
  function open(){a?.close();a=cursor.begin(f=>out.push(f),()=>{});return a;}
  return {cursor,out,open,close:()=>a?.close()};
};
test("reset ACK is not proof of REST completion; late frames and stale ACK cannot bind",t=>{
  const h=setup();t.after(h.close);
  let a=h.open();assert.deepEqual(a.payload,{last_seq:0,cursor_generation:null});
  a.receive(msg(5));a.receive(ack(0,5,0,true,"first"));
  assert.equal(h.out[0].payload.reset_required,true);
  assert.equal(h.out[1].replay,undefined);
  a.receive(msg(6));const old=a;a=h.open();
  assert.deepEqual(a.payload,{last_seq:0,cursor_generation:null});
  old.receive(ack(0,999,0,true,"obsolete"));
  a.receive(ack(0,6,0,true,"second"));h.cursor.confirmSnapshot();
  a.receive(msg(7));a.receive(ack(0,99,0,true,"unexpected"));
  a=h.open();assert.deepEqual(a.payload,{last_seq:7,cursor_generation:"second"});
});
test("same generation merges live prefix/replay suffix exactly once with correct replay labels",t=>{
  const h=setup();t.after(h.close);let a=h.open();
  a.receive(ack(0,4,0,true,"opaque"));h.cursor.confirmSnapshot();a=h.open();h.out.length=0;
  a.receive(msg(6));a.receive(frame("token.delta",undefined));a.receive(msg(5));a.receive(msg(6));a.receive(msg(7));
  a.receive(ack(4,7,3,false,"opaque"));
  assert.deepEqual(h.out.map(f=>[f.event,f.seq,!!f.replay]),[
    ["tool.output",5,true],["tool.output",6,false],["token.delta",undefined,false],["tool.output",7,true],["sync.response",0,false]]);
  assert.deepEqual(h.open().payload,{last_seq:7,cursor_generation:"opaque"});
});
test("new generation, gap or contradictory suffix cannot replay old numeric cursor",t=>{
  const h=setup();t.after(h.close);let a=h.open();
  a.receive(ack(0,9,0,true,"A"));h.cursor.confirmSnapshot();a=h.open();
  a.receive(msg(10));a.receive(ack(9,10,1,false,"B")); // even if flags are contradictory
  assert.equal(h.out.at(-1).payload.reset_required,true);
  assert.equal(h.out.some(f=>f.event==="tool.output"),false);
  h.cursor.confirmSnapshot();a=h.open();assert.deepEqual(a.payload,{last_seq:0,cursor_generation:null});
  a.receive(ack(0,9,0,true,"B"));h.cursor.confirmSnapshot();a=h.open();
  a.receive(msg(11));a.receive(ack(9,11,1,false,"B"));assert.equal(h.out.at(-1).payload.reset_required,true);
});
test("legacy server absent key differs from negotiated null; upgrade/downgrade reset",t=>{
  const h=setup();t.after(h.close);let a=h.open();
  a.receive(msg(1));a.receive(ack(0,1,1,false,undefined));
  assert.equal(h.out[0].replay,true);a=h.open();assert.deepEqual(a.payload,{last_seq:1,cursor_generation:null});
  a.receive(ack(1,42,0,true,"new"));h.cursor.confirmSnapshot();a=h.open();
  assert.deepEqual(a.payload,{last_seq:42,cursor_generation:"new"});
  a.receive(ack(42,42,0,false,undefined));assert.equal(h.out.at(-1).payload.reset_required,true);
  h.cursor.confirmSnapshot();a=h.open();a.receive(ack(42,43,0,true,null));h.cursor.confirmSnapshot();
  assert.deepEqual(h.open().payload,{last_seq:0,cursor_generation:null});
});
test("only latest explicit connect after delayed port lookup; default B7 does not negotiate",async t=>{
  const originalWindow=globalThis.window,originalSocket=globalThis.WebSocket,resolvers=[],sockets=[];
  const ws=new WsClient();
  t.after(()=>{ws.disconnect();globalThis.window=originalWindow;globalThis.WebSocket=originalSocket;});
  globalThis.window={chatcoderAPI:{getBackendPort:()=>new Promise(resolve=>resolvers.push(resolve))}};
  globalThis.WebSocket=class {
    static OPEN=1;readyState=1;sent=[];
    constructor(){sockets.push(this);}
    close(){this.readyState=3;}
    send(raw){this.sent.push(JSON.parse(raw));}
  };
  ws.connect(1,{onDisconnect:()=>{}});ws.connect(2,{onDisconnect:()=>{}});ws.connect(1);
  resolvers.reverse().forEach(r=>r(12973));await Promise.resolve();
  assert.equal(sockets.length,1);sockets[0].onopen();
  assert.deepEqual(sockets[0].sent,[{event:"sync.request",payload:{last_seq:0}}]);
  ws.connect(1,{onDisconnect:()=>{}});resolvers.at(-1)(12973);await Promise.resolve();
  const current=sockets.at(-1);current.onopen();
  assert.deepEqual(current.sent,[{event:"sync.request",payload:{last_seq:0,cursor_generation:null}}]);
  let got=0;ws.on(()=>got++);sockets[0].onmessage({data:JSON.stringify(ack(0,50,0,true,"late"))});
  assert.equal(got,0);
});
