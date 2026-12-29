/**
 * plan-1223-subagent-pop-1：新版 Vue 全局自适应浮窗纯几何定位与统一浮层栈。
 *
 * 复用老版 `client/src/utils/layerStack.ts` 保证全应用 Esc 只关闭最顶层浮层；
 * 复用老版 `Floating.tsx::placeFloating` 口径，并补齐双侧放不下时选更大可用空间与动态限高，
 * 避免窄/矮视口下硬编码定位或 `.ui-pop` 尺寸塌缩导致遮挡与裁切。
 */
export {
  isTopLayer,
  layerDepth,
  pushLayer,
  removeLayer,
} from "../../../client/src/utils/layerStack";

export type FloatingSide = "left" | "right" | "top" | "bottom";
export type FloatingAlign = "start" | "center" | "end";

export interface FloatingRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface FloatingPlacement {
  left: number;
  top: number;
  side: FloatingSide;
  maxWidth: number;
  maxHeight: number;
}

/** 浮层与视口边缘的默认最小留白（px） */
export const FLOATING_EDGE = 8;

const OPPOSITE: Record<FloatingSide, FloatingSide> = {
  left: "right",
  right: "left",
  top: "bottom",
  bottom: "top",
};

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

/** 计算锚点四个方向相对于视口的可用空间（px）。 */
export function availableSpaces(
  anchor: FloatingRect,
  edge: FloatingRect,
  gap: number,
  vw: number,
  vh: number,
  margin = FLOATING_EDGE,
): Record<FloatingSide, number> {
  return {
    left: Math.max(0, edge.left - gap - margin),
    right: Math.max(0, vw - margin - (edge.right + gap)),
    top: Math.max(0, anchor.top - gap - margin),
    bottom: Math.max(0, vh - margin - (anchor.bottom + gap)),
  };
}

/**
 * 纯函数：按锚点 / 基准边缘 / 浮层自然尺寸计算落点、最终方向与可用宽高上限。
 * - 首选方向放得下 -> 保持首选；
 * - 放不下且对侧放得下 -> 翻转至对侧；
 * - 两侧均放不下 -> 选可用空间更大的一侧，并返回 maxWidth / maxHeight 供内层滚动。
 */
export function placeFloating(
  side: FloatingSide,
  align: FloatingAlign,
  gap: number,
  anchor: FloatingRect,
  edge: FloatingRect,
  w: number,
  h: number,
  vw: number,
  vh: number,
  margin = FLOATING_EDGE,
  limitHeight?: number,
): FloatingPlacement {
  const safeW = Math.max(0, w);
  const safeH = Math.max(0, h);
  const maxViewportW = Math.max(80, vw - margin * 2);
  const maxViewportH = Math.max(80, vh - margin * 2);
  const spaces = availableSpaces(anchor, edge, gap, vw, vh, margin);
  const need = (s: FloatingSide) => (s === "left" || s === "right" ? safeW : safeH);
  const fits = (s: FloatingSide) => spaces[s] >= need(s);

  let chosen: FloatingSide = side;
  const opp = OPPOSITE[side];
  if (!fits(chosen)) {
    if (fits(opp)) chosen = opp;
    else if (spaces[opp] > spaces[chosen]) chosen = opp;
  }

  let maxWidth = maxViewportW;
  let maxHeight = limitHeight && limitHeight > 0 ? Math.min(limitHeight, maxViewportH) : maxViewportH;

  if (chosen === "left" || chosen === "right") {
    // 侧向弹出若仍比剩余空间宽，先限制宽度避免压盖基准卡片；极端窄屏才退回视口内钳位。
    if (spaces[chosen] >= 180) {
      maxWidth = Math.min(maxViewportW, spaces[chosen]);
    }
  } else if (spaces[chosen] > 0) {
    maxHeight = Math.min(maxHeight, Math.max(80, spaces[chosen]));
  }

  const effW = Math.min(safeW, maxWidth);
  const effH = Math.min(safeH, maxHeight);
  let left: number;
  let top: number;

  if (chosen === "left" || chosen === "right") {
    left = chosen === "left" ? edge.left - gap - effW : edge.right + gap;
    top =
      align === "start"
        ? anchor.top
        : align === "end"
          ? anchor.bottom - effH
          : anchor.top + (anchor.height - effH) / 2;
  } else {
    top = chosen === "top" ? anchor.top - gap - effH : anchor.bottom + gap;
    left =
      align === "start"
        ? anchor.left
        : align === "end"
          ? anchor.right - effW
          : anchor.left + (anchor.width - effW) / 2;
  }

  return {
    left: Math.round(clamp(left, margin, Math.max(margin, vw - margin - effW))),
    top: Math.round(clamp(top, margin, Math.max(margin, vh - margin - effH))),
    side: chosen,
    maxWidth: Math.round(maxWidth),
    maxHeight: Math.round(maxHeight),
  };
}

/** 计算嵌套浮层应使用的 z-index，确保二级菜单稳定压过所属父浮层。 */
export function computeFloatingZIndex(anchor: HTMLElement | null | undefined, base = 1150): number {
  let z = base;
  if (!anchor || typeof getComputedStyle !== "function") return z;
  const host = anchor.closest<HTMLElement>(".n-popover, .cc-float-anchor, .ui-floating-anchor, [data-floating-layer]");
  if (host) {
    const parsed = Number.parseInt(getComputedStyle(host).zIndex, 10);
    if (Number.isFinite(parsed)) z = Math.max(z, parsed + 1);
  }
  return z;
}

/** 读取未受 maxHeight 裁切影响的自然尺寸估算，避免翻面 ↔ 限高反馈振荡。 */
export function measureNaturalSize(el: HTMLElement, vh: number, limitHeight?: number): { width: number; height: number } {
  const width = el.offsetWidth;
  const extraChrome = Math.max(0, el.offsetHeight - el.clientHeight);
  const rawHeight = el.scrollHeight > el.clientHeight + 1
    ? el.scrollHeight + extraChrome
    : el.offsetHeight;
  const cap = limitHeight && limitHeight > 0 ? Math.min(limitHeight, vh) : vh;
  return { width, height: Math.min(rawHeight, cap) };
}
