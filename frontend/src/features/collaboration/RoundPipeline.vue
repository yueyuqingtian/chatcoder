<script setup lang="ts">
import {computed} from "vue";
import {NTooltip} from "naive-ui";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {jobKeyOf,liveStageText,modeLabel,names,statusLabel,type Round} from "../../../../client/src/components/collaboration/model";
import {jobChanges,shouldShowJobChanges} from "../../../../client/src/components/collaboration/operations";
import Glyph from "../../design/atoms/Glyph.vue";
import CollabAvatar from "./CollabAvatar.vue";

const props=defineProps<{round:Round;root:string;paired:boolean}>();
defineEmits<{jump:[id:string];compare:[]}>();
const stages=computed(()=>props.round.jobs.map((job,i)=>{
  const waiting=props.round.running && job.state==="running" &&
    (props.round.pending_list?.some(p=>p.agent===job.agent)||
     (props.round.pending&&(!props.round.pending.agent||props.round.pending.agent===job.agent)));
  const name=names[job.agent];
  const result=job.state==="failed"||job.state==="stopped"?statusLabel[job.state]:"";
  const files=shouldShowJobChanges(job)?jobChanges(job,props.root).length:0;
  const tip=[job.role_name,name,job.step_title,waiting?"等待确认":job.state==="running"?liveStageText(job.stage):statusLabel[job.state],
    files?files+" 个文件已更改":""].filter(Boolean).join(" · ");
  return {job,id:jobKeyOf(job,i),waiting,name,result,files,tip};
}));
const done=computed(()=>props.round.jobs.filter(j=>j.state==="done").length);
const failed=computed(()=>props.round.jobs.filter(j=>j.state==="failed").length);
const waiting=computed(()=>props.round.running&&!!(props.round.pending||props.round.pending_list?.length));
const summary=computed(()=>{
  const row=props.round;
  if(!row.running)return done.value===row.jobs.length?"全部完成":failed.value?"":"未全部完成";
  if(row.stopping)return "正在停止";
  if(waiting.value)return "等你确认";
  const running=row.jobs.filter(j=>j.state==="running");
  if(!running.length)return "等待执行";
  if(running.length>1)return running.length+" 项进行中";
  const current=running[0];
  return (current.role_name||names[current.agent])+" · "+liveStageText(current.stage);
});
</script>

<template>
  <div class="co-round-bar" role="navigation" aria-label="本轮协作路线">
    <span class="co-round-mode">
      <Glyph :path="round.mode==='parallel'?GLYPHS.tabs:round.mode==='orchestrated'?GLYPHS.cluster:GLYPHS.arrowRight" :size="12"/>
      <span>{{modeLabel[round.mode??'relay']}}</span>
      <span class="co-round-frac" role="img" :aria-label="'已完成 '+done+' 项，共 '+stages.length+' 项'">{{done}}/{{stages.length}}</span>
    </span>
    <span class="co-round-brief" :role="round.running?'status':undefined" :aria-atomic="round.running||undefined">
      <span v-if="summary" :data-live="round.running" :data-waiting="waiting">{{summary}}</span>
      <span v-if="failed" class="co-brief-failure">{{failed}} 项失败</span>
    </span>
    <div class="co-round-steps">
      <span v-for="({job,id,waiting:needsInput,name,result,files,tip},i) in stages" :key="id" class="co-pipe-step-wrap">
        <span v-if="i&&round.mode==='relay'" class="co-pipe-arrow" aria-hidden="true"><Glyph :path="GLYPHS.arrowRight" :size="11"/></span>
        <NTooltip><template #trigger>
          <button type="button" class="btn btn-ghost btn-xs co-pipe-pill" :aria-label="'定位到 '+tip"
            :data-state="job.state" :data-waiting="!!needsInput" @click="$emit('jump',id)">
            <CollabAvatar :agent="job.agent" :size="15"/><span class="co-pipe-pill-name">{{job.role_name||name}}</span>
            <span v-if="result" class="co-pipe-result">{{result}}</span>
            <span class="co-pipe-pill-ic" aria-hidden="true">
              <Glyph v-if="needsInput" :path="GLYPHS.clockCircle" :size="11"/>
              <span v-else-if="job.state==='running'" class="co-spin"><Glyph :path="GLYPHS.loading" :size="11"/></span>
              <Glyph v-else-if="job.state==='done'" :path="GLYPHS.check" :size="11"/>
              <Glyph v-else-if="job.state==='failed'" :path="GLYPHS.warning" :size="11"/>
              <span v-else class="co-pipe-dot"/>
            </span>
            <span v-if="files" class="co-pipe-pill-files">{{files}} 文件</span>
          </button>
        </template>{{tip}}</NTooltip>
      </span>
    </div>
    <NTooltip v-if="round.mode==='parallel'"><template #trigger>
      <button class="btn btn-xs co-compare-toggle" :class="paired?'btn-subtle':'btn-ghost'" type="button" :aria-pressed="paired" @click="$emit('compare')">
        <Glyph :path="paired?GLYPHS.stack:GLYPHS.tabs" :size="12"/>{{paired?"纵向阅读":"并排对照"}}
      </button>
    </template>{{paired?"切换为纵向逐条阅读":"宽屏并排对照各位成员方案"}}</NTooltip>
  </div>
</template>
