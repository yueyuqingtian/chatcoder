/** 项目选择只接收当前候选集。小列表保留天然行高；大列表按实测高度回收，不裁掉长路径。 */
import { defineComponent, h, onMounted, onBeforeUnmount, ref, watch, type PropType } from "vue";
import { NVirtualList, type VirtualListInst } from "naive-ui";
import { WorkbenchTheme } from "../theme";
import { glyph as symbol } from "../design/glyph";
import { glyph, type Glyph } from "./rowTip";
import "../design-support/project-choices.css";

type Item = { id: number; path: string };
type Options = {
  items: Item[]; listId: string; label: string; selected: number | null; active: number;
  height: number; geometry: string; keyboard: boolean;
};
type Actions = {
  display(index: number): { name: string; icon: Glyph; color: string };
  point(index: number): void;
  pick(index: number): void;
};

export function revealProject(host: HTMLElement | null, index: number) {
  if (!host) return;
  const item = host.children.item(index);
  if (!item) return;
  const frame = host.getBoundingClientRect();
  const box = item.getBoundingClientRect();
  if (box.top < frame.top || box.height > frame.height) host.scrollTop += box.top - frame.top;
  else if (box.bottom > frame.bottom) host.scrollTop += box.bottom - frame.bottom;
}

const threshold = 64;
export const WorkspaceChoices = defineComponent({
  name: "WorkspaceChoices",
  props: {
    model: { type: Object as PropType<Options>, required: true },
    events: { type: Object as PropType<Actions>, required: true },
  },
  setup(input) {
    const host = ref<HTMLElement | null>(null);
    const list = ref<VirtualListInst | null>(null);
    let correction = 0;
    onBeforeUnmount(() => cancelAnimationFrame(correction));
    function follow() {
      cancelAnimationFrame(correction);
      const m = input.model;
      if (!m.keyboard || !m.items[m.active]) return;
      if (m.items.length <= threshold) return revealProject(host.value, m.active);
      // 仅在活动项出界时滚动。首屏的末行可能因长路径换行而变高，等一次真实测量再校正。
      const align = () => list.value?.scrollTo({ index: m.active, behavior: "auto", debounce: true });
      align();
      correction = requestAnimationFrame(() => {
        correction = requestAnimationFrame(() => {
          if (input.model.keyboard && m.active === input.model.active) align();
        });
      });
    }
    onMounted(follow);
    watch(() => [input.model.active, input.model.items, input.model.geometry, input.model.keyboard],
      follow, { flush: "post" });

    function option(item: Item, i: number) {
      const m = input.model;
      const { icon, color, name } = input.events.display(i);
      const selected = item.id === m.selected;
      return h("button", {
        key: item.id, id: m.listId + "-" + item.id, type: "button", role: "option", tabindex: -1,
        "aria-selected": selected, "aria-posinset": i + 1, "aria-setsize": m.items.length,
        "aria-label": name + " · " + item.path,
        class: ["pop-item", { "is-hl": m.active === i, "is-selected": selected }],
        onPointermove: () => { if (input.model.active !== i) input.events.point(i); },
        onClick: () => input.events.pick(i),
      }, [
        h("span", { class: "pop-item-icon" }, [
          h("span", { class: "proj-ic", style: { width: "16px", height: "16px", "--proj-c": color },
            "aria-hidden": true }, [glyph(icon)]),
        ]),
        h("span", { class: "pop-item-main" }, [
          h("span", { class: "pop-item-title" }, name),
          h("span", { class: "pop-item-desc" }, item.path),
        ]),
        h("span", { class: "pop-item-end" }, selected
          ? [h("span", { class: "pop-item-check" }, [symbol("check", 14)])] : []),
      ]);
    }
    return () => {
      const m = input.model;
      const virtual = m.items.length > threshold;
      return h("div", {
        ref: host, id: m.listId, role: "listbox", "aria-label": m.label,
        "data-keyboard": m.keyboard, "data-mode": virtual ? "virtual" : "natural", "data-plugin": "workspace-choices",
        class: virtual ? "wb-project-list" : "pop-scroll", style: { maxHeight: m.height + "px" },
      }, virtual ? [h(WorkbenchTheme, null, {
        default: () => h(NVirtualList, {
          ref: list, keyField: "id", items: m.items, itemSize: 64, itemResizable: true,
          defaultScrollIndex: m.active, style: { height: m.height + "px" },
        }, { default: ({ item, index }: { item: Item; index: number }) => option(item, index) }),
      })] : m.items.map(option));
    };
  },
});
