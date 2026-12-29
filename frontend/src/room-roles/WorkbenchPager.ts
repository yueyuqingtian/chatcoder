import { defineComponent, h, type PropType } from "vue";
import { NButton } from "naive-ui";

export type PageNav = {
  label: "活动" | "记录"; page: number; pages: number; count: number;
  jump(page: number): void;
};

/** 只有页码和总量传过界面边界，不复制工具详情或完整回复。 */
export const WorkbenchPager = defineComponent({
  name: "CollaborationPager",
  props: { nav: { type: Object as PropType<PageNav>, required: true } },
  setup(props) {
    return () => {
      const { label, page, pages, count, jump } = props.nav;
      const turn = (delta: -1 | 1) => {
        const title = delta === 1 ? "下一页" : "上一页";
        const disabled = delta === 1 ? page >= pages : page <= 1;
        return h(NButton, { size: "tiny", secondary: true, disabled, "aria-label": title + label,
          onClick: () => { if (!disabled) jump(page + delta); },
        }, { default: () => title });
      };
      return h("nav", { class: "co-row co-between", "aria-label": label + "翻页" }, [
        turn(-1),
        h("small", { role: "status" }, page + " / " + pages + " · " + count + " 条"),
        turn(1),
      ]);
    };
  },
});
