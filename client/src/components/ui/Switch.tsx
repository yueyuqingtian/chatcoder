import { h } from "vue";
import { NSwitch, type SwitchProps as NSwitchProps } from "naive-ui/es/switch";
import { NaiveHost } from "./NaiveHost";
import { useControlLabel } from "./ControlLabel";

// plan-20261212-1：运行时切换主题无需重建控件，颜色交给当前窗口的设计令牌。
const theme = {
  railColor: "var(--control-rail)",
  railColorActive: "var(--accent)",
  buttonColor: "var(--control-thumb)",
  buttonBoxShadow: "0 1px 3px rgb(0 0 0 / 18%)",
  boxShadowFocus: "none",
  railWidthSmall: "36px",
  railHeightSmall: "20px",
  buttonHeightSmall: "16px",
  buttonWidthSmall: "16px",
} satisfies NSwitchProps["themeOverrides"];

interface SwitchProps {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

export function Switch({ checked, onChange, disabled = false, className = "", ...rest }: SwitchProps) {
  const label = useControlLabel(rest["aria-label"]);
  return (
    <NaiveHost className={`ui-switch-root ${className}`.trim()} node={h(NSwitch, {
      size: "small",
      value: checked,
      disabled,
      "aria-disabled": disabled,
      ...label,
      themeOverrides: theme,
      onUpdateValue: (value: boolean | string | number) => onChange(value === true),
    })} />
  );
}
