<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {NCollapseTransition,NInput,NSelect,NSpin} from "naive-ui";
import {api} from "../../../client/src/api/client";
import type {CompactOriginal,CompactPage} from "../../../client/src/api/client.activity";

const props=defineProps<{sid:number;cid:string;active:boolean}>();
const q=ref(""),tool=ref(""),file=ref(""),sender=ref(""),page=ref(1),filters=ref(false);
const pageSize=20;
const data=shallowRef<CompactPage>(),pending=ref(false),error=ref(""),list=ref<HTMLElement>();
const detail=shallowRef<CompactOriginal>(),reading=ref(false),failure=ref("");
const options=[{label:"全部来源",value:""},{label:"用户",value:"user"},{label:"助手",value:"agent"},{label:"系统",value:"system"}];
const dirty=computed(()=>!!(tool.value||file.value||sender.value));
let abort:AbortController|undefined,more:AbortController|undefined,timer=0;
const label=(r:CompactOriginal)=>({tool_call:"工具调用",tool_result:"工具结果",thinking:"思考"}[r.msg_type]??
  (options.find(x=>x.value===r.sender_type)?.label||"消息"));

function closeDetail(){
  more?.abort();detail.value=undefined;reading.value=false;failure.value="";
}
function clear(){
  clearTimeout(timer);abort?.abort();closeDetail();pending.value=false;
}
function owner(row:CompactOriginal){
  return row.session_id===props.sid&&row.compaction_id===props.cid&&Number.isSafeInteger(row.message_id)&&row.message_id>0;
}
async function query(next:number){
  clear();
  if(!props.active)return;
  const ticket=abort=new AbortController();
  pending.value=true;error.value="";
  try{
    const result=await api.compactPage(props.sid,props.cid,{page:next,page_size:pageSize,char_limit:Math.max(160,q.value.trim().length+96),q:q.value.trim(),
      file:file.value.trim(),tool:tool.value.trim(),sender_type:sender.value},ticket.signal);
    if(ticket.signal.aborted)return;
    if(!result||!Array.isArray(result.items)||result.page!==next||!result.items.every(owner))throw Error("原文与当前会话不匹配，请重新读取");
    if(!result.items.length&&result.total_pages>0&&next>result.total_pages){void query(result.total_pages);return;}
    data.value=result;page.value=next;
    if(list.value)list.value.scrollTop=0;
  }catch(e){
    if(!ticket.signal.aborted)error.value=e instanceof Error?e.message.slice(0,180):"无法读取原文";
  }finally{if(!ticket.signal.aborted)pending.value=false;}
}
// plan-core4-1228：服务按 Unicode 字符计数，直接从命中片段打开，前后段共用同一组无重叠边界。
const chunk=4000,firstSize=ref(chunk);
let listPosition=0;
function position(offset:number){
  return offset<firstSize.value?1:2+Math.floor((offset-firstSize.value)/chunk);
}
async function backToList(){
  closeDetail();
  await nextTick();
  if(list.value)list.value.scrollTop=listPosition;
}
function openOriginal(row:CompactOriginal){
  listPosition=list.value?.scrollTop??0;
  const offset=q.value.trim()?row.char_offset:0;
  firstSize.value=offset%chunk||chunk;
  void read(row,offset);
}
function preview(row:CompactOriginal){
  const query=q.value.trim();
  const raw=Array.from(row.text);
  const match=query?row.text.replace(/[A-Z]/g,c=>c.toLowerCase()).indexOf(query.replace(/[A-Z]/g,c=>c.toLowerCase())):-1;
  const index=match<0?-1:Array.from(row.text.slice(0,match)).length;
  const start=!detail.value&&index>32?index-32:0;
  const length=Array.from(query).length;
  const chars=raw.slice(start,detail.value?undefined:start+Math.max(128,length+44));
  const point=index-start;
  return {prefix:start||row.char_offset?"…":"",before:(index<0?chars:chars.slice(0,point)).join(""),
    hit:index<0?"":chars.slice(point,point+length).join(""),after:index<0?"":chars.slice(point+length).join(""),
    suffix:row.truncated||start+chars.length<raw.length?"…":""};
}
const lines=computed(()=>(detail.value?[detail.value]:data.value?.items??[]).map(row=>({row,part:preview(row)})));
async function read(row:CompactOriginal,offset=0){
  more?.abort();const ticket=more=new AbortController();
  reading.value=true;failure.value="";
  try{
    const result=await api.compactPage(props.sid,props.cid,{message_id:row.message_id,char_offset:offset,char_limit:offset===0?firstSize.value:chunk},ticket.signal);
    if(ticket.signal.aborted)return;
    const item=result.items?.[0];
    if(!item||!owner(item)||item.message_id!==row.message_id||item.char_offset!==offset)throw Error("当前消息原文已经变化，请重新查找");
    detail.value=item;
    await nextTick();
    if(ticket.signal.aborted||!list.value)return;
    const box=list.value,hit=box.querySelector("mark");
    box.scrollTop=0;
    if(hit)box.scrollTop=Math.max(0,hit.getBoundingClientRect().top-box.getBoundingClientRect().top-56);
  }catch(e){if(!ticket.signal.aborted)failure.value=e instanceof Error?e.message.slice(0,180):"无法读取消息";}
  finally{if(!ticket.signal.aborted)reading.value=false;}
}
function reset(){q.value="";tool.value="";file.value="";sender.value="";}
watch([q,tool,file,sender],()=>{
  clear();data.value=undefined;error.value="";page.value=1;
  if(props.active){pending.value=true;timer=window.setTimeout(()=>void query(1),300);}
},{flush:"sync"});
watch(()=>props.active,active=>{if(active)void query(page.value);else clear();},{immediate:true});
onBeforeUnmount(clear);
</script>
<template>
  <section class="ncc-search" aria-label="压缩前消息">
    <div class="ncc-search-head">
      <strong>压缩前的原文</strong>
      <span class="ncc-search-note" role="status"><NSpin v-if="pending||reading" :size="14"/>{{data?`共 ${data.total} 条`:""}}</span>
    </div>
    <div class="ncc-search-head">
      <NInput v-model:value="q" size="small" clearable placeholder="搜索此压缩块的原文" :maxlength="500"
        :input-props="{'aria-label':'搜索压缩原文'}"/>
      <button type="button" class="btn btn-xs" :class="dirty||filters?'btn-secondary':'btn-ghost'"
        :aria-expanded="filters" @click="filters=!filters">{{dirty?"已筛选":"筛选"}}</button>
    </div>
    <NCollapseTransition :show="filters">
      <div class="ncc-filter">
        <NSelect v-model:value="sender" :options="options" size="small" aria-label="按来源筛选"/>
        <NInput v-model:value="tool" size="small" clearable placeholder="工具名称" :maxlength="500" :input-props="{'aria-label':'按工具筛选'}"/>
        <NInput v-model:value="file" size="small" clearable placeholder="文件路径" :maxlength="500" :input-props="{'aria-label':'按文件筛选'}"/>
        <button type="button" class="btn btn-xs btn-ghost" @click="reset">清空筛选</button>
      </div>
    </NCollapseTransition>
    <div v-if="error" class="ncc-search-head" role="alert">
      {{error}}<button type="button" class="btn btn-xs btn-secondary" @click="query(page)">重试</button>
    </div>
    <p v-else-if="!data&&pending" role="status">正在读取原文…</p>
    <p v-else-if="!data?.items.length" role="status">{{q||dirty?"没有匹配的原文，试试其他关键词。":"此压缩块暂无可查原文。"}}</p>
    <template v-else>
      <div v-if="failure" role="alert" class="ncc-search-head">{{failure}}
        <button type="button" class="btn btn-xs btn-secondary" @click="closeDetail">返回</button>
      </div>
      <div ref="list" class="ncc-originals" tabindex="0" :aria-busy="pending||reading" :aria-label="detail?'原文详情':'原文列表'">
        <article v-for="{row,part} in lines" :key="row.id" class="ncc-original-row">
          <div class="ncc-search-head">
            <span>{{label(row)}} · #{{row.message_id}}<template v-if="row.turn_id"> · 轮次 {{row.turn_id}}</template></span>
            <button v-if="!detail && (part.suffix||part.prefix)" type="button" class="btn btn-xs btn-ghost"
              :disabled="reading||pending" @click="openOriginal(row)">查看全文</button>
            <button v-if="detail" type="button" class="btn btn-xs btn-secondary" @click="backToList">返回列表</button>
          </div>
          <div class="ncc-original-text" dir="auto">{{part.prefix}}{{part.before}}<mark v-if="part.hit">{{part.hit}}</mark>{{part.after}}{{part.suffix}}</div>
        </article>
      </div>
      <div v-if="detail" class="ncc-pages">
        <button type="button" class="btn btn-xs btn-secondary" :disabled="reading||!detail.char_offset" @click="read(detail,Math.max(0,detail.char_offset-chunk))">上一段</button>
        <span>{{position(detail.char_offset)}} / {{position(Math.max(0,detail.total_chars-1))}}</span>
        <button type="button" class="btn btn-xs btn-secondary" :disabled="reading||!detail.next_char_offset" @click="read(detail,detail.next_char_offset??0)">下一段</button>
      </div>
      <div v-else-if="data.total_pages>1" class="ncc-pages">
        <button type="button" class="btn btn-xs btn-secondary" :disabled="pending||page<=1" @click="query(page-1)">上一页</button>
        <span>{{page}} / {{data.total_pages}}</span>
        <button type="button" class="btn btn-xs btn-secondary" :disabled="pending||page>=data.total_pages" @click="query(page+1)">下一页</button>
      </div>
    </template>
  </section>
</template>
<style scoped>
.ncc-search { container:originals / inline-size; display:grid; grid-template-columns:minmax(0,1fr); gap:8px; line-height:1.55; font-size:var(--fs-sm,13px); }
.ncc-search :is(p,[role="alert"]) { margin:0; overflow-wrap:anywhere; color:var(--text-2); }
.ncc-search-head,.ncc-pages,.ncc-search-note { display:flex; align-items:center; justify-content:space-between; gap:8px; min-width:0; }
.ncc-search-head :is(.btn,.ncc-search-note) { flex:none; }
.ncc-search-note,.ncc-pages { font-variant-numeric:tabular-nums; color:var(--text-2); }
.ncc-search-note { min-height:18px; }
.ncc-filter { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
@container originals (min-width:490px) { .ncc-filter {grid-template-columns:repeat(3,minmax(0,1fr)) auto;} }
@container originals (max-width:235px) { .ncc-filter {grid-template-columns:minmax(0,1fr);} }
.ncc-original-text mark { color:inherit; font-weight:600; background:color-mix(in srgb,var(--warning) 24%,var(--bg-panel)); }
.ncc-originals { max-height:min(38dvh,320px); overflow:auto; overscroll-behavior:contain; border-radius:var(--r-md);
  border:1px solid var(--border); padding:0 10px; background:var(--bg-panel); }
.ncc-original-row { display:grid; grid-template-columns:minmax(0,1fr); gap:4px; padding-block:8px; }
.ncc-original-row+.ncc-original-row { border-top:1px solid var(--border); }
.ncc-original-row .ncc-search-head { color:var(--text-2); font-size:12px; }
.ncc-original-text { white-space:pre-wrap; overflow-wrap:anywhere; user-select:text; color:var(--text-1); }
.ncc-pages { justify-content:center; gap:12px; }
</style>
