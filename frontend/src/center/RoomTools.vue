<script setup lang="ts">
import {computed} from "vue";
import {NTooltip} from "naive-ui";
import {jobKeyOf,names,statusLabel,liveStageText,type Round} from "../../../client/src/components/collaboration/model";
import {childStatus,planStepDisplayStatus,visiblePlan} from "../../../client/src/components/collaboration/agentProgress";
import {collectChanges,shouldShowJobChanges} from "../../../client/src/components/collaboration/operations";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import Glyph from "../design/atoms/Glyph.vue";
import CollabAvatar from "../features/collaboration/CollabAvatar.vue";
import ToolCard from "./ToolCard.vue";
import type {CardPanel} from "./card";

const p=defineProps<{room:number;round:Round;root:string;en:boolean}>();
defineEmits<{jump:[id:string];inspect:[tab:"files"|"activity",path?:string]}>();
const options:CardPanel[]=[{key:"process",label:"本轮成员"},{key:"plan",label:"执行计划"},
  {key:"subagent",label:"子代理"},{key:"git",label:"本轮变更"}];
const jobs=computed(()=>p.round.jobs.map((j,i)=>({
  key:jobKeyOf(j,i),job:j,
  waiting:p.round.running&&(p.round.pending_list?.some(q=>q.agent===j.agent)||
    (p.round.pending&&(!p.round.pending.agent||p.round.pending.agent===j.agent))),
})));
const calls=computed(()=>jobs.value.reduce((n,j)=>n+(j.job.tools?.length??0),0));
const plans=computed(()=>jobs.value.flatMap(({job,key})=>visiblePlan(job).map((step,i)=>({
  ...step,index:i,key,agent:job.agent,display:planStepDisplayStatus(step.status,job.state,p.round),
}))));
const children=computed(()=>jobs.value.flatMap(({job,key})=>(job.subagents??[]).map(child=>({child,key,agent:job.agent}))));
const files=computed(()=>collectChanges([{...p.round,jobs:p.round.jobs.filter(shouldShowJobChanges)}],null,p.root));
const done=computed(()=>p.round.jobs.filter(j=>j.state==="done").length);
const ratio=computed(()=>done.value+"/"+p.round.jobs.length);
const summary=computed(()=>{
  const r=p.round,failed=r.jobs.filter(j=>j.state==="failed").length;
  const active=r.running?r.jobs.filter(j=>j.state==="running"):[];
  if(r.running&&r.stopping)return {stage:"stopping",caption:"正在停止"};
  if(r.running&&(r.pending||r.pending_list?.length))return {stage:"waiting",caption:"等你确认"};
  if(failed)return {stage:"failed",caption:failed+" 项失败"};
  if(!r.running)return done.value&&done.value===r.jobs.length?{stage:"done",caption:"全部完成"}:{stage:"stopped",caption:"未全部完成"};
  const j=active[0];
  return {stage:"running",caption:active.length>1?active.length+" 项进行中":j?(j.role_name||names[j.agent])+" · "+liveStageText(j.stage):"等待执行"};
});
const panels=computed(()=>{
  const stage=summary.value.stage;
  const out:CardPanel[]=[{...options[0],meta:ratio.value+" 完成",tone:stage==="running"?"run":stage==="done"?"done":undefined}];
  const finished=plans.value.filter(t=>t.status==="completed").length;
  if(plans.value.length)out.push({...options[1],meta:finished+" / "+plans.value.length,
    tone:finished===plans.value.length?"done":plans.value.some(t=>t.display==="running")?"run":undefined});
  const live=p.round.running&&!p.round.stopping?children.value.filter(c=>c.child.state==="running").length:0;
  if(children.value.length)out.push({...options[2],meta:live?live+" 执行中":children.value.length+" 个",tone:live?"run":undefined});
  if(files.value.length)out.push({...options[3],meta:files.value.length+" 个文件"});
  return out;
});
</script>

<template>
  <ToolCard :owner="-room" :panels="panels" :options="options" :en="en" :label="'展开会话工具，最新轮 '+summary.caption+'，已完成 '+ratio">
    <template #capsule="{compact}">
      <span class="tcard-ic co-round-dial" :data-stage="summary.stage">
        <Glyph v-if="summary.stage==='failed'||summary.stage==='waiting'" :path="summary.stage==='failed'?GLYPHS.warning:GLYPHS.clockCircle" :size="16"/>
        <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none" stroke-width="2" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" stroke="var(--border)"/>
          <circle cx="8" cy="8" r="6.5" stroke="currentColor" pathLength="100" transform="rotate(-90 8 8)" :stroke-dasharray="100*done/Math.max(1,jobs.length)+' 100'"/>
        </svg>
      </span>
      <template v-if="!compact">
        <span class="tcard-cap-text co-round-caption" :data-stage="summary.stage">{{summary.caption}}</span>
        <span class="tcard-cap-num co-round-ratio">{{ratio}}</span><Glyph path="M6 9l6 6 6-6" :size="12"/>
      </template>
    </template>
    <template #process>
      <button v-for="{job,key,waiting} in jobs" :key="key" class="btn btn-ghost btn-xs tcard-row tcard-row-btn" type="button" @click="$emit('jump',key)">
        <CollabAvatar :agent="job.agent"/><span class="tcard-row-text">{{job.role_name?job.role_name+" · ":""}}{{names[job.agent]}}</span>
        <span class="tcard-sec-meta">{{waiting?"等待确认":statusLabel[job.state]}}</span>
      </button>
      <button v-if="calls" type="button" class="btn btn-ghost btn-xs co-card-action" @click="$emit('inspect','activity')">查看 {{calls}} 次工具调用</button>
    </template>
    <template #plan>
      <NTooltip v-for="step in plans" :key="step.key+':'+step.index">
        <template #trigger>
          <button class="btn btn-ghost btn-xs tcard-row tcard-row-btn" type="button" @click="$emit('jump',step.key)">
            <span class="tcard-ic" :data-step="step.status"><Glyph :size="15" :class="{'co-spin':step.display==='running'}"
              :path="step.display==='done'?GLYPHS.check:step.display==='running'?GLYPHS.loading:step.display==='pending'?GLYPHS.clockCircle:GLYPHS.warning"/></span>
            <span class="tcard-row-text">{{step.step}}</span><CollabAvatar v-if="jobs.length>1" :agent="step.agent" :size="14"/>
          </button>
        </template>{{names[step.agent]}} · {{step.step}}
      </NTooltip>
    </template>
    <template #subagent>
      <button v-for="{child,key} in children" :key="key+':'+child.id" class="btn btn-ghost btn-xs tcard-row tcard-row-btn" type="button" @click="$emit('jump',key)">
        <Glyph :path="GLYPHS.deploymentUnit" :size="15"/><span class="tcard-row-text">{{child.title}}</span><span class="tcard-sec-meta">{{childStatus(child)}}</span>
      </button>
    </template>
    <template #git>
      <NTooltip v-for="file in files.slice(0,6)" :key="file.path">
        <template #trigger><button type="button" class="btn btn-ghost btn-xs tcard-row tcard-row-btn" @click="$emit('inspect','files',file.path)">
          <Glyph :path="GLYPHS.fileText" :size="15"/><span class="tcard-row-text">{{file.path.split('/').pop()}}</span>
        </button></template>{{file.path}} · {{file.agents.map(a=>names[a]).join("、")}}
      </NTooltip>
      <button type="button" class="btn btn-ghost btn-xs co-card-action" @click="$emit('inspect','files')">查看全部文件</button>
    </template>
  </ToolCard>
</template>
