<script setup lang="ts">
import {ref,onScopeDispose} from "vue";
import {NButton} from "naive-ui";
import type {NativeScope} from "../../native/scope";
import {workflowPlannerAction} from "./workflowPlannerAction";
const p=defineProps<{scope:NativeScope;session:number;owns:()=>boolean;preset:()=>void}>();
const busy=ref(false),note=ref("");
let live=true;onScopeDispose(()=>{live=false;});
const ask=workflowPlannerAction({
  session:p.session, owns:()=>live&&p.owns(), send:()=>p.scope.adjustWorkflow,
  pending:v=>{if(live)busy.value=v;},
  notConfirmed:()=>{if(live&&p.owns())note.value="尚未确认规划请求。请核对当前会话。";},
});
</script>
<template>
  <div class="wf-starters">
    <NButton type="primary" size="small" :disabled="busy" @click="()=>{note='';void ask();}">让嗒嗒规划</NButton>
    <NButton size="small" @click="preset">从预设开始</NButton>
  </div>
  <p v-if="note" role="status">{{note}}</p>
</template>
