/** plan-20261216-qa-onboarding：真实工作区是事件边界，主题纹理仅在需要时绘制。 */
import { defineComponent, h, ref, watchPostEffect, type PropType } from "vue";
import type { World, Mode } from "../core/appearance";
import { watchMotion } from "../core/motion";
import { PAINTERS, type PaintArea } from "../design/homePainters";

export type Surface = {
  world: World; theme: Mode;
  busy(): boolean;
  subscribe(fn: (active: boolean) => void): () => void;
};

// 尺寸与指针穿透不能依赖宿主 CSS 扫描范围。否则高 DPI 会用像素尺寸反向撑开布局。
export const canvasStyle = {
  position: "absolute", inset: 0, width: "100%", height: "100%", zIndex: -10, pointerEvents: "none",
  maskImage: "radial-gradient(80% 70% at 50% 40%, #000 30%, transparent 100%)",
} as const;
const RADIUS = 180;
const OUTSIDE = -9999;

function extent(x: number, y: number, pad: number): PaintArea {
  return { x0: x - pad, y0: y - pad, x1: x + pad, y1: y + pad };
}

export function mountTexture(canvas: HTMLCanvasElement, surface: Surface) {
  // .wb-pass 是 display:contents，画布与内容在不同分支，监听直接父节点会错过所有用户操作。
  const root = canvas.closest<HTMLElement>(".workspace-empty");
  const ctx = canvas.getContext("2d");
  if (!root || !ctx) return () => {};
  const draw = PAINTERS[surface.world] ?? PAINTERS.graphite;
  const css = getComputedStyle(document.documentElement);
  const a = css.getPropertyValue("--text-2").trim() || "#888";
  const b = css.getPropertyValue("--accent").trim() || a;
  const base = surface.theme === "dark" ? 0.13 : 0.1;
  // 包住受影响图元的端点，例如煦风卷曲线最长 150px，中心之外还有 75px。
  const pad = RADIUS + (surface.world === "breeze" ? 84 : surface.world === "tide" ? 51 : 20);
  let px = OUTSIDE, py = OUTSIDE, x = OUTSIDE, y = OUTSIDE;
  let w = 0, h = 0, dpr = 1, raf = 0;
  let resizePending = true, minimal = true;

  const near = (cx: number, cy: number) => {
    if (px === OUTSIDE) return 0;
    const dx = cx - px, dy = cy - py;
    return Math.max(0, 1 - (dx * dx + dy * dy) / (RADIUS * RADIUS));
  };
  const paint = (rect: PaintArea) => {
    // 裁切边界向外取整到实体像素，避免在 125% / 150% 下重复叠加半透明像素。
    const x0 = Math.max(0, Math.floor(rect.x0 * dpr) / dpr);
    const y0 = Math.max(0, Math.floor(rect.y0 * dpr) / dpr);
    const x1 = Math.min(w, Math.ceil(rect.x1 * dpr) / dpr);
    const y1 = Math.min(h, Math.ceil(rect.y1 * dpr) / dpr);
    if (x0 >= x1 || y0 >= y1) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.clip();
    ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
    draw({ ctx, w, h, near, px, py, a, b, base, area: { x0, y0, x1, y1 } });
    ctx.restore();
  };

  // 缓存一小块未经修改的静态底纹。只在首个跟手事件时分配，不为整窗保留第二份位图。
  // 重画同一路径在不同裁剪范围的抗锯齿边缘会积累误差；恢复原像素后再取下一块，离开时无残影。
  let tile: CanvasRenderingContext2D | null = null;
  let saved: { left: number; top: number; width: number; height: number } | null = null;
  const restore = () => {
    if (!saved || !tile) return;
    const { left, top, width, height } = saved;
    ctx.save();
    ctx.resetTransform();
    ctx.clearRect(left, top, width, height);
    ctx.drawImage(tile.canvas, 0, 0, width, height, left, top, width, height);
    ctx.restore();
    saved = null;
  };
  const highlight = () => {
    if (px === OUTSIDE || !w || !h) return;
    const area = extent(px, py, pad);
    const left = Math.max(0, Math.floor(area.x0 * dpr));
    const top = Math.max(0, Math.floor(area.y0 * dpr));
    const width = Math.min(canvas.width, Math.ceil(area.x1 * dpr)) - left;
    const height = Math.min(canvas.height, Math.ceil(area.y1 * dpr)) - top;
    if (width <= 0 || height <= 0) return;
    const size = Math.ceil(2 * pad * dpr) + 2;
    if (!tile) tile = document.createElement("canvas").getContext("2d");
    if (!tile) return;
    if (tile.canvas.width !== size || tile.canvas.height !== size) {
      tile.canvas.width = size; tile.canvas.height = size;
    }
    tile.clearRect(0, 0, width, height);
    tile.drawImage(canvas, left, top, width, height, 0, 0, width, height);
    saved = { left, top, width, height };
    paint(area);
  };

  const schedule = () => {
    if (!raf && !document.hidden) raf = requestAnimationFrame(flush);
  };
  function flush() {
    raf = 0;
    if (document.hidden) return;
    // PerfBus 的 DOM 兜底可能不发通知：忙碌时只做状态检查，不重建也不读尺寸。
    if (surface.busy()) { schedule(); return; }
    const oldX = px, oldY = py;
    const rect = canvas.getBoundingClientRect();
    const nextX = x === OUTSIDE ? OUTSIDE : x - rect.left;
    const nextY = y === OUTSIDE ? OUTSIDE : y - rect.top;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    if (resizePending || dpr !== scale) {
      resizePending = false;
      dpr = scale;
      w = rect.width; h = rect.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      saved = null;
      px = py = OUTSIDE;
      paint({ x0: 0, y0: 0, x1: w, y1: h });
    } else {
      if (oldX === nextX && oldY === nextY) return;
      restore();
    }
    px = nextX; py = nextY;
    highlight();
  }
  const move = (e: PointerEvent) => {
    if (minimal || e.pointerType === "touch" || e.buttons !== 0) return;
    x = e.clientX; y = e.clientY;
    schedule();
  };
  const reset = () => {
    if (x === OUTSIDE) return;
    x = y = OUTSIDE;
    schedule();
  };
  const resize = () => { resizePending = true; schedule(); };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  const stop = watchMotion(value => { minimal = value; if (value) reset(); });
  const done = surface.subscribe(busy => { if (!busy && resizePending) schedule(); });
  root.addEventListener("pointermove", move, { passive: true });
  root.addEventListener("pointerleave", reset);
  root.addEventListener("pointercancel", reset);
  window.addEventListener("blur", reset);
  window.addEventListener("resize", resize);
  document.addEventListener("visibilitychange", schedule);
  return () => {
    observer.disconnect(); done(); stop(); cancelAnimationFrame(raf);
    if (tile) tile.canvas.width = tile.canvas.height = 0;
    root.removeEventListener("pointermove", move);
    root.removeEventListener("pointerleave", reset);
    root.removeEventListener("pointercancel", reset);
    window.removeEventListener("blur", reset);
    window.removeEventListener("resize", resize);
    document.removeEventListener("visibilitychange", schedule);
  };
}

export const HomeTextureView = defineComponent({
  name: "HomeTexture",
  props: { surface: { type: Object as PropType<Surface>, required: true } },
  setup(props) {
    const canvas = ref<HTMLCanvasElement>();
    watchPostEffect(onCleanup => {
      if (canvas.value) onCleanup(mountTexture(canvas.value, props.surface));
    });
    return () => h("canvas", { ref: canvas, class: "wb-texture-canvas", "aria-hidden": "true",
      "data-plugin": "home-texture", style: canvasStyle });
  },
});
