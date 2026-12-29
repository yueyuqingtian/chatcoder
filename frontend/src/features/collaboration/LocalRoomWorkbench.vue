<script setup lang="ts">
import {NButton,NCheckbox,NInput} from "naive-ui";
defineProps<{text:string;picked:boolean;busy:boolean;notice:string;en:boolean}>();
defineEmits<{change:[string];choose:[boolean];close:[];send:[MouseEvent]}>();
</script>

<template>
  <footer class="co-shell-note co-shell-toolbar-gap local-room-workbench" aria-label="ChatCoder">
    <p>{{en?"Standard workspace · ChatCoder local text":"普通工作台 · ChatCoder 本机纯文本"}}</p>
    <NInput type="textarea" :autosize="{minRows:2,maxRows:5}" :maxlength="40000"
      :disabled="busy" :value="text" :placeholder="en?'Write a new text message':'输入一条新的纯文本消息'"
      :input-props="{'aria-label':en?'New local text message':'本机协作纯文本新消息'}" @update:value="$emit('change',$event)"/>
    <div class="local-room-actions">
      <NCheckbox :checked="picked" :disabled="busy" @update:checked="$emit('choose',$event)">{{en?"Send to ChatCoder":"发给 ChatCoder"}}</NCheckbox>
      <NButton size="small" quaternary @click="$emit('close')">{{en?"Return to read-only":"返回只读"}}</NButton>
      <NButton size="small" type="primary" :loading="busy" :disabled="busy||!picked||!text.trim()"
        @click="$emit('send',$event)">{{en?"Send":"发送"}}</NButton>
    </div>
    <span v-if="notice" role="status">{{notice}}</span>
  </footer>
</template>

<style scoped>
.local-room-workbench {display:grid;grid-template-columns:minmax(0,1fr);align-items:start}
.local-room-workbench p {margin:0}
.local-room-actions {display:flex;align-items:center;flex-wrap:wrap;gap:var(--sp-2)}
.local-room-actions :first-child {margin-inline-end:auto}
</style>
