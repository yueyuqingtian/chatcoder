<script setup lang="ts">
import {computed,ref} from "vue";
import WorkSection from "../../native-stream/WorkSection.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import type {ChildLine} from "./childHistorySurface";
const p=defineProps<{items:ChildLine[];en:boolean}>(),open=ref(false);
const rows=computed(()=>{
 const out:{line:ChildLine;result?:ChildLine}[]=[];
 for(const v of p.items){
  const match=v.kind==="result"&&v.callId?out.find(x=>x.line.kind==="call"&&x.line.id===v.callId&&!x.result):undefined;
  if(match)match.result=v;else out.push({line:v});
 }return out;
});
</script>
<template>
 <div class="turn-worktime-bar child-row" :data-message-id="items[0]?.id">
  <button class="turn-worktime clickable child-work-toggle" type="button" :aria-expanded="open" @click="open=!open">
   <Glyph name="clock" :size="15"/><span class="turn-worktime-label">{{en?'Work process':'工作过程'}}</span>
   <span class="turn-worktime-arrow" aria-hidden="true"><Glyph :path="open?'m6 9 6 6 6-6':'m9 6 6 6-6 6'" :size="12"/></span>
  </button>
 </div>
 <WorkSection :process="true" :open="open"><div class="turn-process-container">
   <div v-for="v in rows" :key="v.line.id" class="tc-row child-tool-fact" data-history-tool>
    <Glyph name="code" :size="15"/><span>{{v.line.kind==='result'?(en?'Result':'结果'):(en?'Call':'调用')}}</span><span>{{v.line.target||v.line.text}}</span>
    <small v-if="v.result?.ok===false">{{en?'Failed':'失败'}}</small>
   </div>
 </div></WorkSection>
</template>
<style scoped>
/* 原版的外条负责留白，按钮只承担操作；缺少已验证的时长时，不伪造秒数。 */
.child-work-toggle{appearance:none;background:transparent;border:0;padding:0;line-height:var(--chat-line-height,1.62);font-family:inherit;cursor:pointer}
.child-tool-fact{cursor:default;min-width:0;overflow-wrap:anywhere}
</style>
