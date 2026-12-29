<script setup lang="ts">
import {computed} from "vue";
import {NButton,NTag} from "naive-ui";

import type {Header} from "../../panels/Workflow";
const props=defineProps<{v:Header}>(),pct=computed(()=>props.v.budget>0?Math.min(100,Math.max(0,Math.round(props.v.used/props.v.budget*100))):0);
const tone=computed(()=>{const t=props.v.badge.tone;return t==="danger"?"error":t==="warning"?"warning":t==="success"?"success":t==="info"?"info":"default";});
const tokens=(n:number)=>n>=10000?(n/10000).toFixed(1)+" 万":n.toLocaleString("zh-CN");
</script>
<template>
  <div class="wf-detail-top"><NButton size="tiny" quaternary @click="v.back">返回列表</NButton>
    <span class="wf-detail-top-end"><span v-if="v.saved" class="wf-saved-hint" role="status" data-template-readback="verified">已核对模板「{{v.saved}}」</span><NButton size="tiny" quaternary :disabled="!v.enabled" @click="v.save">存为模板</NButton></span></div>
  <header class="wf-detail-head"><div class="wf-detail-titles"><h3 class="wf-detail-title">{{v.title||"未命名工作流"}}</h3><div class="wf-detail-meta">{{v.stats}}</div></div><NTag size="small" :type="tone" :bordered="v.badge.variant==='outline'" round>{{v.badge.label}}</NTag></header>
  <details v-if="v.goal" class="wf-detail-goal"><summary>目标</summary><p>{{v.goal}}</p></details>
  <div v-if="v.budget>0" class="wf-budget" :data-over="v.used>=v.budget?'true':undefined"><span class="wf-budget-text">token {{tokens(v.used)}} / 预算 {{tokens(v.budget)}}</span><span class="wf-budget-bar" role="progressbar" aria-label="Token 预算" :aria-valuemin="0" :aria-valuemax="100" :aria-valuenow="pct" :aria-valuetext="tokens(v.used)+' / '+tokens(v.budget)"><span class="wf-budget-fill" :style="{width:pct+'%'}"/></span></div>
  <p class="wf-detail-note" aria-live="polite">{{v.note}}</p><p v-if="v.rationale" class="wf-detail-rationale">{{v.rationale}}</p>
</template>
