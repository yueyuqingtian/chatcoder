/** Button —— 全局统一按钮（plan-41-197 S0 / 设计语言 v8）
 *
 * 契约：
 *  - variant 只负责配色，size 只负责尺寸（高度/横向内边距/字号全部由 --btn-* 令牌驱动）；
 *  - 圆角统一 8px（--r-md），与输入框/下拉同档；
 *  - 支持 icon / iconOnly / loading / block；页面不再自造按钮类
 *    （旧的 .perm-tab / .ts-mini-btn / .usage-seg-btn 等逐步迁移到这里）。
 *  - plan-114-452：forwardRef——被 Tooltip(asChild) / Popover 触发器包裹时 ref 必须透传到原生 button。
 */
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

type Variant = "primary" | "secondary" | "outline" | "ghost" | "subtle" | "danger" | "danger-ghost";
type Size = "xs" | "sm" | "md" | "lg";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  /** 前置图标（loading 时被转圈替代） */
  icon?: ReactNode;
  /** 仅图标：正方形按钮，宽度跟随尺寸档（children 不渲染） */
  iconOnly?: boolean;
  /** 加载态：显示转圈并阻止交互 */
  loading?: boolean;
  /** 占满父级宽度 */
  block?: boolean;
  /** 胶囊形（圆角 --r-pill）：悬浮在内容上的单个主操作，如计划卡底部的「查看完整计划」 */
  pill?: boolean;
}

const variants: Record<Variant, string> = {
  primary: "btn-primary",
  secondary: "btn-secondary",
  outline: "btn-outline",
  ghost: "btn-ghost",
  subtle: "btn-subtle",
  danger: "btn-danger",
  "danger-ghost": "btn-danger-ghost",
};

const sizes: Record<Size, string> = {
  xs: "btn-xs",
  sm: "btn-sm",
  md: "btn-md",
  lg: "btn-lg",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  variant = "ghost",
  size = "sm",
  icon,
  iconOnly = false,
  loading = false,
  block = false,
  pill = false,
  children,
  className = "",
  disabled,
  ...props
}, ref) {
  const cls = [
    "btn",
    variants[variant],
    sizes[size],
    iconOnly ? "btn-icon-only" : "",
    block ? "btn-block" : "",
    pill ? "btn-pill" : "",
    loading ? "is-loading" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button ref={ref} className={cls} disabled={disabled || loading} aria-busy={loading || undefined} {...props}>
      {/* plan-20261212-1：保留文字或图标的几何尺寸，加载时相邻操作不会移位。 */}
      {loading && icon ? (
        <span className="btn-busy-slot" aria-hidden>{icon}<span className="btn-spinner" /></span>
      ) : icon}
      {loading && !icon && <span className="btn-spinner" aria-hidden />}
      {!iconOnly && (loading && !icon ? <span className="btn-busy-label">{children}</span> : children)}
    </button>
  );
});
