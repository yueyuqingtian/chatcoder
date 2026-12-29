import {test} from "node:test";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const file=new URL("../../client/src/store/chat.planHistory.ts",import.meta.url);
const {code}=transformSync(readFileSync(file,"utf8"),{loader:"ts",format:"esm",target:"es2022"});
const {restoreCards}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

const turn=(id,fields={})=>({id,started_at:1000+id,status:"completed",...fields});
const msg=(id,turn_id,text,fields={})=>({id,turn_id,sender_type:"agent",msg_type:"text",content:{text},...fields});
const path=id=>"ai/chatcoder-plan-80-"+id+".md";
const ts=v=>v;

test("恢复计划卡只认所属轮次、首次文档引用，兜底正文按编号，不混入用户与思考",()=>{
  const messages=[
    msg(3,1,path(1),{sender_type:"user"}),msg(4,1,path(1),{msg_type:"thinking"}),
    msg(5,1,path(1),{content:{text:path(1),thinking:true}}),
    msg(9,1,path(1)),msg(11,1,path(1)),msg(12,2,path(1)),msg(19,3,"后来的说明"),msg(13,3,"先前说明"),
    msg(30,3,"用户注入",{sender_type:"user"}),msg(31,3,"工具日志",{msg_type:"tool"}),
    msg(32,4,path(2)),msg(33,7,path(7),{msg_type:"thinking"}),
  ];
  const tasks=[{turn_id:1,kind:"request",title:"第一项"},{turn_id:1,kind:"request",title:"第二项"}];
  const turns=[turn(1),turn(2),turn(3,{status:"awaiting_confirmation",summary:"保留标题"}),
    turn(4,{plan_status:"superseded",plan_doc_path:"ai/real.md"}),
    turn(5,{plan_status:"cancelled",plan_doc_path:path(5)}),turn(6,{status:"confirmed"}),turn(7)];
  const previous={1:{planDocPath:"旧"},2:{planDocPath:path(1)},90:{planDocPath:path(90)},91:{planDocPath:"草稿"}};
  const out=restoreCards(80,messages,turns,tasks,previous,91,ts);
  assert.deepEqual(Object.keys(out),["1","3","4","5","6","90","91"]);
  assert.equal(out[1].anchorMsgId,9);
  assert.equal(out[1].task,"第一项");
  assert.equal(out[3].anchorMsgId,19);
  assert.equal(out[3].task,"保留标题");
  assert.equal(out[3].status,"awaiting_confirmation");
  assert.equal(out[4].planDocPath,"ai/real.md");
  assert.equal(out[4].status,"superseded");
  assert.equal(out[5].status,"cancelled");
  assert.equal(out[6].status,"confirmed");
  assert.equal(out[6].anchorMsgId,null);
  assert.equal(out[6].createdAt,1006);
  assert.equal(out[90],previous[90]);
  assert.equal(out[91],previous[91]);
});

test("大历史仅一次读取每条消息的归属，不为每轮重新扫描历史",()=>{
  let reads=0;
  const n=5000;
  const turns=Array.from({length:n},(_,i)=>turn(i+1));
  const messages=Array.from({length:2*n},(_,i)=>({
    ...msg(i+1,0,"已完成"),get turn_id(){reads++;return Math.floor(i/2)+1;},
  }));
  const empty={};
  assert.equal(restoreCards(80,messages,turns,[],empty,undefined,ts),empty);
  assert.equal(reads,2*n);
  for(const t of turns)t.plan_doc_path=path(t.id);
  const out=restoreCards(80,messages,turns,[],empty,undefined,ts);
  assert.equal(reads,4*n);
  assert.equal(Object.keys(out).length,n);
  assert.equal(out[n].anchorMsgId,2*n);
});
