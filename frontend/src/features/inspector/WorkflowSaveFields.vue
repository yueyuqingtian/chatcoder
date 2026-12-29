<script setup lang="ts">
import {NInput} from "naive-ui";import type {DraftFields} from "../../core/workflowDrafts";defineProps<{v:DraftFields}>();const count=(s:string)=>Array.from(s.trim()).length;
</script>
<template><div class="wf-template-form" data-workflow-template="vue">
  <div class="wf-gate-field"><div class="wf-gate-field-label">名称<span class="wf-count" :class="{'wf-count-over':count(v.name)>80}">{{count(v.name)}} / 80</span></div>
    <NInput :value="v.name" :disabled="v.busy" :input-props="{'aria-label':'名称','aria-required':'true'}" placeholder="例如：后端接口改造" @update:value="v.rename"/></div>
  <div class="wf-gate-field"><div class="wf-gate-field-label">说明（可选）<span class="wf-count" :class="{'wf-count-over':count(v.note)>300}">{{count(v.note)}} / 300</span></div>
    <NInput type="textarea" :rows="2" :value="v.note" :disabled="v.busy" :input-props="{'aria-label':'说明（可选）'}" placeholder="这套步骤适合什么样的任务" @update:value="v.describe"/></div>
  <span v-if="v.error" class="wf-catalog-error" role="alert">{{v.error}}</span>
</div></template>
