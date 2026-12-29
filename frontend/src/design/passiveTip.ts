import { h, type VNode } from "vue";
import { NTooltip } from "naive-ui";

/**
 * 密集行中的只读路径和按钮说明。Naive 的内容与箭头分别声明命中行为，
 * 只给气泡外层设置 pointer-events 并不足够。可操作的浮层不要使用此工厂。
 * 触发器仍应使用 aria-label 或 aria-description 提供键盘可读内容。
 */
export function passiveTip(placement: "top" | "bottom", delay: number, maxWidth: string) {
  const props = {
    placement,
    delay,
    keepAliveOnHover: false,
    style: { maxWidth, overflowWrap: "anywhere", pointerEvents: "none" },
    arrowStyle: { pointerEvents: "none" },
    contentStyle: { pointerEvents: "none" },
  } as const;
  // 密集行打开操作菜单后暂时收起只读气泡；不改变其他区域的触发方式。
  return (label: string, trigger: () => VNode, key?: string, covered = false) =>
    h(NTooltip, { ...props, key, show: covered ? false : undefined }, { trigger, default: () => label });
}
