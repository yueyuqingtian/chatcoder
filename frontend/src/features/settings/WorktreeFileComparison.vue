<script setup lang="ts">
import {computed} from "vue";
import {NButton} from "naive-ui";
import type {ComparisonView} from "../../core/worktreeComparison";

const props=defineProps<{view:ComparisonView}>();
const emit=defineEmits<{close:[]}>();
const parts=computed(()=>{
  const data=props.view.result;
  if(data.kind!=="text")return [];
  const toMain=props.view.direction==="to_main";
  return [
    {label:"共同祖先",text:data.base},
    {label:toMain?"来源侧 · 工作树":"来源侧 · 主工作区",text:data.source},
    {label:toMain?"目标侧 · 主工作区":"目标侧 · 工作树",text:data.target},
  ];
});
</script>

<template>
  <section class="wt-file-compare" aria-label="已提交版本三方对照（只读）">
    <header>
      <div><strong>已提交版本三方对照（只读）</strong><code>{{view.path}}</code></div>
      <NButton size="small" @click="emit('close')">关闭三方对照</NButton>
    </header>
    <p>只对照已提交版本，不含未提交修改，不等于当前合并预览，也不会改动合并结果。</p>
    <p v-if="view.result.kind==='reading'" role="status">正在读取所选文件的已提交版本…</p>
    <p v-else-if="view.result.kind==='busy'" role="status">其他读取尚未结束，请稍后再次点选文件。</p>
    <p v-else-if="view.result.kind==='binary'" role="status">所选文件含二进制内容，不显示原文。</p>
    <p v-else-if="view.result.kind==='too-large'" role="status">所选文件超出三方显示上限，不展示截断原文。</p>
    <p v-else-if="view.result.kind==='invalid'" role="alert">无法核对三方内容的回执，未显示原文。</p>
    <p v-else-if="view.result.kind==='unavailable'" role="alert">当前服务无法提供此文件的只读三方内容。未尝试旧接口。</p>
    <div v-else class="wt-file-parts">
      <section v-for="part in parts" :key="part.label" :aria-label="part.label">
        <h4>{{part.label}}</h4>
        <p v-if="part.text===null">此提交中无此文件</p>
        <p v-else-if="part.text===''">空文件</p>
        <pre v-else :aria-label="part.label+'原文'" tabindex="0" v-text="part.text"/>
      </section>
    </div>
  </section>
</template>

<style scoped>
.wt-file-compare {display:grid;gap:8px;min-width:0;padding:10px;border:1px solid var(--border);border-radius:var(--r-md)}
.wt-file-compare header {display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:8px}
.wt-file-compare header>div {display:grid;gap:4px;min-width:0;overflow-wrap:anywhere}
.wt-file-compare p,.wt-file-compare h4 {margin:0}
.wt-file-parts {display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr))}
.wt-file-parts section {min-width:0;padding:8px;border:1px solid var(--border);border-radius:var(--r-sm)}
.wt-file-parts h4 {margin-block-end:6px}
.wt-file-parts pre {margin:0;min-width:0;max-height:16rem;overflow:auto;white-space:pre;tab-size:4;user-select:text}
</style>
