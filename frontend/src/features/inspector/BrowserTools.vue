<script setup lang="ts">
import {computed} from "vue";
import {NButton,NDropdown} from "naive-ui";
import BrowserAtomButton from "./BrowserAtomButton.vue";import Glyph from "../../design/atoms/Glyph.vue";
import type {ToolProps} from "../../native-inspector/browser";
const p=defineProps<{v:ToolProps}>();
const menus=computed(()=>[{label:"截图标注",path:"M2 7h5l2-3h6l2 3h5v13H2ZM16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0",disabled:p.v.capture||!p.v.addressed||!p.v.desktop,busy:p.v.capture,
  options:[{label:"标注当前视口",action:p.v.viewport},{label:"标注整页长图",action:p.v.all},{label:"框选区域",action:p.v.region},{label:"直接添加视口截图到对话",action:p.v.composer,disabled:!p.v.attach||p.v.imageAttachment===false}]},
  {label:"网页 AI 操作",path:"M9 3c0 6-3 9-7 9 4 0 7 3 7 9 0-6 3-9 7-9-4 0-7-3-7-9ZM18 2v7M15 5h6",disabled:!p.v.attach||p.v.capture,busy:false,
  options:[{label:"分析当前页面",action:p.v.analyse},{label:"诊断页面报错",action:p.v.diagnose},{label:"连续标注多个元素",action:p.v.multi}]}]);
</script>
<template><BrowserAtomButton :label="v.selecting?'退出标注（Esc）':'选择网页元素并标注'" path="M4 10a8 8 0 1 1 0 4M2 12h7m6 0h7M12 2v7m0 6v7" :disabled="!v.attach" :pressed="v.selecting" @activate="v.toggle"/>
  <NDropdown v-for="m in menus" :key="m.label" trigger="click" placement="bottom-end" scrollable :disabled="m.disabled" :style="{maxWidth:'min(440px,90vw)',maxHeight:'min(65vh,480px)'}"
    :options="m.options.map((item,key)=>({label:item.label,key,disabled:'disabled' in item&&item.disabled}))" @select="i=>{const item=m.options[i];if(item&&!m.disabled&&!('disabled' in item&&item.disabled))item.action()}">
    <NButton size="tiny" quaternary circle :disabled="m.disabled" :loading="m.busy" :aria-label="m.label" aria-haspopup="menu"><Glyph :size="14" :path="m.path"/></NButton>
  </NDropdown><span class="bp-download-slot"><BrowserAtomButton label="下载" path="M12 3v13m-6-6 6 6 6-6M4 19v2h16v-2" :disabled="!v.desktop" @activate="v.downloads"/><span v-if="v.fresh" class="bp-download-dot" aria-label="有新的下载"/></span>
</template>
