import { defineComponent, h, nextTick, ref, watch, type PropType } from "vue";
import { NButton } from "naive-ui";
import type { Logos } from "./shared";
import "./shelf.css";

export type ShelfPager = {
  label: string; scope: string; page: number; pages: number; count: number;
  jump(page: number): void;
};
export const ShelfPages = defineComponent({
  name: "CollaborationShelfPages",
  props: { nav: { type: Object as PropType<ShelfPager>, required: true } },
  setup(props) {
    return () => {
      const { label, scope, page, pages, count, jump } = props.nav;
      const button = (step: 1 | -1) => {
        const disabled = step > 0 ? page === pages : page === 1;
        const title = step > 0 ? "下一页" : "上一页";
        return h(NButton, { size: "tiny", quaternary: true, disabled, "aria-label": title + label,
          onClick: () => { if (!disabled) jump(page + step); },
        }, { default: () => title });
      };
      return h("nav", { class: "wb-shelf-pages", "aria-label": scope + "翻页" }, [
        button(-1),
        h("span", { role: "status", "aria-label": "第 " + page + " 页，共 " + pages + " 页，" + count + " 项" },
          page + " / " + pages),
        button(1),
      ]);
    };
  },
});

export type ShelfRow = {
  id: number; title: string; detail: string; time: string; agents: string[]; pick(): void;
};
export type ShelfResults = { id: string; start: number; count: number; active: number; rows: ShelfRow[] };

export const ShelfMatches = defineComponent({
  name: "CollaborationShelfMatches",
  props: {
    model: { type: Object as PropType<ShelfResults>, required: true },
    logos: { type: Object as PropType<Logos>, required: true },
  },
  setup(props) {
    const list = ref<HTMLElement>();
    watch([() => props.model.active, () => props.model.start, () => props.model.rows[0]?.id], () => {
      void nextTick(() => {
        const node = list.value?.querySelector<HTMLElement>('[aria-selected="true"]');
        node?.scrollIntoView({ block: "nearest" });
      });
    }, { immediate: true });
    return () => {
      const { id, start, count, active, rows } = props.model;
      return h("div", { ref: list, class: "co-results wb-shelf-search", role: "listbox",
        id, "aria-label": "协作搜索结果" }, rows.map((row, offset) => {
        const pos = start + offset;
        return h(NButton, { key: row.id, role: "option", id: id + "-" + pos, block: true, quaternary: true,
          tabindex: -1, "aria-posinset": pos + 1, "aria-setsize": count, "aria-selected": pos === active,
          onClick: row.pick,
        }, { default: () => [
          h("span", { class: "co-avatar-stack", "aria-hidden": true }, row.agents.map(agent =>
            h("span", { key: agent, class: "co-avatar-stack-item" }, [
              props.logos.avatar("search-" + row.id, agent, 18),
            ]))),
          h("span", { class: "co-grow" }, [
            h("b", { class: "co-clip" }, row.title),
            h("small", { class: "co-clip" }, row.detail),
          ]),
          h("small", { class: "co-time" }, row.time),
        ] });
      }));
    };
  },
});
