<script setup lang="ts">
/** plan-20261216-letterpress：默认保留有区分度的名称、路径和扩展名。超长文本可用键盘按需读全。 */
import { computed, ref } from "vue";
import { NButton, NCollapseTransition } from "naive-ui";

let splitter: Intl.Segmenter | undefined;
function concise(text: string) {
  if (text.length <= 68) return text;
  // 只对可能超长的标签分段；不在用户的组合字符或 emoji 连接处截断。
  if (typeof Intl.Segmenter !== "function") return text;
  splitter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const parts = Array.from(splitter.segment(text), (p) => p.segment);
  return parts.length > 68 ? `${parts.slice(0, 29).join("")}…${parts.slice(-26).join("")}` : text;
}

const props = defineProps<{
  name: string;
  info: string;
  row: string;
}>();

const expanded = ref(false);
const button = ref<{ $el: HTMLButtonElement }>();
const names = computed(() => [concise(props.name), concise(props.info)] as const);
const abbreviated = computed(() => names.value[0] !== props.name || names.value[1] !== props.info);
const detailsId = computed(() => `archive-details-${props.row}`);
const english = computed(() => typeof document !== "undefined" && document.documentElement.dataset.lang === "en");

function onKeydown(e: KeyboardEvent) {
  if (expanded.value && e.key === "Escape" && !e.isComposing) {
    e.stopPropagation();
    expanded.value = false;
    button.value?.$el?.focus({ preventScroll: true });
  }
}
</script>

<template>
  <div class="ar-label" @keydown="onKeydown">
    <strong>{{ names[0] }}</strong>
    <span class="print-line">{{ names[1] }}</span>
    <NButton
      v-if="abbreviated"
      ref="button"
      size="tiny"
      quaternary
      type="primary"
      :aria-expanded="expanded"
      :aria-controls="detailsId"
      @click="expanded = !expanded"
    >
      {{ expanded ? (english ? "Hide details" : "收起详情") : (english ? "Full details" : "查看完整信息") }}
    </NButton>
    <div v-if="abbreviated" :id="detailsId">
      <NCollapseTransition :show="expanded">
        <div class="print-full-label">
          <p v-if="names[0] !== name">{{ name }}</p>
          <p v-if="names[1] !== info">{{ info }}</p>
        </div>
      </NCollapseTransition>
    </div>
  </div>
</template>
