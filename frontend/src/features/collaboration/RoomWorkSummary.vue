<script setup lang="ts">
import {computed} from "vue";
import type {Job} from "../../../../client/src/components/collaboration/model";
const p=defineProps<{job:Job;open:boolean;en:boolean;toolCount:number;thinkingCount?:number}>();
defineEmits<{toggle:[]}>();
const seconds=computed(()=>p.job.started&&p.job.ended&&p.job.ended>=p.job.started?Math.max(0,Math.round((p.job.ended-p.job.started)/1000)):null);
const counts=computed(()=>[p.thinkingCount?(p.en?p.thinkingCount+" thought segment(s)":p.thinkingCount+" 段思考"):"",p.toolCount?(p.en?p.toolCount+" tool"+(p.toolCount===1?"":"s"):p.toolCount+" 次工具"):""].filter(Boolean).join(" · "));
</script>
<template><button class="turn-worktime clickable co-work-summary" type="button" :aria-expanded="open" :aria-label="[en?(open?'Collapse work process':'Expand work process'):(open?'收起工作过程':'展开工作过程'),counts,seconds!==null?seconds+'s':''].filter(Boolean).join('，')" @click="$emit('toggle')">
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>
  <span>{{en?"Work process":"工作过程"}}</span><span v-if="counts">· {{counts}}</span><span v-if="seconds!==null">· {{seconds}}s</span>
  <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" class="co-work-chevron" :class="{open}"><path d="m4.5 2.5 3.5 3.5-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>
</button></template>
<style scoped>
/* 同旧 turn-worktime-bar：默认字号按聊天设置减 1px，上方留 2px，不定整栏高度。 */
.co-work-summary{appearance:none;display:inline-flex;align-items:center;align-self:flex-start;justify-self:start;gap:var(--flow-item-gap,6px);border:0;background:transparent;color:var(--text-2);padding:2px 0 0;font:inherit;font-size:max(12px,calc(var(--fs-md,14px) - 1px));line-height:var(--chat-line-height,1.62);font-variant-numeric:tabular-nums;cursor:pointer}
.co-work-summary:hover,.co-work-summary:focus-visible{color:var(--text-1)}.co-work-chevron{opacity:0;transition:transform var(--dur-3,160ms),opacity var(--dur-fast,100ms)}.co-work-summary:is(:hover,:focus-visible) .co-work-chevron{opacity:1}.co-work-chevron.open{transform:rotate(90deg)}
@media(prefers-reduced-motion:reduce){.co-work-chevron{transition:none}}
</style>