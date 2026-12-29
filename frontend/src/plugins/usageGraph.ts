import { computed, ref } from "vue";

const formatCount = new Intl.NumberFormat("zh-CN").format;
export const count = (n: number) => (Number.isFinite(n) ? formatCount(n) : "—");
export const seconds = (n: number | null | undefined) => (n == null ? "—" : `${(n / 1000).toFixed(2)} s`);
export const speed = (n: number | null | undefined) => (n == null ? "—" : `${n.toFixed(1)} t/s`);
export const percent = (n: number, d: number) => (d ? `${Math.round((n * 100) / d)}%` : "—");

// plan-20261216-split-ink：保留工作区主色。其它系列在纸色下增深、深色下提亮，
// 避免浅琥珀线在白底上只有 2.2:1；可以通过标签和精确数值识别，不只靠色差。
export const seriesInks = [
  "var(--wb-ink)", "#6481dc", "#e89c53", "#9c76d3", "#3c99b1",
  "#d27794", "#788b48", "#b67469", "#7e8590",
].map((ink, i) => i ? `color-mix(in oklab,${ink} ${i === 2 ? 74 : 90}%,var(--text-1))` : ink);

/** 点击 / 空格锁定，悬停与键盘聚焦只临时预览。进入下方曲线时仍能追踪锁定的模型。 */
export function useSeries() {
  const pinned = ref(-1);
  const hovering = ref(-1);
  const focused = ref(-1);
  const active = computed(() => (hovering.value >= 0 ? hovering.value : focused.value >= 0 ? focused.value : pinned.value));

  function isPinned(index: number) {
    return pinned.value === index;
  }

  function toggle(index: number) {
    pinned.value = pinned.value === index ? -1 : index;
  }

  // 返回透传事件与样式对象，供 SFC 的 NButton 直接绑定且不破坏既有 .ua-legend > .n-button DOM 结构。
  function itemAttrs(index: number, name: string, value: string): Record<string, unknown> {
    const pressed = pinned.value === index;
    return {
      "aria-pressed": pressed,
      "aria-label": `${name} ${value}`,
      style: { "--swatch": seriesInks[index] },
      onFocus: () => { focused.value = index; },
      onBlur: () => { focused.value = -1; },
      onMouseenter: () => { hovering.value = index; },
      onMouseleave: () => { hovering.value = -1; },
      onClick: () => toggle(index),
    };
  }

  return { active, pinned, hovering, focused, isPinned, toggle, itemAttrs };
}

/** 光标与指针分开，鼠标跨出图表不能清掉键盘读数。只提交离散索引。 */
export function useBucket(length: () => number, startAtEnd = false, rememberDate?: () => boolean) {
  // 光标离开时仍显示区间合计；切换日值/均线再回图表时，从刚才的日期继续。
  let lastKey = -1;
  const pointer = ref(-1);
  const key = ref(-1);
  const index = computed(() => (pointer.value >= 0 ? pointer.value : key.value));

  function move(e: KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const last = length() - 1;
    const from = Math.max(0, index.value);
    key.value = e.key === "Home" ? 0 : e.key === "End" ? last : Math.max(0, Math.min(last, from + (e.key === "ArrowLeft" ? -1 : 1)));
    lastKey = key.value;
    pointer.value = -1;
  }

  function focus() {
    const last = length() - 1;
    key.value = pointer.value >= 0
      ? pointer.value
      : lastKey >= 0 && rememberDate?.()
        ? Math.min(last, lastKey)
        : startAtEnd ? last : 0;
    lastKey = key.value;
  }

  return {
    index,
    pointer,
    events: {
      onKeydown: move,
      onFocus: focus,
      onBlur: () => { key.value = -1; },
      onPointerleave: () => { pointer.value = -1; },
    },
  };
}
