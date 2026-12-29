/**
 * Naive 的单选焦点位于内部 label，过滤时才转给 input；根节点的 aria-label 不会跟过去。
 * 仅适配设置内的单选（无多选、动态标签、分组或内联编辑）。仍由 NSelect 处理键鼠与筛选。
 */
import { cloneVNode, defineComponent, h, nextTick, ref, type PropType, type VNode } from "vue";
import { NSelect, type SelectProps, type SelectOption } from "naive-ui";

type Config = Pick<SelectProps, "value" | "options" | "placeholder" | "disabled" | "filterable" |
  "renderLabel" | "onUpdateValue"> & { "aria-label": string };
let serial = 0;

export function namedSelect(config: Config) {
  return h(SettingChoice, { config });
}

const managed = ["role", "aria-label", "aria-expanded", "aria-controls", "aria-activedescendant",
  "aria-disabled", "aria-description"] as const;

export const SettingChoice = defineComponent({
  name: "SettingChoice",
  props: { config: { type: Object as PropType<Config>, required: true } },
  setup(props) {
    // 多个独立挂载点不会共用 Vue 的 useId 计数器。
    const id = "wb-choice-popup-" + (++serial);
    const expanded = ref(false);
    let root: HTMLElement | null = null;
    let pending: HTMLElement | null = null;
    let itemCount = 0;
    const itemIds = new WeakMap<object, string>();

    function sync() {
      if (!root?.isConnected) return;
      const label = root.querySelector<HTMLElement>(".n-base-selection-label");
      if (!label) return;
      const field = label.querySelector<HTMLInputElement>("input");
      const typing = expanded.value && field && field === root.ownerDocument.activeElement;
      const target = typing ? field : label;
      if (typing) {
        for (const name of managed) label.removeAttribute(name);
      } else {
        const caption = label.querySelector(".n-base-selection-input__content,.n-base-selection-overlay__wrapper");
        const selected = caption?.textContent?.trim() || props.config.placeholder;
        label.setAttribute("role", "combobox");
        label.setAttribute("aria-label", props.config["aria-label"]);
        label.setAttribute("aria-disabled", String(!!props.config.disabled));
        if (selected) label.setAttribute("aria-description", selected);
        else label.removeAttribute("aria-description");
      }
      target.setAttribute("aria-expanded", String(expanded.value));
      if (expanded.value) target.setAttribute("aria-controls", id);
      else target.removeAttribute("aria-controls");
      if (expanded.value && pending?.isConnected) target.setAttribute("aria-activedescendant", pending.id);
      else target.removeAttribute("aria-activedescendant");
    }

    function optionState(node: VNode, gone = false) {
      const el = node.el as HTMLElement | null;
      if (!el) return;
      if (!gone && el.classList.contains("n-base-select-option--pending")) pending = el;
      else if (pending === el) pending = null;
      else return;
      sync();
    }

    // 只在当前下拉项的 VNode 生命周期更新高亮绑定，不监听 document 或消息区。
    const renderOption: NonNullable<SelectProps["renderOption"]> = ({ node, option, selected }) => {
      if (!itemIds.has(option)) itemIds.set(option, id + "-" + (++itemCount));
      return cloneVNode(node, {
        id: itemIds.get(option), role: "option", "aria-selected": selected ? "true" : "false",
        "aria-disabled": (option as SelectOption).disabled ? "true" : undefined,
        onVnodeMounted: (n: VNode) => optionState(n),
        onVnodeUpdated: (n: VNode) => optionState(n),
        onVnodeBeforeUnmount: (n: VNode) => optionState(n, true),
      });
    };
    return () => {
      const { "aria-label": name, ...choice } = props.config;
      return h(NSelect, {
        ...choice,
        renderOption,
        menuProps: { role: "listbox", id, "aria-label": name },
        inputProps: choice.filterable ? {
          "aria-label": name,
          "aria-hidden": expanded.value ? undefined : "true",
          role: "combobox", "aria-autocomplete": "list",
          "aria-expanded": expanded.value ? "true" : "false",
          "aria-controls": expanded.value ? id : undefined,
        } : undefined,
        onVnodeMounted: (v: VNode) => { root = v.el as HTMLElement; sync(); },
        onVnodeUpdated: sync,
        onVnodeBeforeUnmount: () => { root = pending = null; },
        onFocusin: sync,
        onUpdateShow: (open: boolean) => {
          expanded.value = open;
          if (!open) pending = null;
          void nextTick(sync);
        },
      });
    };
  },
});
