<script setup lang="ts">
import {onBeforeUnmount,ref,shallowRef} from "vue";
import {NButton} from "naive-ui";
import type {CollabHost} from "../../plugins/collaboration";
const {page}=defineProps<{page:CollabHost["rolePage"]}>();
const state=shallowRef(page.read()),attempted=ref(false);
onBeforeUnmount(page.subscribe(()=>{state.value=page.read();}));
function retry(){attempted.value=true;page.retry();}
</script>
<template>
  <div class="co-settings-panel" data-widget="roles">
    <component v-if="state.phase==='ready'" :is="state.views"/>
    <div v-else-if="state.phase==='failed'" role="alert">
      <template v-if="attempted">重试后仍未加载角色库，其他协作设置可继续使用。</template>
      <template v-else>未能加载角色库。<NButton size="small" @click="retry">重试</NButton></template>
    </div>
    <div v-else role="status">正在载入角色库…</div>
  </div>
</template>
