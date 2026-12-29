/** 输入框工具条的收窄档位：观察工具条自身宽度，在 data-fit 上写入已触发的收起项（空格分隔）。
 *
 *  收起顺序（从最不重要到最重要）：
 *  模型名限宽 → 思考深度档位文字 → 执行模式文字 → 权限文字与箭头 → 紧凑内边距（模型名再限宽）
 *  → 执行模式整枚、上下文圆环、模型触发器箭头（ultra）。
 *  plan-20261025-composer：模型与思考深度合并为无图标的文字触发器，模型名只能逐档限宽省略、不能整段隐藏。
 *
 *  ultra 档为什么可以整枚收起执行模式：它打开的就是「+」菜单（PlusMenu 内含模式切换），
 *  且 Shift+Tab 可切换——最小宽度下把入口让给附件与发送，功能没有丢失。
 *
 *  收起后名称与当前值由悬停提示与 aria-label 承接。
 *
 *  为什么不用容器查询：原先的 `@container main-pane` 只在旧任务卡存在时才建立容器（该状态已不再出现），
 *  规则从不命中，窄面板下右侧按钮会压到左侧文字上；而给工具条加 container-type 会让它成为层叠上下文，
 *  把内部 z-index:1100 的浮层困住，被上方 z-index:6 的任务胶囊盖住。直接观察宽度没有这两个副作用。
 *
 *  阈值是「工具条内容宽度」，按中文文案留了余量；实测右面板 280px（最小宽度）时工具条只有 209px，
 *  全部收起后左右两组刚好填满——因此阈值比早期版本更保守，并多留一档 ultra 兜底。 */
import { useLayoutEffect } from "react";

// 14px 下沿用原收档宽度。第三列仅为文字预算（em），不放大固定宽度的图标和间隙。
const STEPS: ReadonlyArray<readonly [string, number, number]> = [
  ["model", 560, 29],
  ["effort", 500, 23],
  ["mode", 460, 20],
  ["approval", 420, 17],
  ["tight", 360, 8],
  ["ultra", 300, 6],
];
const FIT = Array.from({ length: STEPS.length + 1 }, (_, n) =>
  STEPS.slice(0, n).map(([key]) => key).join(" "));

export function useToolbarFit(el: HTMLElement | null) {
  useLayoutEffect(() => {
    if (!el) return;
    const left = el.querySelector<HTMLElement>(".cc-tools-left");
    const right = el.querySelector<HTMLElement>(".cc-tools-right");
    let frame = 0;
    let width = el.clientWidth;
    let stage = 0;
    let signature = "";
    const limits: number[] = [];

    // 右组靠末端排版。过长时内容从左侧溢出，scrollWidth 与外框未必能反映碰撞。
    // 只在尺寸变更后测一次首个可见控件，不监听正文或键入；一帧至多收一档。
    const check = () => {
      frame = 0;
      if (!left || !right || !el.isConnected || stage === STEPS.length || width <= 0) return;
      let edge = Infinity;
      for (const child of Array.from(right.children)) {
        const box = child.getBoundingClientRect();
        if (box.width > 0) edge = Math.min(edge, box.left);
      }
      const gap = edge - left.getBoundingClientRect().right;
      if (gap >= 2) return;
      limits[stage] = Math.ceil(width + 2 - gap);
      el.dataset.fit = FIT[++stage];
      frame = requestAnimationFrame(check);
    };
    const apply = () => {
      if (width <= 0) return;
      const size = parseFloat(getComputedStyle(el).fontSize) || 14;
      const labels = el.querySelectorAll(".cc-chip-label,.cc-model-name,.cc-model-effort");
      const key = size + ":" + Array.from(labels, node => node.textContent).join("\n");
      if (key !== signature) {
        signature = key;
        limits.length = 0;
      }
      // 同一份文案只提高实际发生碰撞的阈值，避免收起、扩展交替导致抖动。
      stage = 0;
      STEPS.forEach(([, base, em], i) => {
        if (width <= Math.max(base + em * Math.max(0, size - 14), limits[i] ?? 0)) stage = i + 1;
      });
      if (el.dataset.fit !== FIT[stage]) el.dataset.fit = FIT[stage];
      if (!frame && stage < STEPS.length) frame = requestAnimationFrame(check);
    };
    apply();
    // 子控件因更换语言、模型或字号单独变宽时，不在其自身的观察回调里再次改尺寸。
    let deferred = 0;
    const ro = new ResizeObserver(entries => {
      const self = entries.find(entry => entry.target === el);
      if (!self) {
        if (!deferred) deferred = requestAnimationFrame(() => { deferred = 0; apply(); });
        return;
      }
      if (deferred) cancelAnimationFrame(deferred);
      deferred = 0;
      width = self.contentRect.width;
      apply();
    });
    ro.observe(el);
    if (left) ro.observe(left);
    if (right) for (const child of Array.from(right.children)) ro.observe(child);
    return () => {
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
      if (deferred) cancelAnimationFrame(deferred);
    };
  }, [el]);
}
