import { defineComponent, h, type PropType } from "vue";
import { NButton, NInput } from "naive-ui";
import { glyph, rowTip, type Glyph } from "../plugins/rowTip";
import { badge, type Logos } from "./shared";
import "./workbench.css";

type HistoryItem = {
  id: number; title: string; date: string; agents: string[]; mode: string;
  tools: number; summary: string; details: string; open(): void;
};
export type RoomHistory = {
  rows: HistoryItem[]; query: string; change(text: string): void;
  download?: () => void; earlier?: () => void; icons: { search: Glyph; download: Glyph };
};
export const WorkbenchHistory = defineComponent({
  name: "CollaborationHistory",
  props: {
    model: { type: Object as PropType<RoomHistory>, required: true },
    logos: { type: Object as PropType<Logos>, required: true },
  },
  setup(props, { slots }) {
    const { help, overlay, exit } = rowTip(() => false);
    function row(item: HistoryItem) {
      return h(NButton, {
        key: item.id, class: "co-hist-row", block: true, quaternary: true,
        disabled: item.agents.length === 0, onClick: item.open,
      }, { default: () => h("span", { class: "co-grow" }, [
        h("span", { class: "co-row co-between" }, [
          h("b", { class: "co-hist-title" }, item.title),
          h("small", { class: "co-time" }, item.date),
        ]),
        h("span", { class: "co-row co-hist-meta" }, [
          h("span", { class: "co-avatar-stack", "aria-hidden": true }, item.agents.map(agent =>
            h("span", { key: agent, class: "co-avatar-stack-item" }, [
              props.logos.avatar("history-" + item.id, agent, 14),
            ]))),
          badge(item.mode, "neutral"),
          item.tools > 0 && h("small", item.tools + " 工具"),
          h("small", { class: "co-hist-status", ...help(item.details) }, item.summary),
        ]),
      ]) });
    }
    return () => {
      const model = props.model;
      const search = "筛选协作轮次或回复";
      return [
        h("div", { class: "co-wb-sticky" }, [
          h("div", { class: "co-row co-wb-query" }, [
            h(NInput, { size: "small", clearable: true, inputProps: { "aria-label": search },
              placeholder: search + "…", value: model.query, "onUpdate:value": (value: string) => {
                exit();
                model.change(value);
              },
            }, { prefix: () => glyph(model.icons.search) }),
            h(NButton, { size: "small", quaternary: true, "aria-label": "导出 Markdown 报告",
              disabled: !model.download, onClick: model.download, ...help("导出 Markdown 报告"),
            }, { default: () => glyph(model.icons.download) }),
          ]),
          slots.pager?.(),
        ]),
        h("div", { class: "co-tasks" }, [
          !model.rows.length && h("p", { class: "co-wb-empty" },
            model.query.trim() ? "没有匹配的协作记录" : "暂无协作记录"),
          ...model.rows.map(row),
          model.earlier && h(NButton, { secondary: true, size: "small", onClick: model.earlier },
            { default: () => "加载更早记录" }),
        ]),
        overlay(),
      ];
    };
  },
});
