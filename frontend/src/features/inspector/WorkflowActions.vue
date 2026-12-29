<script setup lang="ts">
import {computed} from "vue";
import type {ActionMenu} from "../../core/workflowControls";
import GitMoreMenu from "./GitMoreMenu.vue";
const props=withDefaults(defineProps<{view:ActionMenu;label?:string}>(),{label:"工作流操作"});
const standard=computed(()=>props.view.items.filter(item=>item.variant!=="danger-ghost"));
const danger=computed(()=>props.view.items.filter(item=>item.variant==="danger-ghost").map(item=>({
  label:item.label+"…",danger:true,use:()=>{if(!props.view.busy)item.onClick();},
})));
</script>
<template>
  <div class="wf-actions" role="group" :aria-label="label" data-workflow-actions="vue" :aria-busy="view.busy?'true':undefined">
    <button v-for="item in standard" :key="item.key" type="button" class="btn"
      :class="[view.small?'btn-xs':'btn-sm',item.variant==='primary'?'btn-primary':'btn-secondary']"
      :disabled="view.busy" :data-workflow-action="item.key" @click="!view.busy&&item.onClick()">{{item.label}}</button>
    <GitMoreMenu v-if="danger.length" :label="label+'的更多操作'" :disabled="view.busy" :items="danger"/>
  </div>
</template>
<style scoped>
.wf-actions[role=group] { display:flex; flex-wrap:wrap; gap:4px; align-items:center; }
</style>
