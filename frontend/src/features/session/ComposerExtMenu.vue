<script setup lang="ts">
/**
 * plan-1223-subagent-pop-1：输入栏「+ → 拓展」二级自适应浮窗。
 * 挂载至 body 并以父菜单右缘为基准、`right-end` 底对齐向上展开，
 * 彻底解决绝对定位导致下方屏幕空间不足时被裁切、以及 Esc 同时关闭两层的问题。
 */
import { NInput } from "naive-ui";
import FloatingPanel from "../../design/FloatingPanel.vue";

export type ExtChoice = { key: string; name: string; desc: string };

const props = defineProps<{
  open: boolean;
  anchor: HTMLElement | null;
  edge: HTMLElement | null;
  label: string;
  loading: boolean;
  query: string;
  items: ExtChoice[];
  en: boolean;
}>();

const emit = defineEmits<{
  "update:query": [value: string];
  pick: [item: ExtChoice];
  manage: [];
  market: [];
  close: [byEscape: boolean];
  mouseenter: [];
  mouseleave: [];
}>();
</script>

<template>
  <FloatingPanel
    :open="open"
    :anchor="anchor"
    :edge="edge"
    side="right"
    align="end"
    :gap="6"
    :max-height="360"
    :aria-label="label"
    panel-class="cc-ext-pop-card"
    :close-on-outside="false"
    @close="emit('close', $event)"
    @mouseenter="emit('mouseenter')"
    @mouseleave="emit('mouseleave')"
  >
    <div class="cc-ext-pop-head">
      <strong>{{ label }}</strong>
      <span v-if="loading" class="cc-ext-pop-state">{{ en ? "Loading…" : "加载中…" }}</span>
    </div>
    <NInput
      :value="query"
      size="small"
      clearable
      :placeholder="en ? 'Search installed items' : '搜索已安装项'"
      :input-props="{ 'aria-label': en ? 'Search installed items' : '搜索已安装项' }"
      @update:value="emit('update:query', $event)"
    />
    <div class="cc-ext-pop-list" role="menu">
      <button
        v-for="item in items"
        :key="item.key"
        type="button"
        class="cc-ext-choice"
        role="menuitem"
        @click="emit('pick', item)"
      >
        <span class="cc-ext-choice-main">
          <strong>{{ item.name }}</strong>
          <small v-if="item.desc">{{ item.desc }}</small>
        </span>
      </button>
      <p v-if="!loading && !items.length" class="cc-ext-empty">
        {{ query ? (en ? "No matching installed item" : "没有匹配的已安装项") : (en ? "No enabled items" : "暂无已启用项") }}
      </p>
    </div>
    <div class="cc-ext-pop-actions">
      <button type="button" class="cc-ext-manage" @click="emit('manage')">{{ en ? "Manage" : "管理" }}</button>
      <button type="button" class="cc-ext-manage" @click="emit('market')">{{ en ? "Explore more" : "探索更多" }}</button>
    </div>
  </FloatingPanel>
</template>
