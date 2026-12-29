import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
async function load(name) {
  const raw=readFileSync(new URL("../src/core/"+name+".ts",import.meta.url),"utf8");
  const {code}=require("esbuild").transformSync(raw,{loader:"ts",format:"esm",target:"es2022"});
  return import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
}
const {firstNewReply,latestReplyId}=await load("readingActivity");
const {workDuration}=await load("workDuration");
const {failedReply,resolveFailedReply}=await load("failedReply");
const {captureStopped,stoppedText}=await load("stoppedReply");

const ask={id:113,session_id:30,turn_id:49,sender_type:"user",thread_id:null,msg_type:"text",content:{text:"原问题"}};
const other={...ask,id:117,turn_id:50,content:{text:"其他问题"}};
const previous={...ask,id:114,sender_type:"agent",content:{text:"已保存段落"}};

test("失败卡仅使用来源会话、轮次、唯一的已知提问；不猜其他轮、子线程或乐观占位",()=>{
  const pin=failedReply([ask,previous,other],30,49);
  assert.deepEqual(pin,{session:30,turn:49,message:113});
  assert.equal(resolveFailedReply([other,ask],30,pin).text,"原问题");
  assert.equal(resolveFailedReply([ask],31,pin),undefined);
  assert.equal(resolveFailedReply([other],30,pin),undefined);
  assert.equal(resolveFailedReply([ask,{...other,turn_id:49}],30,pin),undefined);
  assert.equal(resolveFailedReply([{...ask,id:116}],30,pin),undefined);
  for(const row of [
    {...ask,thread_id:2},{...ask,id:2e12},{...ask,session_id:31},{...ask,msg_type:"divider"},
    {...ask,content:{text:"\n "}}, {...ask,content:{text:"问题",fork_history:true}},
  ]) assert.equal(failedReply([row,other],30,49).message,null);
  const multi=[ask,{...other,turn_id:49}];
  const exact=failedReply(multi,30,49,ask.id);
  assert.equal(resolveFailedReply(multi,30,exact).text,"原问题");
  assert.equal(failedReply(multi,30,49,115).message,null);
  const missing=failedReply([other],30,49);
  assert.equal(resolveFailedReply([ask,other],30,missing),undefined);
});

test("原始附件和引用要么完整保留，要么拒绝静默降级为纯文本",()=>{
  const refs=[{kind:"file",label:"例子",value:"sample.md"}];
  const attachments=[{path:"samples/a.txt",url:"/api/uploads/a"}];
  const content={...ask.content,refs,attachments};
  const request={...ask,content};
  const pin=failedReply([request],30,49);
  assert.deepEqual(resolveFailedReply([request],30,pin),{text:"原问题",attachments,references:content});
  for(const update of [{refs:[...refs,null]},{attachments:[{}]},{refs:{}},{attachments:true}]){
    assert.equal(resolveFailedReply([{...request,content:{...content,...update}}],30,pin),undefined);
  }
});

test("中断预览不伪造历史，回执到达、同 ID 更新、切换或回滚后都不重复",()=>{
  const owner={session:30,turn:49};
  const rows=[ask,previous];
  const partial="未完成的第二段";
  const held=captureStopped(rows,owner,partial);
  assert.equal(stoppedText(held,rows,30,49),partial);
  assert.equal(captureStopped(rows,owner,"已保存段落"),null);
  assert.equal(captureStopped(rows,owner," "),null);
  assert.equal(stoppedText(held,[...rows,{...previous,id:116,thread_id:7}],30,49),partial);
  for(const updated of [[...rows,{...previous,id:116,content:{text:"不同的落库结果"}}],
      [ask,{...previous,content:{text:partial}}]])assert.equal(stoppedText(held,updated,30,49),"");
  for(const pair of [[30,null],[31,49],[30,50]])assert.equal(stoppedText(held,rows,...pair),"");
  assert.equal(rows.length,2);
});

test("回看按钮仅接收首次不同正文；思考、空帧、重复正文均不点亮，卸载可重复释放",()=>{
  let next={text:"原文",thinking:""},removed=0,count=0;
  const listeners=new Set();
  const feed={read:()=>next,subscribe(fn){listeners.add(fn);return ()=>{removed++;listeners.delete(fn);};}};
  function write(text,thinking=""){next={text,thinking};for(const fn of listeners)fn();}
  const close=firstNewReply(feed,()=>{count++;});
  write("原文","思考");write("原文");write("");write("  ");
  assert.equal(count,0);
  write("新回答");write("新回答继续");close();close();
  assert.equal(count,1);
  assert.equal(removed,1);
  const release=firstNewReply(feed,()=>{count++;});
  release();write("下一轮");
  assert.equal(count,1);
  assert.equal(listeners.size,0);
  assert.equal(latestReplyId({kind:"turn",items:[{kind:"text",msg:previous},{kind:"thinking",msg:other}]}),114);
});

test("时间显示短任务保留秒、小时和天级至多两组读数",()=>{
  const cases=[[0,"0 秒","0s"],[93,"1 分 33 秒","1m 33s"],[3599,"59 分 59 秒","59m 59s"],
    [3600,"1 小时 0 分","1h 0m"],[65583*60,"45 天 13 小时","45d 13h"]];
  for(const [s,zh,en] of cases) {
    assert.equal(workDuration(s*1000),zh);
    assert.equal(workDuration(s*1000,true),en);
  }
  assert.equal(workDuration(93000,false,true),"1 分钟 33 秒");
});

test("活动单段增量判定支持拆开字形、词尾、重写；历史白名单与体积限制不变",async()=>{
  const {liveParagraph,isPlainParagraph}=await load("plainText");
  const plain=liveParagraph();
  const source="长".repeat(25200);
  assert.ok(plain("hello ")&&plain("hello world"));
  assert.ok(!plain("  hello"));
  assert.ok(!plain("字\uD83C")&&plain("字🌳"));
  assert.ok(plain(source)&&plain(source+"尾"));
  assert.ok(!isPlainParagraph(source)&&!isPlainParagraph("hello "));
  for(const marker of ["**","[链接]","<","http:","$x$","\n","`代码`","@","\\","|"]){
    assert.ok(!plain(source+marker)&&!plain(source+marker+"字"));
    assert.ok(plain(source));
  }
  assert.ok(!plain("字".repeat(96001))&&!plain("")&&plain("正常"));
});
