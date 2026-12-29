import { defineComponent, h, type PropType } from "vue";
import { NButton } from "naive-ui";
import { glyph, type Glyph } from "../plugins/rowTip";
import { badge } from "./shared";
import "./mentions.css";

export type MentionRow = {
  key: string; title: string; summary: string; project: string; archived: boolean;
  chosen: boolean; disabled: boolean; group: boolean;
};
export type MentionPanel = {
  id: string; active: number; rows: MentionRow[];
  hover(index: number): void; pick(index: number): void;
};
type Icons = { team: Glyph; message: Glyph; check: Glyph };
export const MentionResults = defineComponent({
  name: "MentionResults",
  props: {
    model: { type: Object as PropType<MentionPanel>, required: true },
    icons: { type: Object as PropType<Icons>, required: true },
  },
  setup(props) {
    return () => {
      const { id, active, rows, hover, pick } = props.model;
      const { team, message, check } = props.icons;
      return rows.map((row, i) => h(NButton, {
        key: row.key, id: id + "-" + i, class: ["co-session-opt", "wb-mention", { "is-active": active === i }],
        role: "option", tabindex: -1, "aria-selected": row.chosen, "aria-disabled": row.disabled,
        quaternary: true, size: "small", block: true,
        onMouseenter: () => hover(i), onClick: () => { if (!row.disabled) pick(i); },
      }, { default: () => [
        h("span", { class: "co-session-opt-icon", "aria-hidden": true }, glyph(row.group ? team : message)),
        h("span", { class: "co-session-opt-main" }, [
          h("span", { class: "co-session-opt-title" }, row.title),
          h("span", { class: "co-session-opt-meta" }, [
            badge(row.summary, row.group ? "info" : "neutral"),
            row.project && h("span", { class: "co-clip" }, row.project),
            row.archived && badge("已归档", "warning"),
          ]),
        ]),
        row.chosen && h("span", { class: "co-session-opt-check", "aria-label": "已引用" }, glyph(check)),
      ] }));
    };
  },
});
