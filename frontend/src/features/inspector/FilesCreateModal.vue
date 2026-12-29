<script setup lang="ts">
import { NButton, NInput, NModal } from "naive-ui";
import "../../panels/files.css";

const props = defineProps<{
  title: string;
  parent: string;
  value: string;
  busy: boolean;
  error: string;
  cancel: () => void;
  save: () => void;
  change: (value: string) => void;
}>();

function onUpdateShow(v: boolean) {
  if (!v && !props.busy) props.cancel();
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
    e.stopPropagation();
    e.preventDefault();
    if (!props.busy) props.save();
  }
}
</script>

<template>
  <NModal
    :show="true"
    preset="card"
    class="wb-file-modal"
    :title="title"
    :style="{ width: 'min(460px,93vw)' }"
    :mask-closable="false"
    :closable="!busy"
    :close-on-esc="!busy"
    @update:show="onUpdateShow"
  >
    <div class="wb-file-create">
      <small>{{ parent }}</small>
      <NInput
        :value="value"
        autofocus
        :input-props="{ 'aria-label': '名称' }"
        placeholder="输入名称或相对路径"
        :status="error ? 'error' : undefined"
        :disabled="busy"
        @update:value="change"
        @keydown="onKeydown"
      />
      <div v-if="error" role="alert" class="resource-notice">{{ error }}</div>
      <div class="wb-setting-actions">
        <NButton size="small" :disabled="busy" @click="cancel">取消</NButton>
        <NButton size="small" type="primary" :disabled="busy || !value.trim()" @click="save">确认</NButton>
      </div>
    </div>
  </NModal>
</template>
