<script setup lang="ts">
/** plan-1223-parity-fixes-1：纯 Vue 3 安全沙箱容器（对齐老版 InteractiveSandbox，含高度缓存与主题无刷新同步）。 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { buildSandboxDocument, readHostThemeVars } from "../../../client/src/components/chat/sandboxDoc";

const props = withDefaults(defineProps<{
  html: string;
  cacheKey?: string;
  minHeight?: number;
  maxHeight?: number;
  fillHeight?: boolean;
  flush?: boolean;
  title?: string;
}>(), {
  cacheKey: "",
  minHeight: 96,
  maxHeight: 680,
  fillHeight: false,
  flush: true,
  title: "可交互组件预览",
});

const emit = defineEmits<{
  action: [action: string, payload: unknown];
  overflowChange: [overflowing: boolean];
}>();

const instanceId = `nui-${++uidSeed}`;
const iframeRef = ref<HTMLIFrameElement | null>(null);
const initialTheme = readCurrentTheme();

const height = ref<number>((() => {
  const cached = props.cacheKey ? heightCache.get(props.cacheKey) : undefined;
  const base = cached ?? Math.max(props.minHeight, 180);
  return props.maxHeight > 0 ? Math.min(props.maxHeight, Math.max(props.minHeight, base)) : Math.max(props.minHeight, base);
})());

const srcDoc = computed(() => buildSandboxDocument(props.html, instanceId, initialTheme, readHostThemeVars(), props.flush));

function pushTheme() {
  const win = iframeRef.value?.contentWindow;
  if (!win) return;
  requestAnimationFrame(() => {
    try {
      win.postMessage({ channel: "chatcoder-host", type: "theme", theme: readCurrentTheme(), vars: readHostThemeVars() }, "*");
    } catch {
      /* ignore */
    }
  });
}

function onMessage(e: MessageEvent) {
  const data = e.data as { channel?: string; id?: string; type?: string; height?: number; action?: string; payload?: unknown } | null;
  if (!data || data.channel !== "chatcoder-ui" || data.id !== instanceId) return;
  if (e.source !== iframeRef.value?.contentWindow) return;
  if (data.type === "resize") {
    const rawH = Number(data.height) || 0;
    if (rawH <= 0) return;
    emit("overflowChange", props.maxHeight > 0 && rawH > props.maxHeight);
    const clamped = props.maxHeight > 0 ? Math.min(props.maxHeight, Math.max(props.minHeight, rawH)) : Math.max(props.minHeight, rawH);
    if (props.cacheKey) cacheHeight(props.cacheKey, clamped);
    height.value = clamped;
  } else if (data.type === "action") {
    emit("action", String(data.action ?? ""), data.payload);
  }
}

let themeObserver: MutationObserver | null = null;
onMounted(() => {
  window.addEventListener("message", onMessage);
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    themeObserver = new MutationObserver(() => pushTheme());
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-world", "class"] });
  }
});
onBeforeUnmount(() => {
  window.removeEventListener("message", onMessage);
  themeObserver?.disconnect();
  themeObserver = null;
});
</script>

<script lang="ts">
let uidSeed = 0;
const HEIGHT_CACHE_LIMIT = 200;
const heightCache = new Map<string, number>();

function cacheHeight(key: string, value: number) {
  if (!key || value <= 0) return;
  if (!heightCache.has(key) && heightCache.size >= HEIGHT_CACHE_LIMIT) {
    const oldest = heightCache.keys().next().value;
    if (oldest !== undefined) heightCache.delete(oldest);
  }
  heightCache.set(key, value);
}

function readCurrentTheme(): string {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}
</script>

<template>
  <iframe
    ref="iframeRef"
    class="niui-sandbox-frame"
    :class="{ 'is-fill': fillHeight }"
    sandbox="allow-scripts"
    :srcdoc="srcDoc"
    :title="title"
    :style="fillHeight ? undefined : { height: `${height}px` }"
    loading="lazy"
  />
</template>

<style scoped>
.niui-sandbox-frame {
  display: block;
  width: 100%;
  min-height: 96px;
  border: none;
  background: transparent;
}
.niui-sandbox-frame.is-fill {
  height: 100%;
  min-height: 62vh;
}
</style>
