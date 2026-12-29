<script setup lang="ts">
import {onErrorCaptured,ref,watch} from "vue";
import {NButton} from "naive-ui";

const props=defineProps<{area:string;en?:boolean;overlay?:boolean}>();
const attempts=ref(0),failed=ref(false),dismissed=ref(false);
// 可选入口失败不能冒泡给 App 的核心启动回退；仅卸载故障子树，不重置会话、编辑器或相邻工具。
onErrorCaptured(()=>{failed.value=true;return false;});
watch(()=>props.area,()=>{failed.value=false;dismissed.value=false;attempts.value=0;});
function retry(){attempts.value++;failed.value=false;}
</script>
<template>
  <div v-if="failed&&!dismissed" role="alert" :data-surface-failure="area" :class="['surface-error',{overlay}]">
    <p>{{en?'This feature is unavailable. Other work is unaffected.':'此功能暂时无法加载，其他操作不受影响。'}}</p>
    <p v-if="attempts">{{en?'If this continues, save your work and restart the app.':'如果仍无法加载，请先保存工作再重启应用。'}}</p>
    <div class="surface-error-actions">
      <NButton size="small" @click="retry">{{en?'Retry':'重新载入'}}</NButton>
      <NButton v-if="overlay" quaternary size="small" @click="dismissed=true">{{en?'Close':'关闭'}}</NButton>
    </div>
  </div>
  <slot v-else-if="!dismissed"/>
</template>
<style scoped>
.surface-error {padding:16px;min-width:0;max-height:100%;overflow:auto;overflow-wrap:anywhere;font-size:var(--ui-font-size);line-height:1.6}
.surface-error p {margin:0 0 12px}
.surface-error-actions {display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.overlay {position:absolute;z-index:20;inset:auto 12px 12px auto;background:var(--bg-panel);border-radius:var(--radius-md);max-width:min(24em,94vw)}
</style>
