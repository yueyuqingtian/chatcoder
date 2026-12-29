<script setup lang="ts">
import { motion } from "../../core-plugins/motion";
import type {NativeScope} from "../../native/scope";
import type {Destination,Launch} from "../../native-inspector/link";
import {memberUsage,usageInfo,orderedActivity,groupActivity,historyTarget,roundSummary,pathParts} from "../../../../client/src/components/collaboration/workbenchData";
import Glyph from "../../design/atoms/Glyph.vue";
import {defineAsyncComponent,nextTick,watch} from "vue";
const Files=defineAsyncComponent(()=>import("../inspector/FilesPanel.vue"));
const Git=defineAsyncComponent(()=>import("../../native-inspector/git").then(m=>m.GitInspector));
/** 协作工作台右侧 5 页签面板（overview / activity / files / git / history），复用 room-roles/WorkbenchTabs。 */
import { computed, ref, onMounted, onBeforeUnmount } from "vue";
import { NButton, NInput, NPopover, NCollapseTransition, NPagination } from "naive-ui";
import { jobKeyOf,liveStageText,relativeTime,contextTone,type Agent,names, statusLabel, effortLabel, type Page, type Room, type Round } from "../../../../client/src/components/collaboration/model";
import { WorkbenchTabs, type RoomTab } from "../../room-roles/WorkbenchTabs";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import CollabAvatar from "./CollabAvatar.vue";

import { confirmDialog } from "../../design/confirmStore";
import type { RoomsVM } from "../../native-desk/rooms";
import RoomHandoff from "./RoomHandoff.vue";
type TabId = "overview" | "activity" | "files" | "git" | "history";
const props = defineProps<{
  showContext:boolean;
  teamTools?:"files"|"git"|"history"|"overview";
  inDialog?:boolean;
  vm: RoomsVM;
  room: Room;
  page?: Page;
  en: boolean;
  scope:NativeScope;
  canExport:boolean;
  canEdit:boolean;
  canLoadEarlier?:boolean;
  earlierBusy?:boolean;
  onEarlier?:()=>Promise<boolean>;
  onJumpRound?: (roundId: number,target?:string) => void;
  onOpenFiles?: () => void;
  onOpenGit?: () => void;
}>();

const tr = (zh: string, english: string) => (props.en ? english : zh);
const agentLabel = (agent: string) => (names as Record<string, string>)[agent] || agent;
const tab = ref<TabId>("overview");
watch(()=>props.teamTools,v=>{if(v)tab.value=v;},{immediate:true});
const histQuery = ref("");
const historyScroll=ref<HTMLElement>(), earlierTrigger=ref<HTMLButtonElement>();
async function loadEarlier(event:MouseEvent){
  const root=historyScroll.value,key=props.vm.earlierViewKey();
  const hadFocus=document.activeElement===event.currentTarget;
  if(!props.canLoadEarlier||props.earlierBusy||!await props.onEarlier?.())return;
  await nextTick();
  if(!hadFocus||!root||root!==historyScroll.value||props.vm.earlierViewKey()!==key||
    document.activeElement!==document.body)return;
  // 按钮失效/读尽后把焦点留在当前记录标签，不抢用户后来选中的节点。
  (earlierTrigger.value??root.querySelector("input"))?.focus({preventScroll:true});
}
const menu=ref(false);
const pop=ref<Agent|"add">();
const {scanning,scan,editMembers,read,failure}=props.vm;
const available=computed(()=>props.vm.members.value.filter(({src})=>!props.room.members.some(m=>m.agent===src.agent)));
function picker(key:Agent|"add",open:boolean){
  if(open){pop.value=key;if(key==="add")void scan();}
  else if(pop.value===key)pop.value=undefined;
}
function move(index:number,offset:number){
  pop.value=undefined;
  const order=props.room.members.map(m=>m.agent);
  const to=index+offset;
  if(!props.canEdit||!order[to])return;
  [order[index],order[to]]=[order[to],order[index]];
  void editMembers(props.room,{order});
}
function add(agent:Agent,id:string){
  const src=available.value.find(x=>x.src.agent===agent)?.src;
  const model=src?.models.find(m=>m.id===id);
  if(!src||!model||!props.canEdit)return;
  pop.value=undefined;
  void editMembers(props.room,{add:[{agent,model:id,account_id:src.account_id,effort:model.default||model.efforts?.[0]||""}]});
}
function confirmChange(remove:boolean,agent?:Agent){
  pop.value=undefined;
  menu.value=false;
  const room=props.room;
  const label=agent?names[agent]:"全部成员";
  void confirmDialog({
    title:remove?"移出 "+label+"？":"重置"+label+"的上下文？",
    message:remove?"移出后，该成员不再参与此会话的新任务。已有对话记录不会因此删除。":"后续任务将使用新上下文，已有对话记录会保留。",
    danger:true,confirmText:remove?"移出成员":"重置上下文",
    onConfirm:()=>editMembers(room,remove&&agent?{remove:[agent]}:{reset_contexts:[agent??"*"]}),
  });
}
function escape(e:KeyboardEvent){
  if(pop.value&&e.key==="Escape"){pop.value=undefined;e.preventDefault();return;}
  if(menu.value&&e.key==="Escape"){menu.value=false;e.preventDefault();}
}
onMounted(()=>document.addEventListener("keydown",escape,true));
onBeforeUnmount(()=>document.removeEventListener("keydown",escape,true));
const grip = ref<HTMLElement>();
const defaultWidth=348,minWidth=292;
const width = ref(defaultWidth);
const maximum = ref(640);
const fit = (value:number) => Math.max(minWidth,Math.min(maximum.value,Math.round(value)));
let dispose:undefined|(()=>void);
function saveWidth(){
  emit("railResized",width.value);
  try { localStorage.setItem("cc.collaboration.width",String(width.value)); } catch { /* plan-ui02-1 本窗口保留 */ }
}
function measure(){
  maximum.value=Math.max(minWidth,Math.min(640,(grip.value?.parentElement?.clientWidth??960)-420));
}
function adjust(e:KeyboardEvent){
  if(!["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
  e.preventDefault();
  measure();
  width.value=fit(e.key==="Home"?minWidth:e.key==="End"?maximum.value:width.value+(e.key==="ArrowLeft"?16:-16));
  saveWidth();
}
onMounted(()=>{
  if(!grip.value)return;
  measure();
  let start=defaultWidth;
  try { // 首选旧版宽度。只在新版旧键存在而旧版键缺失时读取迁移值，首次打开不写偏好。
    const saved=Number(localStorage.getItem("cc.collaboration.width")??localStorage.getItem("cc.collaboration.rail.width"));
    width.value=fit(Number.isFinite(saved)&&saved>0?saved:defaultWidth); } catch { /* plan-ui02-1 使用默认值 */ }
  dispose=motion.attachPointerDrag(grip.value,{
    tag:"collaboration-rail",
    onStart(){ measure(); start=grip.value?.nextElementSibling?.clientWidth || width.value; },
    onFrame({dx}){width.value=fit(start-dx);},
    onEnd({dx},saved){width.value=fit(saved?start-dx:start);if(saved)saveWidth();},
  });
});
onBeforeUnmount(()=>dispose?.());

const rounds = computed<Round[]>(() => props.page?.rounds ?? []);
const latestRound = computed(() => rounds.value.at(-1));
const activeJobs = computed(() => latestRound.value?.jobs ?? []);
const emit=defineEmits<{roles:[];export:[];direct:[agent:Agent];railResized:[width:number]}>();
const agent=ref<Agent>(),filter=ref("all");
const states=[["running","进行中"],["write","写入"],["failed","失败"]] as const;
const hasActivityFilter=computed(()=>agent.value!==undefined||filter.value!=="all");
const activityScroll=ref<HTMLElement>();
const allActivityStates=ref<HTMLButtonElement>();
const historyPage=ref(1),limit=30;
const activityStep=60,activityLimit=ref(activityStep);
const moreActivityButton=ref<HTMLButtonElement>();
const activityRoomKey=computed(()=>props.room.project+":"+props.room.id);
const expanded=ref(new Set<string>());
function toggle(id:string){
  if(expanded.value.has(id))expanded.value.delete(id);else expanded.value.add(id);
}
const members=computed(()=>props.room.members.map(m=>{
  let round:Round|undefined,index=-1;
  for(let i=rounds.value.length-1;i>=0;i--){
    const jobs=rounds.value[i].jobs;
    for(let j=jobs.length-1;j>=0;j--)if(jobs[j].agent===m.agent){round=rounds.value[i];index=j;break;}
    if(round)break;
  }
  const last=round?.jobs[index],{job,context}=memberUsage(props.room.contexts,m.agent,last);
  return {m,round,job,context,target:last?jobKeyOf(last,index):undefined,usage:usageInfo(job,m.window)};
}));
// plan-ui04-1 原始时间线只含工具索引。活动从成员任务读取，保留没有时间线的历史记录。
const activities=computed(()=>orderedActivity(rounds.value.map(r=>({...r,
  jobs:r.jobs.map(j=>Array.isArray(j.tools)?j:{...j,tools:[]})}))));
const filterAgents=computed(()=>[...new Set([...props.room.members.map(m=>m.agent),...activities.value.byAgent])]);
watch(filterAgents,list=>{if(agent.value&&!list.includes(agent.value))agent.value=undefined;});
const filtered=computed(()=>activities.value.items.filter(a=>
  (!agent.value||a.agent===agent.value)&&(filter.value==="all"||(filter.value==="write"?a.tool.kind==="write":a.tool.state===filter.value))));
// 已加载同房数据的前缀按旧版每次增长 60；这里不拉取旧轮次或派发任务。
const visibleActivity=computed(()=>filtered.value.slice(0,activityLimit.value));
const remainingActivity=computed(()=>Math.max(0,filtered.value.length-activityLimit.value));
const groups=computed(()=>groupActivity(visibleActivity.value));
async function showMoreActivity(){
  if(!remainingActivity.value)return;
  const owner=activityRoomKey.value,scroll=activityScroll.value,offset=scroll?.scrollTop;
  const start=visibleActivity.value.length,buttonFocused=document.activeElement===moreActivityButton.value;
  const limit=activityLimit.value+activityStep;
  activityLimit.value=limit;
  await nextTick();
  if(!scroll||activityScroll.value!==scroll||activityRoomKey.value!==owner||activityLimit.value!==limit)return;
  // 新增行仍在原前缀之后；不要因尾部按钮移动而跳走用户当前视口。
  if(offset!==undefined&&scroll.scrollTop!==offset)scroll.scrollTop=offset;
  if(buttonFocused&&!remainingActivity.value&&document.activeElement===document.body)
    scroll.querySelectorAll<HTMLButtonElement>(".co-act-list button[aria-expanded]")[start]?.focus({preventScroll:true});
}
const changes=computed(()=>{
  const paths=new Map<string,{path:string;action:string;patch?:string}>();
  for(const r of rounds.value)for(const j of r.jobs){
    for(const path of j.files??[])if(!paths.has(path))paths.set(path,{path,action:"涉及"});
    for(const file of j.file_changes??[])paths.set(file.path,{path:file.path,action:({modified:"修改",added:"新增",deleted:"删除"})[file.action],patch:file.patch});
  }
  return [...paths.values()];
});
const filteredRounds=computed(()=>{
  const q=histQuery.value.trim().toLowerCase();
  return [...rounds.value].reverse().filter(r=>!q||String(r.id).includes(q)||r.prompt.toLowerCase().includes(q)||
    r.jobs.some(j=>j.text.toLowerCase().includes(q)||String((j as typeof j&{display_name?:string}).display_name||names[j.agent]).toLowerCase().includes(q)));
});
const history=computed(()=>filteredRounds.value.slice((historyPage.value-1)*limit,historyPage.value*limit));
watch(histQuery,()=>historyPage.value=1);
watch([agent,filter],()=>activityLimit.value=activityStep,{flush:"sync"});
watch(activityRoomKey,()=>{
  agent.value=undefined;filter.value="all";activityLimit.value=activityStep;
  if(activityScroll.value)activityScroll.value.scrollTop=0;
},{flush:"sync"});
watch([agent,filter],()=>{
  if(activityScroll.value)activityScroll.value.scrollTop=0;
},{flush:"post"});
async function clearActivityFilters(){
  const scroll=activityScroll.value;
  agent.value=undefined;
  filter.value="all";
  activityLimit.value=activityStep;
  // 清除按钮会消失；只把焦点交还给同一活动列表里的“全部”。
  await nextTick();
  if(scroll&&activityScroll.value===scroll)allActivityStates.value?.focus({preventScroll:true});
}
const fileRequest=ref<Destination>();
const owner=computed(()=>({sessionId:null,projectId:props.room.project}));
const localProject=computed(()=>props.scope.projectId===props.room.project&&props.scope.sessionId===null&&
  props.scope.projects.some(p=>p.id===props.room.project&&!p.archived));
const launch:Launch=(kind,reason)=>{
  if(kind==="files"){
    fileRequest.value={kind,sequence:(fileRequest.value?.sequence??0)+1,path:reason?.path};
    tab.value="files";
  }else if(kind==="git")tab.value="git";
  else props.scope.notify("请在主工作区打开此工具");
};
defineExpose({inspect(next:"activity"|"files",path?:string){
  if(next==="activity"){
    agent.value=undefined;filter.value="all";activityLimit.value=activityStep;tab.value=next;
  }else launch("files",{path});
}});
const nav=computed(()=>{
  const make=(id:TabId,zh:string,en:string,d:string,count=0):RoomTab=>({
    id,label:tr(zh,en),icon:{name:id,d,size:14,stroke:2.04},count,active:tab.value===id,
    pick:again=>{if(again&&id==="files")launch("files");tab.value=id;},
  });
  return {panel:"co-wb-panel-"+props.room.id,rows:[
    make("overview","成员","Members",GLYPHS.team),
    make("activity","活动","Activity",GLYPHS.terminal,activities.value.items.filter(a=>a.tool.state==="running").length),
    make("files","文件","Files",GLYPHS.fileText,changes.value.length),
    make("git","Git","Git",GLYPHS.branches),
    make("history","记录","History",GLYPHS.history),
  ]};
});
</script>

<template>
  <div v-if="!inDialog" ref="grip" role="separator" aria-label="协作工作台宽度" aria-orientation="vertical" tabindex="0" class="co-shell-side-grip"
    :aria-valuenow="width" :aria-valuemin="minWidth" :aria-valuemax="maximum" @keydown="adjust" @dblclick="width=fit(defaultWidth);saveWidth()"/>
  <aside class="co-shell-side co-rwb co-wb" :class="{'in-room-dialog':inDialog}" :data-tab="tab" :style="{'--rail-width':width+'px'}" :aria-label="tr('协作工作台面板','Collaboration workbench')">
    <slot v-if="teamTools" name="teamNav"/><WorkbenchTabs v-else :nav="nav"/>
    <div :key="tab" :id="nav.panel" role="tabpanel" :aria-labelledby="teamTools?undefined:nav.panel+'-'+tab" :aria-label="teamTools?'协作工作台内容':undefined" class="co-wb-body">
      <slot name="teamPanel" v-if="teamTools&&tab==='overview'"/>
      <div v-else-if="tab==='overview'" class="co-wb-scroll">
        <div class="co-wb-sec-head co-row co-between">
          <strong>协作成员 <span class="co-wb-count">{{members.length}}</span></strong>
          <div class="co-row">
          <NPopover v-if="members.length<3" trigger="click" placement="bottom-end" :show="pop==='add'" @update:show="v=>picker('add',v)">
            <template #trigger><button class="btn btn-ghost btn-xs btn-icon-only" type="button" aria-label="添加成员" :disabled="!canEdit"><Glyph :path="GLYPHS.plus" :size="15"/></button></template>
            <div class="co-picker">
              <strong>添加成员</strong>
              <small v-if="scanning">正在检测成员…</small>
              <template v-else>
                <div v-for="{src} in available" :key="src.agent">
                  <b>{{names[src.agent]}}</b>
                  <small v-if="!src.models.length">{{src.error||"暂无可用模型"}}</small>
                  <NButton v-for="model in src.models" :key="model.id" quaternary size="small" :disabled="!canEdit" @click="add(src.agent,model.id)">{{model.name}}</NButton>
                </div>
              </template>
            </div>
          </NPopover>
          <NPopover v-model:show="menu" trigger="click" placement="bottom-end">
            <template #trigger><button type="button" class="btn btn-ghost btn-xs btn-icon-only" aria-label="成员与上下文管理"><Glyph :path="GLYPHS.more" :size="15"/></button></template>
            <div class="co-picker" @click="menu=false">
              <NButton quaternary size="small" :disabled="!canEdit" @click="emit('roles')"><Glyph :path="GLYPHS.team"/>角色与分工配置</NButton>
              <NButton quaternary size="small" @click="scope.openSettings('collaboration')"><Glyph :path="GLYPHS.setting"/>协作设置</NButton>
              <NButton quaternary size="small" :disabled="!canExport" @click="emit('export')"><Glyph :path="GLYPHS.download"/>导出协作记录 (Markdown)</NButton>
              <NButton quaternary type="error" size="small" :disabled="!canEdit" @click="confirmChange(false)">重置全部成员上下文</NButton>
            </div>
          </NPopover>
          </div>
        </div>
        <div v-if="failure" class="co-handoff-body" role="alert">{{failure}}<NButton size="small" @click="read">重新读取成员</NButton></div>
        <div class="co-member-cards">
          <div v-for="({m,round,job,context,target,usage},idx) in members" :key="m.agent" class="co-mcard" :data-running="job?.state==='running'">
            <div class="co-row co-between co-mcard-top">
              <button class="btn btn-ghost btn-sm co-mcard-name" type="button" :disabled="!round" :aria-label="'查看 '+names[m.agent]+' 的任务与回复'" @click="round&&onJumpRound?.(round.id,target)">
                <CollabAvatar :agent="m.agent" :size="24"/>
                <span class="co-mcard-title"><b>{{names[m.agent]}}</b><small class="co-clip" :data-state="job?.state">{{job?.state==="running"?liveStageText(job.stage):context?(job?.continued?"已续接":"已建立上下文"):"未建立上下文"}}</small></span>
              </button>
              <div class="co-row">
              <button v-if="members.length>1" class="btn btn-ghost btn-xs btn-icon-only" type="button" :aria-label="'指派给 '+names[m.agent]" @click="emit('direct',m.agent)"><b>@</b></button>
              <NPopover trigger="click" placement="bottom-end" :show="pop===m.agent" @update:show="v=>picker(m.agent,v)">
                <template #trigger><button class="btn btn-ghost btn-xs btn-icon-only" type="button" :aria-label="'操作 '+names[m.agent]"><Glyph :path="GLYPHS.more" :size="14"/></button></template>
                <div class="co-picker">
                  <NButton v-if="idx" quaternary size="small" :disabled="!canEdit" @click="move(idx,-1)">向前移一位</NButton>
                  <NButton v-if="idx<members.length-1" quaternary size="small" :disabled="!canEdit" @click="move(idx,1)">向后移一位</NButton>
                  <NButton quaternary size="small" :disabled="!canEdit" @click="confirmChange(false,m.agent)">重置此成员上下文</NButton>
                  <NButton v-if="members.length>1" type="error" quaternary size="small" :disabled="!canEdit" @click="confirmChange(true,m.agent)">移出此成员</NButton>
                </div>
              </NPopover>
              </div>
            </div>
            <div class="co-mcard-model"><slot name="model" :member="m">{{m.name||m.model}} · {{effortLabel(m.effort)}}</slot></div>
            <div v-if="showContext" class="co-ctx-meter" :data-tone="contextTone(usage.percent)">
              <button type="button" class="btn btn-ghost btn-xs co-ctx-meter-head" :aria-expanded="expanded.has(m.agent)" :disabled="!usage.rows.length" @click="toggle(m.agent)">
                <span class="co-ctx-label">上下文</span><span class="co-ctx-num">{{usage.summary}}</span><span v-if="usage.percent!=null" class="co-ctx-percent">{{usage.percent}}%</span>
              </button>
              <span v-if="usage.percent!=null" class="co-ctx-track"><span class="co-ctx-fill" :style="{width:usage.percent+'%'}"/></span>
              <NCollapseTransition :show="expanded.has(m.agent)"><div><div v-for="row in usage.rows" :key="row.label" class="co-row co-between"><small>{{row.label}}</small><small>{{row.value}}</small></div></div></NCollapseTransition>
            </div>
          </div>
        </div>
        <div class="co-wb-sec-head co-row co-between co-wb-sec-gap"><strong>文件改动 <span class="co-wb-count">{{changes.length}}</span></strong>
          <NButton size="tiny" quaternary @click="tab='files'">全部文件</NButton>
        </div>
        <button v-for="file in changes.slice(0,5)" :key="file.path" type="button" class="btn btn-ghost btn-sm" @click="launch('files',{path:file.path})">
          <span class="co-clip">{{pathParts(file.path).name}}</span><small>{{file.action}}</small>
        </button>
        <div class="co-wb-sec-head co-row co-between co-wb-sec-gap"><strong>本轮进度</strong>
          <small v-if="latestRound">{{activeJobs.filter(j=>j.state==='done').length}} / {{activeJobs.length}} · {{roundSummary(latestRound)}}</small>
        </div>
        <div class="co-tasks">
          <button v-for="(j,i) in activeJobs" :key="jobKeyOf(j,i)" type="button" class="btn btn-ghost btn-lg btn-block co-pipe-row" @click="latestRound&&onJumpRound?.(latestRound.id,jobKeyOf(j,i))">
            <span class="co-number" :data-state="j.state"><Glyph v-if="j.state==='done'" :path="GLYPHS.check" :size="13"/><template v-else>{{i+1}}</template></span>
            <span class="co-grow"><span class="co-row co-between"><b>{{agentLabel(j.agent)}}</b><small :data-state="j.state">{{j.state==='running'?liveStageText(j.stage):statusLabel[j.state]}}</small></span></span>
          </button>
          <p v-if="!activeJobs.length" class="co-wb-empty">发送第一条任务后，这里会实时展示各成员的执行步骤与耗时。</p>
        </div>
      </div>
      <div v-else-if="tab==='activity'" ref="activityScroll" class="co-wb-scroll">
        <div class="co-wb-sticky">
          <div v-if="filterAgents.length>1" class="co-filter-row co-filter-agents" role="group" aria-label="按成员筛选">
            <button type="button" class="btn btn-ghost btn-xs" :aria-pressed="!agent" @click="agent=undefined">全部成员</button>
            <button v-for="id in filterAgents" :key="id" class="btn btn-ghost btn-xs" type="button" :aria-pressed="agent===id" @click="agent=id"><CollabAvatar :agent="id" :size="16"/>{{names[id]}}</button>
          </div>
          <div class="co-filter-row co-filter-states" role="group" aria-label="按工具状态筛选">
            <button ref="allActivityStates" type="button" class="btn btn-ghost btn-xs" :aria-pressed="filter==='all'" @click="filter='all'">全部</button>
            <button v-for="[id,label] in states" :key="id" type="button" class="btn btn-ghost btn-xs" :aria-pressed="filter===id" @click="filter=id">{{label}}</button>
          </div>
        </div>
        <div class="co-row co-between co-wb-sec-head">
          <strong>工具活动 <span class="co-wb-count">{{filtered.length}}</span></strong>
          <button v-if="hasActivityFilter" type="button" class="btn btn-ghost btn-xs" @click="clearActivityFilters">{{tr("清除筛选","Clear filters")}}</button>
        </div>
        <div class="co-act-list">
          <p v-if="!groups.length" class="co-wb-empty">{{activities.items.length?"没有符合筛选条件的活动":"工具调用将在这里显示"}}</p>
          <div v-for="group in groups" :key="group[0].id" class="co-act-item">
            <div class="co-row co-between co-act-meta">
              <button type="button" class="btn btn-ghost btn-xs" @click="onJumpRound?.(group[0].round.id,group[0].target)">
                <CollabAvatar :agent="group[0].agent" :size="15"/><b>{{names[group[0].agent]}}</b><small v-if="group.length>1">{{group.length}} 次</small>
              </button>
              <small>{{relativeTime(group[0].tool.started||group[0].round.started)}}</small>
            </div>
            <div v-for="{tool,id} in group" :key="id">
              <button type="button" class="btn btn-ghost btn-sm btn-block" :aria-expanded="expanded.has(id)" @click="toggle(id)">
                <span class="co-grow co-clip">{{tool.summary||tool.name}}</span><small>{{statusLabel[tool.state]}}</small>
                <Glyph path="m6 9 6 6 6-6" :size="12"/>
              </button>
              <NCollapseTransition :show="expanded.has(id)"><div class="co-wb-tool-out">
                <pre v-for="(text,i) in [tool.args,tool.output,tool.diff].filter(Boolean)" :key="i">{{text}}</pre>
              </div></NCollapseTransition>
            </div>
          </div>
        </div>
        <button v-if="remainingActivity" ref="moreActivityButton" type="button" class="btn btn-subtle btn-sm btn-block"
          @click="showMoreActivity">{{tr("更多活动（剩余 "+remainingActivity+" 条）","More activity ("+remainingActivity+" remaining)")}}</button>
        <RoomHandoff :room="room" :round="latestRound?.id" :running="!!latestRound?.running"/>
      </div>
      <div v-else-if="tab==='files'||tab==='git'" :class="tab==='files'?'co-wb-files':'co-wb-git'">
        <template v-if="localProject">
          <Files v-if="tab==='files'" :scope="scope" kind="files" :owner="owner" visible :request="fileRequest" :launch="launch"/>
          <Git v-else :scope="scope" kind="git" :owner="owner" visible :launch="launch"/>
        </template>
        <div v-else class="co-wb-scroll">
          <p class="co-wb-empty">请切换到该协作项目查看{{tab==='files'?'文件':'Git 改动'}}。</p>
          <button type="button" class="btn btn-outline btn-sm" @click="tab==='files'?onOpenFiles?.():onOpenGit?.()">打开{{tab==='files'?'文件':'Git'}}面板</button>
          <template v-if="tab==='files'">
            <div v-for="file in changes" :key="file.path">
              <button type="button" class="btn btn-ghost btn-sm btn-block" :disabled="!file.patch" :aria-expanded="expanded.has(file.path)" @click="toggle(file.path)"><span class="co-clip">{{file.path}}</span>{{file.action}}</button>
              <NCollapseTransition :show="expanded.has(file.path)"><pre>{{file.patch}}</pre></NCollapseTransition>
            </div>
          </template>
        </div>
      </div>
      <div v-else ref="historyScroll" class="co-wb-scroll">
        <div class="co-wb-sticky">
          <div class="co-row co-wb-query">
            <NInput v-model:value="histQuery" :size="inDialog ? 'medium' : 'small'" clearable placeholder="搜索问题、回复或成员"/>
            <NButton size="tiny" quaternary :disabled="!canExport" aria-label="导出 Markdown 报告" @click="emit('export')"><Glyph :path="GLYPHS.download" :size="14"/></NButton>
          </div>
          <NPagination v-if="filteredRounds.length>limit" v-model:page="historyPage" :item-count="filteredRounds.length" :page-size="limit" :page-slot="3" size="small"/>
        </div>
        <div class="co-tasks">
          <p v-if="!history.length" class="co-wb-empty">{{histQuery.trim()?"没有匹配的协作记录":"暂无协作记录"}}</p>
          <button v-for="r in history" :key="r.id" type="button" class="btn btn-block btn-lg btn-ghost co-hist-row" :disabled="!r.jobs.length" @click="onJumpRound?.(r.id,historyTarget(r,histQuery))">
            <span class="co-grow">
              <span class="co-row co-between"><b class="co-hist-title">{{r.prompt}}</b><small class="co-time">{{relativeTime(r.started)}}</small></span>
              <span class="co-row co-hist-meta"><CollabAvatar :members="r.jobs" :size="14"/>
                <span class="ui-badge badge-xs">{{r.jobs.length===1?"定向":r.mode==="parallel"?"并行":"接力"}}</span>
                <small v-if="r.jobs.some(j=>j.tools?.length)">{{r.jobs.reduce((n,j)=>n+(j.tools?.length??0),0)}} 工具</small>
                <small class="co-hist-status">{{roundSummary(r)}}</small>
              </span>
            </span>
          </button>
          <button v-if="canLoadEarlier" ref="earlierTrigger" type="button" class="btn btn-ghost btn-sm"
            :disabled="earlierBusy" :aria-busy="earlierBusy" :aria-label="tr('加载更早记录','Load earlier records')" @click="loadEarlier">
            {{earlierBusy?tr("正在读取…","Loading…"):tr("加载更早记录","Load earlier records")}}
          </button>
        </div>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.co-rwb {min-width:292px;width:var(--rail-width);overflow:hidden}
.co-rwb.in-room-dialog{display:flex;flex-direction:column;min-width:0;width:100%;max-width:100%;max-height:70dvh;overflow:hidden}
.co-rwb pre {white-space:pre-wrap;overflow-wrap:anywhere;max-height:36vh;overflow:auto;line-height:1.5}
</style>

<style>
/* 只给协作停靠工作台保留旧石墨层次；与门户、主右栏及系统高对比互不继承。 */
@media (forced-colors: none) {
  :root[data-theme="dark"][data-world="graphite"][data-glass="off"]
  .co-shell-workspace aside.co-rwb.co-wb:not(.in-room-dialog) {
    --bg-panel: var(--graphite-center-canvas);
    --color-panel: var(--graphite-center-canvas);
    --wb-tile: var(--graphite-center-activity);
    background-color: var(--bg-panel);
  }
}
</style>
