<script setup lang="ts">
import WorkflowStepTrack from "./WorkflowStepTrack.vue";
import WorkflowStep from "./WorkflowStep.vue";
import type {Step} from "../../panels/Workflow";
defineProps<{items:Step[]}>();
</script>
<template><WorkflowStepTrack :items="items"/><ul class="wf-node-list" aria-label="步骤明细"><WorkflowStep v-for="step in items" :key="step.id" :step="step"/></ul></template>
