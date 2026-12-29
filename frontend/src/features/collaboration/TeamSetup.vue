<script setup lang="ts">
import {computed,nextTick,onMounted,onBeforeUnmount,ref,watch} from "vue";
import {NInput,NCollapseTransition,NPopover,NTooltip} from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {api,ApiError,collaborationHttp as http} from "../../../../client/src/api/client";
import {confirmDialog} from "../../design/confirmStore";
import {ProjectPicker} from "../../native-desk/projects";
import type {RoomsVM} from "../../native-desk/rooms";
import TeamRoster from "./TeamRoster.vue";
import TeamAvatar from "./TeamAvatar.vue";
import RoomReference from "./RoomReference.vue";
import ComposerInput from "../session/ComposerInput.vue";
import VoiceInputControl from "../session/VoiceInputControl.vue";
import {useInlineVoiceDraft} from "../session/useInlineVoiceDraft";
import {strategyNotes} from "./teamChoices";
import {presets,makePreset,examples,suggestedRoomTitle,shortModes,firstDispatch,emptyResources,type LaunchResources} from "./collabPresets";
import {attachAccounts,copyRoster,errorMessage,memberTargets,openTeamSettings,roomPath,unique,type Roster,type SetupDraft,type TeamRoom,type TeamRound} from "./team";

const p=defineProps<{vm:RoomsVM}>();
const {project,projects,title,directory,scan,sources,scanning,s}=p.vm;
const {teams,chosen,prefs}=directory;
const roster=ref<Roster>({members:[],lead_ref:""}),strategy=ref(prefs.value.collab_default_strategy);
const selected=ref(""),issue=ref(""),busy=ref(false),saveAs=ref(false),uploading=ref(false);
const input=ref<InstanceType<typeof ComposerInput>>(),chooser=ref<InstanceType<typeof RoomReference>>(),file=ref<HTMLInputElement>();
const task=ref(""),templateName=ref(""),naming=ref(false),menu=ref(false);
const launch=ref<NonNullable<SetupDraft["launch"]>>({createKey:"",createId:""});
const resources=ref<LaunchResources>(emptyResources());
const attached=computed(()=>resources.value.attachments.length+resources.value.project_paths.length+resources.value.session_refs.length);
const sentRoom=computed(()=>launch.value.room);
const frozen=computed(()=>busy.value||!!sentRoom.value||!!launch.value.createId);
const validProject=computed(()=>projects.value.some(row=>row.value===project.value));
const suggested=computed(()=>suggestedRoomTitle(task.value));
const origin=computed(()=>teams.value.find(t=>t.id===selected.value));
const preset=computed(()=>presets.find(t=>t.id===selected.value));
const drafts:SetupDraft["changes"]=new Map();
const controller=new AbortController();
const canStart=computed(()=>!!validProject.value&&!!roster.value.members.length&&!busy.value&&!uploading.value&&!scanning.value);
const parsed=computed(()=>memberTargets(task.value,roster.value.members.map(m=>({...m,member_id:m.ref})),roster.value.members.map(m=>m.ref)));
const audience=computed(()=>roster.value.members.filter(m=>parsed.value.ids.includes(m.ref)));
const {voicePreview,voiceStatus,voiceAnchor,trackCaret,onVoicePreview,commitVoice,applyVoiceRefine}=useInlineVoiceDraft({
  getText:()=>task.value,setText:next=>{if(!frozen.value)task.value=next;},getElement:()=>input.value?.inputElRef,
});
let alive=true;
function focus(){void nextTick(()=>input.value?.inputElRef?.focus());}
function changeRoster(next:Roster){
  if(frozen.value)return;
  roster.value=next;issue.value="";
  drafts.set(selected.value,{revision:origin.value?.revision,roster:next});
}
function apply(id:string,choose=false){
  if(choose&&frozen.value)return;
  selected.value=id;
  const t=origin.value;
  const template=t?copyRoster(t.members,t.lead_ref):makePreset(id,sources.value,unique);
  roster.value=drafts.get(id)?.roster??template??{members:[],lead_ref:""};
  if(choose&&preset.value)strategy.value=preset.value.strategy;
  issue.value=id&&!preset.value&&!t?"原模板已变动，请重新选择阵容。":"";
}
function capture():SetupDraft{
  const changes=new Map(drafts);
  if(launch.value.createId||preset.value)changes.set(selected.value,{revision:origin.value?.revision,roster:roster.value});
  return {workspace:s.projectId,project:project.value,projectPath:s.projects.find(row=>row.id===project.value)?.path,
    title:title.value,task:task.value,resources:resources.value,launch:launch.value,saveAs:saveAs.value,
    templateName:templateName.value,adjusting:false,team:selected.value,strategy:strategy.value,changes};
}
function resume(back:SetupDraft){
  const target=s.projects.find(row=>row.id===back.project&&row.path===back.projectPath&&!row.archived);
  project.value=target?.id??null;
  title.value=back.title;task.value=back.task??"";saveAs.value=back.saveAs;templateName.value=back.templateName;
  strategy.value=back.strategy??prefs.value.collab_default_strategy;
  const id=back.team??prefs.value.collab_default_team_id;
  for(const [key,change] of back.changes){
    if(!key||key.startsWith("preset-")||teams.value.some(t=>t.id===key&&t.revision===change.revision))drafts.set(key,change);
  }
  const detached=!!id&&back.changes.has(id)&&!drafts.has(id);
  if(detached)drafts.set("",{roster:back.changes.get(id)!.roster});
  apply(detached?"":id);
  if(target){resources.value=back.resources??emptyResources();if(back.launch)launch.value=back.launch;}
  if(detached)s.notify("原团队模板已变动，本次调整已保留为临时组队。");
  if(back.project!==null&&!target)s.notify("原项目已不可用，请重新选择项目并核对引用。");
}
watch(chosen,v=>{if(v!==undefined){apply(v);chosen.value=undefined;}});
watch(sources,()=>{if(preset.value&&!roster.value.members.length&&!frozen.value)apply(selected.value);});
watch(project,(id,old)=>{
  if(old===id)return;
  menu.value=false;
  if(!frozen.value&&attached.value){resources.value=emptyResources();issue.value="工作区已切换，请重新选择资料。";}
},{flush:"sync"});
onMounted(()=>{
  const back=directory.setup.draft;
  directory.setup.draft=undefined;directory.setup.capture=capture;
  if(back&&chosen.value===undefined)resume(back);
  else{apply(chosen.value??(prefs.value.collab_default_team_id||presets[0].id));chosen.value=undefined;}
  if(!sources.value.length)void scan();
});
onBeforeUnmount(()=>{alive=false;controller.abort();directory.setup.capture=undefined;});
async function upload(files:File[]){
  if(!files.length||uploading.value||frozen.value)return;
  if(files.length+resources.value.attachments.length>8){issue.value="每轮最多 8 个附件。";return;}
  if(files.some(f=>f.size>10*1024*1024)){issue.value="单个附件不能超过 10 MB。";return;}
  const pid=project.value,stage=resources.value;
  uploading.value=true;issue.value="";
  try{
    for(const f of files){
      const value=await api.uploadFile(f,controller.signal);
      if(!alive||pid!==project.value||resources.value!==stage)return;
      if(!value.file_id)throw Error("没有收到附件编号");
      if(!stage.attachments.some(a=>a.file_id===value.file_id))stage.attachments.push({file_id:value.file_id,filename:value.filename||f.name});
    }
    focus();
  }catch(e){if(alive)issue.value=errorMessage(e);}finally{uploading.value=false;}
}
function attach(payload:{paths:string[];sessions:LaunchResources["session_refs"]}){
  if(frozen.value)return;
  const refs=resources.value;
  const paths=[...new Set([...refs.project_paths,...payload.paths])];
  const sessions=[...new Map([...refs.session_refs,...payload.sessions].map(x=>[x.kind+x.id,x])).values()];
  if(paths.length+sessions.length>8){issue.value="项目文件与会话引用合计最多 8 项。";return;}
  refs.project_paths=paths;refs.session_refs=sessions;focus();
}
function chooseReference(kind:"file"|"session"){menu.value=false;chooser.value?.open(kind);}
function quote(value:string){task.value=[task.value.trimEnd(),value.split(/\r?\n/).map(v=>"> "+v).join("\n")].filter(Boolean).join("\n\n")+"\n\n";focus();}
async function example(text:string){
  if(task.value.trim()&&!await confirmDialog({message:"用这个示例替换当前输入的任务？"}))return;
  if(alive&&!frozen.value){task.value=text;focus();}
}
function keydown(e:KeyboardEvent){
  if(e.key!=="Enter"||e.defaultPrevented||e.isComposing||e.keyCode===229||e.shiftKey||e.altKey||e.ctrlKey||e.metaKey)return;
  e.preventDefault();if(!e.repeat)void create(true);
}
function enter(room:TeamRoom,keep:boolean){
  p.vm.rooms.value=[room,...p.vm.rooms.value.filter(r=>r.id!==room.id)];
  title.value="";p.vm.select(room.id);
  if(keep){
    p.vm.draft.value=task.value;
    p.vm.stagedAttachments.value=resources.value.attachments;
    p.vm.stagedPaths.value=resources.value.project_paths;
    p.vm.stagedSessions.value=resources.value.session_refs;
  }
}
async function create(send:boolean){
  if(!canStart.value||!project.value)return;
  const pid=project.value,selection=parsed.value;
  if(send&&selection.error){issue.value=selection.error;return;}
  if(send&&!selection.prompt&&!attached.value){issue.value="请输入首条任务，或选择「仅创建房间」。";focus();return;}
  busy.value=true;issue.value="";menu.value=false;
  const current=()=>alive&&project.value===pid&&s.route==="collaboration";
  const proof=launch.value;
  try{
    const bound=attachAccounts(roster.value,sources.value);
    const recipients=bound.members.filter(m=>selection.ids.includes(m.ref));
    if(send&&!proof.sendId&&(attached.value||recipients.some(m=>m.agent!=="chatcoder"))){
      const names=recipients.map(m=>m.display_name+(m.agent==="chatcoder"?"":m.agent==="codex"?"（Codex）":"（Antigravity）")).join("、");
      if(!await confirmDialog({message:"首轮任务"+(attached.value?"和 "+attached.value+" 项资料":"")+"将发给 "+names+"。本次不授予额外的项目读取权限。确认发送？"}))return;
    }
    if(!current())return;
    if(saveAs.value&&!proof.createId){
      const body={...roster.value,name:templateName.value.trim()||origin.value?.name||preset.value?.name||"我的团队"};
      const key=JSON.stringify(body);
      if(proof.templateKey!==key){proof.templateKey=key;proof.templateId=unique();}
      const saved=await http.post<{id:string}>("/collaboration/teams",{...body,request_id:proof.templateId});
      if(!saved.id)throw Error("保存团队未收到回执");
      await directory.reload();saveAs.value=false;
    }
    if(!current())return;
    const t=origin.value;
    const data={...bound,project:pid,contract_version:2,title:title.value.trim()||(send?suggested.value:""),default_strategy:strategy.value,
      ...(t?{team_origin:{id:t.id,revision:t.revision}}:{})};
    const key=JSON.stringify(data);
    if(proof.createId&&proof.createKey!==key)throw Error("阵容或账号已变化，请核对协作列表中的建房结果。");
    if(!proof.createId){proof.createKey=key;proof.createId=unique();}
    const room=proof.room??await http.post<TeamRoom>(roomPath,{...data,request_id:proof.createId});
    if(!current())return;
    if(!room.id||room.contract_version!==2||room.project!==pid||room.members?.length!==bound.members.length)throw Error("创建结果待核对，请刷新列表。");
    proof.room=room;
    if(send){
      const payload=firstDispatch(room,recipients,selection.prompt,strategy.value,resources.value);
      const sendKey=JSON.stringify(payload);
      if(proof.sendId&&proof.sendKey!==sendKey)throw Error("首轮任务已变化，请先进入已建房间核对。");
      if(!proof.sendId){proof.sendKey=sendKey;proof.sendId=unique();}
      const result=await http.post<TeamRound|{round:TeamRound}>(roomPath+"/"+room.id+"/send",{...payload,request_id:proof.sendId});
      if(!current())return;
      const round="round" in result?result.round:result;
      if(!round?.id||round.room_id!=null&&round.room_id!==room.id)throw Error("未核实首轮编号。");
    }
    enter(room,!send);
  }catch(e){
    if(!proof.room&&e instanceof ApiError&&e.status>=400&&e.status<500&&e.status!==408)proof.createId="";
    issue.value=(proof.room?"房间已建，首轮未确认。":proof.createId?"建房结果待核对。":"")+errorMessage(e);
  }finally{busy.value=false;}
}
</script>

<template>
  <main class="co2-setup co2-launch">
    <div class="co2-launch-inner">
      <header>
        <div class="co2-row">
          <h1>团队协作</h1>
          <ProjectPicker v-model="project" :scope="s" :disabled="frozen||uploading"/>
          <span class="co2-grow"/>
          <NTooltip><template #trigger><button class="btn btn-ghost btn-md btn-icon-only" aria-label="协作设置" :disabled="busy" @click="openTeamSettings(s,'sources')"><Glyph :path="GLYPHS.setting" :size="17"/></button></template>协作设置</NTooltip>
        </div>
        <div class="co2-strategy" role="group" aria-label="协作策略">
          <NTooltip v-for="[id,label] in shortModes" :key="id">
            <template #trigger><button type="button" class="btn btn-sm" :class="strategy===id?'btn-secondary':'btn-ghost'"
              :disabled="frozen" :aria-pressed="strategy===id" @click="strategy=id">{{label}}</button></template>
            {{strategyNotes[id]}}
          </NTooltip>
        </div>
        <small>{{strategyNotes[strategy]}}</small>
      </header>
      <section class="co2-start-team" aria-labelledby="co2-start-title">
        <div class="co2-row">
          <h2 id="co2-start-title" class="co2-grow">团队阵容</h2>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="frozen||scanning" @click="scan(true)">{{scanning?'检测中…':'重新检测'}}</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="openTeamSettings(s,'teams')">管理模板</button>
        </div>
        <div class="co2-choices">
          <button v-for="item in presets" :key="item.id" class="btn btn-outline btn-md" :disabled="frozen" type="button"
            :aria-pressed="selected===item.id" @click="apply(item.id,true)">
            <span class="co2-stack"><TeamAvatar v-for="role in item.roles" :key="role[0]" :avatar="role[4]" :size="23"/></span>
            <b>{{item.name}}</b><small class="co2-preset-note">{{item.note}}</small>
            <Glyph v-if="selected===item.id" path="m5 12 5 5L20 7" :size="15"/>
          </button>
          <button v-for="item in teams" :key="item.id" class="btn btn-outline btn-md" :disabled="frozen" type="button"
            :aria-pressed="selected===item.id" @click="apply(item.id,true)">
            <span class="co2-stack"><TeamAvatar v-for="m in item.members.slice(0,4)" :key="m.ref" :avatar="m.avatar" :size="23"/></span>
            <b>{{item.name}}</b><small>{{item.members.map(m=>m.role_name||m.display_name).join("、")}}</small>
            <Glyph v-if="selected===item.id" path="m5 12 5 5L20 7" :size="15"/>
          </button>
        </div>
        <div v-if="directory.warning.value" class="co2-row">
          <span role="alert">{{directory.warning.value}}</span>
          <button class="btn btn-ghost btn-sm" :disabled="busy" @click="directory.reload()">重试</button>
        </div>
        <div class="co2-row co2-members-head">
          <small>当前成员 · {{roster.members.length}} 人</small>
          <span class="co2-grow"/>
          <button v-if="selected" class="btn btn-ghost btn-sm" type="button" :disabled="frozen" @click="apply('',true)">{{drafts.get('')?.roster.members.length?'恢复临时阵容':'从头组队'}}</button>
        </div>
        <TeamRoster :model-value="roster" :sources="sources" :disabled="frozen" @update:model-value="changeRoster" @scan="scan(true)"/>
        <div v-if="!scanning&&preset&&!roster.members.length" class="co2-row"><span role="alert">暂无可用模型。请启用模型或连接外部软件。</span>
          <button class="btn btn-outline btn-sm" @click="openTeamSettings(s,'sources')">设置接入</button>
        </div>
      </section>
      <section aria-label="首轮任务" class="co2-task">
        <div class="co2-row">
          <h2>首轮任务</h2><span class="co2-grow"/>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="frozen" :aria-expanded="naming" @click="naming=!naming">
            <span class="co-clip">{{title.trim()||(!task.trim()?'自动命名':suggested)}}</span><Glyph :path="GLYPHS.edit" :size="14"/>
          </button>
        </div>
        <NCollapseTransition :show="naming">
          <NInput v-model:value="title" :disabled="frozen" :maxlength="120" :input-props="{'aria-label':'房间名称'}" :placeholder="suggested"/>
        </NCollapseTransition>
        <div class="co2-examples">
          <button v-for="[label,body] in examples" :key="label" class="btn btn-outline btn-sm" :disabled="frozen" @click="example(body)">{{label}}</button>
        </div>
        <form class="co2-start-form" @submit.prevent="create(true)" @keydown.esc="menu=false" @dragover.prevent
          @drop.prevent="upload(Array.from($event.dataTransfer?.files??[]))"
          @paste="e=>{if(e.clipboardData?.files.length){e.preventDefault();upload(Array.from(e.clipboardData.files));}}">
          <div v-if="attached" class="co2-attachments">
            <button v-for="(item,i) in resources.attachments" :key="item.file_id" class="btn btn-secondary btn-sm" :disabled="frozen" type="button" :aria-label="'移除 '+item.filename" @click="resources.attachments.splice(i,1)"><span class="co-clip">{{item.filename}}</span> ×</button>
            <button v-for="(path,i) in resources.project_paths" :key="path" class="btn btn-secondary btn-sm" :disabled="frozen" type="button" :aria-label="'移除 '+path" @click="resources.project_paths.splice(i,1)"><span class="co-clip">{{path}}</span> ×</button>
            <button v-for="(item,i) in resources.session_refs" :key="item.kind+item.id" class="btn btn-secondary btn-sm" :disabled="frozen" type="button" :aria-label="'移除 '+item.title" @click="resources.session_refs.splice(i,1)"><span class="co-clip">{{item.title}}</span> ×</button>
          </div>
          <ComposerInput ref="input" :value="task" :disabled="frozen" :maxlength="40000"
            :voice-preview="voicePreview" :voice-status="voiceStatus" :voice-anchor="voiceAnchor"
            :input-props="{'aria-label':'首条协作任务'}" placeholder="描述要一起完成的任务，或 @ 指定成员…"
            @update:value="v=>task=v" @caret="trackCaret" @keydown="keydown"/>
          <NCollapseTransition :show="saveAs">
            <label class="co2-row co2-save-name">模板名称
              <NInput v-model:value="templateName" :disabled="frozen" :maxlength="60" :placeholder="origin?.name||preset?.name||'我的团队'" :input-props="{'aria-label':'模板名称'}"/>
            </label>
          </NCollapseTransition>
          <footer>
            <div class="co2-row">
              <NPopover v-model:show="menu" trigger="click" placement="top-start">
                <template #trigger><button type="button" class="btn btn-outline btn-md btn-icon-only" :disabled="frozen||uploading" aria-label="添加附件或引用"><Glyph :path="GLYPHS.plus" :size="16"/></button></template>
                <div class="co2-ref-actions" @keydown.esc="menu=false">
                  <button class="btn btn-ghost btn-md" type="button" @click="menu=false;file?.click()">上传文件</button>
                  <button class="btn btn-ghost btn-md" type="button" :disabled="!validProject" @click="chooseReference('file')">引用项目文件</button>
                  <button class="btn btn-ghost btn-md" type="button" :disabled="!validProject" @click="chooseReference('session')">引用对话</button>
                </div>
              </NPopover>
              <button type="button" class="btn btn-ghost btn-sm" :disabled="frozen" :aria-pressed="saveAs" @click="saveAs=!saveAs">{{saveAs?'取消保存模板':'保存为模板'}}</button>
            </div>
            <div class="co2-row">
              <button type="button" class="btn btn-ghost btn-sm" :disabled="!canStart" @click="sentRoom?enter(sentRoom,true):create(false)">{{sentRoom?'进入已建房间':'仅创建房间'}}</button>
              <VoiceInputControl :disabled="frozen||uploading" @preview="onVoicePreview" @transcript="commitVoice" @refined="applyVoiceRefine" @error="m=>issue=m"/>
              <button class="btn btn-primary btn-md" type="submit" :disabled="!canStart||(!task.trim()&&!attached)">
                {{busy?'正在处理…':sentRoom?'核对并重试':'发送并开始协作'}}<Glyph :path="GLYPHS.arrowUp" :size="15"/>
              </button>
            </div>
          </footer>
        </form>
        <span v-if="issue" role="alert">{{issue}}</span>
        <span v-else-if="!validProject" class="co2-hint">请选择项目文件夹后开始协作。</span>
        <small v-else-if="uploading" role="status">正在上传附件…</small>
        <small v-else-if="roster.members.length">{{parsed.error||'发给 '+audience.map(m=>m.display_name).join('、')+' · Enter 发送，Shift + Enter 换行'}}</small>
        <input ref="file" hidden multiple type="file" @change="upload(Array.from(file?.files??[]));if(file)file.value=''"/>
        <RoomReference v-if="project" :key="project" ref="chooser" :room="{id:0,project}" :rooms="vm.rooms.value" :remaining="Math.max(0,40000-task.length)" @quote="quote" @attach="attach"/>
      </section>
    </div>
  </main>
</template>
