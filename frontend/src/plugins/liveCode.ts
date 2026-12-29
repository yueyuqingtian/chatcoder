import { defineComponent, h, onBeforeUnmount, shallowRef, watch, type PropType, type VNodeChild } from "vue";
import { coloredRows, type ColorToken, type TokenRow } from "../core/liveFence";

type Highlighter = (value: string, lang: string, done: (lines: string[] | null) => void) => () => void;

function draw(token: ColorToken): VNodeChild {
  return typeof token === "string" ? token : h("span", { class: token.name }, token.children.map(draw));
}

const LiveLine = defineComponent({
  name: "LiveCodeLine",
  props: { row: { type: Object as PropType<TokenRow>, required: true } },
  setup(props) {
    // 已有行复用不可变的 token；Vue 不会因最后一行追加而反复重建全部高亮节点。
    return () => props.row.tokens.map(draw);
  },
});

/** 可见文字直接取本次正文；着色不阻塞追加。每个围栏最多一个在途快照及一个尾定时器。 */
export const LiveCode = defineComponent({
  name: "LiveCode",
  props: {
    text: { type: String, required: true },
    language: { type: String, required: true },
    highlight: { type: Function as PropType<Highlighter>, required: true },
  },
  setup(props) {
    const paint = shallowRef<{ source: string; rows: TokenRow[] }>({ source: "", rows: [] });
    let generation = 0;
    let pending = false;
    let unavailable = false;
    let cancel: (() => void) | undefined;
    let timer: number | undefined;

    function clear() {
      ++generation;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      pending = false;
      cancel?.();
      cancel = undefined;
      paint.value = { source: "", rows: [] };
    }
    function schedule() {
      if (unavailable || pending || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        const epoch = generation;
        const value = props.text;
        pending = true;
        cancel = props.highlight(value, props.language, lines => {
          if (generation !== epoch) return;
          pending = false;
          // Worker 启动/回应失败时本围栏只显示原文，不随每批 token 重试加载。
          if (!lines) { unavailable = true; return; }
          const rows = coloredRows(value, lines, paint.value.rows);
          if (rows.length) paint.value = { source: value, rows };
          if (props.text !== value) schedule();
        });
      }, 100);
    }
    watch(() => [props.text, props.language] as const, ([text, lang], prev) => {
      // Markdown 会为半行临时补一个换行；同一行继续增长时仍可保留此前各行。
      if (prev && (lang !== prev[1] || !text.startsWith(prev[0].slice(0, -1)))) clear();
      schedule();
    }, { immediate: true, flush: "sync" });
    onBeforeUnmount(clear);

    return () => {
      const { source, rows } = paint.value;
      const text = props.text;
      const boundary = text.startsWith(source) ? source.length : source.lastIndexOf("\n", source.length-2)+1;
      const nodes: VNodeChild[] = [];
      let cursor = 0;
      for (const row of rows) {
        const end = cursor + row.text.length + 1;
        if (end > boundary || !text.startsWith(row.text, cursor) || text[end-1] !== "\n") break;
        nodes.push(h(LiveLine, { row, key: cursor }), "\n");
        cursor = end;
      }
      if (cursor < text.length) nodes.push(text.slice(cursor));
      return h("code", { class: "hljs language-"+props.language, "data-live-code": "vue" }, nodes);
    };
  },
});
