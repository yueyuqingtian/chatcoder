<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,onMounted,ref,watch} from "vue";
import {NCheckbox,NDropdown,NPopover,NTooltip} from "naive-ui";
import {api,collaborationHttp as http} from "../../../../client/src/api/client";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import RoomReference from "./RoomReference.vue";
import TeamAvatar from "./TeamAvatar.vue";
import ComposerInput from "../session/ComposerInput.vue";
import VoiceInputControl from "../session/VoiceInputControl.vue";
import {useInlineVoiceDraft} from "../session/useInlineVoiceDraft";
import {errorMessage,modes,modeName,type TeamRoom} from "./team";
import type {TeamSession} from "./teamSession";
const p=defineProps<{ctx:TeamSession}>();
const {vm}=p.ctx;
const {draft,stagedAttachments,stagedExtensions,stagedSessions,stagedPaths,hasStagedResources}=vm;
const input=ref<InstanceType<typeof ComposerInput>>(),chooser=ref<InstanceType<typeof RoomReference>>(),file=ref<HTMLInputElement>();
const read=ref<string[]>([]),grants=ref<string[]>(),uploading=ref(false);
const index=ref(0),hidden=ref(false),cursor=ref(0),composing=ref(false);
const trigger=computed(()=>{
  if(composing.value||hidden.value)return;
  const value=draft.value.slice(0,cursor.value);
  const line=value.split("\n").at(-1)??"";
  if(/^(?:\s*>|\t| {4})/.test(line)||line.split("`").length%2===0||(value.match(/^\s*(?:`{3,}|~{3,})/gm)?.length??0)%2)return;
  return value.match(/(?:^|\s)@([^\s@]*)$/u)?.[1];
});
const candidates=computed(()=>trigger.value==null?[]:p.ctx.room.members.filter(m=>m.display_name.toLowerCase().includes(trigger.value!.toLowerCase())));
const opts=computed(()=>p.ctx.room.members.filter(m=>p.ctx.parsed.ids.includes(m.member_id)));
const canSend=computed(()=>!p.ctx.busy&&!uploading.value&&!p.ctx.paused&&!!vm.page.value&&!!(p.ctx.parsed.prompt||hasStagedResources.value)&&!p.ctx.parsed.error&&p.ctx.parsed.ids.length>0);
const visible=ref(false);
const {voicePreview,voiceStatus,voiceAnchor,trackCaret,onVoicePreview,commitVoice,applyVoiceRefine}=useInlineVoiceDraft({
  getText:()=>draft.value,
  setText:next=>{draft.value=next;void nextTick(track);},
  getElement:()=>input.value?.textareaElRef,
});
function focus(){input.value?.focus();}
function track(){cursor.value=input.value?.textareaElRef?.selectionStart??draft.value.length;index.value=0;hidden.value=false;}
function mention(name:string){
  const end=cursor.value,start=end-(trigger.value?.length??0);
  const replacement=name+" ";
  draft.value=draft.value.slice(0,start)+replacement+draft.value.slice(end);
  hidden.value=true;
  void nextTick(()=>{focus();input.value?.textareaElRef?.setSelectionRange(start+replacement.length,start+replacement.length);});
}
function toggleMember(id:string){
  if(p.ctx.parsed.mentioned)return;
  const picked=p.ctx.chosen;
  p.ctx.chosen=picked.includes(id)?picked.filter(v=>v!==id):[...picked,id];
}
function ordered(id:string,step:number){
  const ids=[...p.ctx.chosen],n=ids.indexOf(id);if(n<0||!ids[n+step])return;
  [ids[n+step],ids[n]]=[ids[n],ids[n+step]];p.ctx.chosen=ids;
}
async function send(){
  if(!canSend.value)return;
  await p.ctx.send(read.value,grants.value);
  if(!draft.value&&!hasStagedResources.value){read.value=[];grants.value=undefined;focus();}
}
function keydown(e:KeyboardEvent){
  if(composing.value||e.isComposing||e.keyCode===229)return;
  if(candidates.value.length){
    if(e.key==="Escape"){hidden.value=true;e.stopPropagation();e.preventDefault();return;}
    if(e.key==="ArrowUp"||e.key==="ArrowDown"){index.value=(index.value+(e.key==="ArrowUp"?-1:1)+candidates.value.length)%candidates.value.length;e.preventDefault();return;}
    if(e.key==="Enter"||e.key==="Tab"){mention(candidates.value[index.value]?.display_name??candidates.value[0].display_name);e.preventDefault();return;}
  }
  if(e.key==="Enter"&&!e.shiftKey&&!e.altKey&&!e.ctrlKey&&!e.metaKey){e.preventDefault();void send();}
}
const controller=new AbortController();
async function upload(files:File[]){
  if(!files.length||uploading.value)return;
  if(files.length+stagedAttachments.value.length>8){p.ctx.warning="每轮最多 8 个文件";return;}
  uploading.value=true;
  try{
    for(const file of files){
      if(file.size>10485760)throw Error("单个附件不能超过 10 MB");
      const value=await api.uploadFile(file,controller.signal);
      if(controller.signal.aborted)return;
      if(!value.file_id)throw Error("没有收到附件编号");
      if(!stagedAttachments.value.some(f=>f.file_id===value.file_id))stagedAttachments.value.push({file_id:value.file_id,filename:value.filename||file.name});
    }
  }catch(e){if(!controller.signal.aborted)p.ctx.warning=errorMessage(e);}
  finally{uploading.value=false;}
}
function attach(payload:{paths:string[];sessions:{kind:"chat"|"collaboration";id:number;title:string}[]}){
  for(const path of payload.paths)if(!stagedPaths.value.includes(path))stagedPaths.value.push(path);
  for(const s of payload.sessions)if(!stagedSessions.value.some(v=>v.id===s.id&&v.kind===s.kind))stagedSessions.value.push(s);
  focus();
}
type Extension={name:string;kind:"skill"|"mcp";label?:string;agents:TeamRoom["members"][number]["agent"][]};
const catalog=ref<Extension[]>([]);
async function resources(show:boolean){
  if(!show)return;
  try{catalog.value=await http.get<Extension[]>("/collaboration/resources",controller.signal);}
  catch{catalog.value=[];}
}
function toggleExtension(e:Extension){
  const ix=stagedExtensions.value.findIndex(item=>item.name===e.name&&item.kind===e.kind);
  if(ix>=0){stagedExtensions.value.splice(ix,1);return;}
  const eligible=opts.value.filter(m=>e.agents?.includes(m.agent));
  if(!eligible.length){p.ctx.warning="当前接收人不支持此引用";return;}
  stagedExtensions.value.push({...e,agents:[...new Set(eligible.map(m=>m.agent))]});
}
const opening=ref(false);
const staged=computed(()=>[...stagedAttachments.value.map(f=>f.filename),...stagedPaths.value,...stagedSessions.value.map(v=>v.title),...stagedExtensions.value.map(v=>v.name)]);
function open(kind:"session"|"file"){opening.value=false;chooser.value?.open(kind);}
watch(()=>p.ctx.parsed.ids.join(","),()=>{
  read.value=read.value.filter(v=>p.ctx.parsed.ids.includes(v));
  // An explicit grant must never expand when the room audience changes.
  if(grants.value!==undefined)grants.value=grants.value.filter(v=>p.ctx.parsed.ids.includes(v));
});
function dismiss(e:MouseEvent){if(!(e.target as Element)?.closest?.(".co2-compose"))hidden.value=true;}
onMounted(()=>{p.ctx.setFocus(focus);document.addEventListener("pointerdown",dismiss);if(!p.ctx.rounds.length)focus();});
onBeforeUnmount(()=>{controller.abort();document.removeEventListener("pointerdown",dismiss);});
</script>
<template>
  <div class="co2-dock">
    <div v-if="vm.page.value?.queue?.length" class="co2-queue">
      <div v-for="q in vm.page.value.queue" :key="q.id" class="co2-row">
        <small>待发送</small><span class="co2-grow co-clip">{{q.prompt}}</span>
        <button class="btn btn-ghost btn-sm" :disabled="!!ctx.current||!!ctx.paused" @click="ctx.queue(q.id,false)">发送</button>
        <button class="btn btn-ghost btn-sm" @click="ctx.queue(q.id,true)">移除</button>
      </div>
    </div>
    <div class="co2-compose" @dragover.prevent @drop.prevent="upload(Array.from($event.dataTransfer?.files??[]))" @paste="e=>{if(e.clipboardData?.files.length){e.preventDefault();upload(Array.from(e.clipboardData.files));}}" @compositionstart="composing=true" @compositionend="composing=false;nextTick(track)">
      <div v-if="candidates.length" class="co2-suggestions" role="listbox">
        <button v-for="(m,i) in candidates" :key="m.member_id" type="button" class="btn btn-md btn-block" :class="index===i?'btn-secondary':'btn-ghost'" role="option" :aria-selected="index===i" @mousedown.prevent @click="mention(m.display_name)">
          <TeamAvatar :avatar="m.avatar" :size="22"/>{{m.display_name}}<small>{{m.role_name}}</small>
        </button>
      </div>
      <div v-if="staged.length" class="co2-row" style="flex-wrap:wrap;gap:6px;padding-bottom:6px">
        <span v-for="f in stagedAttachments" :key="'f-'+f.file_id" class="co-ref-chip">{{f.filename}}<button type="button" class="co-chip-x" :aria-label="'移除 '+f.filename" @click="stagedAttachments=stagedAttachments.filter(x=>x.file_id!==f.file_id)">×</button></span>
        <span v-for="path in stagedPaths" :key="'p-'+path" class="co-ref-chip">{{path}}<button type="button" class="co-chip-x" :aria-label="'移除 '+path" @click="stagedPaths=stagedPaths.filter(x=>x!==path)">×</button></span>
        <span v-for="sv in stagedSessions" :key="'s-'+sv.kind+sv.id" class="co-ref-chip">{{sv.title}}<button type="button" class="co-chip-x" :aria-label="'移除 '+sv.title" @click="stagedSessions=stagedSessions.filter(x=>!(x.kind===sv.kind&&x.id===sv.id))">×</button></span>
        <span v-for="ex in stagedExtensions" :key="'e-'+ex.kind+ex.name" class="co-ref-chip">{{ex.label||ex.name}}<button type="button" class="co-chip-x" :aria-label="'移除 '+(ex.label||ex.name)" @click="stagedExtensions=stagedExtensions.filter(x=>!(x.kind===ex.kind&&x.name===ex.name))">×</button></span>
        <button v-if="staged.length>1" type="button" class="btn btn-ghost btn-xs" @click="vm.clearStaged()">清空</button>
      </div>
      <ComposerInput ref="input" :value="draft" :voice-preview="voicePreview" :voice-status="voiceStatus" :voice-anchor="voiceAnchor"
        :input-props="{'aria-label':'协作消息',onClick:track}"
        placeholder="发送消息，输入 @ 指定成员…" @update:value="v=>{draft=v;nextTick(track);}" @keydown="keydown" @caret="trackCaret"/>
      <small v-if="ctx.parsed.error&&!candidates.length" role="alert">{{ctx.parsed.error}}</small>
      <div class="co2-bar">
        <NPopover v-model:show="opening" trigger="click" placement="top-start" @update:show="resources">
          <template #trigger><button type="button" class="btn btn-outline btn-sm btn-icon-only" aria-label="添加附件、引用或授权"><Glyph :path="GLYPHS.plus" :size="16"/></button></template>
          <div class="co2-pop">
            <button class="btn btn-ghost btn-md" @click="opening=false;file?.click()">上传文件</button>
            <button class="btn btn-ghost btn-md" @click="open('file')">引用项目文件</button>
            <button class="btn btn-ghost btn-md" @click="open('session')">引用其他会话</button>
            <b>本轮允许读取项目</b>
            <NCheckbox v-for="m in opts.filter(o=>o.agent==='chatcoder'&&o.access!=='suggest')" :disabled="!vm.directory.cap.value?.channels?.chatcoder?.project_read" :key="m.member_id" :checked="read.includes(m.member_id)" @update:checked="v=>read=v?[...read,m.member_id]:read.filter(id=>id!==m.member_id)">{{m.display_name}} · 仅列目录和读取文件</NCheckbox>
            <small>{{vm.directory.cap.value?.channels?.chatcoder?.project_read?'仅限支持工具的内置模型，每轮单独授权。':'当前环境未开放项目读取，可使用上方的文件引用。'}}</small>
            <template v-if="hasStagedResources">
              <b>资料接收人</b>
              <NCheckbox v-for="m in opts" :key="m.member_id" :checked="(grants??ctx.parsed.ids).includes(m.member_id)" @update:checked="v=>grants=v?[...(grants??[]),m.member_id]:(grants??ctx.parsed.ids).filter(id=>id!==m.member_id)">{{m.display_name}}</NCheckbox>
            </template>
            <template v-if="catalog.length"><b>技能与连接</b>
              <NCheckbox v-for="e in catalog" :key="e.kind+e.name" :checked="stagedExtensions.some(v=>v.name===e.name&&v.kind===e.kind)" @update:checked="toggleExtension(e)">{{e.label||e.name}}</NCheckbox>
            </template>
          </div>
        </NPopover>
        <NPopover v-model:show="visible" trigger="click" placement="top-start">
          <template #trigger><button type="button" class="btn btn-ghost btn-md" :aria-label="'接收人 '+ctx.recipientText"><span class="co-clip">@ {{ctx.recipientText}}</span><Glyph path="m6 9 6 6 6-6" :size="13"/></button></template>
          <div class="co2-pop">
            <b>{{ctx.parsed.mentioned?'已按正文点名':'本轮接收人'}}</b>
            <small v-if="ctx.parsed.mentioned">删除正文里的点名后可恢复手选范围。</small>
            <div v-else class="co2-row"><button class="btn btn-ghost btn-sm" @click="ctx.chosen=ctx.room.members.map(m=>m.member_id)">全部成员</button><button class="btn btn-ghost btn-sm" @click="ctx.chosen=[ctx.room.lead_member_id]">仅负责人</button></div>
            <div v-for="m in ctx.room.members" :key="m.member_id" class="co2-row">
              <NCheckbox class="co2-grow" :disabled="ctx.parsed.mentioned" :checked="ctx.parsed.ids.includes(m.member_id)" @update:checked="toggleMember(m.member_id)">{{m.display_name}} <small>{{m.role_name}}</small></NCheckbox>
              <template v-if="ctx.strategy==='relay'&&ctx.chosen.includes(m.member_id)&&!ctx.parsed.mentioned">
                <small>{{ctx.chosen.indexOf(m.member_id)+1}}</small>
                <button type="button" class="btn btn-ghost btn-xs" :disabled="ctx.chosen.indexOf(m.member_id)<=0" @click="ordered(m.member_id,-1)">上移</button>
                <button type="button" class="btn btn-ghost btn-xs" :disabled="ctx.chosen.indexOf(m.member_id)>=ctx.chosen.length-1" @click="ordered(m.member_id,1)">下移</button>
              </template>
            </div>
          </div>
        </NPopover>
        <span class="co2-grow"/>
        <NDropdown trigger="click" placement="top-end" :options="modes.map(o=>({key:o.value,label:(o.value===ctx.strategy?'✓  ':'')+o.label}))" @select="v=>ctx.strategy=v">
          <button type="button" class="btn btn-ghost btn-md" aria-label="本轮协作方式">{{modeName(ctx.strategy)}}<Glyph path="m6 9 6 6 6-6" :size="13"/></button>
        </NDropdown>
        <VoiceInputControl :disabled="ctx.busy||uploading" @preview="onVoicePreview" @transcript="commitVoice" @refined="applyVoiceRefine" @error="m=>ctx.warning=m"/>
        <NTooltip v-if="ctx.current"><template #trigger><button type="button" class="btn btn-secondary btn-md btn-icon-only" aria-label="停止执行" :disabled="ctx.current.stopping" @click="ctx.stop(ctx.current!)"><svg width="14" height="14" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="2" fill="currentColor"/></svg></button></template>停止当前任务</NTooltip>
        <button v-if="!ctx.current||draft.trim()" type="button" class="btn btn-primary btn-md btn-icon-only" :aria-label="ctx.current?'加入队列':'发送'" :disabled="!canSend" @click="send"><Glyph :path="ctx.current?GLYPHS.history:GLYPHS.arrowUp" :size="17"/></button>
      </div>
    </div>
    <div class="co2-footnote"><span>{{vm.projects.value.find(o=>o.value===ctx.room.project)?.label}}</span><span>{{uploading?'正在上传…':ctx.current?'补充内容将排入下一轮':ctx.paused?'请先处理上方待办':read.length?'本轮已选择 '+read.length+' 位只读成员':ctx.strategy==='relay'?ctx.parsed.ids.map(id=>ctx.room.members.find(m=>m.member_id===id)?.display_name).join(' → '):''}}</span></div>
    <input ref="file" hidden multiple type="file" @change="upload(Array.from(file?.files??[]));if(file)file.value=''"/>
    <RoomReference ref="chooser" :room="ctx.room" :rooms="vm.rooms.value" :remaining="Math.max(0,40000-draft.length)" @quote="v=>ctx.quote(v)" @attach="attach"/>
  </div>
</template>
