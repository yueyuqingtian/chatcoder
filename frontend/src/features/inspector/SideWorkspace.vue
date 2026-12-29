<script setup lang="ts">
import {toolProps} from "../../native-inspector/link";
import DadaMascot from "../../design/DadaMascot.vue";
import SideSession from "./SideSession.vue";
const p=defineProps(toolProps);
</script>
<template>
  <SideSession v-if="p.owner.sessionId" :key="'parent:'+p.owner.sessionId" v-bind="p"/>
  <div v-else class="sd-empty wb-side-empty"><DadaMascot :size="56" variant="sketch"/><strong>先选择一个会话</strong><p>侧边对话属于某个主会话，选中会话后即可开启。</p></div>
</template>
