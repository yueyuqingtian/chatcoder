// plan-core4-1228：离线房间快照，不启动外部软件，不访问日用目录。
import {h,ref,computed,shallowReactive,shallowRef} from "vue";
import CollaborationSettings from "../src/features/collaboration/CollaborationSettings.vue";
import Accounts from "../src/features/collaboration/Accounts.vue";
import "../../client/src/styles/collab-settings.css";
import TeamSetup from "../src/features/collaboration/TeamSetup.vue";
import TeamConversation from "../src/features/collaboration/TeamConversation.vue";
import "../src/native-desk/room.css";
import TeamMessages from "../src/features/collaboration/TeamMessages.vue";
import {DEFAULTS} from "../src/core/collaboration";
import "../src/features/collaboration/team.css";
import "../src/features/collaboration/collab-shell.css";
import "../src/features/collaboration/roomCardParity.css";
const models=[{id:"model-1",name:"项目分析模型",efforts:["medium"],default:"medium",window:200000}];
const sources=ref([{agent:"chatcoder",installed:true,models,error:""}]);
const projects=[{id:1,name:"工作区",path:"D:/fixture",archived:false},{id:2,name:"移动端工程",path:"D:/fixture-mobile",archived:false}];
const s=shallowReactive({projects,projectId:1,sessionId:37,language:"zh",route:"collaboration",settings:{},notify(){},openSettings(){},profile:{isolated:true}});
const directory={prefs:ref({...DEFAULTS}),chosen:ref(),warning:ref(""),teams:ref([]),setup:{},reload:async()=>{}};
const selected=ref(0);
const vm={directory,s,project:ref(1),title:ref(""),projects:ref(projects.map(r=>({label:r.name,value:r.id}))),scan:async()=>{},sources,scanning:ref(false),
  rooms:shallowRef([]),draft:ref(""),stagedAttachments:ref([]),stagedPaths:ref([]),stagedSessions:ref([]),select(id){selected.value=id;}};
const start=Date.now()-18400;
const members=["知微","澄明","小满"].map((display_name,i)=>({display_name,role_name:["代码审查","实现方案","回归验证"][i],
  model_name:models[0].name,name:models[0].name,model:"model-1",member_id:"member-"+i,avatar:String(i),agent:"chatcoder",access:"readonly",binding_revision:"v1",window:200000}));
const room={id:5,title:"修复协作窗口切换",contract_version:2,generation:"room-a",members,lead_member_id:"member-0",roster_rev:1,project:2,default_strategy:"discuss"};
const tool=(i,state="done",name="fs_edit")=>({key:"t"+i,name,state,started:start+i*1000,ended:state==="running"?undefined:start+1500+i*1000,
  duration_ms:state==="running"?undefined:1400,args:{path:"src/App.vue"},output:name==="fs_edit"?"@@ -40 +40 @@\n-const round = 1\n+const round = 2":"已读取焦点处理逻辑",
  change_stat:name==="fs_edit"?{path:"src/App.vue",additions:4,deletions:i===1?2:1}:undefined});
const done=ref(false);
const round=computed(()=>{
  const jobs=members.map((m,i)=>{
    const thinking=["核对窗口切换时的事件顺序","追踪房间标识和请求代次","检查两个房间来回切换的回归场景"][i];
    const tools=i===0?[tool(1),tool(2),tool(3,done.value?"done":"running")]:i===1?[tool(4,done.value?"done":"running","fs_read")]:[];
    const text=done.value?["确认旧回执覆盖了新窗口。","在写入前核对房间标识和请求代次。","已补充双窗口切换场景。"][i]:"";
    return {...m,kind:"opinion",job_id:"job-"+i,attempt:1,started_seq:i+1,started:start+i*200,ended:done.value?start+14200+i*100:undefined,
      state:done.value?"done":"running",stage:done.value?"":"处理中",text,thinking,tools,handoff:{window:200000,fixed_tokens:11200,history_tokens:7200,included_rounds:3,entries:[]},
      timeline:[{kind:"thinking",text:thinking},...tools.map((t,index)=>({kind:"tool",index,key:t.key})),{kind:"text",text}]};
  });
  if(done.value)jobs.push({...members[0],kind:"summary",job_id:"summary",started_seq:22,state:"done",tools:[],text:"**结论** 旧回执不得写入新窗口，回归用例已补齐。"});
  return {room_id:room.id,mode:"discuss",id:7,started:start,running:!done.value,prompt:"请一起排查切换窗口后出现旧消息的问题，给出修复方案并复核。",jobs,
    plan:{v2:true,state:done.value?"finished":"running",target_member_ids:members.map(m=>m.member_id),calls:done.value?5:3,used:done.value?1:0,limit_total:20}};
});
const events=computed(()=>done.value?[{event_id:"e1",seq:1,round_seq:14,exchange_id:"x",kind:"requested",sender_name:"知微",recipient_name:"小满",text:"切换后能复现吗？",round_id:7},
  {event_id:"e2",seq:2,round_seq:21,exchange_id:"x",kind:"answered",sender_name:"小满",recipient_name:"知微",text:"能，延迟返回时稳定复现。",round_id:7,
   process:{tools:[tool(5,"done","fs_read")],started_at:start+15000,ended_at:start+16000}}]:[]);
const ctx=shallowReactive({vm,room,view:"key",get byRound(){return new Map([[7,events.value]]);},go(){},quote(){},retry(){},select(){return true;}});
window.finishTeam=()=>{done.value=true;};
const showRail=ref(true);
function fullRoom(empty=false){
  done.value=true;
  s.profile={isolated:true,git:true};
  const prior=Array.from({length:6},(_,i)=>({...round.value,id:i+1,prompt:(i===0?"最早的对齐任务":"检查异步快照和异常情况")+" "+(i+1),started:start-(7-i)*60000,
    jobs:[{...round.value.jobs[0],text:"第 "+(i+1)+" 轮答复",ended:start-(7-i)*60000+15700,tools:[],timeline:[],thinking:""}]}));
  const page=shallowRef({rounds:empty?[]:[...prior,round.value],queue:[]});
  Object.assign(vm,{active:shallowRef(room),entry:ref(room.id),restoredHistory:ref(false),reading:ref(false),canReadMore:ref(false),older:ref(false),
    members:ref([]),earlierFailure:ref(""),failure:ref(""),page,stagedExtensions:ref([]),hasStagedResources:computed(()=>!!vm.stagedPaths.value.length),read(){},clearStaged(){}});
  window.inspectOwner=()=>[s.projectId,s.sessionId,s.route,vm.stagedPaths.value];
  window.revokeRoom=()=>vm.active.value={...room,generation:"room-b"};
  return h("section",{class:"co-workspace co-shell-workspace","data-plugin":"rooms-shell",style:{display:"flex",height:"100%",flexDirection:"column"}},[
    h(TeamConversation,{vm,room,open:!empty&&showRail.value,narrow:false,dialog:false,onToggle:()=>showRail.value=!showRail.value,onClose:()=>showRail.value=false})
  ]);
}
const installed=[...sources.value,{agent:"codex",installed:true,models,version:"已检测到"}, {agent:"antigravity",installed:true,models}];
const host={subscribe:()=>()=>{},state:()=>({scanning:false,sources:installed,items:installed.map(src=>({id:src.agent,
  name:{chatcoder:"ChatCoder",codex:"Codex",antigravity:"Antigravity"}[src.agent],path:"",status:1,error:""}))}),
  rolePage:{read:()=>({phase:"ready",views:{render:()=>h("div","角色库")}}),subscribe:()=>()=>{}},
  capabilities:{contract_version:2,cli_picker:false,bounds:{collab_exchange_limit:[1,10000],collab_handoff_rounds:[0,500],collab_handoff_max_chars:[100,1000000]}},
  load:async()=>({...DEFAULTS}),writer:{settle:async()=>{},discardFailures(){},send:async delta=>{window.settingsWrites.push(delta);return "";}},scan(){},models(){},failed(){}};
window.settingsWrites=[];
export const teamScreens={
  quota:()=>h("div",{class:"ui-page",style:{height:"100%",overflow:"auto",padding:"12px",boxSizing:"border-box"}},[
    h("div",{class:"ui-page-inner"},[h(CollaborationSettings,{host,isolated:true},{
      accounts:()=>h(Accounts,{isolated:true,codexAccounts:true,antigravityAccounts:true,sources:installed,symbol:()=>({d:""})})
    })])]),
  teamrail:()=>fullRoom(),emptyroom:()=>fullRoom(true),
  launch:()=>selected.value?h("div",{id:"room-opened"},String(selected.value)):h(TeamSetup,{vm}),
  teamflow:()=>h("section",{class:"co2-body"},[h("div",{class:"co2-chat"},[h("div",{class:"co-flow"},[h("div",{class:"co2-log"},[h(TeamMessages,{ctx,row:round.value})])])])]),
};
