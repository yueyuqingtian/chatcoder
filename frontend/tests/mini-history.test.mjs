import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {outputFiles}=require("esbuild").buildSync({
  entryPoints:[fileURLToPath(new URL("../src/core/miniHistory.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022"
});
const { miniHistory }=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const textOf=content=>content?.text??"";
const filesOf=content=>content?.attachments??[];
const mini=(messages,max=40)=>miniHistory(messages,max,textOf,filesOf);
const msg=(id,sender_type,msg_type,content,thread_id=null)=>({id,session_id:318,sender_type,msg_type,content,thread_id});
const tool=(id,tool)=>msg(id,"agent","tool_call",{tool});

// 独立按原始前向语义归纳，故意扫描全量；仅用于差分验证。
function reference(messages,limit){
  const items=[];
  let tools;
  const flush=()=>{
    if(tools)items.push(tools);
    tools=undefined;
  };
  for(const {thread_id,id,content,session_id,sender_type,msg_type} of messages){
    if(thread_id!=null)continue;
    const text=textOf(content).trim(),atts=filesOf(content),data=content??{};
    if(sender_type==="user"){
      flush();
      if(text||atts.length)items.push({kind:"user",messageId:id,sessionId:session_id,key:"u"+id,text,atts});
    }else if(sender_type==="agent"){
      switch(msg_type){
        case "tool_call":
          if(["SuggestNextTask","suggest_next_task"].includes(data.tool))continue;
          tools??={kind:"tools",key:"t"+id,count:0,last:""};
          tools.count++;
          tools.last=typeof data.tool==="string"?data.tool:"";
          break;
        case "text":
          if(!text||data.thinking)continue;
          flush();items.push({kind:"ai",key:"a"+id,text});break;
        case "error":
          flush();items.push({kind:"error",key:"e"+id,text:text||"执行出错"});break;
        case "tool_result":
          if(typeof data.image?.url!=="string"||!data.image.url)continue;
          flush();
          items.push({kind:"image",key:"i"+id,url:data.image.url,title:typeof data.image.title==="string"?data.image.title:"截图"});
          break;
      }
    }
  }
  flush();
  return items.slice(-limit);
}

test("每个窗口和旧前向结果相等：工具、截图、附件、旁支、空操作",()=>{
  let seed=140193;
  const random=n=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)%n);
  const samples=[
    ["agent","text",{text:"  回答  "}],["user","text",{text:"  提问 " }],["user","text",null],
    ["user","text",{attachments:[{file_id:9}]}],["agent","text",{text:"旁支"},0],
    ["agent","text",{text:"省略",thinking:true}],["user","text",{text:"另问"},3],
    ["agent","error",{text:"故障"}],["agent","error",{}],["agent","text",{text:" "}],
    ["agent","tool_call",{tool:"读"}],["agent","tool_call",{tool:"写"}],["agent","tool_call",{}],
    ["agent","tool_call",{tool:"suggest_next_task"}],["agent","tool_call",{tool:"SuggestNextTask"}],
    ["agent","tool_result",{image:{url:"a",title:"图A"}}],["agent","tool_result",{image:{url:"b"}}],
    ["agent","tool_result",{image:{url:""}}],["system","text",{text:"系统"}]
  ];
  for(let k=0;k<180;k++){
    const rows=Array.from({length:random(500)},(_,i)=>msg(i+1,...samples[random(samples.length)]));
    for(const limit of [1,2,7,40,51])assert.deepEqual(mini(rows,limit),reference(rows,limit));
  }
});

test("普通历史五万条只读取末四十条，末段工具组不截断",()=>{
  let reads=0;
  const track=messages=>new Proxy(messages,{get(target,key){
    if(typeof key==="string"&&/^\d+$/.test(key))reads++;
    return target[key];
  }});
  const rows=Array.from({length:50_000},(_,i)=>msg(i+1,"agent","text",{text:"回"+i}));
  const tail=mini(track(rows));
  assert.equal(reads,40);
  assert.equal(tail[0].key,"a49961");
  assert.equal(tail.at(-1).key,"a50000");
  assert.deepEqual(mini(rows,0),[]);
  rows.push(...Array.from({length:6_000},(_,i)=>tool(i+50_001,"调用"+i)),tool(56_001,"SuggestNextTask"));
  reads=0;
  assert.deepEqual(mini(track(rows),1),[{kind:"tools",count:6_000,key:"t50001",last:"调用5999"}]);
  assert.equal(reads,6_002);
});

test("空白用户消息切断工具组，不展示也不合并两侧",()=>{
  const rows=[tool(1,"前"),msg(2,"user","text",{text:" \n "}),tool(3,"后")];
  assert.deepEqual(mini(rows),[{kind:"tools",count:1,key:"t1",last:"前"},{kind:"tools",count:1,key:"t3",last:"后"}]);
  assert.deepEqual(mini(rows,1),mini(rows).slice(-1));
});
