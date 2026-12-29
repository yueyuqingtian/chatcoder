/** 阅读索引虚拟窗口。固定摘要行，子节点仅在跨行和索引变化时更新；尾流与历史分开订阅。 */
import {
  computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref,
  shallowRef, type PropType,
} from "vue";
import { NButton } from "naive-ui";
import { WorkbenchTheme } from "../theme";
import { restoreTop, windowRange, type ReaderSource, type ReaderSnapshot, type RoundSummary } from "../core/transcript";
import "./reader.css";

// 只翻译界面和适配口明确标记的系统标题，用户同名消息与工具输出始终保留原文。
const zh = {
  title: "阅读索引", latest: "回到最新", back: "返回会话", older: "加载更早", retry: "重试加载",
  label: "会话摘要，选择一项定位原文", empty: "还没有可阅读的记录", detail: "打开会话查看详情",
  answering: "正在回复", waiting: "等待新的内容…", action: "返回原文",
  agents: "等待子代理结束…", pending: (n: number) => n + " 个运行中",
  heading: { own: "我的消息", record: "会话记录", reverted: "已回滚" },
  status: { error: "异常", complete: "已完成", busy: "进行中", reverted: "已回滚" },
  summaries: (n: number) => n + " 条摘要",
  operations: (n: number) => n + " 项操作",
};
const en: typeof zh = {
  title: "Reading index", latest: "Latest", back: "Back to chat", older: "Load earlier", retry: "Retry",
  label: "Chat summaries. Choose a message to open it in the conversation.",
  empty: "No messages yet", detail: "Open chat for details",
  answering: "Replying", waiting: "Waiting for a reply…", action: "Open in chat",
  agents: "Waiting for subagents…", pending: (n: number) => n + (n === 1 ? " running subagent" : " running subagents"),
  heading: { own: "My message", record: "Message", reverted: "Reverted" },
  status: { error: "Error", complete: "Complete", busy: "In progress", reverted: "Reverted" },
  summaries: (n: number) => n + (n === 1 ? " summary" : " summaries"),
  operations: (n: number) => n + (n === 1 ? " action" : " actions"),
};

const ReaderRow = defineComponent({
  props: {
    item: { type: Object as PropType<RoundSummary>, required: true },
    en: Boolean,
    open: { type: Function as PropType<(turn: number | null) => void>, required: true },
  },
  setup(props) {
    return () => {
      const row = props.item;
      const text = props.en ? en : zh;
      const heading = row.heading ? text.heading[row.heading] : row.question || text.heading.record;
      const tools = row.tools > 0 ? text.operations(row.tools) : "";
      const state = text.status[row.state];
      return h("button", {
        type: "button", class: "reader-round", "data-state": row.state,
        onClick: () => props.open(row.turn),
        "aria-label": [row.heading ? heading : row.question || row.preview || heading,
          tools, state !== heading ? state : "", text.action].filter(Boolean).join(props.en ? ", " : "，"),
      }, [
        h("div", { class: "reader-head" }, [
          h("strong", heading),
          tools && h("span", tools),
          h("span", { class: "reader-state" }, state),
        ]),
        h("div", { class: "reader-excerpt" }, row.preview || text.detail),
      ]);
    };
  },
});

const LiveRow = defineComponent({
  props: {
    en: Boolean,
    stream: { type: Object as PropType<NonNullable<ReaderSnapshot["live"]>>, required: true },
  },
  setup(props) {
    return () => {
      const t = props.en ? en : zh;
      const { pending, tool, text } = props.stream;
      return h("div", { class: "reader-round reader-stream", "data-state": "busy" }, [
        h("div", { class: "reader-head" }, [
          h("strong", pending ? t.agents : t.answering),
          h("span", { class: "reader-tool" }, tool),
        ]),
        h("div", { class: "reader-excerpt", role: pending ? "status" : undefined },
          pending ? t.pending(pending) : text || t.waiting),
      ]);
    };
  },
});

export const TranscriptReader = defineComponent({
  name: "TranscriptReader",
  props: {
    source: { type: Object as PropType<ReaderSource>, required: true },
    open: { type: Function as PropType<(turn: number | null) => void>, required: true },
    older: { type: Function as PropType<() => void>, required: true },
    hasOlder: Boolean, loading: Boolean, failed: Boolean, en: Boolean,
  },
  setup(props) {
    const copy = computed(() => props.en ? en : zh);
    const initial = props.source.read();
    const rows = shallowRef(initial.rows);
    const live = shallowRef(initial.live);
    const viewport = ref<HTMLElement>();
    const rate = ref(132);
    const top = ref(0), height = ref(400);
    const follow = ref(true);
    const style = document.documentElement.style;
    const span = computed(() => windowRange(rows.value.length + Number(!!live.value), rate.value, top.value, height.value));
    let stopped = false;
    let frame = 0;
    let dispose: (() => void) | undefined;
    function position(anchor?: number) {
      void nextTick(() => {
        const el = viewport.value;
        if (!el || stopped) return;
        if (!follow.value && span.value.total <= height.value) follow.value = true;
        if (follow.value) el.scrollTop = el.scrollHeight;
        else if (anchor !== undefined) el.scrollTop = anchor;
        top.value = el.scrollTop;
      });
    }
    function onScroll() {
      const el = viewport.value;
      if (!el) return;
      top.value = el.scrollTop;
      follow.value = el.scrollHeight - el.scrollTop - el.clientHeight < 3;
    }

    function refresh() {
      frame = 0;
      if (stopped) return;
      const snapshot = props.source.read();
      const changed = rows.value !== snapshot.rows || !!live.value !== !!snapshot.live;
      const anchor = !follow.value && changed
        ? restoreTop(rows.value, snapshot.rows, top.value, rate.value, rate.value) : undefined;
      rows.value = snapshot.rows;
      live.value = snapshot.live;
      if (changed) position(anchor);
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(refresh); }
    const sync = () => {
      const el = viewport.value;
      if (!el) return;
      const size = Math.max(120, Math.ceil(parseFloat(getComputedStyle(el).fontSize) * 8.75));
      const nextHeight = el.clientHeight;
      if (height.value === nextHeight && rate.value === size) return;
      const anchor = restoreTop(rows.value, rows.value, el.scrollTop, rate.value, size);
      height.value = nextHeight;
      rate.value = size;
      position(anchor);
    };
    const resize = new ResizeObserver(sync);
    // plan-20261216-split-ink：世界、色深和侧栏调整不改变摘要行步高。
    // 先比较根内联令牌，只有字号变化才读渲染样式；容器高度依旧走 ResizeObserver。
    const fontKey = () => style.fontSize + "/" + style.getPropertyValue("--ui-font-size");
    let previousFont = fontKey();
    const fonts = new MutationObserver(() => {
      const next = fontKey();
      if (next === previousFont) return;
      previousFont = next;
      sync();
    });
    onMounted(() => {
      dispose = props.source.subscribe(schedule);
      resize.observe(viewport.value!);
      fonts.observe(document.documentElement, { attributeFilter: ["style"] });
      refresh(); sync();
    });
    onBeforeUnmount(() => {
      stopped = true;
      dispose?.();
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect(); fonts.disconnect();
    });

    const windowRows = computed(() => {
      const { start, end } = span.value;
      const children = [];
      for (let i = start; i < end; i++) {
        const item = rows.value[i];
        children.push(h("div", {
          key: item?.id ?? "stream",
          "data-index": i, "data-round": item?.id,
          class: "reader-row message-flow-virtual-item",
          style: { top: i * rate.value + "px", height: rate.value + "px" },
        }, [item ? h(ReaderRow, { item, open: props.open, en: props.en }) :
          live.value && h(LiveRow, { stream: live.value, en: props.en })]));
      }
      return children;
    });
    return () => h(WorkbenchTheme, null, () =>
      h("section", { class: "reader-body", "aria-label": copy.value.title }, [
        h("div", { class: "reader-actions" }, [
          h("strong", props.en ? [h("span", { class: "reader-context" }, "Reading "), "Index"] : copy.value.title),
          h("span", { class: "reader-count" }, copy.value.summaries(rows.value.length)),
          props.hasOlder && h(NButton, {
            text: true, loading: props.loading, size: "small", onClick: props.older,
          }, () => props.failed ? copy.value.retry : copy.value.older),
          // 与摘要分离；预留按钮槽，离底/贴底不会令表头换行或改变虚拟窗口高度。
          h("div", { class: "reader-jumps" }, [
            h("span", { class: "reader-end-slot" }, [
              !follow.value && h(NButton, {
                class: "reader-latest flow-scroll-bottom-btn", size: "small", quaternary: true,
                onClick: () => {
                  viewport.value?.focus({ preventScroll: true });
                  follow.value = true;
                  position();
                },
              }, () => copy.value.latest),
            ]),
            h(NButton, {
              quaternary: true, size: "small", class: "reader-return", onClick: () => props.open(null),
            }, () => copy.value.back),
          ]),
        ]),
        h("div", {
          ref: viewport, class: "message-flow reader-scroll", tabindex: 0,
          "aria-label": copy.value.label, onScroll,
          onWheelPassive: (e: WheelEvent) => {
            if (e.deltaY < 0 && span.value.total > height.value) follow.value = false;
          },
        }, [
          span.value.total
            ? h("div", { class: "reader-track", style: { height: span.value.total + "px" } }, windowRows.value)
            : h("p", { class: "reader-empty" }, copy.value.empty),
        ]),
      ]));
  },
});
