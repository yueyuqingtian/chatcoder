import { defineComponent, h, type PropType } from "vue";
import { NButton } from "naive-ui";
import "./queueDraft.css";

export type HeldQueueDraft = {
  text: string; reason: string; confirming: boolean;
  restore(): void; discard(): void; cancel(): void;
};
export const QueueDraft = defineComponent({
  name: "QueueDraft",
  props: { model: { type: Object as PropType<HeldQueueDraft>, required: true } },
  setup(props) {
    return () => {
      const { text, reason, confirming, restore, discard, cancel } = props.model;
      const button = (label: string, action: () => void, disabled = false, danger = false) =>
        h(NButton, { size: "tiny", secondary: true, type: danger ? "error" : "default",
          disabled, onClick: action,
        }, { default: () => label });
      return h("div", { class: "wb-held-queue", role: "group", "aria-label": "待恢复的排队草稿" }, [
        h("details", [h("summary", "已移出队列，本次打开期间可恢复"), h("p", text)]),
        reason && h("span", { role: "status" }, reason),
        h("div", { class: "wb-held-buttons" }, confirming ? [
          button("取消", cancel), button("确认放弃排队草稿", discard, false, true),
        ] : [
          button("恢复排队草稿", restore, !!reason), button("放弃", discard),
        ]),
      ]);
    };
  },
});
