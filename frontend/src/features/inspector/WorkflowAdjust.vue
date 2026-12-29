<script setup lang="ts">
import {NInput} from "naive-ui";import type {Adjustment} from "../../core/workflowControls";defineProps<{view:Adjustment}>();
</script>
<template><div class="wf-adjust" data-adjustment="vue"><p class="wf-adjust-lead">说明想怎么修改。提交后，嗒嗒会按新要求重新规划，这一版计划将标为已调整。</p>
  <NInput type="textarea" :value="view.text" autofocus :disabled="view.sending" :rows="4" placeholder="例如：将联调拆为两步，先做页面，再接服务。" :input-props="{'aria-label':'调整要求'}" @update:value="view.change"/>
  <p v-if="view.failed" class="wf-adjust-error" role="alert">暂时无法确认提交结果。已保留说明，请先核对当前会话和消息队列。</p>
</div></template>
