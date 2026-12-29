<script setup lang="ts">
import { computed } from "vue";
import { NButton, NInput, NCollapseTransition } from "naive-ui";
import type { Command, Scope } from "../../panels/Files";
import PassiveTip from "../../design/PassiveTip.vue";
import PrintGlyph from "../../design/PrintGlyph.vue";
import FilesMenuButton from "./FilesMenuButton.vue";
import "../../panels/files.css";

const props = defineProps<{
  root: string;
  remote: boolean;
  active: boolean;
  hidden: boolean;
  filter: string;
  extension: string;
  scope: Scope;
  newFile: () => void;
  newFolder: () => void;
  locate: () => void;
  hiddenItems: () => void;
  expand: () => void;
  collapse: () => void;
  refresh: () => void;
  openRoot: () => void;
  changeScope: (v: Scope) => void;
  changeExtension: (v: string) => void;
  changeFilter: (v: string) => void;
}>();

const isSearch = computed(() => props.scope !== "tree");

const moreOptions = computed<Command[]>(() => [
  { label: "显示隐藏项和忽略目录", active: props.hidden, use: props.hiddenItems },
  { label: "展开前三层", use: props.expand },
  { label: "全部折叠", use: props.collapse },
  { label: "刷新", use: props.refresh },
  { label: "打开项目目录", use: props.openRoot },
]);

const scopeOptions = computed<Command[]>(() => [
  { label: "过滤目录树", active: props.scope === "tree", use: () => props.changeScope("tree") },
  { label: "全库按路径搜索", active: props.scope === "path", use: () => props.changeScope("path") },
  { label: "全库按内容搜索", active: props.scope === "content", use: () => props.changeScope("content") },
]);

const placeholder = computed(() => {
  if (props.scope === "content") return "搜索全文…";
  if (props.scope === "path") return "搜索路径…";
  return "过滤文件…";
});

function onFilterKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Escape" && props.filter) {
    e.stopPropagation();
    props.changeFilter("");
  }
  if (e.key === "Enter" && props.filter.trim() && !isSearch.value) {
    e.preventDefault();
    props.changeScope("path");
  }
}
</script>

<template>
  <div class="wb-file-search">
    <div class="ft-tree-head">
      <PassiveTip :label="root || '未关联项目'">
        <span class="ft-root">{{ remote ? "搜索结果" : "项目文件" }}</span>
      </PassiveTip>
      <div class="ft-actions">
        <PassiveTip label="新建文件">
          <NButton
            quaternary
            size="tiny"
            :disabled="!root"
            aria-label="新建文件"
            @click="newFile"
          >
            <PrintGlyph name="" :size="16" fallback="M12 21H5V3h9l5 5v4M14 3v5h5M18 14v8M14 18h8" />
          </NButton>
        </PassiveTip>
        <PassiveTip label="新建文件夹">
          <NButton
            quaternary
            size="tiny"
            :disabled="!root"
            aria-label="新建文件夹"
            @click="newFolder"
          >
            <PrintGlyph name="" :size="16" fallback="M12 20H3V5h6l2 3h10v5M18 14v8M14 18h8" />
          </NButton>
        </PassiveTip>
        <PassiveTip label="定位当前文件">
          <NButton
            quaternary
            size="tiny"
            :disabled="!active"
            aria-label="定位当前文件"
            @click="locate"
          >
            <PrintGlyph name="" :size="16" fallback="M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0M12 2v5m0 10v5M2 12h5m10 0h5M12 12h.2" />
          </NButton>
        </PassiveTip>
        <FilesMenuButton label="更多文件操作" :options="moreOptions" :disabled="!root" />
      </div>
    </div>

    <div class="ft-search">
      <NInput
        class="ft-filter-input"
        size="small"
        clearable
        :value="filter"
        :placeholder="placeholder"
        :input-props="{ 'aria-label': '搜索文件', spellcheck: false }"
        @update:value="changeFilter"
        @keydown="onFilterKeydown"
      >
        <template #prefix>
          <PrintGlyph name="search" :size="14" />
        </template>
      </NInput>
      <FilesMenuButton
        label="搜索范围"
        :options="scopeOptions"
        path="M3 5h18M6 12h12M9 19h6"
        :active="isSearch"
      />
    </div>

    <NCollapseTransition :show="isSearch"><div class="ft-search wb-file-scope">
      <NInput
        size="small"
        :value="extension"
        :input-props="{ 'aria-label': '扩展名过滤' }"
        placeholder="限定扩展名（如 ts）"
        @update:value="changeExtension"
      />
    </div></NCollapseTransition>
  </div>
</template>
