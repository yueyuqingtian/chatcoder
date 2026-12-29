<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NButton, NCheckbox, NInput, NPopover, NSelect, NTooltip } from "naive-ui";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import { api, collaborationHttp } from "../../../../client/src/api/client";
import { names, effortLabel, type Agent, type Room } from "../../../../client/src/components/collaboration/model";
import type { RoomsVM } from "../../native-desk/rooms";
import Glyph from "../../design/atoms/Glyph.vue";
import CollabAvatar from "./CollabAvatar.vue";
import {roomTextImport} from "./roomTextImport";
import {fileTypes} from "../../native/textFiles";
import {attachmentCapability} from "../../native/profile";
import { roomMenu } from "./roomMenu";
import RoomReference from "./RoomReference.vue";
import { availableSpaces, isTopLayer, pushLayer, removeLayer } from "../../design/floatingPosition";

const props = defineProps<{ vm: RoomsVM; showContext?:boolean; room:Room }>();
const en=computed(()=>props.vm.s.language==="en");
const emit = defineEmits<{ quote:[text:string];export:[] }>();
const { busy, current, targets, mode, draft, page, reason, options, sourceFor, changeModel, send,
  hasTarget, selectedTargets, stop, scan, members, scanning,
  stagedAttachments, stagedPaths, stagedSessions, stagedExtensions, hasStagedResources } = props.vm;
type CatalogOption={name:string;kind:"skill"|"mcp";label:string;agents:Agent[];hint:string};
const catalog=ref<CatalogOption[]>([]);
const catalogBusy=ref(false);
const catalogError=ref("");
async function loadCatalog(){
  if(catalogBusy.value)return;
  catalogBusy.value=true;catalogError.value="";
  try{
    const rows=await collaborationHttp.get<CatalogOption[]>("/collaboration/resources");
    catalog.value=Array.isArray(rows)?rows:[];
  }catch(e){catalogError.value=e instanceof Error&&e.message.trim()?`暂时无法读取技能和 MCP 清单：${e.message.trim()}`:"暂时无法读取技能和 MCP 清单。";}
  finally{catalogBusy.value=false;}
}
function toggleExtension(item:CatalogOption){
  const idx=stagedExtensions.value.findIndex(e=>e.kind===item.kind&&e.name===item.name);
  if(idx>=0){stagedExtensions.value.splice(idx,1);return;}
  const eligible=selectedTargets(props.room).filter(a=>item.agents.includes(a));
  if(!eligible.length){props.vm.s.notify("当前所选成员均不支持引用「"+item.label+"」。");return;}
  const limit=item.kind==="skill"?3:4;
  if(stagedExtensions.value.filter(e=>e.kind===item.kind).length>=limit){
    props.vm.s.notify("每轮最多引用 3 个技能和 4 个 MCP。");return;
  }
  stagedExtensions.value.push({kind:item.kind,name:item.name,label:item.label,agents:eligible});
}
function attachRefs(payload:{paths:string[];sessions:{kind:"chat"|"collaboration";id:number;title:string}[]}){
  for(const p of payload.paths){
    if(!stagedPaths.value.includes(p)&&stagedPaths.value.length<16)stagedPaths.value.push(p);
  }
  for(const sref of payload.sessions){
    if(!stagedSessions.value.some(x=>x.kind===sref.kind&&x.id===sref.id)&&stagedSessions.value.length<8){
      stagedSessions.value.push(sref);
    }
  }
  focus();
}
const input = ref<InstanceType<typeof NInput>>();
const chooser = ref<InstanceType<typeof RoomReference>>();
const flyout = ref("");
const selected = computed(() => props.room.members.filter(m=>selectedTargets(props.room).includes(m.agent)));
const allRecipients=computed(()=>props.room.members.length>1&&selected.value.length===props.room.members.length);
const modeText=computed(()=>options.value.find(o=>o.value===mode.value)?.label??mode.value);
const modeAction=computed(()=>en.value
  ? "Current collaboration mode: "+modeText.value+". Change mode"
  : "当前协作模式："+modeText.value+"，点击切换协作方式");
const mentioned = computed(() => props.vm.parseTask(draft.value,props.room).targets);
const label = computed(() => selected.value.length===1 ? names[selected.value[0].agent]
  : !selected.value.length ? "选择成员" : allRecipients.value ? "全部成员" : selected.value.length+" 位成员");
const focusMember = computed(() => selected.value[0] ?? props.room.members[0]);
const modelLabel = computed(() => {
  const member = focusMember.value;
  if(!member) return "选择模型";
  if(selected.value.length>1) return "成员模型";
  return sourceFor(member)?.models.find(m=>m.id===member.model)?.name || member.name || member.model;
});
const usage = computed(() => {
  const rounds=page.value?.rounds;
  if(!rounds || !focusMember.value)return;
  let job;
  for(let i=rounds.length-1;i>=0 && !job;i--)job=rounds[i].jobs.find(j=>j.agent===focusMember.value.agent);
  if(!job?.window || job.input==null || job.input<0 || job.window<1 || (job.model && job.model!==focusMember.value.model))return;
  return Math.min(100,Math.round(job.input*100/job.window));
});
const project = computed(()=>props.vm.projects.value.find(p=>p.value===props.room.project)?.label);
const running = computed(()=>!!current.value || props.room.running);
const canSend = computed(()=>!props.room.archived && !busy.value && !!page.value && !reason.value && (!!draft.value.trim()||hasStagedResources.value) && hasTarget(props.room));
const {chooser:attachment,over,reading:readingFiles,available:canAddFile,browse,choose,drag,leave,drop,paste}=
  roomTextImport(props.vm,()=>props.room,text=>emit("quote",text));
function fileElement(el:unknown){attachment.value=el instanceof HTMLInputElement?el:undefined;}
const uploadInput=ref<HTMLInputElement>();
const uploading=ref(false);
let uploadRequest:AbortController|undefined;
function cancelUpload(){
  uploadRequest?.abort();
  uploadRequest=undefined;
  uploading.value=false;
}
// 同步撤销旧房间上仍在等待的附件。单比最终 ID，不能识别先切开再切回。
watch([()=>props.vm.s.route,()=>props.vm.s.projectId,()=>props.vm.active.value?.id,
  ()=>props.vm.active.value?.project,()=>props.room.archived],cancelUpload,{flush:"sync"});
function setUploadInput(el:unknown){uploadInput.value=el instanceof HTMLInputElement?el:undefined;}
function browseUpload(){
  if(props.room.archived||busy.value||uploading.value)return;
  uploadInput.value?.click();
}
async function uploadFiles(files:File[]){
  const owner=props.room;
  if(!files.length||uploadRequest||owner.archived||busy.value||props.vm.active.value?.id!==owner.id||
    props.vm.active.value?.project!==owner.project||props.vm.s.route!=="collaboration")return;
  if(stagedAttachments.value.length+files.length>8){
    props.vm.s.notify("单轮最多附带 8 个文件。");return;
  }
  const request=uploadRequest=new AbortController();
  const owns=()=>uploadRequest===request&&!request.signal.aborted&&!props.room.archived&&
    props.vm.s.route==="collaboration"&&props.vm.active.value?.id===owner.id&&props.vm.active.value?.project===owner.project;
  uploading.value=true;
  try{
    for(const file of files){
      if(!owns())return;
      if(file.size>10*1024*1024){
        props.vm.s.notify(`「${file.name}」超过 10MB 上限，已跳过。`);continue;
      }
      const res=await api.uploadFile(file,request.signal);
      if(!owns())return;
      if(res?.file_id&&!stagedAttachments.value.some(x=>x.file_id===res.file_id)){
        stagedAttachments.value.push({file_id:res.file_id,filename:res.filename||file.name,size:res.size??file.size,mime_type:res.mime_type});
      }
    }
  }catch(e){
    if(owns())props.vm.s.notify(e instanceof Error?e.message:"附件上传失败，请稍后重试。");
  }finally{if(uploadRequest===request){uploadRequest=undefined;uploading.value=false;}}
}
async function chooseUpload(){
  const el=uploadInput.value;
  if(!el)return;
  const files=Array.from(el.files??[]);
  el.value="";
  await uploadFiles(files);
}
function onDrop(e:DragEvent){
  if(attachmentCapability(props.vm.s)==="ordinary"&&!props.room.archived&&!busy.value&&!uploading.value&&e.dataTransfer?.files.length){
    over.value=false;
    e.preventDefault();e.stopPropagation();
    void uploadFiles(Array.from(e.dataTransfer.files));
    return;
  }
  drop(e);
}
function onPaste(e:ClipboardEvent){
  if(attachmentCapability(props.vm.s)==="ordinary"&&!props.room.archived&&!busy.value&&!uploading.value&&e.clipboardData?.files.length){
    e.preventDefault();e.stopPropagation();
    void uploadFiles(Array.from(e.clipboardData.files));
    return;
  }
  paste(e);
}
const actions = [
  {name:"session",title:"引用其他会话上下文",path:GLYPHS.message},
  {name:"file",title:"引用项目文件",path:GLYPHS.fileText},
  {name:"commands",title:"快捷指令",path:GLYPHS.terminal},
] as const;
const {kind,index,list,choices,close,open,sync,pick,keydown}=roomMenu(props.vm,()=>props.room,
  ()=>input.value?.textareaElRef,()=>{flyout.value="model";},(q,commit)=>chooser.value?.open("session",q,commit),()=>emit("export"));
function setList(el:unknown){list.value=el instanceof HTMLElement?el:undefined;}
function resource(name:typeof actions[number]["name"]){
  flyout.value="";
  if(name==="commands"){focus();open("slash",-1);}
  else chooser.value?.open(name);
}
function focus(){void nextTick(()=>input.value?.focus());}
function insert(text:string){
  draft.value=[draft.value.trimEnd(),text].filter(Boolean).join(" ");
  flyout.value="";
  focus();
}
function toggle(agent:Agent,on:boolean){
  targets.value=on?[...new Set([...targets.value,agent])]:targets.value.filter(t=>t!==agent);
}
function cycle(){
  const choices=options.value.filter(o=>!o.disabled);
  if(!choices.length)return;
  const i=choices.findIndex(o=>o.value===mode.value);
  props.vm.changeMode(props.room,choices[(i+1)%choices.length].value as typeof mode.value);
}
const optionsStyle = ref<Record<string, string>>({});
let flyoutLayerId = 0;
function positionOptions() {
  const el = list.value;
  const host = el?.parentElement;
  if (!host || !kind.value) return;
  const r = host.getBoundingClientRect();
  const spaces = availableSpaces(r, r, 6, window.innerWidth, window.innerHeight, 8);
  const flipDown = spaces.top < 180 && spaces.bottom > spaces.top;
  const cap = kind.value === "slash" ? 420 : 390;
  const maxH = Math.max(100, Math.min(cap, flipDown ? spaces.bottom : spaces.top));
  optionsStyle.value = flipDown
    ? { top: "calc(100% + 6px)", bottom: "auto", maxHeight: `${Math.round(maxH)}px` }
    : { bottom: "calc(100% + 6px)", top: "auto", maxHeight: `${Math.round(maxH)}px` };
}
watch(kind, (next, _, cleanup) => {
  if (!next) return;
  void nextTick(positionOptions);
  window.addEventListener("resize", positionOptions);
  window.addEventListener("scroll", positionOptions, true);
  cleanup(() => {
    window.removeEventListener("resize", positionOptions);
    window.removeEventListener("scroll", positionOptions, true);
  });
});
watch(flyout, (val) => {
  if (val && !flyoutLayerId) {
    flyoutLayerId = pushLayer(() => { flyout.value = ""; focus(); });
  } else if (!val && flyoutLayerId) {
    removeLayer(flyoutLayerId);
    flyoutLayerId = 0;
  }
});
function show(name:string,open:boolean){
  if(open){flyout.value=name;if(name==="ext"&&!catalog.value.length)void loadCatalog();}
  else if(flyout.value===name)flyout.value="";
}
function escape(e:KeyboardEvent){
  if(e.key==="Escape" && flyout.value && !e.defaultPrevented && !e.isComposing && e.keyCode!==229){
    if(!isTopLayer(flyoutLayerId))return;
    flyout.value="";
    e.preventDefault();
    e.stopPropagation();
    focus();
  }
}
onMounted(()=>{
  document.addEventListener("keydown",escape,true);
  if (!members.value.length) void scan();
});
onBeforeUnmount(()=>{
  cancelUpload();
  if(flyoutLayerId){removeLayer(flyoutLayerId);flyoutLayerId=0;}
  document.removeEventListener("keydown",escape,true);
});
defineExpose({focus});
</script>

<template>
  <footer class="co-shell-composer co-bottom">
    <div class="co-shell-composer-inner co-composer" :class="{'is-drag-over':over}" @dragover="drag" @dragleave="leave" @drop="onDrop" @paste.capture="onPaste">
      <input hidden :ref="fileElement" type="file" :accept="fileTypes" multiple aria-label="选择文本附件" @change="choose"/>
      <input hidden :ref="setUploadInput" type="file" multiple aria-label="上传附件" @change="chooseUpload"/>
      <Transition name="co-pop"><div v-if="over" class="composer-drop-hint">松开后将文件正文引用到提问</div></Transition>
      <Transition name="co-pop">
        <div v-if="kind" :ref="setList" class="co-picker co-input-options" :class="{'co-slash-pop':kind==='slash'}"
          :style="optionsStyle"
          :id="'co-options-'+room.id" role="listbox" :aria-label="kind==='slash'?'快捷指令':'选择收件成员'" @mousedown.prevent>
          <span class="co-pop-title">{{kind==='slash'?'快捷指令':'选择收件成员'}}</span>
          <button v-for="(item,i) in choices" :key="item.label" type="button" class="btn btn-sm btn-ghost btn-block"
            role="option" :id="'co-options-'+room.id+'-'+i" :aria-selected="index===i" :disabled="item.disabled"
            tabindex="-1" @mouseenter="!item.disabled&&(index=i)" @click="pick(item)">
            <CollabAvatar v-if="item.agent" :agent="item.agent" :size="18"/>
            <Glyph v-else-if="!item.cmd" :path="GLYPHS.message" :size="15"/>
            <b>{{item.label}}</b><small>{{item.desc}}</small>
          </button>
        </div>
      </Transition>
      <div v-if="hasStagedResources" class="co-staged-resources" role="list" aria-label="本轮已附资源">
        <span v-for="f in stagedAttachments" :key="f.file_id" role="listitem" class="co-ref-chip">
          <Glyph :path="GLYPHS.fileText" :size="13"/><span class="co-clip">{{f.filename}}</span>
          <button type="button" class="co-chip-x" :aria-label="'移除 '+f.filename" @click="stagedAttachments=stagedAttachments.filter(x=>x.file_id!==f.file_id)">×</button>
        </span>
        <span v-for="p in stagedPaths" :key="p" role="listitem" class="co-ref-chip">
          <Glyph :path="GLYPHS.folder" :size="13"/><span class="co-clip">{{p}}</span>
          <button type="button" class="co-chip-x" :aria-label="'移除 '+p" @click="stagedPaths=stagedPaths.filter(x=>x!==p)">×</button>
        </span>
        <span v-for="sr in stagedSessions" :key="sr.kind+':'+sr.id" role="listitem" class="co-ref-chip">
          <Glyph :path="GLYPHS.message" :size="13"/><span class="co-clip">{{sr.title}}</span>
          <button type="button" class="co-chip-x" :aria-label="'移除 '+sr.title" @click="stagedSessions=stagedSessions.filter(x=>!(x.kind===sr.kind&&x.id===sr.id))">×</button>
        </span>
        <span v-for="ext in stagedExtensions" :key="ext.kind+':'+ext.name" role="listitem" class="co-ref-chip">
          <Glyph :path="GLYPHS.tool" :size="13"/><span class="co-clip">{{ext.label||ext.name}}</span>
          <button type="button" class="co-chip-x" :aria-label="'移除 '+(ext.label||ext.name)" @click="stagedExtensions=stagedExtensions.filter(x=>!(x.kind===ext.kind&&x.name===ext.name))">×</button>
        </span>
      </div>
      <div v-if="vm.quotedReply.value" class="co-forward-quote" role="group" :aria-label="en?'Forwarded reply':'转交引用'">
        <span>{{en?'Forwarded from ':'转交自 '}}{{names[vm.quotedReply.value.ref.source]}} · {{vm.quotedReply.value.text||'原回复尚未载入'}}</span>
        <button type="button" class="co-chip-x" :aria-label="en?'Remove forwarded reply':'移除转交引用'" @click="vm.removeQuote()">×</button>
      </div>
      <NInput ref="input" :bordered="false" v-model:value="draft" type="textarea" :autosize="{ minRows:2,maxRows:7 }"
        :disabled="busy || room.archived" :input-props="{ 'aria-label':'任务内容',spellcheck:false,'aria-expanded':!!kind,'aria-haspopup':'listbox',
          'aria-controls':kind?'co-options-'+room.id:undefined,'aria-activedescendant':kind?'co-options-'+room.id+'-'+index:undefined }"
        :placeholder="running?'任务执行中，可继续输入并按 Enter 加入排队…':room.members.length>1 ? '描述任务，支持 @ 指定成员或引用会话、/ 快捷命令…' : '发送给 '+label+'，支持 @ 引用会话或 / 快捷命令…'"
        @keydown="keydown" @update:value="()=>nextTick(sync)" @click="sync" @blur="close"
        @keyup.left="sync" @keyup.right="sync" @keyup.home="sync" @keyup.end="sync" />
      <div class="co-shell-composer-bar co-toolbar cc-toolbar">
        <div class="co-shell-composer-targets co-tb-left">
          <NPopover trigger="click" placement="top-start" :show="flyout==='add'" @update:show="v=>show('add',v)">
            <template #trigger><NButton quaternary size="small" class="co-toolbar-icon" aria-label="添加资源" :aria-expanded="flyout==='add'" :disabled="busy"><Glyph :path="GLYPHS.paperClip" :size="16"/></NButton></template>
            <div class="co-picker" role="group" aria-label="添加资源">
              <NButton quaternary size="small" :disabled="room.archived||busy||uploading||stagedAttachments.length>=8" :loading="uploading" @click="flyout='';browseUpload()">
                <Glyph path="m20 11-9 9a6 6 0 0 1-8-8L13 2a4 4 0 0 1 6 6L9 18a2 2 0 0 1-3-3l9-9" :size="16"/>上传文件 / 图片
              </NButton>
              <NButton quaternary size="small" :disabled="!canAddFile" :loading="readingFiles" @click="flyout='';browse()">
                <Glyph :path="GLYPHS.fileText" :size="16"/>插入文本摘录
              </NButton>
              <small>{{uploading?'正在上传附件…':'支持上传最多 8 份（单份 ≤10MB）图片或文本文件；也可将 TXT/MD/CSV/TSV 拖入作为草稿引用。'}}</small>
              <NButton v-for="action in actions" :key="action.name" quaternary size="small" @click="resource(action.name)">
                <Glyph :path="action.path" :size="16"/>{{action.title}}
              </NButton>
            </div>
          </NPopover>
          <NPopover trigger="click" placement="top-start" :show="flyout==='ext'" @update:show="v=>show('ext',v)">
            <template #trigger>
              <NButton size="small" quaternary class="co-toolbar-icon" aria-label="引用技能或 MCP" :aria-expanded="flyout==='ext'" :disabled="busy">
                <Glyph :path="GLYPHS.appstoreAdd" :size="16"/>
              </NButton>
            </template>
            <div class="co-picker" role="group" aria-label="技能与 MCP 扩展">
              <div class="co-row co-between"><strong>技能 / MCP</strong><NButton size="tiny" quaternary :loading="catalogBusy" @click="loadCatalog">刷新</NButton></div>
              <small v-if="catalogError">{{catalogError}}</small>
              <small v-else-if="catalogBusy">正在读取清单…</small>
              <small v-else-if="!catalog.length">暂无已启用的技能或 MCP。</small>
              <NButton v-for="item in catalog" :key="item.kind+':'+item.name" quaternary size="small"
                :aria-pressed="stagedExtensions.some(e=>e.kind===item.kind&&e.name===item.name)"
                @click="toggleExtension(item)">
                <span class="co-clip">{{item.label}}</span>
                <small>{{item.kind==='skill'?'技能':'MCP'}}</small>
              </NButton>
            </div>
          </NPopover>
          <NPopover trigger="click" placement="top-start" :show="flyout==='to'" @update:show="v=>show('to',v)">
            <template #trigger>
              <NButton quaternary size="small" :aria-expanded="flyout==='to'" :aria-label="'收件成员：'+label" :disabled="busy || (room.members.length===1 && !!selected.length)" >
                <CollabAvatar v-if="selected.length&&!allRecipients" :members="selected" :size="16"/><Glyph v-else :path="allRecipients?GLYPHS.mail:GLYPHS.team" :size="15"/>
                {{label}}
              </NButton>
            </template>
            <div class="co-picker">
              <small>{{mentioned.length?'草稿中的提及优先，删除提及可恢复勾选':'收件成员'}}</small>
              <div v-for="m in room.members" :key="m.agent">
                <NCheckbox :checked="selected.includes(m)" :disabled="!!mentioned.length" @update:checked="on=>toggle(m.agent,on)">
                  <CollabAvatar :agent="m.agent"/>{{names[m.agent]}}
                </NCheckbox>
                <NButton quaternary size="tiny" :aria-label="'提及 '+names[m.agent]" @click="insert('@'+names[m.agent]+' ')">提及</NButton>
              </div>
            </div>
          </NPopover>
          <NTooltip v-if="room.members.length>1"><template #trigger>
            <NButton size="small" quaternary class="co-collab-mode" :class="{'is-mode-accent':mode!=='relay'}"
              :aria-label="modeAction" :disabled="busy" @click="cycle">
              <Glyph :path="mode==='relay'?GLYPHS.arrowRight:mode==='parallel'?GLYPHS.tabs:GLYPHS.cluster" :size="14"/>
              <span class="co-collab-mode-label">{{modeText}}</span>
            </NButton></template>{{modeAction}}
          </NTooltip>
          <NTooltip v-for="action in actions" :key="action.name"><template #trigger>
            <NButton size="small" quaternary :aria-label="action.title" data-resource-shortcut :disabled="busy" @click="resource(action.name)">
              <Glyph :path="action.path" :size="16"/>
            </NButton></template>{{action.title}}
          </NTooltip>
        </div>
        <div class="co-shell-composer-send co-tb-right">
          <NPopover trigger="click" placement="top-end" :show="flyout==='model'" @update:show="v=>show('model',v)">
            <template #trigger>
              <NButton quaternary size="small" aria-label="成员模型" :aria-expanded="flyout==='model'">
                <span class="co-active-model">{{modelLabel}}</span>
                <small v-if="focusMember?.effort && selected.length<2">{{effortLabel(focusMember.effort)}}</small>
                <Glyph path="m6 9 6 6 6-6" :size="12"/>
              </NButton>
            </template>
            <div class="co-picker">
              <section v-for="m in room.members" :key="m.agent">
                <strong><CollabAvatar :agent="m.agent"/>{{names[m.agent]}}</strong>
                <NSelect v-if="sourceFor(m)?.models.length" :aria-label="names[m.agent]+' 模型'" size="small" filterable :value="m.model"
                  :disabled="busy || running || !page" :options="sourceFor(m)?.models.map(v=>({label:v.name,value:v.id}))"
                  @update:value="value=>changeModel(room,m,value)" />
                <small v-else>{{scanning?'正在读取模型…':'当前成员没有可切换的模型'}}</small>
                <NSelect v-if="sourceFor(m)?.models.find(v=>v.id===m.model)?.efforts?.length" size="small" :value="m.effort"
                  :aria-label="names[m.agent]+' 思考深度'" :disabled="busy || running || !page"
                  :options="sourceFor(m)?.models.find(v=>v.id===m.model)?.efforts.map(v=>({label:effortLabel(v),value:v}))"
                  @update:value="v=>changeModel(room,m,m.model,v)" />
              </section>
              <NButton size="small" quaternary :loading="scanning" @click="scan(true)">重新检测模型</NButton>
            </div>
          </NPopover>
          <NTooltip v-if="showContext!==false"><template #trigger>
            <span class="co-ring-wrap" tabindex="0" :aria-label="usage==null?'上下文占用：未报告':'上下文占用：'+usage+'%'">
              <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
                <circle cx="11" cy="11" r="8" stroke="var(--border)" stroke-width="2.4"/>
                <circle v-if="usage" cx="11" cy="11" r="8" pathLength="100" :stroke-dasharray="usage+' 100'" stroke="currentColor" stroke-width="2.4" transform="rotate(-90 11 11)"/>
              </svg>
            </span></template>{{usage==null?'暂无上下文用量数据':'已用上下文 '+usage+'%'}}
          </NTooltip>
          <NTooltip v-if="current && (!draft.trim() || reason)"><template #trigger>
            <NButton class="cc-send is-stop" aria-label="停止执行" :disabled="busy || !!current.stopping" @click="stop">
              <svg width="14" height="14" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="2" fill="currentColor"/></svg>
            </NButton></template>停止当前任务
          </NTooltip>
          <NTooltip v-if="!current || (draft.trim() && !reason)"><template #trigger>
            <NButton class="cc-send" :class="running?'is-queue':'is-send'" :type="canSend?'primary':'default'" :aria-label="running?'加入队列':'发送'" :disabled="!canSend" @click="send(room)">
              <Glyph :path="running?GLYPHS.history:GLYPHS.arrowUp" :size="17"/>
            </NButton></template>{{running?'加入队列':'发送 · Enter'}}
          </NTooltip>
        </div>
      </div>
    </div>
    <div class="cc-under">
      <NTooltip><template #trigger>
        <span class="cc-ws is-locked" tabindex="0">
          <Glyph :path="GLYPHS.folder" :size="14"/><span class="co-clip">{{project}}</span>
          <Glyph path="M5 12q0-2 2-2h10q2 0 2 2v7q0 2-2 2H7q-2 0-2-2ZM8 10V7a4 4 0 0 1 8 0v3M12 14v3" :size="12" class="cc-ws-lock"/>
        </span></template>会话已开始，工作区不可更换
      </NTooltip>
      <small class="co-clip">{{draft.length>32000?draft.length.toLocaleString()+" / 40,000":current?.stopping?"正在停止当前轮次，已排队消息会保留":reason|| (running?"执行中：Enter 加入排队 · Shift+Enter 换行":"Enter 发送 · Shift+Enter 换行")}}</small>
    </div>
    <RoomReference ref="chooser" :rooms="vm.rooms.value" :remaining="40000-draft.length" :room="room" @quote="t=>emit('quote',t)" @attach="attachRefs"/>
  </footer>
</template>

<style>
.co-shell-composer-inner { position:relative; }
.co-shell-composer-inner .co-input-options {
  position:absolute; inset:auto auto calc(100% + 6px) 0; z-index:20;
  width:272px; min-width:0; max-width:100%; max-height:min(390px,48vh);
  padding:6px; gap:2px; overflow:auto; overscroll-behavior:contain;
  background:var(--bg-elevated); border:1px solid var(--border); box-shadow:var(--shadow-pop); border-radius:var(--r-pop);
}
.co-shell-composer-inner .co-slash-pop { width:430px; }
.co-input-options .co-pop-title { padding:4px 8px 6px; font-size:var(--fs-xs); font-weight:600; color:var(--text-2); }
.co-input-options .btn-block { justify-content:flex-start; gap:8px; height:auto; min-height:var(--btn-h-sm); padding:6px 8px; line-height:1.45; text-align:start; white-space:normal; }
.co-input-options .btn-block[aria-selected="true"] { background:var(--bg-hover); }
.co-input-options .btn-block small { font-size:var(--fs-sm); line-height:1.45; }
.co-pop-enter-active,.co-pop-leave-active { transition:opacity var(--dur-fast),transform var(--dur-fast); }
.co-pop-enter-from,.co-pop-leave-to { opacity:0; transform:translateY(4px); }
.co-shell-workspace .co-shell-composer-targets { gap:4px; }
.co-shell-composer-targets .n-button.co-toolbar-icon {
  inline-size:var(--btn-h-sm,28px); block-size:var(--btn-h-sm,28px); flex:none; padding:0;
}
.co-shell-composer .cc-under { display:flex; align-items:center; gap:8px; justify-content:space-between; min-width:0; margin:0; }
.co-shell-composer .cc-under small { color:var(--text-3); line-height:1.5; }
.co-shell-composer .co-ring-wrap { display:inline-flex; align-items:center; }
.co-shell-composer-bar .n-button.cc-send { width:32px; height:32px; padding:0; }
.co-shell-composer { container:room-compose / inline-size; }
@container room-compose (max-width:560px) {
  .co-shell-composer-targets [data-resource-shortcut] { display:none; }
}
@container room-compose (max-width:400px) {
  .co-shell-composer-bar .co-active-model { max-width:110px; }
  .co-shell-composer-bar .co-shell-composer-send { max-width:100%; }
}
.co-shell-composer-bar .n-button:not(.n-button--circle-type) { padding-inline:6px; color:var(--text-2); }
.co-shell-composer-bar .n-button__content,.co-picker :is(.n-button__content,.n-checkbox__label,strong) { display:flex; align-items:center; gap:6px; line-height:1.45; }
/* 以实际编辑区判断保留文字，不以外窗宽度决定；同一个按钮仍保留焦点语义。 */
.co-shell-composer-bar .n-button.co-collab-mode { padding-inline:7px; }
.co-collab-mode .n-button__content { gap:5px; }
.co-shell-composer-bar .n-button.co-collab-mode.is-mode-accent:not(:disabled) {
  color:var(--accent); background:var(--accent-soft);
}
@container room-compose (max-width:640px) {
  .co-shell-composer-bar .n-button.co-collab-mode {
    inline-size:var(--btn-h-sm,28px); min-inline-size:var(--btn-h-sm,28px);
    block-size:var(--btn-h-sm,28px); flex:none; padding:0;
  }
  .co-collab-mode .co-collab-mode-label { display:none; }
}
.co-shell-composer-bar [aria-label^="收件成员"].n-button--disabled { opacity:1; cursor:default; }
.co-active-model { max-width:min(180px,24cqi); overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.co-picker,.co-picker>section { display:grid; gap:8px; min-width:min(224px,78vw); max-width:min(310px,80vw); line-height:1.5; }
.co-picker>div { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.co-picker .n-button__content { justify-content:flex-start; width:100%; }
.co-picker small,.co-shell-composer-send small { color:var(--text-3); }
.co-staged-resources { display:flex; flex-wrap:wrap; gap:6px; padding:8px 12px 0; }
.co-chip-x { border:0; background:transparent; color:var(--text-3); cursor:pointer; padding:0 2px; font-size:var(--fs-xs); line-height:1; border-radius:var(--r-sm); }
.co-chip-x:hover { color:var(--text-1); background:var(--bg-hover); }
</style>
