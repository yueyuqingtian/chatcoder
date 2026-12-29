"use strict";
// plan-core4-1228：模拟窗口代次切换和输入回执，不向真实标签发送事件。
const {test}=require("node:test");
const assert=require("node:assert/strict");
const input=require("./browser-agent-input.cjs");

function fixture({readback={actual:"test",value_mismatch:false},editable=true,onCommand}={}){
  const log=[];
  const state={attached:true,inputEpoch:1};
  const guest={id:21,isDestroyed:()=>false,executeJavaScript:async expr=>{
    if(expr.includes("value_mismatch"))return readback;
    if(expr.includes("const field="))return typeof editable==="function"?editable():editable;
    return null;
  }};
  const {exec}=input({guests:new Map([[guest.id,state]]),panelGuest:()=>guest,
    withTimeout:x=>x,nap:async()=>{},clampInt:(n,min,max,def)=>Math.min(max,Math.max(min,n??def)),
    async cdp(st,method,params){log.push([method,params]);onCommand?.(st,method,params);return {};}});
  return {log,state,run:(op,a={})=>exec(guest.id,op,a)};
}

test("输入回读失败、页面断开或受控表单回滚均不能触发回车或二次插入",async()=>{
  for(const readback of [null,{}, {actual:"",value_mismatch:true}]){
    const f=fixture({readback});
    const r=await f.run("textCdp",{text:"test",submit:true,clear:true});
    assert.equal(r.value_mismatch,true);
    assert.equal(f.log.filter(([method])=>method==="Input.insertText").length,1);
    assert(!f.log.some(([,v])=>v.key==="Enter"));
  }
});
test("只有目标还可编辑且读回一致时才按回车",async()=>{
  const ok=fixture();
  const r=await ok.run("textCdp",{text:"test",submit:true});
  assert.equal(r.value_mismatch,false);
  assert.deepEqual(ok.log.filter(([,v])=>v.key==="Enter").map(([,v])=>v.type),["rawKeyDown","char","keyUp"]);
  const blocked=fixture({editable:false});
  await assert.rejects(blocked.run("textCdp",{text:"test",clear:true,submit:true}),/焦点/);
  assert.equal(blocked.log.length,0);
});
test("光标移动后文档已替换时中止，双击中途换页只释放首击",async()=>{
  for(const [at,n] of [["mouseMoved",0],["mousePressed",1]]){
    const f=fixture({onCommand(st,_,p){if(p.type===at)st.inputEpoch++;}});
    await assert.rejects(f.run("mouseCdp",{count:2,x:50,y:60}),/变化/);
    assert.equal(f.log.filter(([,p])=>p.type==="mousePressed").length,n);
    assert.equal(f.log.filter(([,p])=>p.type==="mouseReleased").length,n);
  }
});
test("输入期间换页会丢弃后续键盘事件，过期命令不再重放",async()=>{
  const f=fixture({onCommand(st,m){if(m==="Input.insertText")st.inputEpoch++;}});
  await assert.rejects(f.run("textCdp",{text:"test",submit:true}),/变化/);
  assert.equal(f.log.length,1);
  const expired=fixture();
  await assert.rejects(expired.run("textCdp",{text:"test",deadline:Date.now()-1000}),/过期/);
  assert.equal(expired.log.length,0);
});

test("已确认的 204 无正文请求允许继续，未确认的取消、跨域受限或页面中断仍按失败处理",()=>{
  const {finishFailedRequest}=require("./browser-agent-observe.cjs")({});
  const aborted={canceled:true,errorText:"net::ERR_ABORTED"};
  for(const type of ["XHR","Fetch"]){
    const entry={type,status:204,done:false};
    finishFailedRequest(entry,aborted);
    assert.equal(entry.status,204);
    assert.equal(entry.done,true);
  }
  for(const [status,type,extra] of [
    [null,"Fetch",{}],[204,"Document",{}],[200,"Fetch",{}],[500,"XHR",{}],[204,"Fetch",{canceled:false}],
    [204,"XHR",{blockedReason:"other"}],[204,"Fetch",{corsErrorStatus:{}}],[204,"Fetch",{errorText:"net::ERR_FAILED"}],
  ]){
    const entry={type,status,done:false};
    finishFailedRequest(entry,{...aborted,...extra});
    assert.equal(entry.status,"failed");
    assert.equal(entry.done,true);
  }
});
