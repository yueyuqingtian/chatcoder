<script setup lang="ts">
/**
 * plan-1223-subagent-pop-1：全局统一自适应浮层原语（Teleport + fixed + translate3d）。
 * 彻底取代会引发 `.ui-pop` 宽高塌缩的 `NPopover raw` 与无碰撞检测的手写 `position: absolute`。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import {
  FLOATING_EDGE,
  computeFloatingZIndex,
  isTopLayer,
  measureNaturalSize,
  placeFloating,
  pushLayer,
  removeLayer,
  type FloatingAlign,
  type FloatingPlacement,
  type FloatingSide,
} from "./floatingPosition";

const props = withDefaults(defineProps<{
  open: boolean;
  anchor: HTMLElement | null | undefined;
  edge?: HTMLElement | null | undefined;
  side?: FloatingSide;
  align?: FloatingAlign;
  gap?: number;
  margin?: number;
  maxHeight?: number;
  role?: string;
  ariaLabel?: string;
  panelClass?: string;
  zIndex?: number;
  unstyled?: boolean;
  constrainHeight?: boolean;
  closeOnOutside?: boolean;
  closeOnEscape?: boolean;
  ignore?: () => Array<HTMLElement | null | undefined>;
  initialFocus?: string;
}>(), {
  side: "bottom",
  align: "start",
  gap: 8,
  margin: FLOATING_EDGE,
  role: "dialog",
  unstyled: false,
  constrainHeight: true,
  closeOnOutside: true,
  closeOnEscape: true,
});

const emit = defineEmits<{
  close: [byEscape: boolean];
  mouseenter: [event: MouseEvent];
  mouseleave: [event: MouseEvent];
  keydown: [event: KeyboardEvent];
}>();

const panelEl = ref<HTMLElement | null>(null);
const placement = ref<FloatingPlacement | null>(null);
const layerZ = ref(props.zIndex ?? 1150);

let layerId = 0;
let rafId = 0;
let ro: ResizeObserver | null = null;
let listenersBound = false;

const anchorStyle = computed(() => ({
  zIndex: String(layerZ.value),
  transform: placement.value ? `translate3d(${placement.value.left}px, ${placement.value.top}px, 0)` : undefined,
  visibility: placement.value ? ("visible" as const) : ("hidden" as const),
}));

const panelStyle = computed(() => {
  if (!placement.value) return undefined;
  const style: Record<string, string> = {
    maxWidth: `${placement.value.maxWidth}px`,
  };
  if (props.constrainHeight) {
    style.maxHeight = `${placement.value.maxHeight}px`;
  }
  return style;
});

function reposition(): boolean {
  const el = panelEl.value;
  const anchor = props.anchor;
  if (!el || !anchor || !anchor.isConnected) return false;
  const aRect = anchor.getBoundingClientRect();
  const edgeTarget = props.edge && props.edge.isConnected ? props.edge : anchor;
  const eRect = edgeTarget.getBoundingClientRect();
  const size = measureNaturalSize(el, window.innerHeight, props.maxHeight);
  const next = placeFloating(
    props.side,
    props.align,
    props.gap,
    aRect,
    eRect,
    size.width,
    size.height,
    window.innerWidth,
    window.innerHeight,
    props.margin,
    props.maxHeight,
  );
  const prev = placement.value;
  if (
    !prev ||
    prev.left !== next.left ||
    prev.top !== next.top ||
    prev.side !== next.side ||
    prev.maxWidth !== next.maxWidth ||
    prev.maxHeight !== next.maxHeight
  ) {
    placement.value = next;
  }
  return true;
}

function schedule() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    if (!props.open) return;
    if (!props.anchor?.isConnected) {
      emit("close", false);
      return;
    }
    reposition();
  });
}

function onPointerDown(e: PointerEvent) {
  if (!props.open || !props.closeOnOutside) return;
  const target = e.target as Node | null;
  if (!target) return;
  if (panelEl.value?.contains(target)) return;
  if (props.anchor?.contains(target)) return;
  if (props.edge && props.edge.contains(target) && props.ignore?.()?.includes(props.edge)) return;
  if (props.ignore?.()?.some((el) => el?.contains(target))) return;
  emit("close", false);
}

function onKeyDownCapture(e: KeyboardEvent) {
  if (!props.open || !props.closeOnEscape) return;
  if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (!isTopLayer(layerId)) return;
  e.preventDefault();
  e.stopPropagation();
  emit("close", true);
}

function bind() {
  if (listenersBound) return;
  listenersBound = true;
  layerZ.value = computeFloatingZIndex(props.edge ?? props.anchor, props.zIndex ?? 1150);
  layerId = pushLayer(() => emit("close", true));
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDownCapture, true);
  window.addEventListener("scroll", schedule, true);
  window.addEventListener("resize", schedule);
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(schedule);
    if (panelEl.value) ro.observe(panelEl.value);
    if (props.anchor) ro.observe(props.anchor);
    if (props.edge && props.edge !== props.anchor) ro.observe(props.edge);
  }
}

function unbind() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  ro?.disconnect();
  ro = null;
  if (!listenersBound) return;
  listenersBound = false;
  document.removeEventListener("pointerdown", onPointerDown, true);
  document.removeEventListener("keydown", onKeyDownCapture, true);
  window.removeEventListener("scroll", schedule, true);
  window.removeEventListener("resize", schedule);
  if (layerId) {
    removeLayer(layerId);
    layerId = 0;
  }
}

watch(
  () => [props.open, props.anchor, props.edge, props.side, props.align, props.gap] as const,
  async ([open]) => {
    if (!open) {
      placement.value = null;
      unbind();
      return;
    }
    layerZ.value = computeFloatingZIndex(props.edge ?? props.anchor, props.zIndex ?? 1150);
    if (!listenersBound) bind();
    await nextTick();
    if (!props.open) return;
    if (ro) {
      ro.disconnect();
      if (panelEl.value) ro.observe(panelEl.value);
      if (props.anchor) ro.observe(props.anchor);
      if (props.edge && props.edge !== props.anchor) ro.observe(props.edge);
    }
    reposition();
    if (props.initialFocus) {
      requestAnimationFrame(() => {
        if (!props.open) return;
        panelEl.value?.querySelector<HTMLElement>(props.initialFocus!)?.focus({ preventScroll: true });
      });
    }
  },
  { immediate: true },
);

onBeforeUnmount(unbind);

defineExpose({ panelEl, reposition });
</script>

<template>
  <Teleport to="body">
    <!-- plan-r0108-13：全站浮层原语统一接入 L2 方位入/退场动效，动画作用于内层 .cc-float-panel 不干扰外层定位 transform。 -->
    <Transition name="cc-float-pop" :duration="{ enter: 160, leave: 110 }">
      <div
        v-if="open"
        class="cc-float-anchor"
        data-floating-layer
        :style="anchorStyle"
      >
        <div
          ref="panelEl"
          class="cc-float-panel"
          :class="[unstyled ? '' : 'is-surface', panelClass]"
          :data-side="placement?.side ?? side"
          :role="role"
          :aria-label="ariaLabel"
          :style="panelStyle"
          @mouseenter="emit('mouseenter', $event)"
          @mouseleave="emit('mouseleave', $event)"
          @keydown="emit('keydown', $event)"
          @click.stop
        >
          <slot :side="placement?.side ?? side" :max-height="placement?.maxHeight" />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.cc-float-anchor {
  position: fixed;
  top: 0;
  left: 0;
  width: max-content;
  max-width: calc(100vw - 16px);
  pointer-events: none;
  will-change: transform;
}
.cc-float-panel {
  position: relative;
  box-sizing: border-box;
  pointer-events: auto;
  overflow: auto;
  overscroll-behavior: contain;
  transform-origin: top center;
}
.cc-float-panel[data-side="top"] { transform-origin: bottom center; }
.cc-float-panel[data-side="left"] { transform-origin: right center; }
.cc-float-panel[data-side="right"] { transform-origin: left center; }
.cc-float-pop-enter-active .cc-float-panel {
  transition: opacity calc(150ms * var(--motion-scale, 1)) cubic-bezier(0.16, 1, 0.3, 1),
    transform calc(150ms * var(--motion-scale, 1)) cubic-bezier(0.16, 1, 0.3, 1);
}
.cc-float-pop-leave-active .cc-float-panel {
  transition: opacity calc(100ms * var(--motion-scale, 1)) var(--ease-emphasized-accel, ease-in),
    transform calc(100ms * var(--motion-scale, 1)) var(--ease-emphasized-accel, ease-in);
  pointer-events: none;
}
.cc-float-pop-enter-from .cc-float-panel {
  opacity: 0;
  transform: translateY(calc(-4px * var(--motion-dist, 1))) scale(0.97);
}
.cc-float-pop-enter-from .cc-float-panel[data-side="top"] {
  transform: translateY(calc(4px * var(--motion-dist, 1))) scale(0.97);
}
.cc-float-pop-enter-from .cc-float-panel[data-side="left"] {
  transform: translateX(calc(4px * var(--motion-dist, 1))) scale(0.97);
}
.cc-float-pop-enter-from .cc-float-panel[data-side="right"] {
  transform: translateX(calc(-4px * var(--motion-dist, 1))) scale(0.97);
}
.cc-float-pop-leave-to .cc-float-panel {
  opacity: 0;
  transform: scale(0.98);
}
@media (prefers-reduced-motion: reduce) {
  .cc-float-pop-enter-active .cc-float-panel,
  .cc-float-pop-leave-active .cc-float-panel { transition: none; }
}
/* plan-fix24-8：unstyled 浮层由子元素自绘圆角/描边/阴影与内部滚动，外层保持 overflow:visible 避免把四角阴影裁成透明矩形锯齿。 */
.cc-float-panel:not(.is-surface) {
  overflow: visible;
}
.cc-float-panel.is-surface {
  background: var(--bg-elevated, var(--bg-panel));
  border: 1px solid var(--border);
  border-radius: var(--r-pop);
  box-shadow: var(--shadow-pop, var(--shadow-md));
  color: var(--text-1);
}
</style>
