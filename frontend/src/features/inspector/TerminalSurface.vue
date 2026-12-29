<script setup lang="ts">
import { NButton } from "naive-ui";
import NativeEmpty from "./NativeEmpty.vue";
import "../../panels/native.css";

defineProps<{
  ready: boolean;
  denied?: string | null;
  error: string | null;
  attach: (el: unknown) => void;
  retry: () => void;
}>();
</script>

<template>
  <NativeEmpty
    v-if="!ready"
    icon="desktop"
    heading="终端需要桌面版环境"
    body="在桌面版应用中可以直接使用内置终端。"
  />
  <NativeEmpty
    v-else-if="denied"
    icon="desktop"
    heading="内置终端暂不可用"
    :body="denied"
  />
  <div v-else class="terminal-wrap">
    <div :ref="attach" class="terminal-xterm" />
    <div v-if="error" class="terminal-error-overlay" role="alert">
      <div class="terminal-error-msg">终端启动失败：{{ error }}</div>
      <NButton size="small" @click="retry">重试</NButton>
    </div>
  </div>
</template>
