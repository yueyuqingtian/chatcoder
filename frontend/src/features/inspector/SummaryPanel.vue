<script setup lang="ts">
import {NButton} from "naive-ui";
import {toolProps} from "../../native-inspector/link";
import {useSummaryPanel} from "../../native-inspector/summary";
import TaskSummaryView from "./TaskSummaryView.vue";
// 数据订阅绑定到当前会话；纯切换子页不会触发写入。
const props=defineProps(toolProps);const {state,partial,request,viewId,refs,act}=useSummaryPanel(props);
</script>
<template><div class="wb-panel-root ni-summary"><div v-if="state.failed||partial" class="ni-notice" role="status">
  {{partial?"部分数据未能载入。":"摘要读取失败。"}} <NButton quaternary size="small" @click="request">重新读取</NButton>
  </div><TaskSummaryView :key="viewId" :view-id="viewId" :data="{...state,loadedReferences:props.owner.sessionId==null?undefined:refs}" :act="act"/></div></template>
