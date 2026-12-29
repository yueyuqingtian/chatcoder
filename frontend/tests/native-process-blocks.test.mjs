/** Synthetic source fixtures for view-only grouping; no live host or request. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const raw=readFileSync(new URL("../src/native-stream/processBlocks.ts",import.meta.url),"utf8");
const {code}=transformSync(raw,{loader:"ts",format:"esm",target:"es2022"});
const {processBlocks,includesToolHit,uniquePendingKeys,currentToolGroups,hasLegacyEdit}=
  await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

const owner={session_id:7,id:33};
const message=(id,msg_type,content={},patch={})=>
  ({id,msg_type,content,thread_id:null,session_id:owner.session_id,turn_id:owner.id,sender_type:"agent",...patch});
const think=(id)=>message(id,"thinking",{text:"consider"});
const call=(id,key,tool)=>message(id,"tool_call",{call_key:key,tool});
const reply=(id,key,tool)=>message(id,"tool_result",{call_key:key,tool});
function spy(...groups){
  const calls=[];
  function run(rows){calls.push(rows);return groups.shift();}
  return {calls,run};
}
test("mixed presentation keeps raw thought and old interleaved tool pairs and both exact ids",()=>{
  const a=call(1,"a","fs_read"),b=call(2,"b","editor_apply_diff"),r=reply(3,"a","fs_read");
  const thought=think(4),legacy=message(5,"text",{thinking:true});
  const pairs=[{key:"a",first:a,reply:r},{key:"b",first:b}];
  const p=spy(pairs);
  const actual=processBlocks([a,b,r,thought,legacy],owner,p.run);
  assert.deepEqual(actual.map(b=>b.kind),["mixed"]);
  assert.deepEqual(p.calls,[[a,b,r]]);
  assert.equal(actual[0].parts[0].groups,pairs);
  assert.equal(actual[0].parts[1].item,thought);
  assert.equal(actual[0].parts[2].item,legacy);
  assert.ok(includesToolHit(pairs,1)&&includesToolHit(pairs,3)&&!includesToolHit(pairs,4));
  assert.ok(hasLegacyEdit(pairs));
});
test("keeps all system / user / public / compact / structured events outside the process",()=>{
  const sys=message(4,"thinking",{workflow_wakeup:true}),user=message(5,"text",{thinking:true},{sender_type:"user"});
  const publicText=message(6,"text",{text:"public"}), compact=message(7,"summary",{checkpoint:true});
  const approval=message(8,"approval");
  const t=think(1), c=call(2,"a","fs_read"), plan=call(3,"plan","PlanWorkflow");
  const p=spy([{key:"a",first:c},{key:"plan",first:plan}]);
  const actual=processBlocks([t,c,plan,sys,user,publicText,compact,approval],owner,p.run);
  assert.deepEqual(actual.map(b=>b.kind),["mixed","tools","item","item","item","item","item"]);
  assert.equal(actual[1].flat,true);
  assert.deepEqual(actual.slice(2).map(b=>b.item),[sys,user,publicText,compact,approval]);
});
test("spawn/continue are separate at the original call anchor without breaking tool pairing",()=>{
  const a=call(2,"a","fs_read"), s=call(3,"s","SubAgentAsync"), r=reply(4,"a","fs_read");
  const rs=reply(5,"s","spawn_subagent"),again=call(6,"r","resume_subagent");
  const pair={key:"a",first:a,reply:r},spawn={key:"s",first:s,reply:rs},resume={key:"r",first:again};
  const p=spy([pair,spawn,resume]);
  const actual=processBlocks([think(1),a,s,r,rs,again,think(7)],owner,p.run);
  assert.deepEqual(p.calls,[[a,s,r,rs,again]]);
  assert.deepEqual(actual.map(b=>[b.kind,b.key]),[["mixed","flow:1"],["tools","flow:3"],["tools","flow:6"],["item","flow:7"]]);
  assert.equal(actual[0].parts[1].groups[0],pair);
  assert.equal(actual[1].groups[0],spawn);
  assert.ok(includesToolHit(actual[1].groups,5));
});
test("missing or foreign turn keeps old ordinary tool groups and separate reasoning",()=>{
  const t=think(1),foreign=message(2,"tool_call",{tool:"fs_read"},{turn_id:34});
  const r=reply(3,"a","fs_read");
  for(const scope of [undefined,owner]){
    const groups=[{key:"",first:foreign},{key:"a",reply:r}], p=spy(groups);
    const actual=processBlocks([t,foreign,r],scope,p.run);
    assert.deepEqual(actual.map(b=>b.kind),["item","tools"]);
    assert.equal(actual[1].groups,groups);
  }
});
test("running preview needs the unique raw pending call, same tool, live positive record and no reply",()=>{
  const a=call(1,"a","fs_read"), b=call(2,"b","editor_apply_diff"), rb=reply(3,"b","editor_apply_diff");
  const pending=uniquePendingKeys([a,b,rb]),groups=[{key:"a",first:a},{key:"b",first:b}];
  const ok={call_key:"a",tool:"fs_read",args_preview:"path"};
  assert.deepEqual(currentToolGroups(groups,pending,{a:ok,b:{call_key:"b",tool:"editor_apply_diff"}}),[{key:"a",extra:ok}]);
  assert.deepEqual(currentToolGroups(groups,pending,{a:{...ok,tool:"another"}}),[]);
  assert.deepEqual(currentToolGroups(groups,pending,{a:{...ok,ok:true}}),[]);
  assert.deepEqual(currentToolGroups(groups,uniquePendingKeys([a,a]),{a:ok}),[]);
});

test("old workflow resume, suggestion and interactive tool names break the visual run",()=>{
  for(const name of ["resume_workflow","ResumeWorkflow","suggest_next_task","SuggestNextTask","present_ui","alias__present_ui"]){
    const read=call(2,"a","fs_read"), stop=call(3,"stop",name), ordinary={key:"a",first:read}, reserved={key:"stop",first:stop};
    const p=spy([ordinary,reserved]);
    const actual=processBlocks([think(1),read,stop,think(4)],owner,p.run);
    assert.deepEqual(actual.map(b=>b.kind),["mixed","tools","item"]);
    assert.equal(actual[1].groups[0],reserved);
    assert.equal(actual[1].flat,true);
  }
});

test("subagent mail-box notices become inline chronological tool rows and fold like regular tools",()=>{
  const notice=(id,kind,text)=>message(id,"text",{text,mailbox:{kind,source_session_id:owner.session_id}},
    {sender_type:"system"});
  const report=notice(2,"subagent_report","【子代理进度上报 subagent#7「搜代码」】已找到 3 处入口");
  const done=notice(3,"subagent_completion","【子代理已完成 subagent#7「搜代码」】结论：入口在 a.ts");
  const failed=notice(4,"subagent_completion","【子代理失败 subagent#7】超时");
  const question=notice(5,"subagent_question","【子代理提问 subagent#7「搜代码」】继续吗？");
  const plain=message(6,"text",{text:"普通正文",mailbox:{kind:"unknown_kind"}},{sender_type:"system"});
  const p=spy();
  const actual=processBlocks([report,done,failed,question,plain],owner,p.run);
  assert.deepEqual(actual.map(b=>b.kind),["tools","tools","item"]);
  assert.equal(actual[0].flat,undefined);
  assert.equal(actual[0].groups.length,3);
  assert.equal(actual[1].flat,true);
  assert.equal(actual[1].groups[0].extra.tool,"subagent_question");
  const [r,c,f]=actual[0].groups;
  assert.equal(r.key,"subag-2");
  assert.equal(r.extra.tool,"subagent_report");
  assert.deepEqual(r.extra.args,{agent_id:7,title:"搜代码",status:""});
  assert.equal(r.extra.output,"已找到 3 处入口");
  assert.equal(r.extra.ok,true);
  assert.equal(c.extra.tool,"subagent_completion");
  assert.equal(c.extra.args.status,"已完成");
  assert.equal(c.extra.output,"结论：入口在 a.ts");
  assert.equal(f.extra.ok,false);
  assert.equal(f.extra.args.status,"失败");
  assert.equal(actual[2].item,plain);
});

test("skips legacy artifact, task_card, fork divider and blank agent text without breaking tool groups",()=>{
  const a=call(1,"a","fs_read"),ra=reply(2,"a","fs_read");
  const art=message(3,"artifact",{artifact_ids:[25744],agent_name:"chatcoder",files:["a.java"]});
  const card=message(4,"task_card",{task_id:9,title:"审查任务",status:"done"});
  const fork=message(5,"system",{text:"分支",divider:"fork"},{sender_type:"system"});
  const blank=message(6,"text",{text:"   "});
  const b=call(7,"b","fs_read"),rb=reply(8,"b","fs_read");
  const attachOnly=message(9,"text",{text:"",attachments:[{file_id:"f1",filename:"a.png"}]});
  const pub=message(10,"text",{text:"完成"});
  const pairA=[{key:"a",first:a,reply:ra}],pairB=[{key:"b",first:b,reply:rb}];
  const p=spy([...pairA,...pairB]);
  const actual=processBlocks([a,ra,art,card,fork,blank,b,rb,attachOnly,pub],owner,p.run);
  assert.deepEqual(p.calls,[[a,ra,b,rb]]);
  assert.deepEqual(actual.map(x=>x.kind),["tools","item","item"]);
  assert.deepEqual(actual[0].groups,[...pairA,...pairB]);
  assert.equal(actual[1].item,attachOnly);
  assert.equal(actual[2].item,pub);
});

test("converts legacy subsession and background command mailbox notices into tool rows",()=>{
  const subq=message(1,"text",{
    text:"[子会话汇报]「修登录」提问（question_id=q_1）：继续改吗？\n答复方式：send_to_subsession(1)",
    question_id:"q_1",
  },{sender_type:"system"});
  const subr=message(2,"text",{
    text:"[子会话汇报]「修登录」汇报：已定位根因",
    subsession_report:true,
    mailbox:{kind:"subsession_report",source_session_id:8},
  },{sender_type:"system"});
  const subDone=message(3,"text",{
    text:"[子会话汇报]「修登录」结束：turn 2 执行失败。结论原文：构建报错",
    subsession_report:true,
    mailbox:{kind:"subsession_result",source_session_id:8},
  },{sender_type:"system"});
  const bgDone=message(4,"text",{
    text:"后台命令已完成",
    mailbox:{kind:"bg_command_done"},
    bg_items:[
      {command:"npm test",shell_id:"s1",returncode:0,elapsed:65,tail:"ok"},
      {command:"npm run build",shell_id:"s2",returncode:1,elapsed:12,tail:"err"},
    ],
  },{sender_type:"system"});
  const bgStop=message(5,"text",{
    text:"已停止",
    mailbox:{kind:"bg_command_stopped"},
    bg_items:[{command:"npm run dev",shell_id:"s3",elapsed:3720}],
  },{sender_type:"system"});
  const actual=processBlocks([subq,subr,subDone,bgDone,bgStop],owner,spy().run);
  assert.deepEqual(actual.map(x=>x.kind),["tools","tools"]);
  assert.equal(actual[0].flat,true);
  assert.equal(actual[0].groups[0].extra.tool,"subsession_question");
  assert.equal(actual[0].groups[0].extra.args.title,"修登录");
  assert.equal(actual[0].groups[0].extra.output,"继续改吗？");
  const [rep,done,okBg,failBg,stopBg]=actual[1].groups;
  assert.equal(rep.extra.tool,"subsession_report");
  assert.equal(rep.extra.output,"已定位根因");
  assert.equal(done.extra.tool,"subsession_result");
  assert.equal(done.extra.ok,false);
  assert.equal(done.extra.args.status,"执行失败");
  assert.equal(done.extra.output,"构建报错");
  assert.equal(okBg.extra.tool,"bg_command_done");
  assert.equal(okBg.extra.ok,true);
  assert.match(okBg.extra.output,/退出码 0（成功） · 耗时 1 分 05 秒/);
  assert.equal(failBg.extra.ok,false);
  assert.equal(stopBg.extra.tool,"bg_command_stopped");
  assert.equal(stopBg.extra.ok,true);
  assert.match(stopBg.extra.output,/已运行 1 小时 02 分/);
});

test("NativeMessageEntry handles checkpoint before system divider and narrows raw details fallback",()=>{
  const vue=readFileSync(new URL("../src/native-stream/NativeMessageEntry.vue",import.meta.url),"utf8");
  const tpl=vue.slice(vue.indexOf("<template>"));
  const compactAt=tpl.indexOf("<NativeCompactCard");
  const dividerAt=tpl.indexOf("<DividerLine");
  assert.ok(compactAt>0&&dividerAt>compactAt,"checkpoint card must precede generic system divider");
  assert.ok(tpl.includes("msg.msg_type === 'artifact'")&&tpl.includes("msg.msg_type === 'task_card'"));
  assert.match(tpl,/v-else-if="\(msg\.msg_type === 'tool_call' \|\| msg\.msg_type === 'tool_result'\) && content\.thinking !== true"[^>]*class="ntr-trace"/);
});

test("collectRows hides fork dividers and prunes consecutive or trailing model_changed dividers",()=>{
  const recRaw=readFileSync(new URL("../src/native-stream/records.ts",import.meta.url),"utf8");
  const {code:recCode}=transformSync(
    recRaw.replace(/^import\s+.*from\s+["']\.\.\/core\/failedReply["'];?/m,
      "const regenerateInput=()=>null,resolveFailedReply=()=>false;"),
    {loader:"ts",format:"esm",target:"es2022"},
  );
  return import("data:text/javascript;base64,"+Buffer.from(recCode).toString("base64")).then(({collectRows})=>{
    const m=(id,msg_type,content,patch={})=>({id,session_id:7,turn_id:null,thread_id:null,sender_type:"system",msg_type,content,...patch});
    const d1=m(1,"system",{text:"已切换至 A",divider:"model_changed"});
    const d2=m(2,"system",{text:"已切换至 B",divider:"model_changed"});
    const fk=m(3,"system",{text:"fork",divider:"fork"});
    const u1=m(4,"text",{text:"hi"},{sender_type:"user",turn_id:1});
    const d3=m(5,"system",{text:"已切换至 C",divider:"model_changed"});
    const latest=collectRows({sessionId:7,turns:[],messages:[d1,d2,fk,u1,d3],newer:false},[]);
    assert.deepEqual(latest.flatMap(r=>r.items.map(x=>x.id)),[2,4]);
    const paged=collectRows({sessionId:7,turns:[],messages:[d1,d2,fk,u1,d3],newer:true},[]);
    assert.deepEqual(paged.flatMap(r=>r.items.map(x=>x.id)),[2,4,5]);
  });
});