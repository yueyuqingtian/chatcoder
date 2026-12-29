<script setup lang="ts">
import type {ChildLine} from "./childHistorySurface";
import PromptBubble from "../../native-stream/PromptBubble.vue";
import {CopyText} from "../../native-stream/markup";
defineProps<{line:ChildLine;child:number;en:boolean}>();
</script>
<template>
  <section  class="turn-item turn-item-user ntr-user">
    <PromptBubble :identity="child+':'+line.id" :text="line.text" :history-files="line.files"/>
    <!-- 与主消息同一真实复制动作及占位；历史会话不挂回滚或重试。 -->
    <div class="msg-actions scope-user" :data-owner="line.id" data-actions="vue"><div class="msg-action-buttons" role="group" :aria-label="en?'Message actions':'消息操作'"><CopyText :text="line.text" :en="en"/></div></div>
  </section>
</template>
<style scoped>
.turn-item-user{display:flex;flex-direction:column;align-items:flex-end}
.turn-item-user .msg-actions{margin-top:1px;opacity:0;pointer-events:none;transition:opacity var(--dur-2) var(--ease-standard)}
.turn-item-user:hover .msg-actions,.turn-item-user:focus-within .msg-actions{opacity:1;pointer-events:auto}
</style>
