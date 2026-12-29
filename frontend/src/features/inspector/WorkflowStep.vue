<script setup lang="ts">
import {computed,ref,watch} from "vue";
import FoldSection from "./FoldSection.vue";
import {NButton} from "naive-ui";
import type {Step,Attempt} from "../../panels/Workflow";
import WorkflowStatusIcon from "./WorkflowStatusIcon.vue";
import Glyph from "../../design/atoms/Glyph.vue";
const p=defineProps<{step:Step}>(),history=ref(false),rounds=ref(false),failed=ref(false),attempts=ref<Attempt[]|null>(null),retry=ref(0);
watch(()=>history.value?[p.step.tries,p.step.state,retry.value].join(":"):null,async(active,_,clear)=>{if(!active)return;let current=true;clear(()=>current=false);attempts.value=null;failed.value=false;try{const r=await p.step.load();if(current)attempts.value=r;}catch{if(current)failed.value=true;}});
const last=computed(()=>p.step.rounds.at(-1));
</script>
<template><li class="wf-node-row" :data-status="step.track?.tone??step.state">
  <component :is="step.open?'button':'div'" :type="step.open?'button':undefined" class="wf-node-btn" :class="{'is-static':!step.open}" @click="step.open?.()">
    <span class="wf-node-ic"><WorkflowStatusIcon :tone="step.track?.tone??step.state" :label="step.status"/></span><span class="wf-node-main"><span class="wf-node-title">{{step.title}}</span><span class="wf-node-sub">{{step.subtitle}}</span></span><span class="wf-node-status">{{step.status}}</span>
  </component><div v-if="step.reason" class="wf-node-reason">{{step.reason}}</div>
  <div v-if="step.observation" class="wf-node-reason" data-review-disposition="observation_only"><strong>只读评估 · {{step.observation.label}}</strong><span v-if="step.observation.issues>0"> · {{step.observation.issues}} 个问题</span><div v-if="step.observation.summary">{{step.observation.summary}}</div></div>
  <div v-if="last" class="wf-rounds"><button type="button" class="wf-attempts-toggle" :aria-expanded="rounds" @click="rounds=!rounds"><Glyph :size="13" path="m6 9 6 6 6-6"/>{{rounds?"收起评估记录":"评估记录 · "+step.rounds.length+" 轮 · 最近："+last.label}}</button>
    <FoldSection :show="rounds"><ol class="wf-rounds-list" aria-label="评估记录"><li v-for="r in step.rounds" :key="r.no" class="wf-round"><span class="wf-round-head">第 {{r.no}} 轮 · {{r.issues?r.issues+" 个问题":"无问题"}}{{r.failed?" · 检查未通过":""}}<span class="wf-round-outcome" :data-outcome="r.outcome">{{r.label}}</span></span>
      <span v-if="r.summary" class="wf-round-summary">{{r.summary}}</span><span v-if="r.note" class="wf-round-note">你的说明：{{r.note}}</span></li></ol></FoldSection></div>
  <button v-if="step.tries>0" type="button" class="wf-attempts-toggle" :aria-expanded="history" @click="history=!history"><Glyph :size="13" path="m6 9 6 6 6-6"/>{{history?"收起尝试记录":"尝试记录 · "+step.tries+" 次"}}</button>
  <FoldSection :show="history"><div v-if="failed" class="wf-attempts-state" role="status">记录读取失败<NButton size="small" quaternary @click="retry++">重试</NButton></div>
    <div v-else-if="!attempts?.length" class="wf-attempts-state" role="status">{{attempts?"暂无记录":"正在读取…"}}</div>
    <ol v-else class="wf-attempts" aria-label="尝试记录"><li v-for="a in attempts" :key="a.no" class="wf-attempt" :data-status="a.status"><span class="wf-attempt-head">{{a.heading}}</span><span class="wf-attempt-time">{{a.date}}</span><span v-if="a.reason" class="wf-attempt-reason">{{a.reason}}</span></li></ol></FoldSection>
</li></template>
