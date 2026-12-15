/** Select —— 统一下拉选择
 *
 * 两种导出：
 *  - `Select`（Radix）：推荐用法，支持 Portal/定位/键盘/搜索式高亮，与 Input 同高同圆角；
 *  - `NativeSelect`：原生 select 兜底（极简场景或需要浏览器原生行为时），外观与 Select 对齐。
 *
 * 空值约定（重要）：
 *  Radix 明确禁止 `<Select.Item value="">`（空串是其内部"清除选择/显示 placeholder"的保留值，
 *  传入会直接抛错 "must have a value prop that is not an empty string"）。
 *  而业务侧习惯用 `""` 表示"未选择/继承默认"，因此这里统一做**哨兵值转换**：
 *  对外 value/onChange 始终使用 `""` 语义，对内自动映射为 EMPTY_SENTINEL。
 *
 * 兼容：旧代码 `className="ui-select"` 由 components.css 的 .ui-select 规则承载（过渡期）。
 */
import * as RadixSelect from "@radix-ui/react-select";
import type { Ref, SelectHTMLAttributes } from "react";
import { IconCheck, IconChevronDown } from "../icons";
import type { ControlSize } from "./Input";

/** 空串哨兵：Radix 不接受空串 item value，用它代替并在回调时还原为 "" */
const EMPTY_SENTINEL = "__cc_empty__";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  /** 选项右侧的小角标（如「未安装」），只在下拉列表里显示，不进入触发器 */
  hint?: string;
  group?: { key: string; label: string };
  /** 触发器可保留完整名称，列表选项则可以显示分组内简称。 */
  selectedLabel?: string;
}

interface SelectProps {
  value: string;
  onChange: (v: string) => void;
  options: SelectOption[];
  onOpenChange?: (open: boolean) => void;
  contentRef?: Ref<HTMLDivElement>;
  placeholder?: string;
  size?: ControlSize;
  disabled?: boolean;
  /** 触发器额外类名（宽度等布局微调） */
  className?: string;
  /** 触发器内联样式（如 minWidth 限定） */
  style?: React.CSSProperties;
  "aria-label"?: string;
}

export function Select({
  value,
  onChange,
  options,
  onOpenChange,
  contentRef,
  placeholder = "请选择",
  size = "md",
  disabled = false,
  className = "",
  style,
  ...rest
}: SelectProps) {
  // 存在 value="" 的选项时（如"跟随主代理"/"继承系统字体"）用哨兵承载；
  // 否则直接传 ""（Radix 将空串视为"无选择"，自动显示 placeholder），
  // 注意不能传 undefined——那会让 Root 退化为非受控组件，父级清空选择无法同步。
  const hasEmptyOption = options.some((o) => o.value === "");
  const radixValue = value === "" && hasEmptyOption ? EMPTY_SENTINEL : value;
  const selectedLabel = options.find((option) => option.value === value)?.selectedLabel;
  const sections = new Map<string | null, { label?: string; options: SelectOption[] }>();
  for (const option of options) {
    const key = option.group?.key ?? null;
    const section = sections.get(key) ?? { label: option.group?.label, options: [] };
    section.options.push(option);
    sections.set(key, section);
  }

  const renderOption = (o: SelectOption, i: number) => (
    <RadixSelect.Item
      key={o.value === "" ? `${EMPTY_SENTINEL}-${i}` : o.value}
      className="ui-select-item"
      value={o.value === "" ? EMPTY_SENTINEL : o.value}
      disabled={o.disabled}
    >
      <RadixSelect.ItemIndicator className="ui-select-item-indicator"><IconCheck size={11} /></RadixSelect.ItemIndicator>
      <RadixSelect.ItemText>{o.label}</RadixSelect.ItemText>
      {o.hint && <span className="ui-select-item-hint">{o.hint}</span>}
    </RadixSelect.Item>
  );

  return (
    <RadixSelect.Root
      value={radixValue}
      onValueChange={(v) => onChange(v === EMPTY_SENTINEL ? "" : v)}
      disabled={disabled}
      onOpenChange={onOpenChange}
    >
      <RadixSelect.Trigger
        className={`ui-select-trigger${size !== "md" ? ` size-${size}` : ""} ${className}`.trim()}
        aria-label={rest["aria-label"]}
        style={style}
      >
        <RadixSelect.Value className="ui-select-value" placeholder={placeholder}>{selectedLabel}</RadixSelect.Value>
        <RadixSelect.Icon className="ui-select-icon">
          <IconChevronDown size={12} />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content className="ui-select-content" position="popper" sideOffset={4} ref={contentRef}>
          <RadixSelect.Viewport>
            {[...sections].map(([key, section]) => key == null ? section.options.map(renderOption) : (
              <RadixSelect.Group key={key}>
                <RadixSelect.Label className="ui-select-group-label">{section.label}</RadixSelect.Label>
                {section.options.map(renderOption)}
              </RadixSelect.Group>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

/** 原生 select 兜底：外观与 Select 触发器一致（同高同圆角同五态） */
export function NativeSelect({ className = "", children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={`ui-native-select ${className}`.trim()} {...props}>
      {children}
    </select>
  );
}
