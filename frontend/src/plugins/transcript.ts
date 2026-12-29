/** 不接触网络和消息存储。Vue 只接收应显示的文本和当前查找操作。 */
import { createTextVNode, defineComponent, h, onBeforeUnmount, onMounted, ref, watch, type PropType } from "vue";
import { NInput, NTooltip, NButton, type InputInst } from "naive-ui";
import type { OutlineBlock } from "../core/plainText";
import "./transcript.css";

export const PlainParagraph = defineComponent({
  name: "PlainParagraph",
  props: { source: { type: String, required: true } },
  setup(props) {
    // 使用一个稳定的文字节点。逐批增量只写 nodeValue，不整段替换子节点；仍只显示纯文本。
    return () => h("p", { class: "md-p", "data-text-renderer": "vue" }, [createTextVNode(props.source)]);
  },
});

/** 只接收解析器放行的纯文字节点，真实链接、图片、HTML 与公式仍走完整管线。 */
export const OutlineText = defineComponent({
  name: "OutlineText",
  props: { blocks: { type: Array as PropType<readonly OutlineBlock[]>, required: true } },
  setup(props) {
    return () => props.blocks.flatMap((block, index) => {
      const body = "items" in block
        ? ["\n", ...block.items.flatMap((text, i) => [h("li", {class:"md-li",key:i}, text), "\n"])]
        : block.text;
      const element = h(block.tag, { class: "md-" + block.tag, key:index }, body);
      return index ? ["\n",element] : [element];
    });
  },
});

type HistoryCommand = { loading: boolean; label: string; load(): void };
export type FindState = {
  en?: boolean; history?: HistoryCommand;
  text: string; count: number; ordinal: number; outside: boolean;
  more: boolean; busy: boolean; failed: boolean; tip: string;
  change(value: string): void; jump(step: 1 | -1): void; close(): void;
  load(): void; retry(): void; bind(input: HTMLInputElement | null): void;
};

export const FindInTranscript = defineComponent({
  name: "FindInTranscript",
  props: {
    state: { type: Object as PropType<FindState>, required: true },
    icons: { type: Object as PropType<{ up: string; close: string; search: string; history: string }>, required: true },
  },
  setup(props) {
    const root = ref<HTMLDivElement>(), field = ref<InputInst>();
    onMounted(() => {
      props.state.bind(root.value?.querySelector("input") ?? null);
      field.value?.focus();
    });
    onBeforeUnmount(() => { props.state.bind(null); });
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
      const model = props.state;
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation(); model.close();
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault(); event.stopPropagation();
        if (model.busy) return;
        if (model.failed) model.retry();
        else if (model.count) model.jump(event.shiftKey ? -1 : 1);
      }
    }
    const glyph = (d: string, flip = false) => h("svg", {
      width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
      "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
    }, [h("path", { d, transform: flip ? "rotate(180 12 12)" : undefined })]);
    const button = (label: string, run: () => void, disabled: boolean, icon?: ReturnType<typeof glyph>, history = false) =>
      h(NTooltip, { delay: 400 }, {
        trigger: () => h(NButton, {
          size: "tiny", quaternary: true, disabled, "aria-label": label, onClick: run,
          "data-find-history": history ? "" : undefined,
          class: icon ? "tf-icon" : "tf-label",
        }, { default: () => icon || label }),
        default: () => label,
      });
    return () => {
      const m = props.state;
      const t = (zh: string, en: string) => m.en ? en : zh;
      const current = m.busy ? t("查找中","Finding…") : m.failed ? t("查找失败","Failed")
        : !m.text.trim() ? "" : !m.count ? t("无结果","No results") : (m.outside ? t("共 ","Total ") + m.count
          : m.ordinal + "/" + m.count) + (m.more ? "+" : "");
      return h("div", {
        ref: root, role: "search", class: "wb-find", "aria-label": t("查找会话","Find in conversation"), onKeydown: key,
      }, [
        h(NInput, {
          ref: field, value: m.text, placeholder: t("搜索消息内容…","Search messages…"), size: "small", bordered: false,
          onUpdateValue: m.change, inputProps: { "aria-label": t("搜索消息内容","Search messages"), spellcheck: false },
          themeOverrides: {
            color: "transparent", colorFocus: "transparent", textColor: "var(--text-1)",
            placeholderColor: "var(--text-3)", caretColor: "var(--text-1)",
          },
        }, { prefix: () => glyph(props.icons.search) }),
        current && h(NTooltip, { delay: 300 }, {
          trigger: () => h("span", { class: "tf-count", role: "status", "aria-live": "polite" }, current),
          default: () => !m.busy && !m.failed && m.count ? m.tip : current,
        }),
        m.failed ? button(t("重试","Retry"), m.retry, false) : m.more && button(t("更多结果","More results"), m.load, m.busy),
        button(t("上一个","Previous match"), () => m.jump(-1), !m.count || m.busy, glyph(props.icons.up)),
        button(t("下一个","Next match"), () => m.jump(1), !m.count || m.busy, glyph(props.icons.up, true)),
        m.history && button(m.history.label, () => {
          // 最后一页会移除历史按钮；键盘焦点仍留在本次查找，而不掉到文档根。
          m.history?.load();
          field.value?.focus();
        }, m.history.loading, glyph(props.icons.history), true),
        button(t("关闭搜索","Close search"), m.close, false, glyph(props.icons.close)),
      ]);
    };
  },
});

// plan-20261216：三个动作各有可替换键；命令只在本次渲染寿命内有效，不向插件暴露消息存储。
export type FlowAction = {
  kind: "history" | "searchTrigger" | "latest";
  run(): void; label: string; loading?: boolean;
  watchReply?(mark: () => void): () => void;
  updatedLabel?: string;
  replyId?: number;
};
export const FlowControl = defineComponent({
  name: "FlowControl",
  props: {
    action: { type: Object as PropType<FlowAction>, required: true },
    icon: { type: String, required: true },
  },
  setup(props) {
    // 同一枚按钮只点亮一次。回到底部卸载后重置；向上翻页不因旧消息前插点亮。
    const updated = ref(false);
    watch(() => props.action.watchReply, (listen, _, close) => {
      updated.value = false;
      if (listen) close(listen(() => { updated.value = true; }));
    }, { immediate: true });
    watch(() => props.action.replyId, (id, old) => {
      if (id != null && id > (old ?? 0)) updated.value = true;
    });
    return () => {
      const a = props.action;
      const label = updated.value && a.updatedLabel ? a.updatedLabel : a.label;
      const earlier = a.kind === "history", search = a.kind === "searchTrigger";
      const control = () => h(NButton, {
        class: ["tf-action", earlier ? "flow-history-btn" : search ? "flow-search-btn" : "flow-scroll-bottom-btn"],
        bordered: false, quaternary: true, size: "tiny", disabled: a.loading, loading: a.loading,
        "aria-label": label, "data-has-update": updated.value ? "true" : undefined, onClick: a.run,
      }, { default: () => earlier ? a.label : h("svg", {
        width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
        "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
      }, [h("path", { d: props.icon })]) });
      return earlier ? control() : h(NTooltip, { delay: 350 }, {
        trigger: control, default: () => label + (search ? " (Ctrl+F)" : ""),
      });
    };
  },
});
