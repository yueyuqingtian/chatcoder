import { defineComponent, h, type PropType } from "vue";
import { glyph, type Glyph } from "../plugins/rowTip";
import { badge } from "./shared";
import "./workbench.css";

export type RoomTab = {
  id: string; label: string; icon: Glyph; count: number; active: boolean;
  pick(reselect: boolean): void;
};
export type RoomTabs = { panel: string; rows: RoomTab[] };

export const WorkbenchTabs = defineComponent({
  name: "CollaborationTabs",
  props: { nav: { type: Object as PropType<RoomTabs>, required: true } },
  setup(props) {
    function move(event: KeyboardEvent, index: number) {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const { rows } = props.nav;
      const n = rows.length;
      const next = event.key === "Home" ? 0 : event.key === "End" ? n - 1 :
        event.key === "ArrowLeft" ? (index + n - 1) % n : event.key === "ArrowRight" ? (index + 1) % n : -1;
      if (next < 0) return;
      event.preventDefault();
      const el = event.currentTarget as HTMLElement;
      rows[next].pick(false);
      el.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    }
    return () => {
      const { rows, panel } = props.nav;
      return h("div", { role: "tablist", "aria-label": "协作工作台", class: "co-wb-tabs" },
        rows.map((item, index) => h("button", {type:"button",
          key: item.id, role: "tab", id: panel + "-" + item.id, "aria-label": item.label,
          "aria-controls": panel, "aria-selected": item.active, tabindex: item.active ? 0 : -1,
          class: ["btn btn-sm co-wb-tab", item.active?"btn-subtle is-active":"btn-ghost"],
          onKeydown: (event: KeyboardEvent) => move(event, index),
          onClick: () => item.pick(item.active),
        }, [
          glyph(item.icon), h("span", item.label),
          item.count > 0 && badge(String(item.count), item.id === "activity" ? "info" : "neutral"),
        ])));
    };
  },
});
