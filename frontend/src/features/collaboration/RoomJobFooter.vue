<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,watch} from "vue";
import {NButton,NPopover,NTooltip} from "naive-ui";
import {contextPercent,contextTone,formatTokens,names,type Room,type Job,type Agent} from "../../../../client/src/components/collaboration/model";
import Glyph from "../../design/atoms/Glyph.vue";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
const p=defineProps<{room:Room;job:Job;roomBusy:boolean;showContext:boolean;en:boolean}>();
const e=defineEmits<{copy:[];retry:[];refill:[];follow:[agent:Agent];forward:[agent:Agent]}>();
const menu=ref(false),member=computed(()=>p.room.members.find(m=>m.agent===p.job.agent));
const trigger=ref<HTMLButtonElement>();
// 选人浮窗拥有本次 Escape；只在打开时拦截，不能把用户带离整个房间。
function localEscape(event:KeyboardEvent){
  if(!menu.value||event.key!=="Escape"||event.isComposing||event.keyCode===229)return;
  event.preventDefault();event.stopImmediatePropagation();menu.value=false;
  void nextTick(()=>{if(trigger.value?.isConnected)trigger.value.focus({preventScroll:true});});
}
watch(menu,shown=>{
  if(shown)window.addEventListener("keydown",localEscape,true);
  else window.removeEventListener("keydown",localEscape,true);
},{flush:"sync"});
onBeforeUnmount(()=>window.removeEventListener("keydown",localEscape,true));
const maximum=computed(()=>p.job.window??member.value?.window),percent=computed(()=>contextPercent(p.job.input,maximum.value));
const summary=computed(()=>p.job.input!=null?(p.en?'Context ':'上下文 ')+formatTokens(p.job.input)+(maximum.value?' / '+formatTokens(maximum.value):'')+(percent.value!=null?' ('+percent.value+'%)':''):p.job.total_input!=null?(p.en?'Total input ':'累计输入 ')+formatTokens(p.job.total_input):p.job.continued?(p.en?'Continued context':'已续接上下文'):(p.en?'Independent context':'独立上下文'));
</script>
<template><footer class="co-row co-meta">
  <div class="co-row co-actions">
    <NTooltip v-if="job.text"><template #trigger><button class="co-foot-key" type="button" :aria-label="en?'Copy reply':'复制回复'" @click="e('copy')"><Glyph :path="GLYPHS.copy" :size="14"/></button></template>{{en?'Copy reply':'复制回复'}}</NTooltip>
    <button v-if="job.state==='done'" type="button" class="co-foot-key" :disabled="room.archived" @click="e('follow',job.agent)">{{en?'Follow up':'追问'}}</button>
    <template v-else-if="job.state==='failed'||job.state==='stopped'">
      <button v-if="!job.error" type="button" class="co-foot-key" :disabled="room.archived||roomBusy" @click="e('retry')">{{en?'Retry':'重试'}}</button>
      <button type="button" class="co-foot-key" :disabled="room.archived" @click="e('refill')">{{en?'Restore prompt':'重新填写'}}</button>
    </template>
    <NPopover v-if="room.members.length>1&&job.text" trigger="click" placement="top-start" :show="menu" @update:show="v=>menu=v">
      <template #trigger><button ref="trigger" type="button" class="co-foot-key" :aria-expanded="menu" :aria-label="en?'Forward: choose a member, then send from the composer':'转交：选择成员，填入输入框后再发送'" :disabled="room.archived"><Glyph :path="GLYPHS.arrowRight" :size="13"/>{{en?'Forward':'转交'}}</button></template>
      <div class="co-to" role="group" :aria-label="en?'Recipient':'接收成员'"><NButton v-for="m in room.members.filter(x=>x.agent!==job.agent)" size="small" quaternary :key="m.agent" @click="menu=false;e('forward',m.agent)">{{names[m.agent]}}</NButton>
      </div>
    </NPopover>
  </div>
  <span class="co-context" :data-tone="contextTone(percent)" :title="summary"><span v-if="showContext&&percent!=null" class="co-meter" aria-hidden="true"><i :style="{width:percent+'%'}"/></span>{{summary}}</span>
</footer></template>
<style scoped>
.co-meta,.co-actions,.co-context,.co-foot-key{display:flex;align-items:center;min-width:0}.co-meta{justify-content:space-between;gap:6px 12px;flex-wrap:wrap}.co-actions{gap:4px}.co-foot-key{gap:4px;color:var(--text-2);font:inherit;font-size:var(--fs-xs);background:transparent;border:0;padding:2px 5px;border-radius:var(--r-sm);cursor:pointer}.co-foot-key:hover,.co-foot-key:focus-visible{background:var(--bg-hover);color:var(--text-1)}.co-context{gap:6px;color:var(--text-3);font-size:var(--fs-xs);font-variant-numeric:tabular-nums}.co-meter{display:inline-flex;inline-size:30px;height:3px;border-radius:3px;background:var(--border);overflow:hidden}.co-meter i{background:var(--text-3)}.co-to{display:grid;justify-items:stretch;min-width:100px}
</style>
