<script setup lang="ts">
import { computed, ref } from "vue";
import { NModal } from "naive-ui";
import CodeAction from "./CodeAction.vue";
const props = defineProps<{ svg?: string; html?: string; en?:boolean }>();
const emit = defineEmits<{source:[]}>();
const expanded = ref(false);
const percent = ref(100);
const heading = computed(()=>props.svg ? (props.en?"Diagram":"流程图") : (props.en?"Interactive preview":"交互预览"));
// plan-ui06-1 隔离消息内的页面，只放行内联脚本、样式与内嵌资源。
const doc = computed(()=>`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'">` + (props.html || ""));
function save(){
  if(!props.svg)return;
  const url=URL.createObjectURL(new Blob([props.svg],{type:"image/svg+xml;charset=utf-8"}));
  const link=document.createElement("a");
  link.href=url;
  link.download="diagram-"+Date.now()+".svg";
  link.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),2000);
}
</script>
<template>
  <div class="ntr-code-head">
    <span>{{ heading }}</span>
    <div class="preview-tools">
      <template v-if="svg">
        <CodeAction icon="minus" :label="en?'Zoom out':'缩小'" :disabled="percent<=50" @click="percent-=10"/>
        <button type="button" class="btn btn-ghost btn-xs" :aria-label="en?'Reset':'重置缩放'" @click="percent=100">{{percent}}%</button>
        <CodeAction icon="plus" :label="en?'Zoom in':'放大'" :disabled="percent>=200" @click="percent+=10"/>
        <CodeAction icon="download" :label="en?'Export SVG':'导出 SVG'" @click="save"/>
      </template>
      <CodeAction icon="fullscreen" :label="en?'Expand':'大窗预览'" @click="expanded=true"/>
      <CodeAction icon="code" :label="en?'Source':'查看源码'" @click="emit('source')"/>
      <slot/>
    </div>
  </div>
  <div v-if="svg" class="diagram-stage" @dblclick="percent=100"><div :style="{width:percent+'%'}" v-html="svg"/></div>
  <iframe v-else class="preview-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" :aria-label="heading" :srcdoc="doc"/>
  <NModal v-model:show="expanded" preset="card" :title="heading" :style="{width:'min(1120px,94vw)'}">
    <template #header-extra>
      <div class="preview-tools">
        <template v-if="svg">
          <CodeAction icon="minus" :label="en?'Zoom out':'缩小'" :disabled="percent<=50" @click="percent-=10"/>
          <button type="button" class="btn btn-ghost btn-xs" :aria-label="en?'Reset':'重置缩放'" @click="percent=100">{{percent}}%</button>
          <CodeAction icon="plus" :label="en?'Zoom in':'放大'" :disabled="percent>=200" @click="percent+=10"/>
          <CodeAction icon="download" :label="en?'Export SVG':'导出 SVG'" @click="save"/>
        </template>
        <CodeAction icon="code" :label="en?'Source':'查看源码'" @click="expanded=false; emit('source')"/>
      </div>
    </template>
    <div v-if="svg" class="diagram-stage big" @dblclick="percent=100"><div :style="{width:percent+'%'}" v-html="svg"/></div>
    <iframe v-else class="preview-frame big" sandbox="allow-scripts" referrerpolicy="no-referrer" :aria-label="heading" :srcdoc="doc"/>
  </NModal>
</template>
<style scoped>
.preview-tools,.ntr-code-head{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.preview-tools{margin-inline-start:auto;font-variant-numeric:tabular-nums}
.diagram-stage{overflow:auto;padding:12px;max-height:55vh}
.diagram-stage>div{margin:auto}
.diagram-stage :deep(svg){display:block;width:100%!important;margin:auto;height:auto;max-width:none!important}
.preview-frame{display:block;border:0;width:100%;height:min(420px,50vh);background:white}
.big{height:72vh;max-height:72vh}
</style>
