<script setup lang="ts">
import type {NativeScope} from "../../native/scope";
import {onBeforeUnmount, computed, ref, shallowRef, watch } from "vue";
import { NButton, NPopover } from "naive-ui";
import { api } from "../../../../client/src/api/client";
import { get } from "../../../../client/src/api/client.transport";
type Usage = { total:number; context_window:number; source?:string; avg_cache_hit_rate?:number|null };
const props=defineProps<{sessionId:number;scope:NativeScope;turnId?:number|null;modelId:number|null;running:boolean;en:boolean}>();
const usage=shallowRef<Usage>(), pending=ref(false), visible=ref(false), pinned=ref(false), compacting=ref(false);
const pct=computed(() => usage.value ? Math.min(100,Math.round(usage.value.total/usage.value.context_window*100)) : undefined);
const title=computed(() => compacting.value
  ? (props.en?"Compacting context":"正在整理上下文")
  : (props.en?"Context capacity":"上下文容量"));
const tone=computed(() => compacting.value
  ? "var(--warning)"
  : pct.value===undefined?"var(--text-3)":pct.value>80?"var(--error)":pct.value>50?"var(--warning)":"var(--success)");
const label=computed(()=>compacting.value?title.value:title.value+(pct.value===undefined?"":" "+pct.value+"%"));
const serial=ref(0),submitting=ref(false),failure=ref("");
let generation=0;
const locked=computed(()=>submitting.value||compacting.value||props.running||!usage.value||!props.modelId);
async function manual(){
  if(locked.value)return;
  const sid=props.sessionId,ticket=++generation;
  const current=()=>ticket===generation&&sid===props.sessionId&&props.scope.sessionId===sid;
  submitting.value=true;failure.value="";
  try{
    const r=await api.compactNow(sid,()=>current()&&!props.running);
    if(!current())return;
    if(!r.ok||!(r.summary_message_id>0)||!(r.post_compact_tokens>0))throw Error("未收到有效压缩回执，请核对会话历史");
    latest=r.post_compact_tokens;latestSource="est_after_compact";
    if(usage.value)usage.value={...usage.value,total:latest,source:latestSource};
    refresh();
    props.scope.notify("上下文已压缩，可展开摘要查看原文");
  }catch(e){
    if(!current())return;
    failure.value=e instanceof Error?e.message.slice(0,240):"暂时无法确认压缩结果，请核对会话历史";
    if(!visible.value)props.scope.notify(failure.value);
  }finally{
    if(current()){submitting.value=false;compacting.value=false;}
  }
}
watch(visible,(isOpen,_,cleanup)=>{
  if(!isOpen)return;
  const esc=(e:KeyboardEvent)=>{if(e.key==="Escape"){e.stopPropagation();close();}};
  document.addEventListener("keydown",esc,true);
  cleanup(()=>document.removeEventListener("keydown",esc,true));
});
const refresh=()=>serial.value++;
function close() {visible.value=false;pinned.value=false;}
let latest=0, latestSource:"api_last"|"est_after_compact"="api_last";
watch([()=>props.sessionId,()=>props.modelId],()=>{latest=0;latestSource="api_last";usage.value=undefined;generation++;failure.value="";submitting.value=false;compacting.value=false;close();},{flush:"sync"});
watch(()=>props.turnId,()=>{latest=0;latestSource="api_last";},{flush:"sync"});
const off=props.scope.onSession?.((event,data)=>{
  if(data.session_id!==props.sessionId||data.thread_id!=null||data.is_subagent)return;
  if(event.startsWith("compact.")&&props.running&&data.turn_id!=null&&props.turnId!=null&&data.turn_id!==props.turnId)return;
  if(event==="compact.restored"){
    latest=0;latestSource="api_last";usage.value=undefined;failure.value="";compacting.value=false;
    refresh();return;
  }
  if(event==="compact.started"){failure.value="";compacting.value=true;return;}
  if(event==="compact.failed"){compacting.value=false;failure.value=String(data.error||"压缩失败，原文已保留").slice(0,240);return;}
  if(event==="compact.completed"){
    compacting.value=false;
    const post=Number(data.post_compact_tokens);
    if(Number.isSafeInteger(post)&&post>0){
      latest=post;latestSource="est_after_compact";
      if(usage.value)usage.value={...usage.value,total:post,source:"est_after_compact"};
    }else{latest=0;latestSource="api_last";}
    refresh();return;
  }
  if(event==="turn.completed"||event==="turn.failed"||event==="turn.interrupted"||event==="turn.cancelled"){compacting.value=false;return;}
  if(event!=="usage.update"||!props.running||data.turn_id!==props.turnId)return;
  const u=data.usage as {prompt_tokens?:number;usage_source?:string}|undefined;
  const prompt=Number(u?.prompt_tokens);
  if(!Number.isSafeInteger(prompt)||prompt<=0)return;
  latest=prompt;
  latestSource=u?.usage_source==="est_after_compact"?"est_after_compact":"api_last";
  if(usage.value&&prompt<=usage.value.context_window)usage.value={...usage.value,total:prompt,source:latestSource};
});
onBeforeUnmount(()=>{generation++;off?.();});
watch(()=>props.running,(now,was)=>{if(!now && was){compacting.value=false;refresh();}});
watch([()=>props.sessionId,()=>props.modelId,serial],([session],_,cleanup)=>{
  const token=new AbortController(); cleanup(()=>token.abort()); pending.value=true;
  void get<Usage>("/turns/sessions/"+session+"/usage",token.signal,"refresh").then(v=>{
    if (token.signal.aborted || !v || !Number.isSafeInteger(v.total) || v.total<0 || !Number.isSafeInteger(v.context_window) || v.context_window<=0) return;
    usage.value=props.running&&latest>0&&latest<=v.context_window?{...v,total:latest,source:latestSource}:v;
  }).catch(()=>{}).finally(()=>{if(!token.signal.aborted)pending.value=false;});
},{immediate:true,flush:"sync"});
function formatK(n:number){
  if(n<1000)return (n/1000).toFixed(1);
  if(n<10_000)return (Math.round(n/100)/10).toString();
  return String(Math.round(n/1000));
}
const cacheRate=computed(()=>{
  const v=usage.value?.avg_cache_hit_rate;
  return typeof v==="number"&&Number.isFinite(v)&&v>=0?`${Math.min(100,Math.round(v))}%`:"—";
});
</script>

<template>
  <NPopover :show="visible" trigger="hover" placement="top" :show-arrow="false" :raw="true" :keep-alive-on-hover="true" @clickoutside="close"
    @update:show="v=>{if(!pinned)visible=v}">
    <template #trigger>
      <span class="native-usage-trigger" @focusin="visible=true" @focusout="!pinned && (visible=false)" @keydown.esc.stop="close">
      <NButton quaternary circle size="small" class="native-usage-ring" :data-compacting="compacting||undefined" :aria-label="label" :aria-expanded="visible"
        @click="pinned=!pinned; visible=pinned">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke-width="1.6"
          :class="['native-usage-svg', compacting && 'is-compacting']" aria-hidden="true">
          <circle cx="10" cy="10" r="8" stroke="var(--border)" :stroke-opacity="compacting?0.25:1" />
          <circle v-if="compacting" cx="10" cy="10" r="8" pathLength="100" :stroke="tone"
            stroke-dasharray="25 100" class="native-usage-spin" />
          <circle v-else-if="pct!==undefined" cx="10" cy="10" r="8" pathLength="100" :stroke="tone" stroke-linecap="round"
            :stroke-dasharray="pct+' 100'" transform="rotate(-90 10 10)" />
        </svg>
      </NButton></span>
    </template>
    <section class="native-usage-pop" :aria-label="title" @keydown.esc.stop="close">
      <div class="native-usage-head">
        <span class="native-usage-title">{{title}}</span>
        <span class="native-usage-pct">{{pct===undefined?"—":pct+"%"}}</span>
      </div>
      <template v-if="usage">
        <div class="native-usage-bar" aria-hidden="true">
          <span :style="{width:Math.min(100,Math.max(0,pct??0))+'%',background:tone}" />
        </div>
        <div class="native-usage-amount">{{formatK(usage.total)}}k / {{formatK(usage.context_window)}}k</div>
        <div v-if="usage.source==='est'||usage.source==='est_after_compact'" class="native-usage-row">
          <span class="native-usage-key">{{en?"Source":"数据来源"}}</span>
          <span class="native-usage-val">{{usage.source==='est_after_compact'?(en?"Post-compact estimate":"压缩后估算"):(en?"Local estimate":"本地估算")}}</span>
        </div>
        <div class="native-usage-row">
          <span class="native-usage-key">{{en?"Avg cache hit":"平均缓存命中率"}}</span>
          <span class="native-usage-val">{{cacheRate}}</span>
        </div>
        <div v-if="failure" class="native-usage-warning" role="alert">{{failure}}</div>
        <div class="native-usage-row">
          <span class="native-usage-key">{{running?"本轮结束后可压缩":!modelId?"请先选择模型":"原文可回查"}}</span>
          <button type="button" class="btn btn-xs btn-secondary" :disabled="locked" :aria-busy="submitting||compacting"
            @click="manual">{{submitting||compacting?"压缩中…":"手动压缩"}}</button>
        </div>
      </template>
      <div v-else-if="pending" class="native-usage-empty" role="status">{{en?"Loading…":"读取中…"}}</div>
      <div v-else class="native-usage-empty">
        <span>{{en?"Usage unavailable":"暂无用量数据"}}</span>
        <NButton size="tiny" @click="refresh">{{en?"Retry":"重试"}}</NButton>
      </div>
    </section>
  </NPopover>
</template>
<style scoped>
/* plan-ui9fix23：1:1 对齐老版上下文容量浮窗（标题+粗百分比、圆角进度条、紧凑 k 数值、平均缓存命中率）。 */
.native-usage-trigger {display:inline-flex;align-items:center;flex:none}
.native-usage-ring {flex:none;width:24px;height:24px;padding:0}
.native-usage-spin {
  transform-origin:10px 10px;
  animation:native-usage-rotate var(--dur-spin, 900ms) linear infinite;
}
@keyframes native-usage-rotate { from { transform:rotate(0deg) } to { transform:rotate(360deg) } }
:root[data-motion="off"] .native-usage-spin { animation:none }
@media (prefers-reduced-motion: reduce) { .native-usage-spin { animation:none } }
.native-usage-pop {
  min-width:224px;max-width:min(280px,84vw);padding:12px 14px;
  border-radius:var(--r-pop);border:1px solid var(--border);
  background:var(--bg-elevated, var(--bg-panel));box-shadow:var(--shadow-pop, 0 8px 24px rgb(0 0 0 / 12%));
  color:var(--text-1);font-variant-numeric:tabular-nums;
  display:flex;flex-direction:column;gap:8px;line-height:1.45;
}
.native-usage-head {display:flex;align-items:baseline;justify-content:space-between;gap:16px}
.native-usage-title {font-size:12px;font-weight:600;color:var(--text-1)}
.native-usage-pct {font-size:13px;font-weight:700;color:var(--text-1)}
.native-usage-bar {width:100%;height:6px;border-radius:999px;background:var(--bg-hover, rgb(127 127 127 / 16%));overflow:hidden}
.native-usage-bar > span {display:block;height:100%;border-radius:999px;transition:width var(--dur-2, 180ms) ease}
.native-usage-warning {font-size:12px;line-height:1.55;overflow-wrap:anywhere;color:var(--warning)}
.native-usage-row .btn {min-width:72px;flex:none}
.native-usage-amount {font-size:12px;color:var(--text-2);margin-top:-2px}
.native-usage-row {display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;padding-top:4px;border-top:1px solid var(--border)}
.native-usage-key {color:var(--text-2)}
.native-usage-val {color:var(--text-1);font-weight:500}
.native-usage-empty {display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--text-2)}
</style>
