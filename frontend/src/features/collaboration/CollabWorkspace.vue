<script setup lang="ts">
import "./roomCardParity.css";
import "./team.css";
import {isV2} from "./team";
import TeamSetup from "./TeamSetup.vue";
import LegacyUpgrade from "./LegacyUpgrade.vue";
import TeamConversation from "./TeamConversation.vue";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import { openCreateProject } from "../project/projectDialogStore";
import ContentWidthResizer from "../session/ContentWidthResizer.vue";
import DadaEmpty from "../../design/DadaEmpty.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import { computed, nextTick, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NButton, NPopover, NCheckbox, NInput, NPagination, NSelect, NTooltip } from "naive-ui";
import { jobKeyOf, liveStageText, modeLabel, names,  titleOf, effortLabel, type CollabMode } from "../../../../client/src/components/collaboration/model";
import { codexAccount } from "../../adapters/codexRooms";
import type { RoomsVM } from "../../native-desk/rooms";
import { RoomChoice, waits } from "../../native-desk/roomChoice";
import PromptBubble from "../../native-stream/PromptBubble.vue";
import MemberModel from "./MemberModel.vue";
import RoomQueue from "./RoomQueue.vue";
import RoomComposer from "./RoomComposer.vue";
import LocalRoomWorkbench from "./LocalRoomWorkbench.vue";
import CollabAvatar from "./CollabAvatar.vue";
import RoomSentResources from "./RoomSentResources.vue";
import CollabMarkdown from "./CollabMarkdown.vue";
import RoomMemberByline from "./RoomMemberByline.vue";
import RoomMemberDetails from "./RoomMemberDetails.vue";
import CollabRightWorkbench from "./CollabRightWorkbench.vue";
import RoomPanelFrame from "./RoomPanelFrame.vue";
import RoomPlan from "./RoomPlan.vue";
import RoundPipeline from "./RoundPipeline.vue";
import "../../../../client/src/components/collaboration/composer-resources.css";
import RoomTools from "../../center/RoomTools.vue";
import RunStatusLine from "../../native-stream/RunStatusLine.vue";
import LegacyRoomProcess from "./LegacyRoomProcess.vue";
import {provideRoomRead} from "./roomReadIntent";
import RoomJobFooter from "./RoomJobFooter.vue";
import RoomTimeline from "./RoomTimeline.vue";
import ThinkingDisclosure from "./ThinkingDisclosure.vue";
import SwitchResume from "./SwitchResume.vue";
import { roomExportMaxRounds } from "./roomExport";
import { HISTORY_PAGE, useRoomTools } from "./useRoomTools";
import "./collab-shell.css";

const Assignment = defineAsyncComponent(() => import("../../native-desk/roomAssignment"));
const { vm } = defineProps<{ vm: RoomsVM }>();
const {
  s, editRoom, create, read, earlier, busy, reading, failure, active, creating,
  choices, mode, project, title, scanning, draft, assign, canReadMore, canReadStrictEarlier, earlierFailure, older,
  answered, blocked, page, projects, members, pick, current, reason,
  issue, finishAssignment, prompt, scan, timelineOf, hasLegacyTools, legacyThinkingOf,
  setCenterEl, restoring, restoredHistory, opening, observing, openFailure, openRestoredRoom, retryRestore, localWorkbench,
} = vm;

const inspectedMember=ref<import("../../../../client/src/components/collaboration/model").Agent>();
const inspected=computed(()=>active.value?.members.find(m=>m.agent===inspectedMember.value));
const centerEl = ref<HTMLElement | null>(null);
const roomView = ref<HTMLElement | null>(null);
const historyRoot = ref<HTMLElement | null>(null);
const historyResult = ref<HTMLElement | null>(null);
const loadedFindBox = ref<HTMLElement | null>(null);
const loadedFindInput = ref<HTMLInputElement | null>(null);
const resume = ref(false);
function storedSide(){
  try {return localStorage.getItem("cc.collaboration.panel")!=="false";} catch {return true;}
}
// Dock 偏好和窄窗临时对话框不是同一状态。窄回宽时已打开的对话框仍是唯一宿主。
function savedRail(){
  try {const n=Number(localStorage.getItem("cc.collaboration.width")??localStorage.getItem("cc.collaboration.rail.width"));
    return Number.isFinite(n)&&n>0?Math.min(640,Math.max(292,n)):348;}catch{return 348;}
}
const retainedWidth=ref(savedRail());
const expanded=ref(storedSide()),sideDetails=ref(false),narrowWorkspace=ref(true);
const sideOpen=computed({
  get:()=>sideDetails.value||(!narrowWorkspace.value&&expanded.value),
  set(v:boolean){if(sideDetails.value){sideDetails.value=v;return;}if(narrowWorkspace.value)sideDetails.value=v;else expanded.value=v;}
});
function setDockPreference(value:boolean){
  expanded.value=value;
  try{localStorage.setItem("cc.collaboration.panel",String(value));}catch{s.notify("本次工作台状态仅在当前窗口生效");}
}
watch(centerEl,(el,_,cleanup)=>{
  if(!el)return;
  const measure=()=>{narrowWorkspace.value=el.clientWidth<780;};
  measure();const ro=new ResizeObserver(measure);ro.observe(el);cleanup(()=>ro.disconnect());
},{flush:"post"});
const inspector=ref<InstanceType<typeof CollabRightWorkbench>>();
async function inspect(tab:"activity"|"files",path?:string){
  const id=active.value?.id;
  sideOpen.value=true;
  await nextTick();
  if(id===active.value?.id)inspector.value?.inspect(tab,path);
}
// 同房间界面内走既有文件页；不经过桌面“用系统打开”、不在点文件名时执行工具。
provideRoomRead((roundId,job,tool)=>{
  const room=active.value,project=s.projects.find(p=>p.id===room?.project&&!p.archived);
  if(s.route!=="collaboration"||creating.value||s.sessionId!==null||!room||room.archived||
    s.projectId!==room.project||!project?.path)return;
  const round=page.value?.rounds.find(r=>r.id===roundId);
  if(!round||!round.jobs.includes(job)||!job.tools.includes(tool))return;
  if(!hasLegacyTools(round,job)&&!timelineOf(round,job)?.some(v=>v.kind==="tool"&&job.tools[v.index]===tool))return;
  return {room:room.id,project:project.id,root:project.path};
},async (path,current)=>{
  if(!current())return;sideOpen.value=true;await nextTick();
  if(current())inspector.value?.inspect("files",path);
});
const topMenu = ref("");
const roomProject = computed(()=>projects.value.find(p=>p.value===active.value?.project)?.label);
function togglePanel(){
  if(narrowWorkspace.value)sideDetails.value=true;
  else setDockPreference(!expanded.value);
}
function headerMenu(key:string,visible:boolean) {
  if(visible)topMenu.value=key;
  else if(topMenu.value===key)topMenu.value="";
}
function closeSide(e:KeyboardEvent) {
  if(e.defaultPrevented)return;
  if (topMenu.value && e.key==="Escape") {topMenu.value="";e.preventDefault();return;}
  if (sideDetails.value && e.key === "Escape" && !e.defaultPrevented && !(e.target as Element)?.closest?.('[role=dialog],.n-base-selection')) {
    e.preventDefault(); sideOpen.value = false;
  }
}
onMounted(()=>document.addEventListener("keydown",closeSide));
onBeforeUnmount(()=>document.removeEventListener("keydown",closeSide));
// plan-ui05-1 创建偏好与正在阅读的房间分离，迟到的设置响应不覆盖手选模式。
// plan-co25-1 主区与模板目录使用同一批偏好，避免打开协作时重复读取全局设置。
const display=vm.directory.prefs;
const selectedRoute=ref(false);
const preferredMode=()=>display.value.collab_default_mode;
watch(display,()=>{if(setup.value&&!selectedRoute.value)mode.value=preferredMode();});
const setup = computed(() => creating.value || (!restoring.value && !active.value && !vm.archived.value));
const flow = ref<HTMLElement>();
const atEnd = ref(true);
const columns=ref(new Set<number>());
let defaultColumns=false;
try {defaultColumns=localStorage.getItem("cc.collaboration.parallelLayout")==="columns";}catch { /* plan-ui04-1 保留纵向阅读 */ }
function paired(id:number){return columns.value.has(id)!==defaultColumns;}
function compare(id:number){
  if(columns.value.has(id))columns.value.delete(id);else columns.value.add(id);
  try {localStorage.setItem("cc.collaboration.parallelLayout",paired(id)?"columns":"rows");}catch {s.notify("本次阅读方式仅在当前窗口生效");}
}
watch(()=>active.value?.id,()=>columns.value.clear());

const input = ref<InstanceType<typeof RoomComposer>>();
const available = computed(() => members.value.filter(m => m.src.models.length));
const routes = [
  { key:"relay", title:"顺序接力", note:"先执行，再交给下一位复核", path:"M6 12h9m6 0h10m-4-4 4 4-4 4", tips:[12] },
  { key:"parallel", title:"并行对照", note:"独立作答，比较不同方案", path:"M7 12h4q3 0 3-4t4-4h12M11 12q3 0 3 4t4 4h12", tips:[4,20] },
  { key:"orchestrated", title:"规划编排", note:"按角色拆解，分工后汇总", path:"M7 12h8m1-8v16m0-16h14M16 12h14M16 20h14", tips:[4,12,20] },
] satisfies {key:CollabMode;title:string;note:string;path:string;tips:number[]}[];
const starters = [
  [
    "代码审查与隐患排查",
    "请审查当前项目最近改动的核心代码，排查潜在边界条件、并发问题与性能隐患，并给出最小可行修改建议。",
    "relay"
  ],
  [
    "多方案架构并行对比",
    "请分别评估当前模块的可扩展性与重构方案，给出各自的架构设计、改动范围和取舍依据，供我对比决策。",
    "parallel"
  ],
  [
    "缺陷定位 → 修复 → 验证",
    "请先定位问题根因并说明复现链路，再实施最小化修复，最后由下一位成员核对改动并补充对应测试用例。",
    "relay"
  ],
  [
    "测试与文档补全",
    "请扫描核心模块的测试覆盖缺口，补齐关键路径的自动化测试用例，并同步梳理简要使用文档。",
    "relay"
  ]
];
function moveMember(i:number, step:number) {
  const next = [...choices.value];
  if (!next[i + step]) return;
  const [member] = next.splice(i,1);
  next.splice(i + step,0,member);
  choices.value = next;
}
function scrollState() {
  const el = flow.value;
  if (el) atEnd.value = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
}
function bottom() {
  const el = flow.value;
  if (el) el.scrollTop = el.scrollHeight;
  atEnd.value = true;
}
let priorMode:{room:number;mode:CollabMode}|undefined;
watch(setup,visible=>{
  selectedRoute.value=false;
  if(visible){
    priorMode=active.value?{room:active.value.id,mode:mode.value}:undefined;
    mode.value=preferredMode();
    // 打开/失败回到选择页不探测账户；只有显式新建或点击扫描才读取成员来源。
  }else if(priorMode&&active.value?.id===priorMode.room){
    mode.value=priorMode.mode;
    priorMode=undefined;
  }
},{immediate:true});
watch(() => active.value?.id, () => { atEnd.value = true; topMenu.value=""; sideDetails.value=false;inspectedMember.value=undefined; });
watch(page, () => { if (atEnd.value && !older.value) void nextTick(()=>{ if(atEnd.value)bottom(); }); });
// plan-mid1-1 代码高亮、图片和折叠动画会晚于消息到达改变高度，只有原本贴底的读者需要跟随。
watch(roomView,(node,_,cleanup)=>{
  if(!node)return;
  const observer=new ResizeObserver(()=>{if(atEnd.value&&!older.value&&node===roomView.value)bottom();});
  observer.observe(node);
  cleanup(()=>observer.disconnect());
},{flush:"post"});
function refill(round:import("../../../../client/src/components/collaboration/model").Round){
  const r=round.resources;
  if(r&&(r.attachments?.length||r.extensions?.length||r.project_refs?.length||r.session_refs?.length)){
    s.notify("已填入任务文本。原附件和拓展无法自动送出，请重新选择所需引用。");
  }
  if(!draft.value.trim()&&active.value){
    const agents=active.value.members.filter(m=>round.jobs.some(j=>j.agent===m.agent));
    vm.targets.value=agents.map(m=>m.agent);
    if(round.mode&&vm.options.value.some(o=>o.value===round.mode&&!o.disabled))mode.value=round.mode;
  }
  fillDraft(round.prompt);
}
function fillDraft(value:string) {
  draft.value=draft.value?draft.value+(draft.value.endsWith("\n")?"\n":"\n\n")+value:value;
  void nextTick(() => input.value?.focus());
}

onMounted(() => setCenterEl(centerEl.value));
onBeforeUnmount(() => setCenterEl(null));

const bound = computed(() => (s.profile?.codexAccounts && active.value ? codexAccount(active.value.members) : undefined));
const latest = computed(() => page.value?.rounds.at(-1)?.id);
watch(() => active.value?.id, () => { resume.value = false; });
function finishResume(reload: boolean) { resume.value = false; if (reload) void read(); }

const tools = useRoomTools(vm, {
  resume,
  roomView,
  historyRoot,
  historyResult,
  loadedFindBox,
  loadedFindInput,
});
const {
  lane, outline, located, outlineBusy, locateBusy, historyError, historyFilter, historyPage,
  historyMatches, historyOptions, canOpenHistory, loadedFind, loadedTerm, loadedHit,
  loadedShape, loadedAvailable, loadedRefusal, loadedMatches, loadedHits, loadedIndex,
  loadedFindLimit, exportCount, tr, replyName, filterHistory, setHistoryPage, loadOutline,
  openHistory, closeHistory, locateRound, backToOutline, closeWithEscape, exportHistory,
  bindLoadedText, clickLoadedFind, closeLoadedFind, changeLoadedTerm, goLoadedHit, loadedFindKeys,
} = tools;

const en = computed(() => s.language === "en");
function jumpToRound(roundId:number,target?:string) {
  const el = roomView.value?.querySelector<HTMLElement>(`[data-round="${roundId}"]`);
  const job=target&&el?Array.from(el.querySelectorAll<HTMLElement>("[data-room-job]")).find(node=>node.dataset.roomJob===target):undefined;
  if(sideDetails.value)sideDetails.value=false;
  (job??el)?.scrollIntoView({ behavior: "smooth", block: "center" });
}
function openPanelFromRoom(panel: "files" | "git") {
  const project=active.value?.project;
  if(!project || !s.projects.some(p=>p.id===project&&!p.archived)) { s.notify("当前协作项目不可用"); return; }
  if(project!==s.projectId)s.selectProject(project);
  else s.navigate("workspace");
  s.openPanel(panel);
}
async function copyText(text:string) {
  try { await navigator.clipboard.writeText(text); s.notify("已复制"); }
  catch { s.notify("复制失败，请选中文字后手动复制"); }
}
function quoteText(text:string) {
  const quoted = text.trim().split(/\r?\n/).map(line=>"> "+line).join("\n");
  draft.value = [draft.value.trimEnd(),quoted].filter(Boolean).join("\n\n")+"\n\n";
  void nextTick(()=>input.value?.focus());
}
function messageTime(stamp?:number) {
  return stamp ? new Date(stamp).toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit",hour12:false}) : "";
}
</script>

<template>
  <section ref="centerEl" class="co-workspace co-shell-workspace" data-plugin="rooms-shell">
    <TeamConversation v-if="!setup&&!restoredHistory&&isV2(active)" :key="active.project+':'+active.id+':'+active.generation" :vm="vm" :room="active" :narrow="narrowWorkspace" :open="sideOpen" :dialog="sideDetails" @toggle="togglePanel" @close="sideOpen=false"/>
    <template v-else>
    <header v-if="!setup && active" class="co-head">
      <div class="co-head-title">
        <NTooltip><template #trigger><b class="co-clip">{{titleOf(active)}}</b></template>{{titleOf(active)}}</NTooltip>
        <span v-if="roomProject" class="co-head-project co-clip">{{roomProject}}</span>
        <span v-if="active.members.length>1" class="co-head-mode">{{mode==="orchestrated"?"规划编排":mode==="parallel"?"并行":"接力"}}</span>
        <NPopover v-if="!restoredHistory" trigger="click" placement="bottom-start" :show="topMenu==='more'" @update:show="show=>headerMenu('more',show)">
          <template #trigger>
            <NButton quaternary size="small" aria-label="更多协作操作" :aria-expanded="topMenu==='more'"><Glyph :path="GLYPHS.more" /></NButton>
          </template>
          <div class="co-picker" @click="topMenu=''">
            <NButton size="small" quaternary :disabled="busy||reading" @click="read"><Glyph path="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/>刷新</NButton>
            <NButton size="small" quaternary :disabled="busy || active.running || !!current" @click="assign=true"><Glyph :path="GLYPHS.team"/>角色与分工配置</NButton>
            <NButton v-if="canOpenHistory" size="small" quaternary :aria-expanded="!!lane" @click="openHistory"><Glyph :path="GLYPHS.history"/>历史大纲</NButton>
            <NButton v-if="canOpenHistory" size="small" quaternary :disabled="!exportCount || exportCount>roomExportMaxRounds" @click="exportHistory">
              <Glyph :path="GLYPHS.download"/>导出协作记录{{exportCount?' · '+exportCount:''}}
            </NButton>
            <small v-if="canOpenHistory && exportCount>roomExportMaxRounds">已超过 200 轮，请缩小导出范围。</small>
            <NButton size="small" quaternary @click="s.openSettings('collaboration')"><Glyph :path="GLYPHS.setting"/>协作设置</NButton>
          </div>
        </NPopover>
      </div>
      <div v-if="!restoredHistory" class="co-row co-head-actions">
        <LegacyUpgrade v-if="vm.directory.cap.value?.contract_version===2&&!active.archived" :room="active" :vm="vm"/>
        <NButton v-if="bound && latest" quaternary size="small" :disabled="busy || reading || active.running || !!current" @click="resume=true">
          <CollabAvatar agent="codex" :size="14"/>切换账号
        </NButton>
        <NPopover trigger="click" placement="bottom-end" :show="topMenu==='members'" @update:show="show=>headerMenu('members',show)">
          <template #trigger>
            <NButton quaternary size="small" class="co-head-members" :aria-label="'展开协作成员：'+active.members.map(m=>names[m.agent]).join('、')" :aria-expanded="topMenu==='members'">
              <CollabAvatar :members="active.members" :size="19"/><Glyph path="m6 9 6 6 6-6" :size="12"/>
            </NButton>
          </template>
          <div class="co-picker">
            <strong>{{titleOf(active)}}</strong>
            <small>{{roomProject}} · {{active.members.length===1?"单独会话":mode==="parallel"?"并行对照":mode==="relay"?"顺序接力":"规划编排"}}</small>
            <div v-for="m in active.members" :key="m.agent">
              <strong><CollabAvatar :agent="m.agent" :size="20"/>{{names[m.agent]}}</strong>
              <small>{{m.name||m.model}} · {{effortLabel(m.effort)}}</small>
            </div>
            <NButton size="small" quaternary :disabled="busy || active.running || !!current" @click="topMenu='';assign=true">
              <Glyph :path="GLYPHS.team"/>配置角色与分工
            </NButton>
          </div>
        </NPopover>
        <NTooltip v-if="loadedAvailable"><template #trigger>
          <NButton quaternary size="small" data-room-loaded-find aria-label="搜索消息" :aria-expanded="!!loadedFind" @click="clickLoadedFind">
            <Glyph :path="GLYPHS.search"/>
          </NButton>
        </template>搜索消息 · Ctrl+F</NTooltip>
        <NTooltip><template #trigger>
          <NButton size="small" quaternary :secondary="sideOpen" :aria-pressed="sideOpen" aria-label="成员与状态" @click="togglePanel">
            <Glyph :size="17" path="M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM15 4v16"/>
          </NButton>
        </template>{{sideOpen?'收起右侧工作台':'展开右侧工作台'}}</NTooltip>
      </div>
    </header>

    <div class="co-shell-body" style="display:flex;flex:1;min-height:0;min-width:0;overflow:hidden">
      <div :key="setup ? 'setup' : active?.id" class="co-shell-main" :class="{'is-room': active && !setup}">
        <p v-if="failure" class="co-shell-problem" role="alert">{{ failure }}
          <NButton size="small" :disabled="reading" @click="read">重新读取</NButton>
        </p>
        <p v-if="restoring && !active" class="co-shell-note" role="status">{{tr("正在核对上次的协作…","Checking the last room…")}}</p>
        <p v-else-if="setup&&!vm.directory.loaded.value" class="co-shell-note" role="status">正在读取团队…</p>
        <TeamSetup v-else-if="setup&&vm.directory.cap.value?.contract_version===2" :vm="vm"/>
        <div v-else-if="setup" class="co-setup co-launch">
          <div v-if="vm.directory.warning.value" class="co-shell-problem" role="alert">
            暂时无法读取团队配置，当前仅显示基础协作。
            <button class="btn btn-outline btn-sm" @click="vm.directory.reload()">重新读取</button>
          </div>
          <div class="co-setup-hero">
            <h1>组建协作团队</h1>
            <div class="co-readiness" role="status">
              <span>{{ scanning ? "正在检测成员…" : available.length + " / " + members.length + " 可用" }}</span>
              <NButton quaternary size="small" :loading="scanning" :disabled="busy || scanning" @click="scan(true)">
                <template #icon><Glyph path="M20 11a8 8 0 1 0-2 6M20 4v7h-7" /></template>重新检测
              </NButton>
            </div>
          </div>
          <div class="co-fields">
            <div><strong>项目目录</strong>
              <div class="co-shell-toolbar-gap">
                <NSelect v-model:value="project" aria-label="项目" placeholder="选择项目" filterable :disabled="busy" :options="projects"/>
                <NTooltip><template #trigger><NButton quaternary aria-label="新建项目" :disabled="busy" @click="openCreateProject(id=>project=id)"><Glyph name="project"/></NButton></template>新建项目</NTooltip>
              </div>
            </div>
            <div><strong>会话名称 <small>可选</small></strong>
              <NInput v-model:value="title" :maxlength="120" placeholder="留空将使用首条任务" :disabled="busy" :input-props="{ 'aria-label': '协作名称' }"/>
            </div>
          </div>
          <div class="co-route-choice" role="group" aria-label="协作方式">
            <NButton v-for="route in routes" :key="route.key" :aria-pressed="mode === route.key" :aria-label="route.title"
              :disabled="busy" @click="selectedRoute=true;mode = route.key">
              <span class="co-route-label">
                <svg width="36" height="24" viewBox="0 0 36 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                  <path :d="route.path"/><circle cx="4" cy="12" r="2.6"/>
                  <circle v-for="y in route.tips" :key="y" :cx="route.key==='relay'?18:32" :cy="y" r="2.4"/>
                </svg>
                <b>{{ route.title }}</b>
              </span>
              <small>{{ route.note }}</small>
            </NButton>
          </div>
          <div class="co-order">
            <strong>{{ choices.length === 1 ? "单人会话" : mode === "relay" ? "接力顺序" : "并行成员" }}</strong>
            <small v-if="!choices.length">从成员列表选择要加入的工具</small>
            <template v-for="(choice,i) in choices" :key="choice.agent">
              <Glyph v-if="i" :path="mode === 'relay' ? 'M4 12h16m-6-6 6 6-6 6' : 'M4 12h16M12 4v16'" :size="14"/>
              <span class="co-order-pill">
                <CollabAvatar :agent="choice.agent"/>{{ names[choice.agent] }}
                <template v-if="mode === 'relay' && choices.length > 1">
                  <NButton v-if="i" quaternary size="tiny" aria-label="向前移一位" @click="moveMember(i,-1)"><Glyph name="back" :size="14"/></NButton>
                  <NButton v-if="i < choices.length-1" quaternary size="tiny" aria-label="向后移一位" @click="moveMember(i,1)"><Glyph name="arrow" :size="14"/></NButton>
                </template>
              </span>
            </template>
          </div>
          <section class="co-source-list" aria-label="选择协作成员">
            <article v-for="{src,item,model} in members" :key="src.agent" class="co-source" :class="{'is-selected':item}">
              <NCheckbox :checked="!!item" :disabled="busy || scanning || !src.models.length" @update:checked="v => pick(src,v?src.models[0]?.id:undefined)">
                <span class="co-source-meta"><CollabAvatar :agent="src.agent" :size="24"/><b>{{ names[src.agent] }}</b></span>
              </NCheckbox>
              <small v-if="!src.models.length">{{ src.error || "未配置可用模型" }}</small>
              <div v-else-if="item" class="co-source-pickers">
                <NSelect :value="item.model" filterable :aria-label="names[src.agent]+' 模型'" :disabled="busy" :options="src.models.map(m=>({label:m.name,value:m.id}))" @update:value="v=>pick(src,v)"/>
                <NSelect v-if="model?.efforts?.length" v-model:value="item.effort" aria-label="思考深度" :disabled="busy" :options="model.efforts.map(v=>({label:effortLabel(v),value:v}))" />
              </div>
              <small v-else>{{ src.models.length }} 个可用模型</small>
            </article>
          </section>
          <p v-if="issue" role="status">{{ issue }}</p>
          <p v-else-if="choices.length && blocked(choices)" role="status" class="co-shell-note">{{ blocked(choices) }}</p>
          <footer class="co-submit">
            <NButton size="small" quaternary @click="s.openSettings('collaboration')">协作设置</NButton>
            <NButton v-if="!available.length && !scanning" size="small" @click="s.openSettings('models')">配置模型</NButton>
            <span></span>
            <NButton v-if="active" :disabled="busy" @click="editRoom(false)">取消</NButton>
            <NButton type="primary" :loading="busy" :disabled="busy || scanning || !!issue || !projects.some(p=>p.value===project) || !choices.length" @click="create">
              {{ project == null ? "请先选择项目" : !choices.length ? "请先选择成员" : choices.length===1 ? "开始单聊" : "创建协作" }}
            </NButton>
          </footer>
        </div>

        <template v-else-if="active && restoredHistory">
          <div class="co-flow" tabindex="0" role="region" :aria-label="tr('协作对话，只读','Conversation, read only')">
            <div class="desk-log co-width">
              <article v-for="row in restoredHistory" :key="row.id" class="co-shell-job">
                <p class="co-prompt-text">{{row.prompt}}</p>
                <template v-for="(reply,i) in row.replies" :key="i">
                  <small>{{reply.display_name||replyName(reply.agent)}}</small>
                  <p class="co-prompt-text">{{reply.text}}</p>
                </template>
              </article>
              <DadaEmpty v-if="!restoredHistory.length" size="sm" :heading="tr('还没有已完成的对话','No completed conversation yet')" />
            </div>
          </div>
          <LocalRoomWorkbench v-if="localWorkbench.lane.value" :text="localWorkbench.text.value" :picked="localWorkbench.picked.value"
            :busy="localWorkbench.sending.value" :notice="localWorkbench.notice.value" :en="en"
            @change="localWorkbench.text.value=$event" @choose="localWorkbench.picked.value=$event"
            @close="localWorkbench.clear()" @send="localWorkbench.send"/>
          <footer v-else class="co-shell-note co-shell-toolbar-gap">
            <span role="status">{{opening?tr("正在核对当前协作…","Checking the current room…"):observing?tr("正在查看实时协作，只读。","Watching the live room, read-only."):openFailure||tr("已恢复上次的协作位置。","Restored the last room in read-only mode.")}}</span>
            <span v-if="localWorkbench.entryBusy.value" role="status">{{tr("正在核对普通工作台…","Checking standard workspace…")}}</span>
            <span v-else-if="localWorkbench.error.value" role="status">{{localWorkbench.error.value}}</span>
            <details v-if="localWorkbench.blockedDraft.value">
              <summary>{{tr("未发送的文字（仅复制）","Unsent text (copy only)")}}</summary>
              <NInput type="textarea" readonly :autosize="{minRows:2,maxRows:5}" :value="localWorkbench.blockedDraft.value"
                :input-props="{'aria-label':tr('未发送文字的只读副本','Read-only copy of unsent text')}"/>
            </details>
            <NButton v-if="openFailure||localWorkbench.error.value" size="small" quaternary :disabled="opening||localWorkbench.entryBusy.value"
              @click="localWorkbench.clear();retryRestore()">{{tr("重新核对","Check again")}}</NButton>
            <button v-if="isV2(active)" class="btn btn-primary btn-sm" @click="vm.enterTeam">进入团队会话</button>
            <NButton v-else-if="!observing" size="small" :loading="opening" :disabled="opening||reading||localWorkbench.entryBusy.value" @click="openRestoredRoom">{{tr("打开协作","Open room")}}</NButton>
            <NButton v-if="!isV2(active)" size="small" :loading="localWorkbench.entryBusy.value" :disabled="opening||reading||localWorkbench.entryBusy.value"
              :aria-label="tr('打开普通工作台','Open standard workspace')" @click="localWorkbench.enter">{{tr("打开普通工作台","Open standard workspace")}}</NButton>
          </footer>
        </template>
        <template v-else-if="active">
          <SwitchResume v-if="resume && bound && latest" :key="active.id" :room="active.id" :round="latest" :account="bound" @close="finishResume" />
          <p v-if="reason" class="co-shell-note" role="status">{{ reason }}</p>
          <Assignment v-if="assign" :room="active" :close="finishAssignment" />
          <small v-if="loadedShape === 'too-large'" role="status">{{ tr("已加载对话超出本地搜索上限。", "Loaded conversation exceeds local search limit.") }}</small>
          <small v-else-if="loadedShape === 'invalid' || loadedRefusal" role="status">{{ tr("当前对话未核对，未搜索。", "Conversation could not be verified; nothing searched.") }}</small>

          <section v-if="lane" ref="historyRoot" class="desk-room-history" :aria-label="tr('协作历史大纲', 'Room history outline')" @keydown="closeWithEscape">
            <header class="co-shell-toolbar-gap">
              <strong>{{ tr("历史大纲", "History outline") }}</strong>
              <NButton v-if="located" size="small" @click="backToOutline">{{ tr("返回大纲", "Back to outline") }}</NButton>
              <NButton size="small" @click="closeHistory(true)">{{ tr("关闭", "Close") }}</NButton>
            </header>
            <p v-if="outlineBusy" role="status">{{ tr("正在读取历史大纲…", "Loading outline…") }}</p>
            <template v-else-if="historyError === 'outline'">
              <p role="alert">{{ tr("无法读取当前协作的历史大纲。", "Could not load room outline.") }}</p>
              <NButton size="small" @click="loadOutline">{{ tr("重试", "Retry") }}</NButton>
            </template>
            <section v-else-if="located" ref="historyResult" tabindex="-1" class="desk-room-reading">
              <strong>#{{ located.id }}</strong>
              <p class="co-prompt-text">{{ located.prompt }}</p>
              <article v-for="(reply, i) in located.replies" :key="i" class="co-shell-job">
                <small>{{ replyName(reply.agent) }}</small>
                <div class="co-shell-job-body"><CollabMarkdown :source="reply.text" :en="en" /></div>
                <p v-if="reply.error">{{ reply.error }}</p>
              </article>
            </section>
            <template v-else-if="outline?.length">
              <NInput :value="historyFilter" size="small" clearable :placeholder="tr('筛选问题或轮次号', 'Filter prompt or #round')" @update:value="filterHistory" />
              <p v-if="historyError === 'round'" role="status">{{ tr("无法核对这一轮历史，未切换到其他轮次。", "Could not verify that round.") }}</p>
              <p v-else-if="historyError === 'running'" role="status">{{ tr("该轮仍在执行，请查看当前对话。", "That round is still running.") }}</p>
              <ul v-if="historyOptions.length" class="co-shell-search-list">
                <li v-for="row in historyOptions" :key="row.id" class="co-shell-search-item">
                  <NButton size="small" quaternary :data-history-id="row.id" :loading="locateBusy === row.id" @click="locateRound(row.id, $event)">#{{ row.id }}</NButton>
                  <span class="co-shell-search-meta">{{ row.prompt }}</span>
                </li>
              </ul>
              <NPagination v-if="historyMatches.length > HISTORY_PAGE" :page="historyPage" simple :page-size="HISTORY_PAGE" :item-count="historyMatches.length" @update:page="setHistoryPage" />
            </template>
            <DadaEmpty v-else size="sm" :heading="tr('还没有历史轮次。', 'No history yet.')" />
          </section>

          <section v-if="loadedFind" ref="loadedFindBox" class="co-shell-sticky" role="search" @keydown="loadedFindKeys">
            <div class="co-shell-toolbar-gap">
              <input ref="loadedFindInput" type="text" :value="loadedTerm" :maxlength="loadedFindLimit" autocomplete="off" :placeholder="tr('搜索已加载对话', 'Find in loaded rounds')" @input="changeLoadedTerm">
              <NButton size="small" :disabled="!loadedHits.length" @click="goLoadedHit(-1, $event)">↑</NButton>
              <NButton size="small" :disabled="!loadedHits.length" @click="goLoadedHit(1, $event)">↓</NButton>
              <NButton size="small" @click="closeLoadedFind(true)">×</NButton>
            </div>
            <small role="status">
              <template v-if="loadedMatches.kind === 'matches' && !loadedHits.length">{{ tr("无匹配结果", "No matches") }}</template>
              <template v-else-if="loadedHit && loadedIndex >= 0">{{ loadedIndex + 1 }}/{{ loadedHits.length }} · #{{ loadedHit.round.id }}</template>
              <template v-else-if="loadedHits.length">{{ loadedHits.length }}</template>
            </small>
          </section>

          <RoomTools v-if="page?.rounds.length" :room="active.id" :round="page.rounds[page.rounds.length-1]"
            :root="s.projects.find(p=>p.id===active?.project)?.path||''" :en="en"
            @jump="target=>latest&&jumpToRound(latest,target)" @inspect="inspect"/>
          <ContentWidthResizer :scope="s" flow=".co-flow"/>
          <div ref="flow" class="co-flow" tabindex="0" role="region" aria-label="协作对话" @scroll.passive="scrollState">
          <div ref="roomView" class="desk-log co-width">
            <div v-if="page && !page.rounds.length" class="co-empty">
              <h2>{{active.members.length===1 && mode!=="orchestrated"?"与 "+names[active.members[0].agent]+" 开始单聊":modeLabel[mode]}}</h2>
              <p>{{mode==="orchestrated"?"规划负责人会拆解任务，再分配给各角色。可从顶部成员菜单调整分工。":
                active.members.length===1?"独立上下文会话，下方工具栏可随时切换模型、查看额度或 @ 引用其他会话。":
                mode==="parallel"?"所有成员独立处理同一任务，方便比较方案和检查遗漏。":"成员依次处理任务，上一位的结果和文件改动会交给下一位。"}}</p>
              <div class="co-empty-team mo-stagger">
                <div v-for="(m,i) in active.members" :key="m.agent" class="co-empty-step">
                  <span v-if="i" class="co-empty-arrow"><Glyph :path="mode==='parallel'?GLYPHS.plus:GLYPHS.arrowRight" :size="14"/></span>
                  <div class="co-empty-card">
                    <div class="co-row">
                      <CollabAvatar :agent="m.agent" :size="28"/>
                      <div class="co-empty-card-meta"><b>{{names[m.agent]}}</b>
                        <small>{{mode==="orchestrated"?(active.roles_config?.planner_agent===m.agent?"规划负责人":"参与分工"):
                          mode==="relay"&&active.members.length>1?(i===0?"首发执行":i===active.members.length-1?"最终复核":"中间接力"):"独立上下文"}}</small>
                      </div>
                    </div>
                    <MemberModel :vm="vm" :m="m" :room="active"/>
                  </div>
                </div>
              </div>
              <small class="co-starter-hint">填入任务示例，不切换模式或自动发送</small>
              <div class="co-starters mo-stagger" role="group" aria-label="填入任务示例，不会自动发送">
                <NTooltip v-for="[name,value,preferred] in starters" :key="name">
                  <template #trigger><button class="btn btn-outline btn-md co-starter-btn" type="button" :aria-label="name" @click="fillDraft(value)">
                    <b>{{name}}</b><small>{{draft?"追加":"填入"}}</small>
                  </button></template>
                  {{active.members.length===1?value:"建议模式："+modeLabel[preferred as CollabMode]+"。 "+value}}
                </NTooltip>
              </div>
            </div>
            <NButton v-if="canReadMore" size="small" :disabled="busy || older" @click="earlier(active)">
              {{ older ? tr("正在读取…", "Loading…") : tr("更早的对话", "Earlier rounds") }}
            </NButton>
            <p v-if="earlierFailure" class="co-shell-note" role="status">{{earlierFailure}}</p>
            <section v-for="round in page?.rounds" :key="round.id" :data-round="round.id" class="co-shell-round co-round" :data-round-id="round.id">
              <div class="co-mine">
              <div class="co-prompt-text" :ref="(node) => bindLoadedText(round, undefined, node)" :data-room-find-hit="loadedHit?.round === round && !loadedHit.job ? true : undefined"><PromptBubble :identity="'room:'+active.id+':'+round.id" :text="round.prompt" :reveal="loadedHit?.round===round&&!loadedHit.job"/></div>
              <RoomSentResources :resources="round.resources"/>
              <div class="co-mine-meta co-row">
                <div class="co-mine-actions">
                <NTooltip><template #trigger><NButton quaternary size="tiny" aria-label="复制任务" @click="copyText(round.prompt)"><Glyph :path="GLYPHS.copy" :size="14"/></NButton></template>复制任务</NTooltip>
                <NTooltip><template #trigger><NButton quaternary size="tiny" aria-label="重新填入输入框" @click="refill(round)"><Glyph :path="GLYPHS.edit" :size="14"/></NButton></template>重新填入输入框</NTooltip>
                </div>
                <time class="co-time">{{messageTime(round.started)}}</time>
              </div>
              </div>
              <RoomPlan v-if="round.plan?.steps?.length" :plan="round.plan" @locate="target=>jumpToRound(round.id,target)"/>
              <RoundPipeline v-if="round.jobs.length>1" :round="round" :paired="paired(round.id)"
                :root="s.projects.find(p=>p.id===active?.project)?.path||''"
                @jump="target=>jumpToRound(round.id,target)" @compare="compare(round.id)"/>
              <div class="co-replies" :class="{'is-parallel':round.mode==='parallel','is-side-by-side':paired(round.id)}">
              <template v-for="(job,i) in round.jobs" :key="jobKeyOf(job,i)">
              <article :data-room-job="jobKeyOf(job,i)" :data-agent="job.agent" :data-state="job.state"
                :class="job.state==='queued'&&!job.text&&!job.tools?.length&&!job.error?'co-job-queued':'co-job-card co-article-body'">
                <RoomMemberByline :job="job" :round="round" :index="i" :member="active.members.find(m=>m.agent===job.agent)"
                  @inspect="inspectedMember=job.agent"/>
                <template v-if="job.state!=='queued'||job.text||job.tools?.length||job.error">
                <div v-if="timelineOf(round, job)" class="desk-timeline co-shell-job-body co-reply-flow turn-flow" :ref="(node) => bindLoadedText(round, job, node)" :data-room-find-hit="loadedHit?.round === round && loadedHit.job === job ? true : undefined">
                  <RoomTimeline :auto-tools="display.collab_auto_expand_tools" :auto-thinking="display.collab_auto_expand_thinking" :key="round.id+':'+job.agent+':'+job.job_id" :job="job" :round="round.id" :steps="timelineOf(round,job) ?? []" :en="en"/>
                </div>
                <template v-else>
                  <LegacyRoomProcess v-if="hasLegacyTools(round,job)" :key="round.id+':'+jobKeyOf(job,i)" :round="round.id" :job="job" :thinking="legacyThinkingOf(round,job)" :en="en"/>
                  <ThinkingDisclosure :auto="display.collab_auto_expand_thinking&&job.state==='running'" v-else-if="legacyThinkingOf(round, job)" :label="tr('思考过程', 'Thinking')" :text="legacyThinkingOf(round, job) || ''" />
                  <div v-if="job.text" class="co-shell-job-body desk-answer turn-agent-text" :ref="(node) => bindLoadedText(round, job, node)" :data-room-find-hit="loadedHit?.round === round && loadedHit.job === job ? true : undefined"><CollabMarkdown :streaming="job.state==='running'" :source="job.text" :en="en" /></div>
                </template>
                <div v-if="job.plan?.length&&!hasLegacyTools(round,job)&&!timelineOf(round,job)" class="co-job-plan" role="region" :aria-label="tr('成员执行计划', 'Member plan')">
                  <div class="co-job-subhead"><Glyph :path="GLYPHS.listChecks" :size="13"/><span>{{tr('执行计划','Plan')}}</span><small>{{job.plan.filter(s=>s.status==='completed').length}}/{{job.plan.length}}</small></div>
                  <div v-for="(step, pi) in job.plan" :key="pi" class="co-job-plan-row" :data-status="step.status">
                    <Glyph :path="step.status==='completed'?GLYPHS.check:step.status==='in_progress'?GLYPHS.loading:GLYPHS.clockCircle" :size="12" :class="step.status==='in_progress'?'co-spin':undefined"/>
                    <span>{{step.step}}</span>
                  </div>
                </div>
                <div v-if="job.subagents?.length" class="co-job-subagents" role="region" :aria-label="tr('子代理状态', 'Subagents')">
                  <div class="co-job-subhead"><Glyph :path="GLYPHS.team" :size="13"/><span>{{tr('子代理','Subagents')}}</span><small>{{job.subagents.length}}</small></div>
                  <div v-for="sub in job.subagents" :key="sub.id" class="co-subagent-card" :data-state="sub.state">
                    <div class="co-subagent-head">
                      <strong>{{sub.title}}</strong>
                      <small>{{sub.state==='running'?tr('运行中','Running'):sub.state==='requires_action'?tr('等待确认','Waiting'):sub.state==='idle'?tr('已完成','Idle'):tr('未知','Unknown')}}</small>
                    </div>
                    <p v-if="sub.description" class="co-subagent-desc">{{sub.description}}</p>
                    <p v-if="sub.error" role="alert" class="co-subagent-err">{{sub.error}}</p>
                  </div>
                </div>
                <RunStatusLine v-if="round.running&&job.state==='running'" class="co-live-tail" :start="job.started" :en="en" :label="liveStageText(job.stage)+'…'"/>
                <div v-if="job.error" role="alert" class="co-error-card co-row co-between">
                  <span class="co-failure-copy"><strong v-if="job.quota_exceeded||job.resume_rejected">{{job.quota_exceeded?tr("当前账号额度不足","Account quota reached"):tr("原会话无法续接","Original session unavailable")}}</strong>{{job.error}}</span>
                  <small v-if="active.running||current">{{tr("本轮结束后可重试","Retry after the run finishes")}}</small>
                  <NButton v-else-if="job.state==='failed'||job.state==='stopped'" size="tiny" :disabled="busy||active.archived" @click="vm.replayMember(active,round,job,true)">{{tr("立即重试","Retry now")}}</NButton>
                </div>
                <RoomJobFooter v-if="job.state!=='running'&&job.state!=='queued'" :room="active" :job="job" :room-busy="busy||!!active.running||!!current" :en="en" :show-context="display.collab_show_context_bar"
                  @copy="copyText(job.text)" @retry="active&&vm.replayMember(active,round,job,true)" @refill="()=>{if(active&&vm.replayMember(active,round,job,false))nextTick(()=>input?.focus())}"
                  @follow="to=>{if(active&&vm.prepareReply(active,round,job,to))nextTick(()=>input?.focus())}"
                  @forward="to=>{if(active&&vm.prepareReply(active,round,job,to,true))nextTick(()=>input?.focus())}"/>
                </template>
              </article>
              </template>
              </div>
              <template v-for="pending in waits(round)" :key="pending.id">
                <p v-if="answered.has(prompt(active, round, pending).token)" role="status">{{ tr("已提交，等待更新…", "Submitted; waiting…") }}</p>
                <RoomChoice v-else :key="JSON.stringify(pending.detail)" :busy="busy" :pending="pending" :respond="prompt(active, round, pending).respond" />
              </template>
            </section>
          </div>

          </div>
          <NButton v-if="!atEnd" class="flow-scroll-bottom-btn" size="small" round @click="bottom">回到最新</NButton>
          <RoomQueue v-if="page?.queue?.length" :vm="vm" :items="page.queue" :running="!!current||active.running" @focus="input?.focus()"/>
          <RoomComposer :show-context="display.collab_show_context_bar" ref="input" :key="active.id" :vm="vm" :room="active" @export="exportHistory()" @quote="quoteText"/>
        </template>

        <DadaEmpty v-else size="lg" heading="已归档协作" body="从左侧选择要查看的协作会话。">
          <NButton @click="vm.archived.value=false">返回当前协作</NButton>
        </DadaEmpty>
      </div>

      <!-- 窄窗弹层返回宽窗期间，只保留原列占位；不挂载第二份工作台或发出重复读取。 -->
      <div v-if="!restoredHistory&&sideDetails&&!narrowWorkspace&&expanded&&active&&!creating" aria-hidden="true" inert class="co-rail-placeholder"
        :style="{width:'min('+retainedWidth+'px,calc(100% - 420px))'}"/>
      <RoomMemberDetails v-if="!restoredHistory&&inspected&&active" :room="active" :member="inspected" :vm="vm"
        :rounds="page?.rounds??[]" @close="inspectedMember=undefined"
        @assign="agent=>{inspectedMember=undefined;vm.targets.value=[agent];draft='@'+agent+' '+draft;nextTick(()=>input?.focus())}"/>
      <RoomPanelFrame v-if="!restoredHistory && active && !creating && sideOpen" :dialog="sideDetails" :en="en" @close="sideDetails=false">
      <CollabRightWorkbench ref="inspector" :show-context="display.collab_show_context_bar" :vm="vm"
        :in-dialog="sideDetails" :key="active.id" @rail-resized="v=>retainedWidth=v"
        :room="active"
        :page="page"
        :en="en"
         :scope="s" :on-jump-round="jumpToRound"
        :can-export="canOpenHistory && !!exportCount && exportCount<=roomExportMaxRounds"
        :can-load-earlier="canReadStrictEarlier" :earlier-busy="older||busy" :on-earlier="()=>earlier(active!,true)"
        :can-edit="!!page && !failure && !busy && !active.running && !current && !active.archived"
        @export="exportHistory" @roles="sideOpen=false;assign=true"
        @direct="agent=>{draft='@'+agent+' '+draft;input?.focus()}"
        :on-open-files="() => openPanelFromRoom('files')"
        :on-open-git="() => openPanelFromRoom('git')">
        <template #model="{member}"><MemberModel v-if="active" :vm="vm" :room="active" :m="member"/></template>
      </CollabRightWorkbench>
      </RoomPanelFrame>
    </div>
    </template>
  </section>
</template>
