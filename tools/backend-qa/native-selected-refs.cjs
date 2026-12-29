"use strict";
// 仅用用户当前选中的可见名称，确认数据库、WS、本机模型三边一致。
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {events}=require("./native-text-paths.cjs");
module.exports=function selected(){
  const calls=[],content="QA：参考当前选择 🌳";
  async function checkPayload(q,res){
    if(![content,"QA：另起一问"].includes(q.messages.at(-1)?.content))return false;
    calls.push(q);
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({choices:[{message:{content:"已读可见名称"},finish_reason:"stop"}]}));
    return true;
  }
  async function run({port,api,request,auth,project,model,stats,apps,folder,parent}){
    const id="native-doc",version="1.2.3";
    const home=path.join(apps,id,version);
    fs.mkdirSync(home,{recursive:true});
    fs.writeFileSync(path.join(home,"manifest.json"),JSON.stringify({appId:id,name:"目录索引",version,
      description:"not-selected-description",environment:{private:"not-selected-data"},
      methods:[{name:"never-call"}]}),{flag:"wx"});
    fs.writeFileSync(path.join(folder,"guide.md"),"not-selected-file",{flag:"wx"});
    fs.mkdirSync(path.join(folder,"文档"));
    const project2=path.join(folder,"other");
    fs.mkdirSync(project2);
    const foreign=await api("POST","projects",{name:"隔离",path:project2});
    const session=async(pid,title)=>(await api("POST","sessions",{title,project_id:pid,model_id:model})).id;
    const other=await session(foreign.id,"异项目");
    const sid=await session(project,"当前会话");
    const route="turns/sessions/"+sid;
    const file={kind:"file",value:"guide.md",label:"guide.md"};
    const ref={kind:"session",value:String(parent),label:"中文合成会话",project_label:"合成"};
    const app={kind:"microapp",value:id,version,label:"目录索引"};
    const card={kind:"ui-selection",label:"选项 A",value:"item-1"};
    const refs=[file,{kind:"dir",value:"文档",label:"文档"},ref,app,card];
    const body={session_id:sid,model_id:model,mode:"agent",content,refs};
    if(process.argv[5]==="--baseline"){
      const result=await request("POST","/api/turns",body,409);
      assert(result.json.error.message.includes("引用"));
      assert.equal(calls.length,0);
      assert.deepEqual(await api("GET",route),[]);
      stats.selected={validRefsStatus:409,modelCalls:calls.length};
      return null;
    }
    const many=Array.from({length:16},(_,i)=>({kind:"file",label:"b".repeat(509)+i,
        value:"a".repeat(504)+"/"+"b".repeat(509)+i}));
    const variants=[
      [413,many],
      [422,"bad-shape"],[422,[file,file]],[422,[{...file,value:"../escape"}]],
      [422,[{...file,value:"D:/docs"}]],[422,[{...file,value:".env",label:".env"}]],
      [422,[{...card,detail:"not-selected-detail"}]],[422,[{...app,method:"never-call"}]],
      [409,[{...ref,value:String(sid),label:"当前会话"}]],
      [409,[{...ref,value:String(other),label:"异项目",project_label:"隔离"}]],
      [409,[{...ref,label:"stale"}]],[409,[{...ref,project_label:"stale"}]],
      [409,[{...app,label:"stale"}]],[409,[{...app,version:"1.2.2"}]],
      [409,[{kind:"mcp",value:"no",label:"no"}]],
    ];
    const before=await api("GET",route+"/messages/page");
    for(const [status,changed] of variants){
      const {json}=await request("POST","/api/turns",{...body,refs:changed},status);
      assert(json.error.message.includes("引用"));
    }
    await request("POST","/api/turns",{...body,content:"x".repeat(15900)},413);
    await request("POST","/api/turns",{...body,mode:"plan"},409);
    assert.deepEqual(await api("GET",route+"/messages/page"),before);
    assert.deepEqual(await api("GET",route),[]);
    assert.equal(calls.length,0);
    let start;
    await events(port,sid,auth,async({seen,tape})=>{
      start=await api("POST","turns",body);
      const event=await seen("message.created");
      const user=event.payload.msg;
      assert.equal(user.id,start.user_message_id);
      assert.equal(user.turn_id,start.id);
      assert.equal(user.session_id,sid);
      assert.deepEqual(user.content,{text:content,model_id:model,refs});
      await seen("session.completed");
      assert.equal(tape.filter(e=>e.event==="message.created"&&e.payload.msg.sender_type==="user").length,1);
    });
    const read=async()=>{
      const all=await api("GET",route+"/messages");
      const page=await api("GET",route+"/messages/page");
      assert.deepEqual(all,page.items);
      assert.deepEqual(all[0].content,{text:content,model_id:model,refs});
      assert.equal(all[1].content.text,"已读可见名称");
      assert.equal(all[0].id,start.user_message_id);
      assert(page.boundary_turn_ids.includes(start.id));
    };
    await read();
    assert.equal(calls.length,1);
    const [context,prompt]=calls[0].messages;
    assert.equal(calls[0].messages.length,2);
    assert.equal(context.role,"user");
    assert.deepEqual(JSON.parse(context.content).references,refs);
    assert.equal(prompt.content,content);
    assert(!JSON.stringify(calls[0]).match(/not-selected|never-call|本地合成提问|林海|隐藏推理/));
    await events(port,sid,auth,async({seen})=>{
      await api("POST","turns",{session_id:sid,content:"QA：另起一问"});
      await seen("session.completed");
    });
    assert.equal(calls.length,2);
    assert(!JSON.stringify(calls[1]).match(/guide\.md|native-doc|not-selected|never-call|中文合成会话/));
    stats.selected={types:refs.map(r=>r.kind),denied:variants.length+2,
      websocket:true,modelCalls:2,noReplay:true,reopened:false};
    return async()=>{await read();assert.equal(calls.length,2);stats.selected.reopened=true;};
  }
  return {run,checkPayload};
};
