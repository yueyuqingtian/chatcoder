// plan-20261216-rust：前端、原生后端和桌面联调使用同一套合成消息，禁止读取本机用户数据。
const { createHash } = require("node:crypto");
function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}
function digest(value) {
  return createHash("sha256").update(canonical(value), "utf8").digest("hex");
}
function fixture() {
  const sessionId=910001;
  const messages=[], turns=[], events=[];
  const stamp="2026-11-01T05:00:00Z";
  let id=0;
  const item=(turn_id,msg_type,content,user=false)=>({
    id:++id, session_id:sessionId, turn_id, thread_id:null, sender_type:user?"user":"agent",
    sender_id:1,msg_type,content,token_usage:0,created_at:stamp,
  });
  for(let num=1;num<=200;num++) {
    messages.push(item(num,"text",{text:"请检查第 "+num+" 轮的渲染与操作。"},true));
    for(let j=0;j<4;j++){
      const call_key="call-"+num+"-"+j;
      messages.push(item(num,"tool_call",{tool:"fs_read",call_key,args:{path:"src/module-"+j+".ts"}}));
      messages.push(item(num,"tool_result",{tool:"fs_read",call_key,output:"检查通过，文件内容完整。",ok:true}));
    }
    messages.push(item(num,"text",{text:"### 第 "+num+" 轮检查结果\n\n已完成消息结构和操作路径检查。滚动阅读时保持位置，运行反馈与正文分层展示。\n\n- 操作入口清楚\n- 消息顺序正确\n- 面板可以实时拖动"}));
    turns.push({id:num,session_id:sessionId,status:"completed",started_at:stamp,completed_at:"2026-11-01T05:00:10Z"});
  }
  const payload={session_id:sessionId,agent_id:1};
  for(let j=0;j<630;j++)events.push({at_ms:1000*(j+1)/150,event:"token.delta",payload:{...payload,delta:"预览"}});
  for(let j=0;j<84;j++)events.push({at_ms:1000*(j+1)/20,event:"tool.result",payload:{...payload,call_key:"call-200-0",ok:true,output_preview:"QA"+j,duration_ms:50}});
  events.sort((a,b)=>a.at_ms-b.at_ms);
  events.forEach((ev,n)=>{ev.seq=n+1;});
  // 84 次是同一条工具预览的连续更新，只有最终内容落入历史。增量由最终完整文本兜底。
  const finalMessages=[item(201,"tool_result",{tool:"fs_read",call_key:"call-200-0",output:"QA83",ok:true}),
    item(201,"text",{text:"预览".repeat(630)})];
  return {version:"chatcoder-replay-v1",sessionId,turns,messages,events,finalMessages,
    durationMs:4200,tokenRate:150,toolRate:20,
    digestSpec:"SHA-256, UTF-8, JSON.stringify scalars, recursively sorted object keys, original array order, no whitespace",
    digest:digest(messages),eventDigest:digest(events),finalDigest:digest([...messages,...finalMessages])};
}
if(require.main===module){
  const data=fixture();
  if(process.argv.includes("--json"))process.stdout.write(JSON.stringify(data)+"\n");
  else console.log(JSON.stringify({version:data.version,messages:data.messages.length,events:data.events.length,digest:data.digest,eventDigest:data.eventDigest,finalDigest:data.finalDigest}));
}
module.exports={fixture,digest,canonical};
