<script setup lang="ts">
import type {PlanStep} from "../../../../client/src/components/collaboration/model";
defineProps<{plan:PlanStep[];en:boolean}>();
</script>
<template><div v-if="plan.length" class="co-job-plan" role="region" :aria-label="en?'Member plan':'成员执行计划'"><div class="co-job-plan-head"><strong>{{en?'Execution plan':'执行计划'}}</strong><small>{{plan.filter(x=>x.status==='completed').length}}/{{plan.length}}</small></div>
<div v-for="(x,i) in plan" :key="i" class="co-job-plan-row" :data-status="x.status"><span aria-hidden="true">{{x.status==='completed'?'✓':x.status==='in_progress'?'◐':'○'}}</span><span>{{x.step}}</span></div></div></template>
