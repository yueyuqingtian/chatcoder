<script setup lang="ts">
import {NButton,NSpin} from "naive-ui";
import type {DraftNotice} from "../../core/workflowDrafts";defineProps<{v:DraftNotice}>();
</script>
<template><div class="wf-note-view" :data-state="v.tone??'plain'"><NSpin v-if="v.tone==='loading'" :size="18" aria-hidden="true"/><strong :role="v.tone==='error'?'alert':'status'">{{v.text}}</strong><span v-if="v.detail">{{v.detail}}</span><NButton v-if="v.action" size="small" @click="v.action.run">{{v.action.label}}</NButton></div></template>
