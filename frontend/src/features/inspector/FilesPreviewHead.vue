<script setup lang="ts">
import { nextTick, ref, watch, type VNode } from "vue";
import { NButton } from "naive-ui";
import type { Command } from "../../panels/Files";
import PassiveTip from "../../design/PassiveTip.vue";
import {fileGlyph} from "../../../../client/src/plugins/fileGlyph";
import PrintGlyph from "../../design/PrintGlyph.vue";
import FilesMenuButton from "./FilesMenuButton.vue";
import "../../panels/files.css";

const props = defineProps<{
  narrow: boolean;
  collapsed: boolean;
  deleted: boolean;
  file: string;
  path: string;
  icon?: () => VNode;
  options: Command[];
  external?: () => void;
  mode?: "diff" | "content";
  switchMode: (mode: "diff" | "content") => void;
  review?: { index: number; total: number; show: (index: number) => void };
  close: () => void;
  toggle: () => void;
  parents: string[];
  locate: (path: string) => void;
}>();

const crumbsRef = ref<HTMLElement>();

// 长路径面包屑自动滚到末尾，保证最内层父目录始终可见。
watch(
  () => [props.path, props.parents.length],
  () => {
    void nextTick(() => {
      if (crumbsRef.value) crumbsRef.value.scrollLeft = crumbsRef.value.scrollWidth;
    });
  },
  { immediate: true },
);

function selectMode(next: "diff" | "content") {
  if (props.mode !== next) props.switchMode(next);
}
</script>

<template>
  <div class="ft-preview-head wb-file-preview" :data-native-file-head="!icon||undefined">
    <div class="ft-ph-row">
      <PassiveTip v-if="narrow" label="返回文件列表">
        <NButton quaternary size="tiny" :class="{'ft-back':!icon}" aria-label="返回文件列表" @click="close">
          <PrintGlyph name="" :size="icon?16:14" fallback="M20 12H4m7 7-7-7 7-7" />
        </NButton>
      </PassiveTip>
      <PassiveTip v-else :label="collapsed ? '展开目录' : '收起目录'">
        <NButton
          quaternary
          size="tiny"
          :aria-label="collapsed ? '展开目录' : '收起目录'"
          :aria-pressed="!collapsed"
          @click="toggle"
        >
          <PrintGlyph name="" :size="16" fallback="M3 4h18v16H3zM10 4v16" />
        </NButton>
      </PassiveTip>

      <PassiveTip :label="path">
        <span class="ft-ph-file">
          <component :is="icon" v-if="icon" />
          <!-- 旧兼容桥提供自己的图标；原生右栏用同一文件扩展名图集。 -->
          <component v-else :is="fileGlyph(file,false,false,16)" />
          <span class="ft-ph-name">{{ file }}</span>
        </span>
      </PassiveTip>

      <span v-if="deleted" class="ft-ph-deleted">已删除</span>

      <FilesMenuButton label="预览文件操作" :options="options" />

      <div v-if="mode" class="wb-setting-actions" role="group" aria-label="预览方式">
        <NButton
          size="small"
          :type="mode === 'diff' ? 'primary' : 'default'"
          :aria-pressed="mode === 'diff'"
          @click="selectMode('diff')"
        >
          变更对比
        </NButton>
        <NButton
          size="small"
          :type="mode === 'content' ? 'primary' : 'default'"
          :aria-pressed="mode === 'content'"
          @click="selectMode('content')"
        >
          当前内容
        </NButton>
      </div>

      <PassiveTip v-if="external" label="在外部打开">
        <NButton quaternary size="tiny" aria-label="在外部打开" @click="external">
          <PrintGlyph name="" :size="16" fallback="M9 5H4v15h15v-5m-8-2L21 3M13 3h8v8" />
        </NButton>
      </PassiveTip>

      <PassiveTip v-if="!narrow" label="关闭预览">
        <NButton quaternary size="tiny" aria-label="关闭预览" @click="close">
          <PrintGlyph name="" :size="16" fallback="M5 5l14 14M5 19 19 5" />
        </NButton>
      </PassiveTip>
    </div>

    <div v-if="review" class="file-review-navigation">
      <span class="resource-origin">本轮文件</span>
      <span class="file-review-name">{{ review.index + 1 }} / {{ review.total }}</span>
      <div class="resource-actions">
        <PassiveTip label="上一个变更文件">
          <NButton
            quaternary
            size="tiny"
            :disabled="review.index <= 0"
            aria-label="上一个变更文件"
            @click="review.show(review.index - 1)"
          >
            <PrintGlyph name="" :size="16" fallback="m15 5-7 7 7 7" />
          </NButton>
        </PassiveTip>
        <PassiveTip label="下一个变更文件">
          <NButton
            quaternary
            size="tiny"
            :disabled="review.index >= review.total - 1"
            aria-label="下一个变更文件"
            @click="review.show(review.index + 1)"
          >
            <PrintGlyph name="" :size="16" fallback="m9 5 7 7-7 7" />
          </NButton>
        </PassiveTip>
      </div>
    </div>

    <div
      v-if="parents.length > 0"
      ref="crumbsRef"
      :key="path"
      class="ft-crumbs"
      aria-label="文件路径"
    >
      <span v-for="(label, i) in parents" :key="i" class="ft-crumb-wrap">
        <PrintGlyph v-if="i > 0" name="" :size="10" fallback="m9 5 7 7-7 7" />
        <NButton quaternary size="tiny" @click="locate(parents.slice(0, i + 1).join('/'))">
          {{ label }}
        </NButton>
      </span>
    </div>
  </div>
</template>

<style scoped>
.wb-file-preview[data-native-file-head] :deep(.ft-back.n-button){
  width:26px;min-width:26px;height:26px;padding:0;margin-left:-2px;border:none;
  color:var(--text-3);background-color:transparent;box-shadow:none}
.wb-file-preview[data-native-file-head] :deep(.ft-back.n-button:hover){color:var(--text-1);background-color:var(--bg-hover)}
.wb-file-preview[data-native-file-head] :deep(.ft-back.n-button:focus-visible){outline:2px solid var(--wb-ink);outline-offset:-2px}
</style>
