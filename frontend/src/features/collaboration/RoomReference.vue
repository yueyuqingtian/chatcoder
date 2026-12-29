<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from "vue";
import { NButton, NInput, NModal } from "naive-ui";
import { api, collaborationHttp } from "../../../../client/src/api/client";
import { names, titleOf, type Page, type Room } from "../../../../client/src/components/collaboration/model";
import { sessionChoice } from "../../core/sessionReference";
import { referencePath } from "../../native/references";
import { roomExportOwnerMatches, roomExportRoundKind } from "./roomExport";
import DadaEmpty from "../../design/DadaEmpty.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";

const props=defineProps<{room:Pick<Room,"id"|"project">;rooms:Room[];remaining:number}>();
const emit=defineEmits<{quote:[text:string];attach:[items:{paths:string[];sessions:{kind:"chat"|"collaboration";id:number;title:string}[]}]}>();
type Kind="session"|"file";
type Item={label:string;value:string;source:"chat"|"room"|"file"};
const keys=(item:Item)=>item.source+":"+item.value;
const labels={chat:"普通会话",room:"协作会话",file:"项目文件"};
const kinds={session:"引用其他会话上下文",file:"引用项目文件"};
const kind=ref<Kind>("file");
const visible=ref(false),query=ref(""),finding=ref(false),reading=ref(false),error=ref("");
const results=ref<Item[]>([]),picked=ref<Item[]>([]);
const search=ref<InstanceType<typeof NInput>>();
let revision=0,timer=0;
let request:AbortController|undefined;
let commitToken:(()=>boolean)|undefined;
function cancel(){
  revision++;
  request?.abort();
  clearTimeout(timer);
  finding.value=reading.value=false;
}
onBeforeUnmount(cancel);
function candidate(room:Room){
  return !room.archived&&room.project===props.room.project&&room.id!==props.room.id&&Number.isSafeInteger(room.id)&&room.id>0;
}
watch([visible,query,kind,()=>props.room.project,()=>props.room.id],()=>{
  cancel();
  if(!visible.value)return;
  results.value=[];
  error.value="";
  const q=query.value.trim(),project=props.room.project,token=revision;
  if(!q&&kind.value==="file")return;
  finding.value=true;
  timer=window.setTimeout(async()=>{
    try{
      if(kind.value==="file"){
        const paths=await api.projectFileSearch(project,q,20,false,{mode:"path"});
        if(token===revision)results.value=paths.flatMap<Item>(p=>{
          const label=referencePath(p);
          return label?[{label,value:label,source:"file"}]:[];
        });
      }else{
        const rooms=props.rooms.filter(r=>candidate(r)&&titleOf(r).toLowerCase().includes(q.toLowerCase()))
          .sort((a,b)=>b.updated-a.updated).slice(0,20)
          .map<Item>(r=>({source:"room",value:String(r.id),label:titleOf(r)}));
        results.value=rooms;
        const page=await api.sessionMentionCandidates({project_id:project,include_archived:false,limit:20,query:q});
        if(token===revision)results.value=[...page.items.flatMap<Item>(raw=>{
          const row=sessionChoice(raw,project,null);
          return row?[{source:"chat",label:row.label,value:row.value}]:[];
        }),...rooms];
      }
    }catch(e){if(token===revision)error.value=e instanceof Error&&e.message.trim()?`检索失败：${e.message.trim()}`:"检索失败，请检查项目是否可用。";}
    finally{if(token===revision)finding.value=false;}
  },q?220:0);
});
function open(name:Kind,initial="",commit?:()=>boolean){
  commitToken=commit;
  picked.value=[];
  query.value=initial;
  kind.value=name;
  visible.value=true;
  void nextTick(()=>search.value?.focus());
}
function checked(row:Item){return picked.value.some(item=>keys(item)===keys(row));}
function toggle(row:Item){
  if(reading.value)return;
  error.value="";
  if(checked(row))picked.value=picked.value.filter(item=>keys(item)!==keys(row));
  else if(picked.value.length>=8)error.value="最多同时引用 8 项，请先移除再添加。";
  else picked.value.push(row);
}
async function excerpt(row:Item,signal:AbortSignal){
  const project=props.room.project;
  if(row.source==="file"){
    const file=await api.readProjectFile(project,row.value);
    if(file.truncated)throw Error("too-long");
    return file.content;
  }
  const id=Number(row.value);
  if(row.source==="room"){
    const owner={room:id,project};
    const eligible=()=>props.rooms.some(r=>candidate(r)&&r.id===id&&titleOf(r)===row.label);
    if(!eligible())throw Error();
    const page=await collaborationHttp.get<Page>("/collaboration/rooms/"+id+"?limit=10",signal);
    if(!eligible()||!roomExportOwnerMatches(page,owner))throw Error();
    const round=page.rounds.filter(r=>roomExportOwnerMatches(r,owner)&&roomExportRoundKind(r)==="history").at(-1);
    if(!round)return "";
    return ["提问 · "+round.prompt,...round.jobs.filter(j=>j.state==="done"&&j.text?.trim()).map(j=>names[j.agent]+" · "+j.text)].join("\n");
  }
  const page=await api.messagePage(id,{limit:20});
  const rows=page.items.filter(m=>m.session_id===id&&m.thread_id==null&&m.msg_type==="text"&&
    ["agent","user"].includes(m.sender_type)&&typeof m.content.text==="string");
  return rows.slice(-2).map(m=>(m.sender_type==="user"?"提问":"回复")+" · "+m.content.text).join("\n");
}
async function apply(){
  if(reading.value||!visible.value||!picked.value.length)return;
  const token=revision;
  request=new AbortController();
  const {signal}=request;
  reading.value=true;
  error.value="";
  try{
    // plan-ui06-1 仅在用户确认后读取所选内容，任何一项失败都保留完整选择和原草稿。
    const parts:string[]=[];
    for(const row of picked.value){
      const body=await excerpt(row,signal);
      if(token!==revision||signal.aborted||!visible.value)return;
      if(!body?.trim()){error.value="「"+row.label+"」没有可插入的文本。";return;}
      if(body.length>12000)throw Error("too-long");
      parts.push(row.label+"\n"+body);
    }
    const text=parts.join("\n\n");
    if(text.length+text.split("\n").length*2+4>props.remaining)throw Error("too-long");
    if(commitToken&&!commitToken()){error.value="草稿已变化，请重新选择引用。";return;}
    emit("quote",text);
    visible.value=false;
  }catch(e){
    if(token===revision)error.value=e instanceof Error&&e.message==="too-long"?"内容过长，请减少选择或手动摘录。":"当前内容无法读取，请重新选择。";
  }finally{if(token===revision)reading.value=false;}
}
function attachStructured(){
  if(reading.value||!visible.value||!picked.value.length)return;
  const paths=picked.value.filter(r=>r.source==="file").map(r=>r.value);
  const sessions=picked.value.filter(r=>r.source!=="file").map(r=>({
    kind:(r.source==="room"?"collaboration":"chat") as "chat"|"collaboration",
    id:Number(r.value),
    title:r.label,
  })).filter(r=>Number.isSafeInteger(r.id)&&r.id>0);
  if(!paths.length&&!sessions.length)return;
  emit("attach",{paths,sessions});
  visible.value=false;
}
defineExpose({open});
</script>

<template>
  <NModal v-model:show="visible" preset="card" :title="kinds[kind]" class="co-resource"
    :style="{width:'min(480px,92vw)'}" @after-enter="search?.focus()">
    <NInput ref="search" v-model:value="query" :disabled="reading" clearable :placeholder="kind==='file'?'输入文件名或路径过滤…':'搜索同项目的普通会话或协作会话'"/>
    <small>{{kind==='file'?'文件正文':'普通会话最近两条正文或协作会话最近已结束的一轮'}}会插入草稿，发送前可以编辑。</small>
    <div v-if="picked.length" class="co-picked">
      <button v-for="row in picked" type="button" class="btn btn-xs btn-subtle" :key="keys(row)" :disabled="reading"
        :aria-label="'移除引用 '+row.label" @click="toggle(row)"><span class="co-clip">{{row.label}}</span>×</button>
    </div>
    <p v-if="error" role="alert">{{error}}</p>
    <p v-if="finding||reading" role="status">{{finding?'正在查找…':'正在读取…'}}</p>
    <div v-else-if="results.length" class="co-match-list">
      <NButton v-for="row in results" :key="keys(row)" quaternary :aria-pressed="checked(row)" @click="toggle(row)">
        <Glyph :path="row.source==='file'?GLYPHS.fileText:row.source==='room'?GLYPHS.team:GLYPHS.message" :size="16"/>
        <span class="co-clip">{{row.label}}</span><small>{{labels[row.source]}}</small>
        <Glyph :path="checked(row)?'m5 12 5 5L20 7':''" :size="14" :style="{visibility:checked(row)?'visible':'hidden'}"/>
      </NButton>
    </div>
    <DadaEmpty v-else-if="!error && (kind!=='file'||query.trim())" heading="没有匹配的结果" body="换个关键词试试。"/>
    <template #footer>
      <div class="co-row co-between">
        <small>已选 {{picked.length}} / 8</small>
        <div class="co-ref-footer-actions">
          <button type="button" class="btn btn-sm btn-ghost" :disabled="reading||!picked.length" @click="apply">插入摘录</button>
          <button type="button" class="btn btn-sm btn-primary" :disabled="reading||!picked.length" @click="attachStructured">作为上下文引用</button>
        </div>
      </div>
    </template>
  </NModal>
</template>
<style scoped>
small { display:block; margin-top:4px; color:var(--text-3); line-height:1.5; }
.co-picked { display:flex; gap:4px; flex-wrap:wrap; margin-top:8px; }
.co-picked .btn { max-width:100%; gap:4px; }
.co-ref-footer-actions { display:flex; gap:4px; align-items:center; }
.co-match-list [aria-pressed=true] { background:var(--action-tint); color:var(--action-ink); }
</style>
