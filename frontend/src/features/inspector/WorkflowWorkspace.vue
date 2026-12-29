<script setup lang="ts">
import {toolProps} from "../../native-inspector/link";
import WorkflowSession from "./WorkflowSession.vue";
const p=defineProps(toolProps);
</script>
<template><WorkflowSession v-if="p.owner.sessionId" :key="p.owner.sessionId" v-bind="p"/><p v-else class="ni-notice">打开会话后可查看工作流。</p></template>
