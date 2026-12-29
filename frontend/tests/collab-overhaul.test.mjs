// plan-core4-1228：执行正式 TypeScript 模块，验证成员身份、工具顺序与计时。从测试进程不读取真实账号。
import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
const {buildSync}=createRequire(import.meta.resolve("vite"))("esbuild");
function load(name){
  const file=fileURLToPath(new URL("../src/features/collaboration/"+name+".ts",import.meta.url));
  const source=buildSync({entryPoints:[file],write:false,bundle:true,loader:{".vue":"text"},format:"esm",target:"es2022",platform:"node"}).outputFiles[0].contents;
  return import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
}
const presets=await load("collabPresets");
const {orderedTeam,memberProcess,changedFiles}=await load("collabProcessAdapter");
const quota=await load("quotaPresentation");
test("一款内置模型即可担任两个独立角色，首轮核对房间身份与资料范围",()=>{
  const sources=[{agent:"codex",installed:true,account_id:80,models:[{id:"external"}]},
    {agent:"chatcoder",models:[{id:"local",name:"合成模型"}]}];
  let id=0;
  assert.equal(presets.presets.length,4);
  for(const item of presets.presets){
    const r=presets.makePreset(item.id,sources,()=>String(++id));
    assert.equal(r.members.length,2);
    assert.equal(new Set(r.members.map(m=>m.ref)).size,2);
    assert.ok(r.members.every(m=>m.model==="local"&&m.access==="readonly"));
    const room={roster_rev:1,generation:"A",members:r.members.map(m=>({...m,member_id:"m"+m.ref,binding_revision:m.ref}))};
    const call=presets.firstDispatch(room,r.members.slice(0,1),"第一轮","parallel",{...presets.emptyResources(),project_paths:["src/App.vue"]});
    assert.deepEqual(call.resource_member_ids,[room.members[0].member_id]);
    assert.deepEqual(call.read_member_ids,[]);
    assert.throws(()=>presets.firstDispatch({...room,roster_rev:2},r.members,"确认","parallel",presets.emptyResources()));
  }
  assert.equal(presets.suggestedRoomTitle(" 🧭 修复布局。检查窄屏。"),"🧭 修复布局");
  assert.equal(presets.makePreset("preset-review",[],()=>""),undefined);
});
test("并发成员与跨页交流去重配对，正文不进入工具块，最终总结在交流后",()=>{
  const j=i=>({job_id:"j"+i,started_seq:i,member_id:"m"+i,state:"running",kind:"opinion"});
  const row={id:2,jobs:[j(3),j(1),j(2),{...j(12),kind:"summary",state:"done",text:"汇总"}]};
  const q={round_id:2,round_seq:5,seq:10,exchange_id:"qa",event_id:"q",kind:"requested"};
  const a={...q,seq:11,round_seq:8,event_id:"a",kind:"answered"};
  const output=orderedTeam(row,[a,{...q,round_id:3},q]);
  assert.deepEqual(output.map(v=>v.seq),[1,2,3,5,12]);
  assert.deepEqual(output[3].events.map(v=>v.event_id),["q","a"]);
  const t={key:"x",name:"fs_edit",args:{path:"a.ts"},output:"完成",state:"done"};
  const source={text:"公开回答",thinking:"核实",tools:[t,{...t,key:"y",state:"running"}],
    timeline:[{kind:"thinking",text:"核实"},{kind:"tool",index:0,key:"x"},{kind:"tool",index:0,key:"x"},{kind:"text",text:"公开回答"}]};
  const process=memberProcess(source,9,2,true);
  assert.equal(process.model.messages.length,4);
  assert.equal(process.pending.size,1);
  assert.ok(process.model.messages.every(m=>m.session_id===-9&&m.turn_id===2&&m.msg_type!=="text"));
  assert.equal(process.blocks[0].kind,"mixed");
  assert.equal(changedFiles({jobs:[source]}).size,1);
});
test("过期快照保留未来重置时间，余额 0 与无限量不同，扩展池不挤占基础窗口",()=>{
  const now=1700000000000;
  const b={id:"codex:primary",window:"5h",reset_epoch:now/1000+8280,label:"5 小时限额",remaining_pct:0};
  assert.equal(quota.countdown(b,now),"2 小时 18 分后重置");
  assert.equal(quota.countdown(b,now+60000),"2 小时 17 分后重置");
  assert.equal(quota.quotaStale({quota_updated_at:now-300000},now),true);
  assert.equal(quota.creditText({credits:{balance:0}}),"可用余额 0");
  assert.equal(quota.creditText({credits:{unlimited:true}}),"积分不限量");
  assert.deepEqual(quota.buckets({provider:"codex",buckets:[b,{...b,id:"codex:other:primary"}]},now).map(v=>v.perModel),[false,true]);
});
test("只读历史不提示手动刷新，可重试的额度错误优先于旧状态",()=>{
  const old={status:"low",error:"额度读取失败，请手动刷新",credits:{balance:0}};
  const snapshot=quota.quotaFeedback(old,false);
  assert.equal(snapshot.error,"");assert.equal(snapshot.status,"");
  assert.match(snapshot.snapshotNote,/已保存的额度/);assert.doesNotMatch(snapshot.snapshotNote,/请手动刷新/);
  assert.equal(quota.quotaFeedback({...old,quota_supported:false},false).status,"API Key");
  assert.equal(quota.quotaFeedback(old,true,"刷新超时").error,"刷新超时");
  assert.equal(quota.quotaFeedback({status:"ok"},true,"刷新超时").status,"刷新失败");
  assert.equal(quota.quotaFeedback({status:"low"},true).status,"偏低");
  assert.equal(quota.quotaFeedback({status:"ok"},true).status,"正常");
});
