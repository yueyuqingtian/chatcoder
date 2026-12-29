<script setup lang="ts">
import {computed,onBeforeUnmount,watchEffect,watch,ref,shallowRef} from "vue";
import {useTurnRoster} from "../native-stream/turnRoster";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import {CAPSULE_PRIORITY,SECTION_LABEL,TOOL_CARD_SECTIONS} from "../../../client/src/store/toolCard.vanilla";
import {foldProcessRows} from "../../../client/src/components/chat/toolcard/processFold";
import {GitRows,ProcessSection,PlanSection,SubagentSection,WorkflowSection,BgTaskSection,
  type AgentState,type WorkflowState,type ProgressState,type BackgroundState} from "../plugins/sessionPanels";
import type {NativeScope} from "../native/scope";
import Glyph from "../design/atoms/Glyph.vue";
import ToolCard from "./ToolCard.vue";
import type {CardPanel} from "./card";
import {useSessionData} from "./sessionData";
import SessionBranchMenu from "./SessionBranchMenu.vue";

const p=defineProps<{scope:NativeScope;sid:number;running:boolean;runId?:number|null}>();
const s=p.scope;
const {progress,git,plan,title,members,agents:agentRecords,runs,processes,stop,stopping,current,readGit}=useSessionData(s,p.sid);
const icons=GLYPHS;
function open(kind:string,detail:{path?:string;thread?:number;run?:number}={}){
  if(!current())return;
  // 面板身份只由本会话名单中的稳定 id 确定；同名不合并，缺名保留面板自身回落。
  const ownedThread=kind==="subagent"&&detail.thread?agentRecords.value.find(a=>a.agent_id===detail.thread):undefined;
  const threadName=ownedThread?(ownedThread.name?.trim()||"子代理 #"+ownedThread.agent_id):undefined;
  s.openPanel(kind);
  s.panelRequest={kind,...detail,...(threadName?{threadName}:{}),sequence:(s.panelRequest?.sequence??0)+1,sessionId:p.sid,projectId:s.projectId};
}
// 顶部摘要和轮内实体卡共用这一份只读请求，不为每条消息重复拉取。
const roster=useTurnRoster();
const rosterOwner=Symbol("session-tools");
watchEffect(()=>roster?.publish(rosterOwner,p.sid,agentRecords.value,current,id=>open("subagent",{thread:id})));
const offSubagentProgress=s.onSession?.((event,payload)=>{
  if(!current()||(payload.session_id!=null&&payload.session_id!==p.sid))return;
  const aid=Number(payload.agent_id??payload.thread_id??0);
  if(!Number.isSafeInteger(aid)||aid<=0)return;
  if(event==="subagent.progress"){
    const summary=typeof payload.summary==="string"?payload.summary.trim():"";
    const toolName=typeof payload.tool==="string"?payload.tool.trim():"";
    const text=summary||(toolName?`正在执行 ${toolName}`:"");
    if(text)roster?.setActivity(aid,text,true);
  }else if(event==="message.created"){
    const msg=(payload.msg??payload) as {msg_type?:string;content?:Record<string,unknown>};
    const c=msg.content??{};
    if(msg.msg_type==="tool_call"&&typeof c.tool==="string"){
      const args=(c.args??c.arguments??{}) as Record<string,unknown>;
      const raw=String(args.path??args.file_path??args.directory??args.query??args.pattern??args.command??args.cmd??"").trim();
      const target=raw?raw.replace(/\\/g,"/").split("/").filter(Boolean).at(-1)??raw:"";
      roster?.setActivity(aid,`正在执行 ${c.tool}${target?" "+target:""}`,true);
    }else if(msg.msg_type==="thinking"||(msg.msg_type==="text"&&c.thinking===true)){
      roster?.setActivity(aid,"正在思考分析",true);
    }else if(msg.msg_type==="text"&&typeof c.text==="string"&&c.text.trim()){
      const line=c.text.trim().split("\n").find(l=>l.trim())?.trim()??"";
      if(line)roster?.setActivity(aid,line.slice(0,120),false);
    }
  }else if(event==="token.delta"&&typeof payload.delta==="string"&&payload.delta.trim()&&payload.is_subagent===true){
    const line=payload.delta.trim().split("\n").filter(l=>l.trim()).at(-1)?.trim()??"";
    if(line)roster?.setActivity(aid,line.slice(0,120),true);
  }else if(event==="subagent.finished"){
    const status=String(payload.status??"");
    if(status==="completed"||status==="done")roster?.setActivity(aid,"已完成子代理任务",false);
  }
});
onBeforeUnmount(()=>{offSubagentProgress?.();roster?.release(rosterOwner);});
const agents=computed<AgentState>(()=>{
  const group:AgentState={running:[],pending:[],finished:[],show:thread=>open("subagent",{thread})};
  for(const item of members.value){
    const {state}=item;
    if(state==="running"||state==="pending")group[state].push(item);
    else group.finished.push({...item,state});
  }
  group.finished.sort((a,b)=>Number("turn" in b&&b.turn===p.runId)-Number("turn" in a&&a.turn===p.runId));
  return group;
});
const rows=computed(()=>progress(p.running,p.runId).rows);
const steps=computed<ProgressState>(()=>({
  icons,entries:foldProcessRows(rows.value),
  resolve(id,kind){
    const historical=kind==="subsession";
    const agent=members.value.find(m=>m.id===id);
    const session=s.sessions.find(m=>m.id===id);
    return {historical,name:historical?session?.title||"子会话":agent?.name||"子代理",status:agent?.state||"",
      open:historical?(session?()=>s.selectSession(id):undefined):agent?()=>open("subagent",{thread:id}):undefined};
  },
}));
const flows=computed<WorkflowState>(()=>{
  const result:WorkflowState={open:[],finished:[],show:run=>open("workflow",{run})};
  for(const r of runs.value){
    const key=["draft","running","waiting_human","paused"].includes(r.status)?"open":"finished";
    result[key].push({id:r.id,title:r.title||"工作流",status:r.status,done:r.progress?.done??0,total:r.progress?.total??0});
  }
  result.finished.reverse();
  return result;
});
const ticks=new Set<(now:number)=>void>();
let timer=0;
function tick(fn:(now:number)=>void){
  ticks.add(fn);
  if(!timer)timer=window.setInterval(()=>{if(!document.hidden)for(const f of ticks)f(Date.now());},1000);
  return ()=>{ticks.delete(fn);if(!ticks.size){clearInterval(timer);timer=0;}};
}
onBeforeUnmount(()=>clearInterval(timer));
const bg=computed<BackgroundState>(()=>({icons,tick,stop,tasks:processes.value.map(t=>({
  id:t.shell_id,title:t.command,full:t.command,stopping:stopping.value.has(t.shell_id),
  elapsed(now){
    const sec=Math.max(0,Math.floor(now/1000-t.started_at));
    return sec>=60?Math.floor(sec/60)+"分 "+sec%60+"秒":sec+"秒";
  },
}))}));
const pickedRepo=ref<string>();
const repoKey=()=> "chatcoder.git.repo."+s.projectId+".s"+p.sid;
const repo=computed(()=>{
  const repos=git.value?.repos;
  if(!repos?.length)return undefined;
  let rel=pickedRepo.value;
  if(rel===undefined)try{const saved=localStorage.getItem(repoKey());if(saved!==null)rel=saved;}catch{}
  const hit=rel!==undefined?repos.find(r=>r.rel===rel):undefined;
  if(hit)return hit;
  // plan-fix24-9：容器目录若含空初始 .git（oid=(initial)）且存在真实子仓库，默认选中首个子仓库。
  const root=repos.find(r=>r.rel==="");
  const firstChild=repos.find(r=>r.rel!==""&&r.oid!=="(initial)");
  if(root?.oid==="(initial)"&&firstChild)return firstChild;
  return root??repos[0];
});
function setRepo(rel:string){
  if(!current()||!git.value?.repos.some(r=>r.rel===rel))return;
  pickedRepo.value=rel;
  try{localStorage.setItem(repoKey(),rel);}catch{}
}
const anchor=shallowRef<HTMLButtonElement|null>(null);
const branchOpen=ref(false);
function bind(el:HTMLButtonElement|null){anchor.value=el;}
function closeBranch(){branchOpen.value=false;}
function toggleBranch(){if(anchor.value&&repo.value)branchOpen.value=!branchOpen.value;}
watch(anchor,closeBranch);
const options=TOOL_CARD_SECTIONS.map(key=>({key,label:SECTION_LABEL[key]}));
const summary=computed(()=>{
  const done=rows.value.filter(r=>r.status==="done").length;
  const running=rows.value.find(r=>r.status==="running"&&!r.owner)??rows.value.find(r=>r.status==="running");
  const panels:CardPanel[]=[];
  const add=(key:CardPanel["key"],meta:string,tone?:CardPanel["tone"])=>panels.push({key,label:SECTION_LABEL[key],meta,tone});
  if(repo.value&&git.value)add("git",git.value.files?git.value.files+" 个文件":"无更改");
  if(plan.value)add("plan",plan.value.awaiting?"待确认":"已确认");
  if(rows.value.length)add("process",done+"/"+rows.value.length,running?"run":done===rows.value.length?"done":undefined);
  const a=agents.value;
  if(members.value.length)add("subagent",a.running.length?a.running.length+" 执行中":a.pending.length?a.pending.length+" 等待中":a.finished.length+" 已结束",a.running.length?"run":undefined);
  const first=flows.value.open[0];
  if(runs.value.length)add("workflow",first?flows.value.open.length+" 个进行中":runs.value.length+" 已结束",first?"run":undefined);
  if(processes.value.length)add("bgtask",processes.value.length+" 个","run");
  const key=CAPSULE_PRIORITY.find(k=>panels.some(panel=>panel.key===k));
  const icon={git:icons.branches,plan:icons.listChecks,process:icons.listChecks,workflow:icons.nodeIndex,subagent:icons.deploymentUnit,bgtask:icons.terminal};
  const caption={git:repo.value?.branch||repo.value?.oid?.slice(0,8)||"HEAD",plan:title.value,process:running?.title,
    workflow:first?.title||"工作流已结束",subagent:a.running.length?"子代理执行中":a.pending.length?"子代理等待中":"子代理已结束",bgtask:"后台任务运行中"};
  return {panels,key,icon:key?icon[key]:"",caption:key?caption[key]:"",
    count:key==="process"?done+"/"+rows.value.length:key==="workflow"&&first?.total?first.done+"/"+first.total:
      key==="subagent"?a.running.length||a.pending.length||a.finished.length:key==="bgtask"?processes.value.length:""};
});
</script>

<template>
  <ToolCard :owner="sid" :panels="summary.panels" :options="options" :en="s.language==='en'"
    :label="'展开会话工具 '+(summary.caption||'')+' '+summary.count">
    <template #capsule="{compact}">
      <span class="tcard-ic"><Glyph :path="summary.icon" :size="16"/></span>
      <template v-if="!compact">
        <span v-if="summary.count" class="tcard-cap-num">{{summary.count}}</span>
        <span v-if="summary.caption" class="tcard-cap-text">{{summary.caption}}</span>
        <template v-if="summary.key==='git'&&git">
          <span v-if="!git.files" class="tcard-cap-num">无更改</span>
          <span v-else-if="git.additions>=0&&git.deletions>=0" class="tcard-diffstat"><span class="is-add">+{{git.additions}}</span><span class="is-del">-{{git.deletions}}</span></span>
          <span v-else class="tcard-cap-num">{{git.files}} 个文件</span>
        </template>
        <span v-if="summary.panels.length>1" class="tcard-cap-more">+{{summary.panels.length-1}}</span>
      </template>
    </template>
    <template #git><GitRows v-if="git&&repo" :state="{...git,repo,icons,multiple:git.repos.length>1,branchOpen,
      hasLineStats:git.additions>=0&&git.deletions>=0,bind,toggle:toggleBranch,open:()=>open('git')}"/></template>
    <template #plan><PlanSection v-if="plan" :state="{icons,title,awaiting:plan.awaiting,open:()=>open('files',{path:plan?.path})}"/></template>
    <template #process><ProcessSection :state="steps"/></template>
    <template #subagent><SubagentSection :state="agents"/></template>
    <template #workflow><WorkflowSection :state="flows"/></template>
    <template #bgtask><BgTaskSection :state="bg"/></template>
  </ToolCard>
  <SessionBranchMenu v-if="git&&repo&&s.projectId!=null" :anchor="anchor" :show="branchOpen"
    :repos="git.repos" :current-repo="repo.rel" :files="git.files" :project="s.projectId" :sid="sid" :eligible="current"
    :can-write="!s.profile?.isolated||s.profile.git" @close="closeBranch" @refresh="readGit(true)"
    @select-repo="setRepo" @manage="closeBranch();open('git')" @notice="s.notify($event)"/>
</template>
