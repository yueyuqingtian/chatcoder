<script setup lang="ts">
import {computed,shallowRef,ref,watch,onBeforeUnmount,nextTick,useTemplateRef} from "vue";
import { NModal,NButton } from "naive-ui";
import {api} from "../../../client/src/api/client";
import {previewApi} from "../../../client/src/api/client.preview";
import {formatRelativeTime} from "../../../client/src/utils/time";
import {commandSessionLabel} from "../core/commandSessionLabel";
import type {Palette,Tab,Result} from "../commands/Palette";
import CommandPalette from "../commands/CommandPalette.vue";
import FilePeek from "../commands/FilePeek.vue";
import {useRuntime} from "../app/runtime";
import type {WorkspaceActions} from "../native/workspaceActions";
import type {NativeScope} from "../native/scope";
import {inspectorIn} from "../plugins/harness/bridge";
import {activeTasks} from "./sidebar";
import {projectName} from "./projects";
import {canInsertCommandDraft,draftCommandChoice,insertCommandDraft} from "./landing";

type Entry=Result&{run?():void;local?:boolean;draftText?:string;taskId?:number};
const settings=[
 ["general","常规","General"],["appearance","外观","Appearance"],["pets","桌宠","Pets"],
 ["desktop","桌面","Desktop"],["memory","记忆","Memory"],["diagnostics","诊断","Diagnostics"],
 ["usage","用量","Usage"],["archive","归档","Archive settings"],["about","关于","About"],["playground","试验场","Playground"],
 ["models","模型","Models"],["subagents","子代理","Subagents"],["policy","执行策略","Policy"],
 ["workflows","工作流","Workflows"],["collaboration","协作","Collaboration"],["scheduled","定时任务","Schedule"],
 ["hooks","钩子","Hooks"],["index","代码索引","Index"],["rules","规则","Rules"],
 ["worktrees","工作树","Worktrees"],["extensions","已安装","Installed"],
];
const {scope:s,actions:shortcuts}=defineProps<{scope:NativeScope;actions:WorkspaceActions}>();
const knownSlash=["plan","workflow","chat","clear","compact","init"];
const commandRoot=useTemplateRef<HTMLElement>("commandRoot");
let cancelDraft:(()=>void)|undefined;
function insert(text:string,event?:MouseEvent|KeyboardEvent){
  const root=commandRoot.value;
  if(!root)return;
  cancelDraft?.();
  cancelDraft=insertCommandDraft(s,root,event,text,close);
}
const runtime=useRuntime();
const inspector=computed(()=>inspectorIn(runtime.render));
const generation=ref(0);
watch([()=>s.projectId,()=>s.sessionId,()=>s.commands],()=>{generation.value++;},{flush:"sync"});
watch([()=>s.route,()=>s.settingsTab],()=>{
  if(s.route!=="settings"||s.settingsTab!=="extensions")inspector.value?.dismiss();
},{flush:"post"});
const tab=ref<Tab>("all"),query=ref(""),selected=ref(0),files=shallowRef<string[]>([]),busy=ref(false),error=ref(false);
let input:HTMLInputElement|null=null,list:HTMLDivElement|null=null,request=0;
const path=ref(""),peek=shallowRef<{content?:string;truncated?:boolean}>(),failed=ref(false);
const en=computed(()=>s.language==="en"),text=(zh:string,english:string)=>en.value?english:zh;
const tabs=computed(()=>({all:text("全部","All"),task:text("任务","Tasks"),action:text("操作","Actions"),file:text("文件","Files")}));
const needle=computed(()=>query.value.trim().toLowerCase());
const command=computed(()=>{
  const current=inspector.value,stamp=generation.value;
  if(!s.commands||!current?.enabled)return;
  return current.candidate(s.sessionId===null?"":String(s.sessionId),()=>stamp===generation.value&&s.commands);
});
function focus(){
  if(s.commands&&!path.value)document.querySelector<HTMLInputElement>('.desk-command .cmd-center-input')?.focus({preventScroll:true});
}
function close(){request++;s.openCommands(false);}
function back(){request++;path.value="";void nextTick(()=>input?.focus());}
async function openFile(file:string){
  if(s.projectId==null)return;
  const token=++request;
  path.value=file;failed.value=false;peek.value=undefined;
  try{
    // 搜索和预览必须属于同一个工作树；预览失败不能静默读取项目根目录的同名文件。
    const result=s.sessionId==null?await api.readProjectFile(s.projectId,file):
      await previewApi.text({source:"project",project_id:s.projectId,session_id:s.sessionId,path:file});
    if(token===request)peek.value=result;
  }catch{if(token===request)failed.value=true;}
}
watch(()=>s.commands,shown=>{
  if(!shown){request++;return;}
  tab.value="all";query.value="";selected.value=0;path.value="";
  void nextTick(()=>requestAnimationFrame(focus));
},{immediate:true});
watch([()=>s.commands,()=>s.projectId,()=>s.sessionId,tab,needle,command],(_,__,dispose)=>{
  error.value=busy.value=false;files.value=[];selected.value=0;
  const id=s.projectId,term=query.value.trim();
  if(path.value)back();
  if(!s.commands||id==null||!["all","file"].includes(tab.value)||(!term&&tab.value!=="file"))return;
  // plan-20261217-kernel：启用窗口命令后不把它的输入序列送进文件搜索。文件页仍按原行为检索。
  if(tab.value==="all"&&term.startsWith("/"))return;
  busy.value=true;
  const controller=new AbortController(),signal=controller.signal;
  const handle=window.setTimeout(async()=>{
    try{
      const hits=await api.projectFileSearch(id,term,60,false,{sessionId:s.sessionId,signal});
      if(!signal.aborted)files.value=hits;
    }catch{if(!signal.aborted)error.value=true;}
    finally{if(!signal.aborted)busy.value=false;}
  },170);
  dispose(()=>{controller.abort();window.clearTimeout(handle);});
},{immediate:true});
onBeforeUnmount(()=>{request++;generation.value++;cancelDraft?.();});
// 仅会话清单变化时重排置顶项；敲一个字不会重复排序、包装未命中项。
const catalog=computed(()=>{
  const available=new Set(s.projects.filter(row=>row.archived===false).map(row=>row.id));
  return activeTasks(s.sessions).filter(row=>
    Number.isSafeInteger(row.id)&&row.id>0&&(row.project_id==null||available.has(row.project_id)));
});
const groups=computed(()=>{
  const term=needle.value;
  const match=(row:Entry)=>{
    if(!term)return true;
    const hay=(row.label+" "+(row.hint||"")).toLowerCase();
    return term.split(/\s+/).every(w=>hay.includes(w));
  };
  const actions:Entry[]=[
    {label:text("新建任务","New task"),icon:"new",hint:"Ctrl+N",run:()=>s.newChat()},
    {label:s.t("cmd.open_workspace"),icon:"project",hint:"Ctrl+O",run:()=>void shortcuts.workspace()},
    {label:text("打开设置","Open settings"),icon:"settings",run:()=>s.openSettings()},
    {label:s.t("cmd.toggle_sidebar"),icon:"sidebar",hint:"Ctrl+B",run:shortcuts.sidebar},
    {label:s.t("cmd.toggle_terminal"),icon:"terminal",hint:"Ctrl+J",run:()=>shortcuts.terminal(false)},
    {label:s.t("cmd.add_terminal_tab"),icon:"terminal",run:()=>shortcuts.terminal(true)},
    {label:text("自动化","Automations"),icon:"all",run:()=>s.navigate("scheduled")},
    {label:text("协作","Collaboration"),icon:"chat",run:()=>s.navigate("collaboration")},
    {label:text("工具","Tools"),icon:"terminal",run:()=>s.openPanel("hub")},
    {label:text("拓展市场","Marketplace"),icon:"all",run:()=>s.navigate("market")},
    {label:text("已归档","Archive"),icon:"chat",run:()=>s.navigate("archive")},
  ];
  if(term){
    for(const [id,zh,english] of settings)actions.push({label:text(zh,english),icon:"settings",hint:id,run:()=>s.openSettings(id)});
    for(const project of s.projects)if(!project.archived)actions.push({icon:"project",label:projectName(project),hint:project.path,run:()=>s.selectProject(project.id)});
    if(canInsertCommandDraft(s)){
      const suggestions=knownSlash.map((id):Entry=>({
        icon:"slash",label:"/"+id,hint:s.t("cmd.slash_"+id),draftText:"/"+id+" ",
      })).filter(match);
      if(suggestions.length)actions.unshift(...suggestions);
      else if(term.startsWith("/"))actions.unshift({icon:"slash",label:term,hint:text("填入草稿","Use in draft"),draftText:query.value.trim()});
    }
  }
  const local=command.value;
  if(local){
    const slash="/"+local.name;
    const item:Entry={icon:"slash",local:true,label:slash+" · "+text(local.label,"Inspect Harness manifest"),
      hint:text(local.description??"本机","This window"),run:()=>{
        if(!local.invoke()){s.notify(text("快捷命令已失效","Shortcut is no longer available"));return;}
        s.openSettings("extensions");
        close();
      }};
    // 完整名称才放在填入草稿之前；斜杠搜索仍保留原有的草稿操作。
    if(term===slash)actions.unshift(item);
    else actions.push(item);
  }
  const tasks:Entry[]=[];
  if(tab.value==="all"||tab.value==="task")for(const row of catalog.value){
    const label=commandSessionLabel(row,term,en.value);
    if(!label)continue;
    tasks.push({icon:"chat",label,taskId:row.id,hint:formatRelativeTime(row.last_activity_at,s.language),run:()=>s.selectSession(row.id)});
    if(tasks.length>=(tab.value==="task"?60:8))break;
  }
  const hits:Entry[]=files.value.map(file=>{
    const last=Math.max(file.lastIndexOf("/"),file.lastIndexOf("\\"));
    return {label:file.slice(last+1),dir:file.slice(0,last+1),icon:"file",run:()=>void openFile(file)};
  });
  const recent={kind:"task",title:term?tabs.value.task:s.t("cmd.recent_tasks"),items:tasks};
  const operations={kind:"action",title:tabs.value.action,items:actions.filter(match).slice(0,24)};
  // 空搜索沿用旧任务清单顺序；有合法任务，回车导航，不误触发「新建任务」。
  return [...(term?[operations,recent]:[recent,operations]),{kind:"file",title:tabs.value.file,items:hits}]
    .filter(g=>(tab.value==="all"||g.kind===tab.value)&&g.items.length);
});
const rows=computed(()=>groups.value.flatMap(g=>g.items));
// PageUp/PageDown 由 Palette 计算整页步长；只有键盘变更才主动滚动，鼠标掠过边缘不拉回。
let fromKeys=false;
watch(selected,()=>{
  if(fromKeys)list?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest",behavior:"instant"});
},{flush:"post"});
function choose(index:number,rendered:readonly Entry[],event?:MouseEvent|KeyboardEvent){
  const item=rows.value[Math.min(index,rows.value.length-1)];
  if(rendered[index]?.taskId!==item?.taskId)return;
  const decision=draftCommandChoice(rendered[index],item);
  if(decision.kind==="stale")return;
  if(decision.kind==="draft"){
    const node=event?.currentTarget;
    const exact=event?.type==="click"?
      node instanceof HTMLElement&&node.id==="desk-command-options-option-"+index&&list?.contains(node):
      node===input;
    if(exact)insert(decision.text,event);
    return;
  }
  if(!item)return;
  if(!item.local&&item.icon!=="file")close();
  item.run?.();
}
function key(e:KeyboardEvent,rendered:readonly Entry[]){
  if(e.isComposing||e.keyCode===229||e.ctrlKey||e.metaKey||e.altKey)return;
  const n=rows.value.length;
  if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close();return;}
  if(e.key==="Enter"){e.preventDefault();if(!e.repeat)choose(selected.value,rendered,e);return;}
  if(!n||!["ArrowUp","ArrowDown","PageUp","PageDown"].includes(e.key))return;
  e.preventDefault();
  const delta=e.key.endsWith("Up")?-1:1;
  selected.value=e.key.startsWith("Page")?Math.min(n-1,Math.max(0,selected.value+8*delta)):(selected.value+n+delta)%n;

}

function escape(e:KeyboardEvent){
  if(e.key!=="Escape"||e.isComposing||e.keyCode===229)return;
  e.preventDefault();e.stopPropagation();
  if(path.value)back();else close();
}
function focusBack(){
  void nextTick(()=>document.querySelector<HTMLButtonElement>(".desk-file-back")?.focus());
}
function onKeys(){fromKeys=true;}
function onPointer(){fromKeys=false;}
const title=computed(()=>text("查找任务、操作和文件","Search tasks, actions and files"));
const palette=computed<Palette>(()=>{
  const rendered=rows.value;
  return {
  en:en.value,listId:"desk-command-options",query:query.value,placeholder:title.value,
  tab:tab.value,tabs:tabs.value,selected:Math.min(selected.value,Math.max(0,rows.value.length-1)),
  count:rows.value.length,groups:groups.value,busy:busy.value,failed:error.value,
  empty:busy.value?text("查找中…","Searching…"):error.value?text("未能搜索文件","File search failed"):text("没有匹配项","No matches"),
  bind:el=>{input=el;},bindList:el=>{list=el;},change:v=>{query.value=v;selected.value=0;},
  switchTo:v=>{tab.value=v;selected.value=0;void nextTick(()=>input?.focus());},
  hover:index=>selected.value=index,
  choose:(index,event)=>choose(index,rendered,event),key:event=>key(event,rendered),
  };
});
</script>

<template>
  <NModal :show="s.commands" :close-on-esc="false" :auto-focus="false" @update:show="v=>{if(!v)close();}" @after-enter="focus">
    <!-- vueuc FocusTrap 通过第一个 DIV 划定焦点范围；不能改为 section。 -->
    <div ref="commandRoot" class="desk-command cmd-center" role="dialog" :aria-label="title" @vue:mounted="focus" @keydown="escape">
      <div v-if="path" class="desk-form">
        <NButton class="desk-file-back" @click="back" @vue:mounted="focusBack">{{ text("返回","Back") }}</NButton>
        <strong>{{ path }}</strong>
        <FilePeek :v="{file:peek,en,failed}"/>
      </div>
      <div v-else class="wb-command-port" @keydown.capture="onKeys" @mousemove.capture="onPointer">
        <CommandPalette :v="palette"/>
      </div>
    </div>
  </NModal>
</template>
