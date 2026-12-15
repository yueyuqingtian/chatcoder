import type { ReactNode } from "react";
import { h, type VNode } from "vue";
import { NSlider, type SliderProps as NSliderProps } from "naive-ui/es/slider";
import { NaiveHost } from "./NaiveHost";
import { useControlLabel } from "./ControlLabel";

const shadow = "0 0 0 1px var(--border), 0 1px 3px rgb(0 0 0 / 16%)";
const halo = `${shadow}, 0 0 0 4px var(--accent-soft)`;
const theme = {
  railColor: "var(--control-rail)",
  railColorHover: "var(--control-rail)",
  fillColor: "var(--accent)",
  fillColorHover: "var(--accent-hover)",
  handleSize: "14px",
  handleColor: "var(--control-thumb)",
  handleBoxShadow: shadow,
  handleBoxShadowHover: halo,
  handleBoxShadowActive: halo,
  handleBoxShadowFocus: halo,
} satisfies NSliderProps["themeOverrides"];

interface SliderProps {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  /** 是否在右侧常显数值 */
  showValue?: boolean;
  /** 数值格式化（如 `${v}px` / `v.toFixed(2)`） */
  format?: (v: number) => ReactNode;
  /** 占满父级宽度（默认固定 --slider-track-w，避免在 flex 上下文塌陷） */
  fluid?: boolean;
  /** 无障碍标签 */
  "aria-label"?: string;
  className?: string;
}

export function Slider({
  value,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  disabled = false,
  showValue = true,
  format,
  fluid = false,
  className = "",
  ...rest
}: SliderProps) {
  const label = useControlLabel(rest["aria-label"]);
  function syncLabel({ el }: VNode) {
    const handle = el instanceof HTMLElement && el.querySelector('[role="slider"]');
    if (!handle) return;
    for (const [attr, text] of Object.entries(label)) {
      if (text) handle.setAttribute(attr, text);
      else handle.removeAttribute(attr);
    }
  }
  return (
    <div className={`ui-slider-row${fluid ? " is-fluid" : ""} ${className}`.trim()}>
      <NaiveHost
        className="ui-slider-root"
        onKeyDown={(event) => {
          // plan-20261212-1：Naive UI 原生处理方向键，保留工作台的首尾快捷键。
          if (disabled || (event.key !== "Home" && event.key !== "End")) return;
          event.preventDefault();
          const next = event.key === "Home" ? min : max;
          if (next !== value) onChange(next);
        }}
        node={h(NSlider, {
          value, min, max, step, disabled, tooltip: false,
          themeOverrides: theme,
          onUpdateValue: (next: number | number[]) => { if (typeof next === "number") onChange(next); },
          // 交互焦点在内部手柄上，外层的 aria-label 不会自动传下去。
          onVnodeMounted: syncLabel,
          onVnodeUpdated: syncLabel,
        })}
      />
      {showValue && (
        <span className="ui-slider-value">{format ? format(value) : value}</span>
      )}
    </div>
  );
}
