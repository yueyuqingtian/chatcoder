<script setup lang="ts">
import { ref,onErrorCaptured } from "vue";
import { NButton } from "naive-ui";
const {en=false, fromGeneral=false}=defineProps<{en?:boolean;fromGeneral?:boolean}>();
const emit=defineEmits<{navigate:[]}>();
// 浏览器会缓存失败的模块。只切换页面，不假装能重试同一模块，也不重载整窗丢失草稿。
const failed=ref(false);
onErrorCaptured(()=>{failed.value=true;return false;});
</script>
<template>
  <div v-if="failed" role="alert" data-native-failure="settings">
    <p>{{ en ? 'This settings page could not open. Other pages are still available.' : '此设置页未能打开，其他设置仍可使用。' }}</p>
    <p>{{ en ? 'If the problem persists, save your work before reopening the app.' : '若问题持续，请先保存工作，再重新打开应用。' }}</p>
    <NButton @click="emit('navigate')">{{ fromGeneral ? (en ? 'Open Appearance' : '打开外观设置') : (en ? 'Open General' : '打开常规设置') }}</NButton>
  </div>
  <slot v-else/>
</template>
