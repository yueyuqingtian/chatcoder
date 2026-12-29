<script setup lang="ts">
import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {NButton} from "naive-ui";
import {terminalScopeError,readInspector,readFacet,type ChildDetails,type Facet,type Rows} from "./childInspector";
const props=defineProps<{owner:Parameters<typeof readInspector>[0];en:boolean;wide:boolean}>();
const emit=defineEmits<{close:[];invalid:[owner:Parameters<typeof readInspector>[0]]}>();
const labels=computed(()=>props.en?{tasks:"Tasks",changes:"Changes",usage:"Usage",subagents:"Subagents"}:{tasks:"任务",changes:"变更",usage:"用量",subagents:"子代理"});
const section=defineModel<"tasks"|"changes"|"usage"|"subagents">("section",{required:true});
const data=shallowRef<ChildDetails|null>(null),phase=ref<"busy"|"ready"|"error">("busy");
// 每栏只保留当前页的最多 50 行及返回位置，不随浏览页数堆积 DOM 或行对象。
type Place={cursor:string;before:number};type Sheet={rows:Rows;chain:Place[]};
const panes=shallowRef<Partial<Record<Facet,Sheet>>>({}),pageBusy=ref(false),pageError=ref(false);
let paging:AbortController|undefined,pending:AbortController|undefined;
function cancelPage(){paging?.abort();paging=undefined;pageBusy.value=false;pageError.value=false;}
watch(section,cancelPage,{flush:"sync"});
async function load(){
 cancelPage();panes.value={};pending?.abort();const ctrl=new AbortController();pending=ctrl;const address=props.owner;
 phase.value="busy";data.value=null;
 try{const out=await readInspector(address,ctrl.signal);if(pending===ctrl&&props.owner===address&&!ctrl.signal.aborted){data.value=out;phase.value="ready";}}
 catch(err){if(pending===ctrl&&props.owner===address&&!ctrl.signal.aborted){
   phase.value="error";if(terminalScopeError(err))emit("invalid",address);
 }}
}
watch(()=>props.owner,()=>void load(),{immediate:true,flush:"sync"});
onBeforeUnmount(()=>{cancelPage();pending?.abort();pending=undefined;});
const shown=computed(()=>data.value&&section.value!=="usage"?(panes.value[section.value]?.rows??data.value[section.value]):null);
const pageNumber=computed(()=>section.value==="usage"?1:1+(panes.value[section.value]?.chain.length??0));
const pageLabel=ref<HTMLElement>();
// 只为本次键盘操作维持焦点。稳定的页码不因网络延迟或 Next 变为不可用而卸载。
async function turnPage(older:boolean,event:MouseEvent){
 const activator=event.currentTarget;const keys=event.detail===0&&activator instanceof HTMLElement&&activator===document.activeElement;
 const anchor=pageLabel.value;if(keys&&anchor?.isConnected)anchor.focus({preventScroll:true});
 if(pageBusy.value||!data.value||section.value==="usage")return;
 const facet=section.value,old=shown.value,chain=panes.value[facet]?.chain??[];if(!old)return;
 let target:Place[];
 if(older){const last=old.items.at(-1);if(!old.has_more||!old.next_cursor||!last)return;target=[...chain,{cursor:old.next_cursor,before:last.id}];}
 else{if(!chain.length)return;target=chain.slice(0,-1);}
 cancelPage();const owner=props.owner,place=target.at(-1);
 if(!place){const next={...panes.value};delete next[facet];panes.value=next;return;}
 const ctrl=new AbortController();paging=ctrl;pageBusy.value=true;
 try{
   const rows=await readFacet(owner,facet,place.cursor,ctrl.signal);
   if(ctrl!==paging||props.owner!==owner||section.value!==facet||ctrl.signal.aborted)return;
   if(rows.items.some(row=>row.id>=place.before)||rows.next_cursor===place.cursor)throw Error("non_monotonic_page");
   panes.value={...panes.value,[facet]:{rows,chain:target}};
 }catch(err){if(ctrl===paging&&props.owner===owner&&section.value===facet&&!ctrl.signal.aborted){
   if(terminalScopeError(err)){data.value=null;panes.value={};phase.value="error";emit("invalid",owner);}
   else pageError.value=true;
 }}
 finally{if(ctrl===paging){paging=undefined;pageBusy.value=false;}}
}
</script>
<template>
 <aside class="child-inspector" :class="{wide}" :data-inspector-session="owner.child" :aria-label="en?'Session details':'会话详情'" @keydown.esc.stop.prevent="emit('close')">
  <header><strong>{{en?'Session details':'会话详情'}}</strong><NButton quaternary size="tiny" :aria-label="en?'Close details':'关闭详情'" @click="emit('close')">×</NButton></header>
  <nav :aria-label="en?'Sections':'详情分类'"><NButton v-for="(label,key) in labels" :key="key" quaternary size="small" :aria-pressed="section===key" @click="section=key">{{label}}</NButton></nav>
  <p v-if="phase==='busy'" role="status">{{en?'Loading…':'读取中…'}}</p><p v-else-if="phase==='error'" role="alert">{{en?'Details unavailable':'未能读取该会话的详情'}} <NButton text @click="load">{{en?'Retry':'重试'}}</NButton></p>
  <template v-else-if="data"><dl v-if="section==='usage'">
   <dt>{{en?'Context tokens':'上下文用量'}}</dt><dd>{{data.usage.total.toLocaleString()}} <small v-if="data.usage.source==='est'">{{en?'(estimated)':'（估算）'}}</small></dd>
   <dt>{{en?'Message count':'消息数'}}</dt><dd>{{data.usage.message_count}}</dd>
  </dl><template v-else-if="shown"><p v-if="!shown.items.length">{{en?'No records':'暂无记录'}}</p><ul v-else><li v-for="r in shown.items" :key="r.id"><span>{{r.label}}</span><small>{{r.status}}</small></li></ul>
   <div v-if="shown.has_more||pageNumber>1" class="child-pager" :aria-label="en?'List pages':'列表分页'">
     <NButton size="tiny" quaternary :disabled="pageNumber===1||pageBusy" @click="turnPage(false,$event)">{{en?'Previous':'上一页'}}</NButton>
     <span ref="pageLabel" tabindex="-1" role="status" :aria-label="en?'List page':'列表页码'" aria-live="polite">{{pageBusy?(en?'Loading…':'读取中…'):(en?'Page '+pageNumber:'第 '+pageNumber+' 页')}}</span>
     <NButton size="tiny" quaternary :disabled="!shown.has_more||pageBusy" @click="turnPage(true,$event)">{{en?'Next':'下一页'}}</NButton>
   </div><p v-if="pageError" role="alert">{{en?'Page unavailable. Try again or reopen details.':'未能读取该页，请重试或重新打开详情。'}}</p>
  </template></template>
 </aside>
</template>
<style scoped>
.child-pager{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-2,8px);padding:var(--sp-2,8px) var(--sp-3,12px)}.child-pager span{color:var(--text-3);font-size:var(--fs-label,12px)}
.child-inspector{box-sizing:border-box;flex:0 1 300px;min-width:210px;overflow:auto;background:var(--bg-panel);border-left:1px solid var(--border-light);color:var(--text-1);font-size:var(--fs-md,13px)}
.child-inspector.wide{flex:1;width:100%;min-width:0;inset:0}header,nav,dl,p,ul{margin:0;padding:10px 12px}header,li{display:flex;align-items:center;justify-content:space-between;gap:8px}header{min-height:32px}nav{display:flex;flex-wrap:wrap;gap:2px;border-bottom:1px solid var(--border-light)}[aria-pressed="true"]{background:var(--bg-hover)}p,small,dt{color:var(--text-3)}li{padding:5px 0}li span{overflow-wrap:anywhere}dd{margin:4px 0 12px;font-variant-numeric:tabular-nums}
@container (max-width:610px){.child-inspector{position:absolute;z-index:4;inset:0 0 0 auto;width:min(320px,100%);max-width:100%}}
</style>
