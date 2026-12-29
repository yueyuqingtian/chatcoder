<script setup lang="ts">
import { computed } from "vue";
import { NTooltip } from "naive-ui";

// 密集行与窄工具栏中的只读提示：弹窗、内容和箭头全部关闭指针命中，避免挡住相邻项点击。
const props = withDefaults(defineProps<{
  label: string;
  placement?: "top" | "bottom";
  delay?: number;
  maxWidth?: string;
  covered?: boolean;
}>(), {
  placement: "bottom",
  delay: 400,
  maxWidth: "min(420px,82vw)",
  covered: false,
});

const popStyle = computed(() => ({
  maxWidth: props.maxWidth,
  overflowWrap: "anywhere" as const,
  pointerEvents: "none" as const,
}));

const noPointer = { pointerEvents: "none" as const };
</script>

<template>
  <NTooltip
    :placement="placement"
    :delay="delay"
    :keep-alive-on-hover="false"
    :show="covered ? false : undefined"
    :style="popStyle"
    :arrow-style="noPointer"
    :content-style="noPointer"
  >
    <template #trigger>
      <slot />
    </template>
    {{ label }}
  </NTooltip>
</template>
