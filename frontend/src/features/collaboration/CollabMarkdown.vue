<script setup lang="ts">
import { provide, computed, defineComponent, h, type VNodeChild } from "vue";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import NativeTable from "../../native-stream/NativeTable.vue";
import NativeCodeBlock from "../../native-stream/NativeCodeBlock.vue";
import { openLightbox } from "../../design/lightboxStore";

const props = defineProps<{ source: string; en?: boolean; streaming?:boolean }>();
provide("streaming-markup",computed(()=>!!props.streaming));
const parse = unified().use(remarkParse).use(remarkGfm).freeze();
type MdNode = {
  type: string;
  value?: string;
  children?: MdNode[];
  lang?: string;
  meta?: string;
  depth?: number;
  start?: number;
  ordered?: boolean;
  checked?: boolean;
  url?: string;
  alt?: string;
};
const simpleTags: Record<string, string> = {
  paragraph: "p",
  strong: "strong",
  emphasis: "em",
  delete: "del",
  blockquote: "blockquote",
  listItem: "li",
};
const hasRich = /[<~*_\x60\[|\\]|(^|\n)\s*(?:#{1,6}|>|[-+]|\d+\.)\s|https?:/;

const Body = defineComponent({
  name: "CollabMarkdownBody",
  props: { text: { type: String, required: true }, en: Boolean },
  setup(p) {
    return (): VNodeChild => {
      try {
        const tree = parse.parse(p.text) as MdNode;
        const draw = (n: MdNode): VNodeChild => {
          const val = n.value ?? "";
          const kids = () => (n.children ?? []).map(draw);
          switch (n.type) {
            case "heading":
              return h("h" + Math.min(6, Math.max(1, n.depth ?? 2)), kids());
            case "code":
              return h(NativeCodeBlock, { source: val + (val.endsWith("\n") ? "" : "\n"), language: n.lang || "", meta: n.meta, en: p.en });
            case "inlineCode":
              return h("code", { class: "md-inline-code" }, val);
            case "list":
              return h(n.ordered ? "ol" : "ul", { start: n.start }, kids());
            case "listItem":
              return h("li", [n.checked == null ? null : h("input", { type: "checkbox", disabled: true, checked: n.checked }), ...kids()]);
            case "thematicBreak":
              return h("hr");
            case "break":
              return h("br");
            case "table": return h(NativeTable,{node:n,draw});
            case "image": {
              const target = n.url ?? "";
              if (!target || /^\s*(?:javascript|vbscript):/i.test(target)) return n.alt || null;
              return h("img", {
                src: target, alt: n.alt || "", loading: "lazy", class: "ntr-md-img",
                style: { maxWidth: "100%", borderRadius: "var(--r-md)", cursor: "zoom-in", display: "block", marginBlock: "6px" },
                onClick: () => openLightbox(target, n.alt || ""),
              });
            }
            case "link": {
              const target = n.url ?? "";
              if (!target || /^\s*(?:javascript|data|vbscript):/i.test(target)) return kids();
              return h("a", { href: target, target: "_blank", rel: "noopener noreferrer", class: "ntr-link" }, kids());
            }
            default:
              if (Object.hasOwn(simpleTags, n.type)) return h(simpleTags[n.type], kids());
              return n.children ? kids() : val;
          }
        };
        return draw(tree);
      } catch {
        return h("p", { class: "ntr-plain" }, p.text);
      }
    };
  },
});

const isRich = computed(() => hasRich.test(props.source) && props.source.length <= 200_000);
</script>

<template>
  <div v-if="source" class="md-body co-md-body ntr-markup">
    <Body v-if="isRich" :text="source" :en="en" />
    <p v-else class="ntr-plain">{{ source }}</p>
  </div>
</template>

<style scoped>
.co-md-body { line-height: 1.55; word-break: break-word; }
.co-md-body :deep(p:first-child) { margin-top: 0; }
.co-md-body :deep(p:last-child) { margin-bottom: 0; }
</style>
