<script setup lang="ts">
import {computed} from "vue";
import {names,effortLabel,statusLabel,liveStageText,type Job,type Member,type Round} from "../../../../client/src/components/collaboration/model";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import CollabAvatar from "./CollabAvatar.vue";
const p=defineProps<{job:Job;round:Round;index:number;member?:Member}>();
const emit=defineEmits<{inspect:[]}>();
const queued=computed(()=>p.job.state==="queued"&&!p.job.text&&!p.job.tools?.length&&!p.job.error);
const effort=computed(()=>p.job.effort??p.member?.effort??"");
const model=computed(()=>p.job.model_name||p.member?.name||p.job.model||names[p.job.agent]);
const prior=computed(()=>(p.round.mode??"relay")==="relay"&&p.index>0?p.round.jobs[p.index-1]:undefined);
const waiting=computed(()=>p.round.pending_list?.some(x=>x.agent===p.job.agent)||!!(p.round.pending&&(!p.round.pending.agent||p.round.pending.agent===p.job.agent)));
const route=computed(()=>p.job.step_title||(p.round.mode==="parallel"?"并行 "+(p.index+1)+"/"+p.round.jobs.length:prior.value?
  prior.value.state==="done"?"接续 "+names[prior.value.agent]:"接力 "+(p.index+1)+"/"+p.round.jobs.length:""));
const hint=computed(()=>!p.round.running?"未开始":p.round.stopping?"正在停止":prior.value&&["running","queued"].includes(prior.value.state)?"等待 "+names[prior.value.agent]+" 交接":"排队中");
</script>
<template>
  <template v-if="queued"><button type="button" class="btn btn-ghost btn-sm co-queued-agent" :aria-label="'查看成员 '+names[job.agent]" @click="emit('inspect')">
    <CollabAvatar :agent="job.agent" :size="20"/><b>{{names[job.agent]}}</b></button>
    <span v-if="job.role_name" class="co-role-marker">{{job.role_name}}</span><span class="co-model-tag co-clip">{{job.step_title||model+(effort?' · '+effortLabel(effort):'')}}</span>
    <span class="co-queued-hint co-clip">{{hint}}</span>
  </template>
  <header v-else class="co-byline"><div class="co-agent-line">
    <button type="button" class="btn btn-ghost btn-sm" :aria-label="'查看成员 '+names[job.agent]" @click="emit('inspect')"><CollabAvatar :agent="job.agent" :size="22"/><b>{{names[job.agent]}}</b></button>
    <div class="co-agent-fields"><span v-if="job.role_name" class="co-role-marker">{{job.role_name}}</span>
      <span class="co-model-tag co-clip">{{model}}{{effort?' · '+effortLabel(effort):''}}</span><small v-if="route" class="co-from co-clip">{{route}}</small>
      <small v-if="job.compacted">上下文已压缩</small></div></div>
    <div class="co-run-meta co-row"><span class="co-status co-row" :data-state="waiting?'waiting':job.state" :title="job.state==='running'?liveStageText(job.stage,waiting):statusLabel[job.state]">
      <Glyph :path="job.state==='running'?(waiting?GLYPHS.clockCircle:GLYPHS.loading):job.state==='done'?GLYPHS.check:job.state==='failed'?GLYPHS.warning:GLYPHS.clockCircle" :size="13" :class="{'co-spin':job.state==='running'&&!waiting}"/>
      {{job.state==='running'&&!waiting?'执行中':statusLabel[job.state]}}</span></div>
  </header>
</template>
<style scoped>
.co-role-marker{font-size:var(--fs-xs);line-height:1.4;border-radius:var(--r-pill);background:var(--bg-hover);color:var(--text-2);padding:1px 6px;white-space:nowrap}
</style>
