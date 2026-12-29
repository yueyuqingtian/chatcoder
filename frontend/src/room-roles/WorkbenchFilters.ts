import { defineComponent, h, type PropType } from "vue";
import { NButton } from "naive-ui";
import { rowTip } from "../plugins/rowTip";
import type { Logos } from "./shared";

type Option = { label: string; agent?: string; pressed: boolean; choose(): void };
export type RoomFilters = { members: Option[]; kinds: Option[] };
export const WorkbenchFilters = defineComponent({
  name: "CollaborationFilters",
  props: {
    model: { type: Object as PropType<RoomFilters>, required: true },
    logos: { type: Object as PropType<Logos>, required: true },
  },
  setup(props) {
    const { help, overlay } = rowTip(() => false);
    function option(item: Option) {
      return h(NButton, {
        key: item.agent || item.label, size: "tiny", quaternary: true,
        "aria-label": item.label, "aria-pressed": item.pressed, onClick: item.choose,
        ...(item.agent ? help(item.label) : {}),
      }, { default: () => [
        item.agent && props.logos.avatar("members", item.agent, 16),
        h("span", { class: item.agent ? "wb-filter-name" : undefined }, item.label),
      ] });
    }
    return () => [
      props.model.members.length > 2 && h("div", {
        class: "co-filter-row co-filter-agents", role: "group", "aria-label": "按成员筛选",
      }, props.model.members.map(option)),
      h("div", { class: "co-filter-row co-filter-states", role: "group", "aria-label": "按工具状态筛选" },
        props.model.kinds.map(option)),
      overlay(),
    ];
  },
});
