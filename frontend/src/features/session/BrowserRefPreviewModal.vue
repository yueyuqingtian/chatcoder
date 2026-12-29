<script setup lang="ts">
/** plan-1223-parity-fixes-1：浏览器标注附件点击弹窗预览（1:1 复刻老版 ComposerCore BrowserRef 预览弹窗）。
 *  展示网页截图（含标注/编号，点击可打开灯箱放大）、来源 URL、CSS 选择器、标注元素详情与用户备注。 */
import { computed } from "vue";
import { NModal, NTooltip } from "naive-ui";
import { openLightbox } from "../../design/lightboxStore";
import type { BrowserRefItem, BrowserRefKind } from "../../native/scope";

const props = defineProps<{ item: BrowserRefItem | null; en?: boolean }>();
const emit = defineEmits<{ close: [] }>();

const KIND_LABELS: Record<BrowserRefKind, [string, string]> = {
  element: ["元素标注", "Element"],
  screenshot: ["网页截图", "Screenshot"],
  page: ["网页分析", "Page Analysis"],
  diagnostic: ["页面诊断", "Diagnostics"],
};

const title = computed(() => {
  if (!props.item) return "";
  const pair = KIND_LABELS[props.item.kind] ?? KIND_LABELS.element;
  return `${props.en ? pair[1] : pair[0]} · ${props.item.pageTitle || props.item.url}`;
});

function zoomImage() {
  if (!props.item?.thumbUrl) return;
  openLightbox(props.item.thumbUrl, title.value);
}
</script>

<template>
  <NModal
    :show="!!item"
    preset="card"
    class="browser-ref-preview-modal"
    :title="title"
    style="width: min(720px, 92vw); border-radius: var(--r-pop)"
    :closable="true"
    :mask-closable="true"
    :close-on-esc="true"
    @update:show="(v) => { if (!v) emit('close'); }"
  >
    <div v-if="item" class="browser-ref-preview">
      <div v-if="item.thumbUrl" class="browser-ref-preview-shot-wrap">
        <NTooltip :delay="250">
          <template #trigger>
            <button
              type="button"
              class="browser-ref-preview-shot-btn"
              :aria-label="en ? 'Click to zoom screenshot' : '点击放大查看截图'"
              @click="zoomImage"
            >
              <img :src="item.thumbUrl" :alt="item.pageTitle" class="browser-ref-preview-shot" />
            </button>
          </template>
          {{ en ? "Click to inspect full screenshot" : "点击查看大图" }}
        </NTooltip>
      </div>
      <div class="browser-ref-preview-details">
        <div v-if="item.url" class="browser-ref-preview-row">
          <span class="browser-ref-preview-k">{{ en ? "Source" : "来源" }}</span>
          <span class="browser-ref-preview-v">{{ item.url }}</span>
        </div>
        <div v-if="item.selector" class="browser-ref-preview-row">
          <span class="browser-ref-preview-k">{{ en ? "Selector" : "CSS 选择器" }}</span>
          <code class="browser-ref-preview-code">{{ item.selector }}</code>
        </div>
        <div v-if="item.text" class="browser-ref-preview-block">
          <div class="browser-ref-preview-k">{{ en ? "Annotated details" : "标注详情" }}</div>
          <pre class="browser-ref-preview-note">{{ item.text }}</pre>
        </div>
        <div v-if="item.note" class="browser-ref-preview-block">
          <div class="browser-ref-preview-k">{{ en ? "Note" : "备注说明" }}</div>
          <div class="browser-ref-preview-note">{{ item.note }}</div>
        </div>
      </div>
    </div>
  </NModal>
</template>

<style scoped>
.browser-ref-preview { display: flex; flex-direction: column; gap: 12px; }
.browser-ref-preview-shot-wrap {
  display: flex; justify-content: center; align-items: center;
  background: var(--surface-inset, var(--bg-elevated));
  border: 1px solid var(--border); border-radius: var(--r-md); overflow: hidden; padding: 8px;
}
.browser-ref-preview-shot-btn {
  display: block; padding: 0; border: 0; background: transparent; cursor: zoom-in; max-width: 100%;
}
.browser-ref-preview-shot {
  display: block; max-width: 100%; max-height: 360px; object-fit: contain; border-radius: var(--r-md);
}
.browser-ref-preview-details { display: flex; flex-direction: column; gap: 10px; font-size: 13px; line-height: 1.55; }
.browser-ref-preview-row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.browser-ref-preview-k { color: var(--text-3); font-size: 12px; font-weight: 500; flex: none; }
.browser-ref-preview-v { color: var(--text-2); word-break: break-all; font-size: 12.5px; }
.browser-ref-preview-code {
  font-family: var(--font-mono); font-size: 12px; padding: 2px 6px;
  border-radius: var(--r-md); background: var(--surface-inset, var(--bg-elevated));
  border: 1px solid var(--border); color: var(--text-1); word-break: break-all;
}
.browser-ref-preview-block { display: flex; flex-direction: column; gap: 4px; }
.browser-ref-preview-note {
  margin: 0; padding: 8px 10px; border-radius: var(--r-md);
  background: var(--surface-inset, var(--bg-elevated)); border: 1px solid var(--border);
  color: var(--text-1); font-size: 12.5px; line-height: 1.55;
  white-space: pre-wrap; word-break: break-word; max-height: 180px; overflow: auto;
  font-family: inherit;
}
</style>
