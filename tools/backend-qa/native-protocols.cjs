"use strict";
// 只用本测试进程持有的随机回环端口，合成正文，五种独立协议格式。
const assert=require("node:assert/strict");
const {setTimeout:delay}=require("node:timers/promises");
const {events}=require("./native-text-paths.cjs");
const protocolList=[
  ["openai","CHAT","/v1","/v1/chat/completions"],
  ["openai-responses","RESPONSES","/v1","/v1/responses"],
  ["anthropic","MESSAGES","/v1","/v1/messages"],
  ["ollama","OLLAMA","","/api/chat"],
  ["gemini","GEMINI","/v1beta","/v1beta/models/qa-gemini:streamGenerateContent?alt=sse"]
];
const cases=["complete","cancel","broken","unhandled"];
const first="林🌱",last="间🎻",result=first+last;
const refs=[{kind:"file",label:"目录.md",value:"资料/目录.md"}];
function frames(format,mode) {
  const tool=mode==="unhandled";
  const end=mode==="complete";
  switch(format) {
    case "openai":{
      const token=content=>({choices:[{delta:{content}}]});
      if(tool)return [{choices:[{delta:{tool_calls:[{}]}}]}];
      const stop={choices:[{finish_reason:"stop",delta:{}}],usage:{prompt_tokens:31,completion_tokens:12}};
      return end?[token(first),token(last),stop,"[DONE]"]:[token(first)];
    }
    case "openai-responses":{
      const delta={type:"response.output_text.delta",sequence_number:1,delta:first};
      if(tool)return [{type:"response.output_item.added",item:{type:"function_call"}}];
      if(!end)return [delta];
      return [delta,delta,{...delta,sequence_number:2,delta:last},
        {type:"response.completed",sequence_number:3,response:{status:"completed",
          output:[{type:"message",content:[{type:"output_text",text:result}]}],
          usage:{input_tokens:31,output_tokens:12}}}];
    }
    case "anthropic":{
      if(tool)return [{type:"content_block_start",content_block:{type:"tool_use"}}];
      const token=text=>({type:"content_block_delta",delta:{type:"text_delta",text}});
      const start=[{type:"message_start",message:{usage:{input_tokens:31}}},
        {type:"content_block_start",content_block:{type:"text",text:""}},token(first)];
      return end?[...start,token(last),{type:"content_block_stop"},
        {type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:12}},
        {type:"message_stop"}]:start;
    }
    case "ollama":{
      if(tool)return [{message:{tool_calls:[{}]}}];
      const line={message:{content:first},done:false};
      return end?[line,{message:{content:last},done:true,done_reason:"stop",prompt_eval_count:31,eval_count:12}]:[line];
    }
    case "gemini":{
      if(tool)return [{candidates:[{content:{parts:[{functionCall:{}}]}}]}];
      const line={candidates:[{content:{parts:[{text:"隐藏",thought:true},{text:first}]}}]};
      return end?[line,{candidates:[{content:{parts:[{text:last}]},finishReason:"STOP"}],
        usageMetadata:{promptTokenCount:31,candidatesTokenCount:8,thoughtsTokenCount:4}}]:[line];
    }
    default: throw Error("protocol");
  }
}
module.exports=function suite() {
  let violation,origin,callCount=0,active;
  function configure(env,root) {
    origin=root;
    for(const [,tag,base,suffix] of protocolList) {
      const gemini=tag==="GEMINI";
      env["CHATCODER_LOCAL_"+tag+(gemini?"_ROOT":"_URL")]=origin+(gemini?base:suffix);
    }
  }
  async function serve(req,res) {
    try {
      assert(active);
      const {format,expectedPath,mode,content}=active;
      assert.equal(req.method,"POST");
      assert.equal(req.url,expectedPath);
      for(const key of ["x-api-key","authorization","cookie","x-chatcoder-desktop"])assert(!req.headers[key]);
      const parts=[];
      for await(const data of req)parts.push(data);
      const payload=JSON.parse(Buffer.concat(parts));
      const sequence=format==="gemini"?payload.contents.map(p=>({role:p.role,content:p.parts[0].text})):
        format==="openai-responses"?payload.input:payload.messages;
      if(format!=="gemini"){
        assert.equal(payload.model,"qa-"+format);
        assert.equal(payload.stream,true);
      }
      if(format==="anthropic")assert.equal(req.headers["anthropic-version"],"2023-06-01");
      if(format==="openai-responses")assert.equal(payload.store,false);
      assert.equal(sequence.length,2);
      assert.deepEqual(sequence.map(m=>m.role),["user","user"]);
      assert.deepEqual(JSON.parse(sequence[0].content).references,refs);
      assert.equal(sequence[1].content,content);
      assert(!Object.hasOwn(payload,"tools"));
      callCount++;
      const nd=format==="ollama";
      res.writeHead(200,{"Content-Type":nd?"application/x-ndjson":"text/event-stream"});
      for(const part of frames(format,mode)) {
        const raw=part==="[DONE]"?part:JSON.stringify(part);
        const buf=Buffer.from(nd?raw+"\r\n":":heartbeat\r\nevent: update\r\ndata: "+raw+"\r\n\r\n");
        const at=buf.indexOf("🌱");
        if(at>=0){res.write(buf.subarray(0,at+2));await delay(3);res.write(buf.subarray(at+2));}
        else res.write(buf);
      }
      if(mode!=="cancel")res.end();
    } catch(e) {violation=e;res.destroy();}
  }
  async function run({port,api,auth,checks,project,stop,launch}) {
    const health=await api("GET","health");
    assert.deepEqual(health.desktop_capabilities.model_protocols,protocolList.map(([name])=>name));
    const p=await api("POST","projects",{name:"隔离测试",path:project});
    const samples=[];
    for(const [format,,base,expectedPath] of protocolList) {
      const model=await api("POST","models",{name:"qa-"+format,api_format:format,
        base_url:origin+base,context_window:8192});
      const card=(await api("GET","models?desktop=1")).find(m=>m.id===model.id);
      assert(card.desktop_compatible && card.desktop_reason===null);
      assert.equal(callCount,samples.length,"read-only preflight triggered a model");
      for(const mode of cases) {
        const sid=(await api("POST","sessions",{title:format+":"+mode,project_id:p.id,model_id:model.id})).id;
        const route="turns/sessions/"+sid;
        const content="合成测试 "+format+" "+mode+" 🪴";
        const expected=mode==="complete"?"completed":mode==="cancel"?"cancelled":"failed";
        let turn;
        active={format,mode,expectedPath,content};
        await events(port,sid,auth,async({seen,tape})=>{
          turn=await api("POST","turns",{session_id:sid,mode:"chat",content,refs});
          if(mode==="cancel"){
            const delta=await seen("token.delta");
            assert.equal(delta.payload.delta,first);
            assert((await api("POST","turns/"+turn.id+"/cancel?source=main")).ok);
          }
          await seen("session.completed");
          if(violation)throw violation;
          const label="turn."+(mode==="cancel"?"interrupted":expected);
          const terminal=tape.filter(e=>["turn.completed","turn.failed","turn.interrupted",
            "session.completed"].includes(e.event)).map(e=>e.event);
          assert.deepEqual(terminal,[label,"session.completed"],format+":"+mode);
          assert(!tape.some(e=>e.event==="thinking.delta"||e.event==="tool.result"));
          const text=tape.filter(e=>e.event==="token.delta").map(e=>e.payload.delta).join("");
          assert.equal(text,mode==="complete"?result:mode==="unhandled"?"":first);
        });
        active=null;
        const rows=await api("GET",route);
        assert.equal(rows.length,1);
        assert.equal(rows[0].id,turn.id);
        assert.equal(rows[0].status,expected);
        if(mode==="complete")assert.equal(rows[0].token_usage,43);
        const messages=await api("GET",route+"/messages");
        assert.equal(messages[0].id,turn.user_message_id);
        assert.deepEqual(messages[0].content,{text:content,model_id:model.id,refs});
        if(mode==="complete"||mode==="cancel"){
          const replies=messages.filter(m=>m.msg_type==="text"&&m.sender_type==="agent");
          assert.deepEqual(replies.map(m=>m.content.text),[mode==="complete"?result:first]);
        }
        assert(!JSON.stringify(messages).includes("隐藏"));
        assert(!messages.some(m=>m.msg_type==="tool_call"||m.msg_type==="tool_result"));
        samples.push({route,rows,messages});
        assert.equal(callCount,samples.length);
      }
    }
    await stop();
    await launch("--writable");
    for(const {route,rows,messages} of samples) {
      assert.deepEqual(await api("GET",route),rows);
      assert.deepEqual((await api("GET",route+"/messages/page")).items,messages);
    }
    assert.equal(callCount,samples.length);
    if(violation)throw violation;
    checks.protocols={formats:protocolList.map(([name])=>name),cases,turns:samples.length,
      modelCalls:callCount,refs:true,reopened:true,tokenUsage:43,ws:true,utf8Split:true};
  }
  return {configure,serve,run};
};
