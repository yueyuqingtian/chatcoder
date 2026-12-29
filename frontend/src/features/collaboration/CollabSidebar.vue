<script setup lang="ts">
import Glyph from "../../design/atoms/Glyph.vue";
import DadaMascot from "../../design/DadaMascot.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { TIME_BUCKETS, timeBucketOf } from "../../../../client/src/utils/workspaceNavigation";
import { openCreateProject, openEditProject } from "../project/projectDialogStore";
import { NInput, NModal, NTooltip, type DropdownOption } from "naive-ui";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import {api} from "../../../../client/src/api/client";
import {getShellPort} from "../../ports/hostPort";
import LeftTreeDialog from "./LeftTreeDialog.vue";
import GeneralChoice from "../settings/GeneralChoice.vue";
import SidebarRow from "../sidebar/SidebarRow.vue";
import "../sidebar/sidebar-parity.css";
import {useLeftRoomMenu} from "./leftRoomMenu";
import { confirmDialog } from "../../design/confirmStore";
import { names, titleOf, type Room } from "../../../../client/src/components/collaboration/model";
import { formatRelativeTime } from "../../../../client/src/utils/time";
import { projectName } from "../../native-desk/projects";
import type { NativeScope } from "../../native/scope";
import type { RoomsVM } from "../../native-desk/rooms";
import CollabAvatar from "./CollabAvatar.vue";
import TeamAvatar from "./TeamAvatar.vue";
import {isV2,modeName,openTeamSettings} from "./team";
import {installSidebarMarquee} from "../../native-desk/sidebarMarquee";
import {NDropdown} from "naive-ui";
import "./collab-shell.css";
import "./collab-left-parity.css";

const { vm } = defineProps<{ vm: RoomsVM }>();
const { s, visible, active, archived, busy, reading, rename, label, select, editRoom, patch, setSidebarEl } = vm;

const actions=useLeftRoomMenu(vm);
const tree=ref<{pid:number;room?:Room}>();
const renameRoom=ref<Room>();
const renameError=ref("");
const rootEl = ref<HTMLElement | null>(null);
const query = ref("");
const searchOpen = ref(false);
const index = ref(0);
const field = ref<InstanceType<typeof NInput>>();
function saved(key:string) {
  try { return localStorage.getItem("cc.collaboration.sb."+key); } catch { return null; }
}
function save(key:string,value:string) {
  try { localStorage.setItem("cc.collaboration.sb."+key,value); }
  catch { s.notify("当前偏好仅在本次窗口生效"); }
}
const grouped = ref(saved("view") !== "time");
const byName = ref(saved("sort") === "name");
watch(grouped, value => save("view",value?"project":"time"));
watch(byName, value => save("sort",value?"name":"recent"));
const limits = ref<Record<number,number>>({});
const archives = computed(()=>vm.rooms.value.filter(r=>r.archived).length);
function openSearch() {
  query.value=""; index.value=0; searchOpen.value=true;
}
function pickResult(room:Room) {
  searchOpen.value=false;
  archived.value=!!room.archived;
  rename.value=undefined;
  onlyRunning.value=false;
  folds.value[room.project]=false;
  select(room.id);
}
function navigateResults(e:KeyboardEvent) {
  if (e.isComposing || !matches.value.length) return;
  if (e.key === "Enter") pickResult(matches.value[index.value]);
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const n = matches.value.length;
    index.value=(index.value+(e.key==="ArrowDown"?1:n-1))%n;
    void nextTick(()=>document.querySelector('.co-match-list [data-match="'+index.value+'"]')?.scrollIntoView({block:"nearest"}));
  } else return;
  e.preventDefault();
}
function setArchived(next:boolean) {
  archived.value=next; rename.value=undefined; onlyRunning.value=false;
  if(next) editRoom(false);
}
function activateRoom(room:Room) {
  // plan-r0108-1：点击已归档会话先以只读方式打开查看，不再静默取消归档（恢复需点击菜单或底部「恢复协作」）。
  select(room.id);
}
function roomLabel(room:Room) {
  return [titleOf(room),projectLabel(room.project),isV2(room)?modeName(room.default_strategy):room.default_mode==="parallel"?"并行对照":room.default_mode==="relay"?"顺序接力":"规划编排",
    (isV2(room)?room.members.map(m=>m.display_name):room.members.map(m=>names[m.agent])).join(" / "), room.waiting?"等待确认":room.running?"运行中":""].filter(Boolean).join(" · ");
}
const viewOptions=[["time","分组"],["project","项目"]] as const;
const viewIcons={time:GLYPHS.block,project:GLYPHS.folder};
const onlyRunning = ref(false);
function readFolds(){
  const folds:Record<number,boolean>={};
  try{
    for(const [key,value] of Object.entries(JSON.parse(saved("folds")??"{}"))){
      const id=Number(key);
      if(Number.isSafeInteger(id)&&id>0&&typeof value==="boolean")folds[id]=value;
    }
  }catch{/* plan-co25-1 损坏的显示偏好不应阻止项目列表加载。 */}
  return folds;
}
const foldedProjects=ref(readFolds());
const filteredFolds=ref<Record<number,boolean>>({});
const archiveFolds=ref<Record<number,boolean>>({});
const folds=computed(()=>archived.value?archiveFolds.value:onlyRunning.value?filteredFolds.value:foldedProjects.value);
watch(onlyRunning,()=>{filteredFolds.value={};});
// plan-co25-1 读取详情也会触发 reading。只有列表未就绪时才替换空项目操作。
const {listReady}=vm;
const emptyState=computed(()=>listReady.value?"ready":reading.value?"loading":vm.failure.value?"failed":"ready");

let stopMarquee:(()=>void)|undefined;
onMounted(() => {
  setSidebarEl(rootEl.value);
  const list=rootEl.value?.querySelector<HTMLElement>(".sb-list");
  if(list)stopMarquee=installSidebarMarquee(list);
});
onBeforeUnmount(() => {stopMarquee?.();setSidebarEl(null);});

const en = computed(() => s.language === "en");
const tr = (zh: string, english: string) => (en.value ? english : zh);

watch(query,()=>{ index.value=0; });
const filtered = computed(()=> {
  const rows=visible.value.filter(r=>!onlyRunning.value || r.running || r.waiting);
  return byName.value ? rows.sort((a,b)=>titleOf(a).localeCompare(titleOf(b),"zh-CN",{numeric:true})) : rows;
});
const matches = computed(() => {
  const q = query.value.trim().toLowerCase();
  return vm.rooms.value.filter((room) => {
    if (!q) return true;
    const pName = projectLabel(room.project).toLowerCase();
    const mNames=roomLabel(room).toLowerCase();
    return titleOf(room).toLowerCase().includes(q) || pName.includes(q) || mNames.includes(q);
  }).slice(0,100);
});

const pinnedRooms = computed(() => (archived.value ? [] : filtered.value.filter((r) => r.pinned)));
const regularRooms = computed(() => (archived.value ? filtered.value : filtered.value.filter((r) => !r.pinned)));
const runningTotal = computed(() => visible.value.filter((r) => r.running || r.waiting).length);

const projectGroups = computed(() => {
  const map = new Map<number, Room[]>();
  if (!onlyRunning.value && !archived.value) {
    for (const project of s.projects) if (!project.archived) map.set(project.id,[]);
  }
  for (const room of regularRooms.value) {
    const list = map.get(room.project) ?? [];
    list.push(room);
    map.set(room.project, list);
  }
  const latestByProject = new Map<number, number>();
  for (const room of filtered.value) {
    latestByProject.set(room.project, Math.max(latestByProject.get(room.project) ?? 0, room.updated ?? 0));
  }
  return [...map.entries()].map(([pid, list]) => ({
    id: pid,
    name: projectLabel(pid),
    rooms: list,
    project:projectsById.value.get(pid),
  })).sort((a,b)=>byName.value?a.name.localeCompare(b.name,"zh-CN",{numeric:true}):(latestByProject.get(b.id)??0)-(latestByProject.get(a.id)??0));
});

type Group={id:number;name:string;rooms:Room[];project?:NativeScope["projects"][number]};
const sections=computed<Group[]>(()=>{
  const list:Group[]=[];
  if(pinnedRooms.value.length) list.push({id:-1,name:"置顶",rooms:pinnedRooms.value});
  if(grouped.value||archived.value)return list.concat(projectGroups.value);
  if(byName.value)return list.concat({id:-2,name:"协作会话",rooms:regularRooms.value});
  const today=new Date().setHours(0,0,0,0);
  TIME_BUCKETS.forEach((key,i)=>{
    const rooms=regularRooms.value.filter(r=>(r.running?"today":timeBucketOf(r.updated,today))===key);
    if(rooms.length)list.push({id:-i-3,name:s.t("sidebar.bucket_"+key),rooms});
  });
  return list;
});
function shownRooms(group:Group) {
  const size=limits.value[group.id]??(group.id>0?5:30);
  const rows=group.rooms.slice(0,size);
  // plan-co25-1 搜索命中很早的会话时，仅补入选中项，避免一次性挂载之前的全部历史。
  if(active.value&&group.rooms.length>size){
    const extra=group.rooms.findIndex(room=>room.id===active.value?.id);
    if(extra>=size)rows.push(group.rooms[extra]);
  }
  return rows;
}
function projectLabel(pid: number) {
  const found = projectsById.value.get(pid);
  return found ? projectName(found) : tr(`项目 #${pid}`, `Project #${pid}`);
}
// plan-co25-1 会话已在列表中。折叠只改对应组，保留行和焦点，避免重新挂载整组浮层。
function isFolded(g:Group) {
  return g.id > 0 && (folds.value[g.id] ?? !g.rooms.length);
}
function rememberFold(){
  if(!archived.value&&!onlyRunning.value)save("folds",JSON.stringify(foldedProjects.value));
}
function toggleFold(g:Group) {
  folds.value[g.id] = !isFolded(g);
  rememberFold();
}
const allFolded = computed(() => projectGroups.value.length > 0 && projectGroups.value.every(isFolded));
function toggleAllFold() {
  const fold = !allFolded.value;
  for (const g of projectGroups.value) folds.value[g.id] = fold;
  rememberFold();
}
function startProject(pid:number) {
  onlyRunning.value=false;
  foldedProjects.value[pid]=false;
  editRoom(true,pid);
}
function addProject(){
  openCreateProject(id=>{
    if(rootEl.value?.isConnected&&s.route==="collaboration")startProject(id);
  });
}
watch(()=>active.value?.id,()=>{
  if(active.value)foldedProjects.value[active.value.project]=false;
});
const projectsById=computed(()=>new Map(s.projects.map(project=>[project.id,project])));
const runningProjects=computed(()=>new Set(vm.rooms.value.filter(room=>room.running).map(room=>room.project)));
function roomTime(room:Room){
  return room.updated ? formatRelativeTime(new Date(room.updated).toISOString(),s.language) : "";
}
const rows=computed(()=>sections.value.map(group=>{
  const current=!archived.value && (!active.value || vm.creating.value) && vm.project.value===group.id;
  const project=group.project;
  const head=group.id>0 ? {
    id:"co-project-"+group.id,project:project??{id:group.id,path:""},count:group.rooms.length,
    isWorktree:project?.is_worktree,branchTag:project?.worktree_branch,
    display:{title:group.name,tip:project?.path||group.name,current,options:projectOptions(group),
      newLabel:!archived.value&&project&&!project.archived?"在 "+group.name+" 新建协作":undefined,
      worktreeDisabled:s.profile?.git===false},
  } : undefined;
  const items=shownRooms(group).map(room=>({
    room,
    entry:{
      id:"co-room-"+room.id,project:projectsById.value.get(room.project)??{id:room.project,path:""},count:0,
      session:{id:room.id,title:titleOf(room),pinned:!!room.pinned,has_running:!!room.running,
        last_activity_at:room.updated?new Date(room.updated).toISOString():null},
      waiting:!!room.waiting,archived:!!room.archived,showProject:group.id<0,
      display:{title:titleOf(room),tip:roomLabel(room),current:active.value?.id===room.id&&!vm.creating.value,
        options:roomMenuOptions(room),busy:busy.value},
    },
  }));
  // plan-co25-1 离屏高度包含「显示更多」或空项目操作，按实际挂载的行数预留。
  const extraRow=items.length<group.rooms.length||(!items.length&&!!head);
  return {group,head,items,lines:items.length+Number(extraRow)};
}));
function projectOptions(g:Group):DropdownOption[]{
 const p=g.project;if(!p)return [];
 const access=[{key:"open-folder",label:"在文件管理器中打开",disabled:!getShellPort().canOpenPath||!p.path},
 {key:"copy-path",label:"复制路径",disabled:!navigator.clipboard?.writeText||!p.path}];
 if(p.is_worktree)return [...access,{key:"manage-worktrees",label:"管理工作树"}];
 return [{key:"edit",label:"编辑项目"},...access,{key:"worktree",label:"新建工作树",disabled:s.profile?.git===false},
 {type:"divider",key:"divider"},{key:"archive",label:"归档项目",disabled:runningProjects.value.has(p.id)}];
}
function newTree(pid:number,room?:Room){
 if(s.profile?.git!==false&&s.projects.some(p=>p.id===pid&&!p.archived&&!p.is_worktree))tree.value={pid,room};
}
async function projectAction(g:Group,k:string){
 const p=s.projects.find(v=>v.id===g.id&&!v.archived);if(!p||s.route!=="collaboration")return;
 if(k==="edit")openEditProject(p.id);
 else if(k==="worktree")newTree(p.id);
 else if(k==="manage-worktrees")s.openSettings("worktrees");
 else if(k==="open-folder"){try{const host=getShellPort();if(host.canOpenPath)await host.openPath(p.path);}catch{s.notify("未能打开项目目录");}}
 else if(k==="copy-path"){try{await navigator.clipboard.writeText(p.path);s.notify("已复制路径");}catch{s.notify("未能复制路径");}}
 else if(k==="archive"){
  let moved=false;const off=watch(()=>[s.route,s.projectId,vm.entry.value],()=>{moved=true;},{flush:"sync"});
  const safe=()=>!moved&&s.route==="collaboration"&&s.projects.some(v=>v.id===p.id&&!v.archived&&!v.is_worktree)&&
    !vm.rooms.value.some(r=>r.project===p.id&&r.running)&&!s.sessions.some(r=>r.project_id===p.id&&r.has_running);
  try{if(safe()&&await confirmDialog({title:"归档项目",message:"归档后，「"+(p.name||p.path)+"」将从常规和协作项目列表中隐藏。可在设置中恢复，项目文件不受影响。",confirmText:"归档",danger:true})&&safe()){
   const result=await api.updateProject(p.id,{archived:true});
   if(result?.id!==p.id||result.archived!==true)throw Error();
   if(!moved)await s.reload();
  }}catch{if(!moved)s.notify("归档结果未确认，请核对项目列表。");}finally{off();}
 }
}
function roomMenuOptions(room:Room):DropdownOption[]{
 const owner=projectsById.value.get(room.project);
 if(room.archived)return [{key:"unarchive",label:tr("恢复会话","Restore")},{key:"delete",label:tr("永久删除","Delete permanently"),disabled:room.running}];
 return [{key:"rename",label:tr("重命名","Rename")},{key:"pin",label:room.pinned?tr("取消置顶","Unpin"):tr("置顶会话","Pin")},
  {key:"clone",label:tr("按相同成员新建","New with same members"),disabled:!room.members.length},
  ...(owner&&!owner.is_worktree&&!owner.archived?[{key:"room-worktree",label:tr("在新工作树中协作","Collaborate in a new worktree"),disabled:s.profile?.git===false}]:[]),
  {key:"archive",label:tr("归档会话","Archive"),disabled:room.running},{type:"divider",key:"divider"},
  {key:"delete",label:tr("删除会话","Delete room"),disabled:room.running}];
}
async function renameSave(){
 const room=renameRoom.value,clean=label.value.trim();
 if(!room||busy.value||!clean||Array.from(clean).length>120)return;
 const current=()=>vm.rooms.value.find(r=>r.id===room.id&&r.project===room.project);
 if(!current()){renameError.value="会话已不在列表中，请关闭后重新选择。";return;}
 renameError.value="";
 await patch(room,{title:clean});
 if(renameRoom.value!==room)return;
 if(current()?.title===clean)renameRoom.value=undefined;
 else renameError.value="未能确认新名称，已保留输入，请重试。";
}
async function onMenuSelect(room:Room,key:string){
 if(key==="unarchive")await patch(room,{archived:false});
 else if(key==="pin")await patch(room,{pinned:!room.pinned});
 else if(key==="rename"){renameError.value="";label.value=titleOf(room);renameRoom.value=room;}
 else if(key==="clone")await actions.clone(room);
 else if(key==="room-worktree")newTree(room.project,room);
 else if(key==="archive")await patch(room,{archived:true});
 else if(key==="delete")await actions.remove(room);
}
</script>

<template>
  <aside ref="rootEl" class="sidebar sb sb-v2 desk-sidebar co-sidebar co-shell-sidebar" :aria-label="tr('协作导航', 'Collaboration navigation')">
    <LeftTreeDialog v-if="tree" :vm="vm" :pid="tree.pid" :room="tree.room" @close="tree=undefined" @created="actions.clone"/>
   <NModal :show="!!renameRoom" preset="dialog" title="重命名会话" positive-text="保存" negative-text="取消"
     :positive-button-props="{disabled:busy||!label.trim()||Array.from(label.trim()).length>120}" :negative-button-props="{disabled:busy}"
     :mask-closable="!busy" :close-on-esc="!busy" :closable="!busy" @update:show="v=>{if(!v&&!busy)renameRoom=undefined}"
     @positive-click="()=>{renameSave();return false;}" @negative-click="renameRoom=undefined">
     <NInput v-model:value="label" :disabled="busy" :maxlength="240" :input-props="{'aria-label':'会话名称'}" autofocus @keydown.enter="!$event.isComposing&&renameSave()"/>
     <p v-if="Array.from(label.trim()).length>120" role="alert">会话名称最多 120 个字符</p>
     <p v-else-if="renameError" role="alert">{{renameError}}</p>
   </NModal>
   <div class="sb-head" aria-hidden="true" />
    <nav class="sb-nav">
      <button type="button" class="btn btn-ghost btn-lg btn-block sb-nav-item" data-room-action="new" :disabled="busy" @click="editRoom(true)">
        <span class="sb-nav-icon"><Glyph :path="GLYPHS.compose" :size="17"/></span><span class="sb-nav-label">新建协作</span><kbd class="sb-kbd">Ctrl+N</kbd>
      </button>
      <button type="button" class="btn btn-ghost btn-lg btn-block sb-nav-item" data-room-action="search" @click="openSearch">
        <span class="sb-nav-icon"><Glyph :path="GLYPHS.search" :size="17"/></span><span class="sb-nav-label">搜索协作</span><kbd class="sb-kbd">Ctrl+K</kbd>
      </button>
      <NDropdown v-if="vm.directory.cap.value?.contract_version===2" trigger="click" placement="bottom-start"
        :options="[...vm.directory.teams.value.map(t=>({key:t.id,label:t.name+' · '+t.members.length+' 人'})),{key:'manage',label:'管理团队模板'}]"
        @select="id=>{if(id==='manage')openTeamSettings(s,'teams');else{vm.directory.chosen.value=id;editRoom(true);}}">
        <button type="button" class="btn btn-ghost btn-lg btn-block sb-nav-item"><span class="sb-nav-icon"><Glyph :path="GLYPHS.team" :size="17"/></span><span class="sb-nav-label">我的团队</span><span class="sb-kbd">{{vm.directory.teams.value.length}}</span></button>
      </NDropdown>
    </nav>
    <div class="sb-viewbar">
      <div v-if="archived" class="sb-archived-bar">
        <strong>已归档 · {{archives}}</strong>
        <button type="button" class="btn btn-ghost btn-sm" @click="setArchived(false)">返回列表</button>
      </div>
      <template v-else>
        <GeneralChoice label="协作会话视图" :values="viewOptions" :icons="viewIcons" :current="grouped?'project':'time'" @change="v=>grouped=v==='project'"/>
        <div class="sb-view-actions">
          <NTooltip v-if="runningTotal || onlyRunning">
            <template #trigger>
              <button class="btn btn-ghost btn-xs sb-run-toggle" :aria-pressed="onlyRunning" aria-label="仅看进行中或等待确认" @click="onlyRunning=!onlyRunning">
                <Glyph :path="GLYPHS.loading" :size="12"/>{{runningTotal}}
              </button>
            </template>仅看进行中或等待确认
          </NTooltip>
          <NTooltip>
            <template #trigger>
              <button class="btn btn-ghost btn-xs btn-icon-only sb-sort-toggle" :aria-label="byName?'按最近活跃排序':'按名称排序'" @click="byName=!byName">
                <Glyph :size="15" :path="byName?GLYPHS.sortAscending:GLYPHS.sortDescending"/>
              </button>
            </template>{{ byName?'按最近活跃排序':'按名称排序' }}
          </NTooltip>
          <NTooltip v-if="grouped && projectGroups.length">
            <template #trigger>
              <button class="btn btn-ghost btn-xs btn-icon-only sb-fold-toggle" :aria-label="allFolded?'展开全部项目':'折叠全部项目'" @click="toggleAllFold">
                <Glyph :size="14" :path="allFolded?GLYPHS.expandAlt:GLYPHS.shrink"/>
              </button>
            </template>{{allFolded?'展开全部项目':'折叠全部项目'}}
          </NTooltip>
          <NTooltip>
            <template #trigger>
              <span class="sb-new-proj-slot"><button class="btn btn-ghost btn-xs btn-icon-only desk-project-picker" aria-label="新建项目" @click="addProject">
                <Glyph :size="15" :path="GLYPHS.folderAdd"/>
              </button></span>
            </template>新建项目
          </NTooltip>
        </div>
      </template>
    </div>
    <div class="desk-scroll sb-list" :aria-busy="reading">
      <!-- plan-co25-1 列表更新会生成新的 items。只切换折叠时跳过其余项目，保留各行的焦点和菜单。 -->
      <div v-for="({group,head,items,lines},i) in rows" :key="group.id" v-memo="[items,isFolded(group),emptyState]"
        class="sb-project-group" :class="{'sb-worktree-entry':group.project?.is_worktree}">
        <div v-if="!head" class="sb-section-label">{{group.name}}</div>
        <template v-else>
          <div v-if="!i || !rows[i-1].head" class="sb-section-label">{{archived?'已归档':onlyRunning?'运行中':'项目'}}</div>
          <SidebarRow :item="head" :scope="s" :folded="isFolded(group)" @fold="toggleFold(group)"
            @action="k=>k==='new'?startProject(group.id):projectAction(group,k)"/>
        </template>
        <div class="sb-collapse" :data-open="!isFolded(group)">
          <div class="sb-collapse-inner sb-project-children" :style="{'--co-lines':lines}" :inert="isFolded(group)||undefined">
            <SidebarRow v-for="{room,entry} in items" :key="room.id" :item="entry" :scope="s" :folded="false"
              @action="k=>(k==='open'||k==='restore')?activateRoom(room):onMenuSelect(room,k)"/>
            <div v-if="items.length<group.rooms.length" class="sb-more-row">
              <button class="btn btn-ghost btn-xs sb-more-btn" @click="limits[group.id]=items.length+30">
                <Glyph path="m6 9 6 6 6-6" :size="12"/>显示更多（{{group.rooms.length-items.length}}）
              </button>
            </div>
            <div v-else-if="head&&!items.length" class="sb-more-row">
              <span v-if="emptyState==='loading'" class="co-sb-hint" role="status">正在读取协作会话…</span>
              <button v-else-if="emptyState==='failed'" class="btn btn-ghost btn-xs sb-more-btn" @click="vm.read()">读取失败，重试</button>
              <button v-else class="btn btn-ghost btn-xs sb-more-btn" @click="startProject(group.id)">
                <Glyph :path="GLYPHS.plus" :size="13"/>新建协作
              </button>
            </div>
          </div>
        </div>
      </div>
      <div v-if="!sections.length" class="co-sb-hint ui-empty" role="status">
        <DadaMascot :size="36"/>{{reading?'正在读取…':archived?'暂无已归档的协作会话':onlyRunning?'当前没有运行中的协作会话':'还没有协作会话'}}
      </div>
      <button v-if="!s.projects.length" class="btn btn-secondary btn-block btn-md" @click="addProject">添加项目文件夹</button>
    </div>
    <footer class="co-sb-footer">
      <button class="btn btn-ghost btn-block btn-md sb-nav-item" @click="setArchived(!archived)">
        <Glyph :path="GLYPHS.archive" :size="15"/><span class="sb-nav-label">{{archived?'返回项目':'已归档'}}</span>
        <small v-if="!archived&&archives" class="sb-kbd">{{archives}}</small>
      </button>
      <div class="co-sb-foot-row">
        <button class="btn btn-ghost btn-block btn-md sb-nav-item" @click="s.openSettings('collaboration')"><Glyph :path="GLYPHS.cluster" :size="15"/><span class="sb-nav-label">协作设置</span></button>
        <NTooltip><template #trigger><button class="btn btn-ghost btn-sm btn-icon-only" aria-label="全部设置" @click="s.openSettings()"><Glyph :path="GLYPHS.setting" :size="15"/></button></template>全部设置</NTooltip>
      </div>
    </footer>
    <NModal v-model:show="searchOpen" preset="card" title="搜索协作会话" class="co-room-search co2-modal" :style="{width:'min(520px,92vw)'}" @after-enter="field?.focus()">
      <NInput ref="field" v-model:value="query" clearable placeholder="搜索会话、项目或成员" :input-props="{'aria-label':'搜索协作会话'}" @keydown="navigateResults"/>
      <div class="co-match-list" role="listbox" aria-label="匹配的协作会话">
        <button v-for="(room,i) in matches" :data-match="i" :key="room.id" type="button"
          class="btn btn-block btn-md co-match-item" :class="i===index?'btn-secondary':'btn-ghost'"
          role="option" :aria-selected="i===index" @click="pickResult(room)">
          <span v-if="isV2(room)" class="co2-stack"><TeamAvatar v-for="m in room.members.slice(0,3)" :key="m.member_id" :avatar="m.avatar" :size="20"/></span>
          <CollabAvatar v-else :members="room.members"/>
          <span class="co-match-title">{{titleOf(room)}}</span>
          <small>{{projectLabel(room.project)}} · {{room.archived?'已归档':roomTime(room)}}</small>
        </button>
        <div v-if="!matches.length" class="ui-empty"><DadaMascot :size="56" mood="think"/>没有匹配的协作会话</div>
      </div>
    </NModal>
  </aside>
</template>
