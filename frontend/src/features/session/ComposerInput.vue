<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";
import { NInput, type InputInst, type InputProps } from "naive-ui";
import type { CaretAnchor, VoicePreviewStatus } from "./useInlineVoiceDraft";

defineOptions({ inheritAttrs: false });
const props = withDefaults(
  defineProps<{
    compact?: boolean;
    sized?: boolean;
    singleLine?: boolean;
    maxlength?: number;
    disabled?: boolean;
    placeholder: string;
    value: string;
    inputProps?: InputProps["inputProps"];
    voicePreview?: string;
    voiceStatus?: VoicePreviewStatus;
    voiceAnchor?: CaretAnchor | null;
    en?: boolean;
  }>(),
  {
    compact: false,
    sized: false,
    singleLine: false,
    disabled: false,
    voicePreview: "",
    voiceStatus: "idle",
    voiceAnchor: null,
    en: false,
  },
);
const emit = defineEmits<{
  "update:value": [text: string];
  keydown: [event: KeyboardEvent];
  caret: [];
}>();

// plan-fix21-1 让引用、选区和粘贴处理始终绑定实际文本框，主会话与侧边会话各自保留草稿。
// plan-r0108-13：语音听写期间在同一输入框内光标锚点处叠加像素对齐的内联灰字镜像层（参考图五），不再在下方另起一行。
const field = useTemplateRef<InputInst>("field");
const mirror = useTemplateRef<HTMLElement>("mirror");
const scrollTop = ref(0);
const scrollLeft = ref(0);

const voiceActive = computed(() => props.voiceStatus !== "idle" || !!props.voicePreview);
const slices = computed(() => {
  const text = props.value || "";
  const raw = props.voiceAnchor;
  const start = raw ? Math.max(0, Math.min(text.length, raw.start)) : text.length;
  const end = raw ? Math.max(start, Math.min(text.length, raw.end)) : start;
  const before = text.slice(0, start);
  const after = text.slice(end);
  const ghost = props.voicePreview || (!text ? (props.en ? "Listening…" : "正在聆听…") : "");
  return { before, ghost, after, isHint: !props.voicePreview && !text };
});

// 语音激活时把合并文本喂给底层输入框，确保多行自动撑高与滚动高度与镜像层 1:1 严格对齐。
const displayValue = computed(() => {
  if (!voiceActive.value) return props.value;
  const { before, ghost, after } = slices.value;
  return `${before}${ghost}${after}`;
});

function syncScroll(e?: Event) {
  const el = (e?.target as HTMLElement | null) ?? field.value?.textareaElRef ?? field.value?.inputElRef;
  if (!el) return;
  scrollTop.value = el.scrollTop;
  scrollLeft.value = el.scrollLeft;
  if (mirror.value) {
    mirror.value.scrollTop = el.scrollTop;
    mirror.value.scrollLeft = el.scrollLeft;
  }
}

watch(displayValue, () => {
  if (!voiceActive.value) return;
  void nextTick(() => {
    const el = field.value?.textareaElRef ?? field.value?.inputElRef;
    if (!el) return;
    if (!slices.value.after) el.scrollTop = el.scrollHeight;
    syncScroll();
  });
});

function onUserUpdate(next: string) {
  if (voiceActive.value) return;
  emit("update:value", next);
  emit("caret");
}

function forwardEvent<T extends Event>(userHandler: unknown, extra: (e: T) => void) {
  return (e: T) => {
    extra(e);
    if (typeof userHandler === "function") (userHandler as (ev: T) => void)(e);
  };
}

const mergedInputProps = computed(() => {
  const raw = (props.inputProps ?? {}) as Record<string, unknown>;
  return {
    ...raw,
    class: [raw.class, props.singleLine ? "composer-input is-single" : "composer-input", voiceActive.value ? "is-voice-mirror" : ""]
      .filter(Boolean)
      .join(" "),
    onScroll: forwardEvent<Event>(raw.onScroll, syncScroll),
    onSelect: forwardEvent<Event>(raw.onSelect, () => emit("caret")),
    onKeyup: forwardEvent<KeyboardEvent>(raw.onKeyup, () => emit("caret")),
    onClick: forwardEvent<MouseEvent>(raw.onClick, () => emit("caret")),
    onFocus: forwardEvent<FocusEvent>(raw.onFocus, () => emit("caret")),
  };
});

defineExpose({
  focus: () => field.value?.focus(),
  textareaElRef: computed(() => field.value?.textareaElRef ?? null),
  inputElRef: computed(() => field.value?.inputElRef ?? null),
});
</script>

<template>
  <div class="cc-inline-voice-box" :class="{ 'is-voice-active': voiceActive, 'is-single': singleLine }">
    <NInput
      ref="field"
      :value="displayValue"
      :placeholder="voiceActive ? '' : placeholder"
      :disabled="disabled"
      :readonly="voiceActive"
      :maxlength="maxlength"
      @update:value="onUserUpdate"
      @keydown="emit('keydown', $event)"
      :type="singleLine ? 'text' : 'textarea'"
      :bordered="false"
      :rows="singleLine ? undefined : 2"
      :resizable="false"
      :autosize="singleLine ? false : (sized ? false : { minRows: 1, maxRows: compact ? 5 : 7 })"
      :input-props="mergedInputProps"
    />
    <div
      v-if="voiceActive"
      ref="mirror"
      class="cc-voice-inline-mirror"
      :class="{ 'is-single': singleLine }"
      aria-hidden="true"
    >
      <span class="cc-voice-inline-solid">{{ slices.before }}</span><span class="cc-voice-inline-ghost" :class="{ 'is-hint': slices.isHint }">{{ slices.ghost }}</span><span v-if="voiceStatus === 'listening' || voiceStatus === 'transcribing'" class="cc-voice-inline-caret" /><span v-if="slices.after" class="cc-voice-inline-solid">{{ slices.after }}</span>
    </div>
    <span v-if="voiceActive" class="cc-sr-only" role="status" aria-live="polite">
      {{ voicePreview || (en ? "Listening…" : "正在聆听…") }}
    </span>
  </div>
</template>

<style scoped>
.cc-inline-voice-box {
  position: relative;
  display: block;
  min-width: 0;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
}
/* plan-cw-1228：NInput 默认是 flex 容器（inline-flex），子项 .n-input-wrapper 依赖 flex-grow: 1 撑满；
 * 误改为 display: block 会让 .n-input-wrapper 按内容收缩（配合 field-sizing: content 时空态、粘贴多行与单行都会变窄）。 */
.cc-inline-voice-box :deep(.n-input) {
  display: flex;
  width: 100%;
  max-width: 100%;
  min-width: 0;
}
.cc-inline-voice-box :deep(.n-input-wrapper) {
  width: 100%;
  min-width: 0;
}
.cc-inline-voice-box :deep(textarea) {
  overflow-x: hidden;
}
/* plan-r0108-16：不依赖 inputProps.class 透传，语音激活期间无条件隐藏底层输入框文字、占位符与光标，杜绝黑字重影透出。 */
.cc-inline-voice-box.is-voice-active :deep(textarea),
.cc-inline-voice-box.is-voice-active :deep(input) {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  caret-color: transparent !important;
  overflow-x: hidden !important;
}
.cc-inline-voice-box.is-voice-active :deep(textarea::placeholder),
.cc-inline-voice-box.is-voice-active :deep(input::placeholder) {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
}
.cc-voice-inline-mirror {
  position: absolute;
  inset: 0;
  z-index: 2;
  width: 100%;
  max-width: 100%;
  pointer-events: none;
  overflow: hidden;
  padding: 3px 4px 6px;
  font-size: var(--fs-md, var(--ui-font-size, 14px));
  line-height: 1.6;
  font-family: var(--font-sans);
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  box-sizing: border-box;
}
.cc-voice-inline-mirror.is-single {
  white-space: pre;
  padding: 6px 2px;
  line-height: 1.5;
}
.cc-voice-inline-solid {
  color: var(--text-1);
}
/* plan-r0108-16：浅色模式下 paper.css 将 --text-3 覆写为 #000000，故语音待确认文字与光标须显式使用明暗独立灰阶变量，确保与正式文字明显区分。 */
.cc-voice-inline-ghost {
  color: var(--cc-voice-ghost, rgba(0, 0, 0, 0.42));
}
.cc-voice-inline-ghost.is-hint {
  color: var(--cc-voice-hint, rgba(0, 0, 0, 0.34));
}
.cc-voice-inline-caret {
  display: inline-block;
  width: 1.5px;
  height: 1.05em;
  margin-inline: 1px;
  border-radius: 1px;
  background: var(--cc-voice-ghost, rgba(0, 0, 0, 0.42));
  vertical-align: -0.14em;
  animation: ccInlineVoiceBlink 1s steps(1) infinite;
}
/* plan-r0108-16：固定 top/left 为 0，防止跟在 .n-input 后形成静态位溢出撑出输入区横向滚动条。 */
.cc-sr-only {
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  padding: 0;
  border: 0;
  overflow: hidden;
  white-space: nowrap;
  pointer-events: none;
  clip-path: inset(50%);
}
@keyframes ccInlineVoiceBlink {
  50% { opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .cc-voice-inline-caret { animation: none; }
}
</style>

<style>
:root {
  --cc-voice-ghost: rgba(0, 0, 0, 0.42);
  --cc-voice-hint: rgba(0, 0, 0, 0.34);
}
:root[data-theme="dark"] {
  --cc-voice-ghost: rgba(255, 255, 255, 0.46);
  --cc-voice-hint: rgba(255, 255, 255, 0.36);
}
</style>
