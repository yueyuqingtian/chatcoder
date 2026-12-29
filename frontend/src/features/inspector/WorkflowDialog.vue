<script setup lang="ts">
import {NModal,NButton,NInput} from "naive-ui";
import type {WorkflowDialogView} from "../../native-inspector/workflows";
import WorkflowFileReview from "./WorkflowFileReview.vue";
import WorkflowSaveFields from "./WorkflowSaveFields.vue";
defineProps<{v:WorkflowDialogView}>();
</script>
<template><NModal show preset="card" class="ni-flow-modal" :mask-closable="false" :closable="!v.busy" :close-on-esc="!v.busy" :style="{width:'min(620px,94vw)'}" :title="v.title" @update:show="q=>{if(!q)v.close()}">
  <WorkflowFileReview v-if="v.files" :view="v.files"/><template v-else>
    <p v-if="v.body">{{v.body}}</p><WorkflowSaveFields v-if="v.save" :v="v.save"/>
    <template v-if="v.adjust"><NInput type="textarea" autofocus :rows="4" :input-props="{'aria-label':'调整要求'}" :value="v.adjust.note" :disabled="v.busy" @update:value="v.adjust.change"/>
      <p class="ni-flow-body">请调整刚才的工作流计划：{{v.adjust.note.trim()}}</p></template>
  </template><p v-if="v.warning" role="alert">{{v.warning}}</p>
  <template #footer><NButton quaternary size="small" :disabled="v.busy" @click="v.close">{{v.files?"返回":"取消"}}</NButton>
    <NButton v-if="v.files?.local" quaternary size="small" :disabled="v.busy||v.invalid" @click="v.submit(true)">在共享目录执行</NButton>
    <NButton :type="v.danger?'error':'primary'" :loading="v.busy" :disabled="!!v.validation||v.busy||v.invalid" @click="v.submit()">{{v.label}}</NButton>
  </template>
</NModal></template>
