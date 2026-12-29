<script setup lang="ts">
import {NModal} from "naive-ui";
defineProps<{dialog:boolean;en:boolean}>();
const emit=defineEmits<{close:[]}>();
</script>
<template>
  <NModal v-if="dialog" :show="true" preset="card" role="dialog" aria-modal="true"
    class="room-member-dialog" :title="en?'Collaboration workbench':'协作工作台'" :closable="true"
    :style="{width:'min(460px,calc(100vw - 32px))'}" @update:show="value=>{if(!value)emit('close')}">
    <div class="room-member-dialog-body"><slot/></div>
  </NModal>
  <slot v-else/>
</template>
<style scoped>
/* 同一门户切签共用高度；低窗给标题、底边和外侧留白预留空间，细项仍由内栏滚动。 */
.room-member-dialog-body{
  display:flex;min-width:0;min-height:0;overflow:hidden;line-height:1.6;
  block-size:min(70dvh,max(0px,calc(100dvh - 112px)));
}
</style>

<style>
/* 只设协作工作台门户内容的横向留白；Naive 其它对话框及本门户标题不变。 */
.room-member-dialog.n-card > .n-card-content {padding-inline:12px}

/* Naive UI 将窄窗工作台传送到应用壳外，单独限制到这个对话框及其内容插槽。 */
@media (forced-colors: none) {
  :root[data-theme="dark"][data-world="graphite"][data-glass="off"] .room-member-dialog.n-card {
    background-color: var(--graphite-center-canvas);
  }
  :root[data-theme="dark"][data-world="graphite"][data-glass="off"]
  .room-member-dialog .room-member-dialog-body > aside.co-rwb.co-wb.in-room-dialog {
    --bg-panel: var(--graphite-center-canvas);
    --color-panel: var(--graphite-center-canvas);
    --wb-tile: var(--graphite-center-activity);
    background-color: var(--bg-panel);
  }
}
</style>
