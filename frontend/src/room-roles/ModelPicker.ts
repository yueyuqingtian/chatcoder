import { h } from "vue";
import { NSelect } from "naive-ui";
import type { indexRoomModels } from "../core/roomModelChoices";
import "./modelPicker.css";

export type RoomModelPickerState = {
  source: string; label: string; disabled: boolean; value: string; to?: string | HTMLElement | false; placeholder?: string;
  index: ReturnType<typeof indexRoomModels>;
  change(value: string): void; show?(open: boolean): void;
};

/** 控件渲染不重新构建选项目录；分组、显示名与过滤统一从索引读取。 */
export function renderRoomModelPicker(model: RoomModelPickerState) {
  const { source, label, value, disabled, to, index, change, show, placeholder } = model;
  return h(NSelect, {
    class: "wb-room-model wb-room-model-pick", "data-provider": source, size: "small",
    filterable: index.byId.size >= 10, value: value || null, disabled,
    consistentMenuWidth: true, virtualScroll: true, to: to ?? "body",
    options: index.choices, inputProps: { "aria-label": label }, "aria-label": label,
    placeholder: placeholder ?? "请选择模型",
    menuProps: { class: "wb-room-model-menu", "aria-label": label + "候选" },
    filter: (pattern: string, option: Record<string, unknown>) => typeof option.search === "string" &&
      option.search.includes(pattern.trim().toLocaleLowerCase()),
    renderLabel: (option: { label?: unknown; selectedLabel?: unknown; value?: unknown }, selected: boolean) =>
      String((selected && option.selectedLabel) || option.label || option.value || ""),
    onUpdateShow: show,
    onUpdateValue: (id: string) => {
      const item = index.byId.get(id);
      if (!disabled && id !== value && item && !item.disabled) change(id);
    },
  }, { empty: () => "没有符合条件的模型" });
}
