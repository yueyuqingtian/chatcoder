<script setup lang="ts">
/** 全局确认对话框（挂载于 Workbench 单例，支持异步锁定与焦点归还）。 */
import { NButton, NModal } from "naive-ui";
import { activeConfirm, confirmBusy, resolveConfirm } from "./confirmStore";
</script>

<template>
  <NModal
    :show="!!activeConfirm"
    preset="card"
    :title="activeConfirm?.title || '请确认'"
    style="width: min(432px, 92vw); border-radius: var(--r-pop)"
    :closable="!confirmBusy"
    :mask-closable="!confirmBusy"
    :close-on-esc="!confirmBusy"
    @update:show="v => { if (!v && !confirmBusy) resolveConfirm(false); }"
  >
    <p class="cc-confirm-msg">{{ activeConfirm?.message }}</p>
    <template #footer>
      <div class="cc-dialog-actions">
        <NButton size="small" quaternary :disabled="confirmBusy" @click="resolveConfirm(false)">{{ activeConfirm?.cancelText || "取消" }}</NButton>
        <NButton size="small" :loading="confirmBusy" :disabled="confirmBusy" :type="activeConfirm?.danger ? 'error' : 'primary'" @click="resolveConfirm(true)">
          {{ confirmBusy ? (activeConfirm?.busyLabel || "处理中…") : (activeConfirm?.confirmText || "确认") }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.cc-confirm-msg { margin: 0; font-size: 13.5px; line-height: 1.6; color: var(--text-1); overflow-wrap: anywhere; }
</style>
