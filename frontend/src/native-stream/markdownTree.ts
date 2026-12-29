import NativeTable from "./NativeTable.vue";
import { defineComponent, h, onBeforeUnmount, shallowRef, watch, type PropType, type VNodeChild } from "vue";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import Glyph from "../design/atoms/Glyph.vue";
import { MathExpression } from "./formula";
import { openLightbox } from "../design/lightboxStore";
import { syntaxCache } from "./syntaxCache";
import { WORKER_MARKDOWN_MIN_CHARS, cachedWorkerAst, parseMarkdownInWorker } from "./markdownWorker";
import NativeCodeBlock from "./NativeCodeBlock.vue";
import { cachedFileExists, probeFileExists } from "./fileRefProbe";
import type { NativeTranscriptModel } from "./types";

const FILE_ICON_D = "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6";
const IMG_ICON_D = "M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5zm4.5 4a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm11.5 8-5-5-4 4-2-2-5 5";
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;
const FILE_REF_RE = /^(?!-)(?!.*(?:\.\.|[<>:"|?*\u0000-\u001f]))(?:(?:[A-Za-z]:[\\/])|(?:[./\\]))?[^\s<>:"|?*`]+?\.(?:tsx?|jsx?|mjs|cjs|vue|rs|py|go|java|kt|cs|cpp|cc|c|hpp|h|css|scss|sass|less|html?|jsonc?|ya?ml|toml|xml|svg|mdx?|txt|log|sql|sh|bash|zsh|ps1|bat|cmd|ini|conf|env|csv|tsv|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|bmp|ico|avif|mp3|wav|mp4|webm|ogg)(?:(?::(\d+)(?::\d+)?)|(?:#L(\d+)(?:-L\d+)?))?$/i;
const REMOTE_IMG_RE = /^(?:https?:|data:image\/|\/api\/uploads\/)/i;
const REMOTE_LINK_RE = /^(?:https?:|mailto:)/i;

// plan-ui9fix23：仅识别明确带常见文件后缀且无命令/通配符噪声的引用，避免误伤普通行内代码。
function detectFileRef(raw: string): { path: string; line?: string; isImage: boolean } | null {
  const s = raw.trim();
  if (!s || s.length > 260 || s !== raw || s.includes("://") || /\s/.test(s)) return null;
  const m = FILE_REF_RE.exec(s);
  if (!m) return null;
  const line = m[1] || m[2];
  const base = line ? s.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, "") : s;
  if (!base || base.startsWith(".") && !base.includes("/") && !base.includes("\\")) return null;
  return { path: base.replace(/\\/g, "/"), line, isImage: IMAGE_EXT_RE.test(base) };
}

// plan-fix24-8：仅在后端确认文件真实存在且非目录时允许点击预览；否则保持为不可点击的普通文本/行内代码。
const FileRefChip = defineComponent({
  name: "FileRefChip",
  props: {
    model: { type: Object as PropType<NativeTranscriptModel>, required: true },
    href: { type: String, required: true },
    isImage: Boolean,
    line: String,
    isLabel: Boolean,
    media: Boolean,
    plainKind: { type: String as PropType<"code" | "text">, default: "code" },
  },
  setup(props, { slots }) {
    const exists = shallowRef<boolean | undefined>(
      cachedFileExists(props.href, props.model.sessionId, props.model.projectId),
    );
    let alive = true;
    onBeforeUnmount(() => { alive = false; });
    watch(
      () => [props.href, props.model.sessionId, props.model.projectId] as const,
      ([href, sid, pid]) => {
        const hit = cachedFileExists(href, sid, pid);
        exists.value = hit;
        if (hit === undefined) {
          void probeFileExists(href, sid, pid).then((ok) => {
            if (alive && props.href === href && props.model.sessionId === sid) exists.value = ok;
          });
        }
      },
      { immediate: true },
    );
    return () => {
      const content = slots.default?.();
      if (!exists.value) {
        if (props.plainKind === "text") {
          return h("span", { class: "md-file-missing" }, content);
        }
        return h("code", { class: "md-inline-code" }, props.line ? [content, `:${props.line}`] : content);
      }
      return h("button", {
        type: "button",
        class: ["md-file-link", props.isLabel && "is-label", props.media && "md-media-file"].filter(Boolean),
        "aria-label": `${props.isImage ? "在右侧预览图片" : "在右侧查看文件"} ${props.href}`,
        "aria-description": props.href,
        onClick: () => props.model.onAction("open", { href: props.href, sessionId: props.model.sessionId }),
      }, [
        h(Glyph, { path: props.isImage ? IMG_ICON_D : FILE_ICON_D, size: 13, class: "file-ic" }),
        h("span", { class: "md-file-link-text" }, content),
        props.line ? h("span", { class: "md-file-line" }, `:${props.line}`) : null,
        props.media ? h("span", { class: "md-media-file-hint" }, props.model.en ? "Open" : "查看") : null,
      ]);
    };
  },
});

function fileButton(
  model: NativeTranscriptModel,
  href: string,
  label: VNodeChild,
  opts: { isImage?: boolean; line?: string; isLabel?: boolean; media?: boolean; plainKind?: "code" | "text" },
) {
  const child = label === null || label === undefined || typeof label === "boolean"
    ? ""
    : Array.isArray(label)
      ? label
      : typeof label === "string" || typeof label === "number"
        ? String(label)
        : [label];
  return h(FileRefChip, {
    model,
    href,
    isImage: opts.isImage,
    line: opts.line,
    isLabel: opts.isLabel,
    media: opts.media,
    plainKind: opts.plainKind ?? (opts.isLabel ? "text" : "code"),
  }, { default: () => child });
}

const parse = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze();
type Node = { type:string; value?:string; children?:Node[]; lang?:string; meta?:string; depth?:number; start?:number;
  ordered?:boolean; spread?:boolean; checked?:boolean; url?:string; alt?:string; identifier?:string; };
const sourceModel = {type:Object as PropType<NativeTranscriptModel>, required:true} as const;
const tags: Record<string, string> = {
  paragraph:"p",strong:"strong",emphasis:"em",delete:"del",blockquote:"blockquote",listItem:"li",
};
const parsed=syntaxCache((value:string)=>parse.parse(value) as Node);
function drawTree(tree:Node, model:NativeTranscriptModel|undefined, historyEn=false):VNodeChild {
  const links = new Map<string,string>();
  for (const part of tree.children ?? []) if (part.type === "definition" && part.identifier && part.url) {
    links.set(part.identifier, part.url);
  }
  let mathBudget=64;
  // 子历史沿用原渲染层的语义类名；普通工作台不改变 DOM 或交互。
  function draw(n:Node, tightHistoryItem=false):VNodeChild {
    const value = n.value ?? "";
    const children = () => (n.children ?? []).map(child=>draw(child));
    switch (n.type) {
      case "heading": { const tag="h"+Math.min(6,Math.max(1,n.depth??2));return h(tag,model?null:{class:"md-"+tag},children()); }
      case "code": return h(NativeCodeBlock,{source:value + (value.endsWith("\n") ? "" : "\n"),language:n.lang || "",meta:n.meta,en:model?.en??historyEn,sourceOnly:!model});
      case "inlineCode": {
        if (model) {
          const ref = detectFileRef(value);
          if (ref) return fileButton(model, ref.path, ref.line ? value.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, "") : value, { isImage: ref.isImage, line: ref.line });
        }
        return h("code",{class:"md-inline-code"},value);
      }
      case "math": case "inlineMath": return model && mathBudget-- > 0
        ? h(MathExpression,{expression:value,display:n.type==="math"})
        : h(n.type==="math"?"pre":"code",{class:"ntr-formula","data-math":"source"},value);
      case "list": {
        const tag=n.ordered?"ol":"ul";
        if(model)return h(tag,{start:n.start},children());
        return h(tag,{start:n.start,class:"md-"+tag},(n.children??[]).map(child=>draw(child,!n.spread&&!child.spread)));
      }
      case "listItem": {
        const items=tightHistoryItem?(n.children??[]).flatMap(child=>child.type==="paragraph"?(child.children??[]).map(v=>draw(v)):[draw(child)]):children();
        return h("li",model?null:{class:"md-li"},[n.checked==null?null:h("input",{type:"checkbox",disabled:true,checked:n.checked}),...items]);
      }
      case "thematicBreak": return h("hr");
      case "break": return h("br");
      case "definition": return null;
      case "table": return h(NativeTable,{node:n,draw:(child:Node)=>draw(child),displayOnly:!model});
      case "image": case "imageReference": {
        const target = n.url ?? links.get(n.identifier ?? "") ?? "";
        const alt = n.alt || "";
        if(!model)return alt || null; // 子历史没有资源读取能力：不创建 img，不打开灯箱。
        if (!target || /^\s*(?:javascript|vbscript):/i.test(target)) return alt || null;
        if (!REMOTE_IMG_RE.test(target)) {
          const label = alt || target.split(/[\\/]/).pop() || target;
          return fileButton(model, target, label, { isImage: true, isLabel: !!alt, media: true });
        }
        return h("span", { class: "md-media-card" }, [
          h("img", {
            src: target, alt, loading: "lazy", class: "ntr-md-img",
            style: { maxWidth: "100%", borderRadius: "var(--r-lg)", cursor: "zoom-in", display: "block" },
            onClick: () => openLightbox(target, alt),
          }),
        ]);
      }
      case "link": case "linkReference": {
        const target = n.url ?? links.get(n.identifier ?? "") ?? "";
        const label = n.alt || children();
        if(!model)return label; // 显示标签而非目的地址，不挂载外链或宿主 opener。
        if (!target || /^\s*(?:javascript|data|vbscript):/i.test(target)) return label;
        if (!REMOTE_LINK_RE.test(target)) {
          return fileButton(model, target, label || target, { isImage: IMAGE_EXT_RE.test(target), isLabel: true });
        }
        return h("button", {type:"button", class:"ntr-link", "aria-description":target,
          onClick:() => model.onAction("open",{href:target, sessionId:model.sessionId})}, label || target);
      }
      default:
        if (Object.hasOwn(tags,n.type)) {
          const tag=tags[n.type],styled=!model&&(tag==="p"||tag==="strong"||tag==="blockquote");
          return h(tag,styled?{class:"md-"+tag}:null,children());
        }
        return n.children ? children() : value;
    }
  }
  return draw(tree);
}
export const rich = /[<~*_\x60$\[|\\]|(^|\n)\s*(?:#{1,6}|>|[-+]|\d+\.)\s|https?:|www\./;
// The recursive AST renderer returns Vue fragments; do not insert a wrapper for each paragraph.
// 短文本与已命中缓存的归档消息保持同步解析零闪烁；超长未缓存文本转入 2-Worker 池避免阻塞 120Hz 主线程。
function useArticle(p:{source:string;model?:NativeTranscriptModel;archive?:object;en?:boolean}){

    const asyncTree=shallowRef<{source:string;tree:Node|null}>();
    let cancel:(()=>void)|undefined;
    watch(()=>p.source,source=>{
      cancel?.();cancel=undefined;
      if(source.length<WORKER_MARKDOWN_MIN_CHARS||typeof Worker==="undefined"){
        asyncTree.value=undefined;
        return;
      }
      const cached=cachedWorkerAst(source);
      if(cached){asyncTree.value={source,tree:cached};return;}
      cancel=parseMarkdownInWorker(source,tree=>{
        cancel=undefined;
        if(p.source===source)asyncTree.value={source,tree};
      });
    },{immediate:true});
    onBeforeUnmount(()=>{cancel?.();cancel=undefined;});
    return ()=>{
      try{
        const source=p.source;
        if(source.length>=WORKER_MARKDOWN_MIN_CHARS&&typeof Worker!=="undefined"){
          const hit=asyncTree.value?.source===source?asyncTree.value.tree:cachedWorkerAst(source);
          if(hit)return drawTree(hit,p.model,p.en);
          if(asyncTree.value?.source===source&&asyncTree.value.tree===null)return drawTree(parsed(source,p.archive),p.model,p.en);
          return h("p",{class:"ntr-plain"},source);
        }
        return drawTree(parsed(source,p.archive),p.model,p.en);
      }catch{return h("p",{class:"ntr-plain"},p.source);}
    };
}
// 主工作台保留原模型；子历史组件对外不接收模型，无法借用父会话命令。
export const RichArticle=defineComponent({name:"NativeRichArticle",props:{source:{type:String,required:true},model:sourceModel,archive:Object},setup:useArticle});
export const HistoryArticle=defineComponent({name:"HistoryArticle",props:{source:{type:String,required:true},en:Boolean},setup:useArticle});
