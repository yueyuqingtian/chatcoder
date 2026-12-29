import { memo, Children, isValidElement, type ReactNode } from "react";
import { markdownComponents } from "./MarkdownBlocks";
import { nodeText } from "./markdownData";
import { markdownUrlTransform, preprocessMarkdownLocalPaths } from "./markdownLinks";
import { skipLongHighlight } from "./markdownSyntax";
import { ViewportBlock } from "./ViewportBlock";
import { isSampling, recordMarkdown } from "../../perf/metrics";
import { RichStream } from "../chat/RichStream";
import type { MarkdownProps } from "./Markdown";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";

/** plan-334-1661 S4（本轮修复）：落库 Markdown 的跨挂载渲染缓存。
 *
 * ── 为什么 ──
 * 消息流是虚拟列表，历史条目在滚动中反复挂载/卸载；而 `Markdown` 的 memo 只按 children
 * 值比较，卸载即丢缓存 ⇒ 每次回翻都要重跑一遍 unified 解析 + rehype-highlight/rehype-katex。
 *
 * ── 做法与上一版的两处修正 ──
 * ① 缓存的是 **ReactMarkdown 的内层渲染结果**，外层 `<div className="md-body">` 每次新建——
 *    上一版把含 `.md-body` 的整棵树塞进缓存，命中后外层再包一层，出现 `.md-body > .md-body`
 *    双层结构（该轮"进入会话卡顿"的嫌疑点之一：后代选择器双重命中 + DOM 结构随命中与否变化）。
 * ② 新增 `cache` 开关：流式中间态（PlanCard 的节流预览文本）每次都产生新内容、永远不会命中，
 *    不应写入 LRU 挤掉真正可复用的历史条目（上一版未区分，属缓存污染）。
 *
 * ── 边界 ──
 * · 只缓存元素树（React 元素是不可变数据，可被重复渲染）；交互子组件（FileLink /
 *   CodeBlockWrapper）在挂载时各自跑自己的 hook（订阅 / 存在性校验），行为与未命中一致。
 * · 单条超长文本（> MD_CACHE_MAX_ONE）不入缓存，避免大对象长期滞留。
 * · 写入发生在渲染阶段：内容只由 children 决定，幂等（并发渲染被丢弃也不影响正确性）。
 */
const MD_CACHE_MAX_ENTRIES = 64;
/** 缓存文本总量上限（近似内存上限，按 key 字符数计） */
const MD_CACHE_MAX_CHARS = 2 * 1024 * 1024;
/** 单条文本上限：超过则不缓存 */
const MD_CACHE_MAX_ONE = 128 * 1024;

const mdCache = new Map<string, { tree: ReactNode; nodes: number }>();
let mdCacheChars = 0;
let mdCacheNodes = 0;
function countNodes(node: ReactNode): number {
  if (Array.isArray(node)) return node.reduce((sum, child) => sum + countNodes(child), 0);
  return isValidElement<{ children?: ReactNode }>(node) ? 1 + countNodes(node.props.children) : 1;
}

function mdCacheGet(key: string): ReactNode | undefined {
  if (!mdCache.has(key)) return undefined;
  const hit = mdCache.get(key)!;
  // 命中后移到队尾：Map 保持插入顺序，即天然 LRU
  mdCache.delete(key);
  mdCache.set(key, hit);
  return hit.tree;
}

function mdCacheSet(key: string, node: ReactNode): void {
  if (key.length > MD_CACHE_MAX_ONE) return;
  if (mdCache.has(key)) return; // 已存在（并发双渲染）：保留先入的元素树
  const nodes = countNodes(node);
  if (nodes > 20000) return;
  mdCache.set(key, { tree: node, nodes });
  mdCacheChars += key.length;
  mdCacheNodes += nodes;
  while (mdCache.size > MD_CACHE_MAX_ENTRIES || mdCacheChars > MD_CACHE_MAX_CHARS || mdCacheNodes > 20000) {
    const oldest = mdCache.keys().next();
    if (oldest.done) break;
    mdCacheNodes -= mdCache.get(oldest.value)?.nodes ?? 0;
    mdCache.delete(oldest.value);
    mdCacheChars -= oldest.value.length;
  }
}

/** 插件数组提到模块级：每次渲染新建数组会让下游无法做引用比较 */
const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [skipLongHighlight, rehypeHighlight, rehypeKatex];

/** plan-20261017-ux-overhaul 阶段 E：直接调用 react-markdown 的同步函数，拿到「解析 + 高亮后」的元素树。
 *  此前缓存的是 `<ReactMarkdown>` 元素本身——虚拟列表重新挂载时 React 仍会再次执行该组件，
 *  unified 解析与 rehype-highlight / katex 一次都没省下，缓存形同虚设。
 *  react-markdown v10 的同步 `Markdown` 是无 hook 的纯函数（hook 版本是 MarkdownHooks），可安全直接调用。 */
function renderMarkdownTree(text: string, overrides?: Components): ReactNode {
  const prepared = preprocessMarkdownLocalPaths(text);
  return (ReactMarkdown as unknown as (o: Parameters<typeof ReactMarkdown>[0]) => ReactNode)({
    children: prepared,
    remarkPlugins: REMARK_PLUGINS,
    rehypePlugins: REHYPE_PLUGINS,
    urlTransform: markdownUrlTransform,
    components: overrides ? { ...markdownComponents, ...overrides } : markdownComponents,
  });
}

const RichContent = memo(function RichContent({ children, cache = true, components }: MarkdownProps) {
  if (components) cache = false;
  // 命中缓存则直接复用内层元素树（跳过解析与 highlight/katex）；外层 .md-body 每次新建，
  // 保证无论是否命中缓存，DOM 结构恒为单层 .md-body。
  const cached = cache ? mdCacheGet(children) : undefined;
  const started = isSampling() ? performance.now() : 0;
  const inner = cached !== undefined ? cached : renderMarkdownTree(children, components);
  if (cache && cached === undefined) mdCacheSet(children, inner);
  recordMarkdown(cached !== undefined, started ? performance.now() - started : 0, mdCache.size, mdCacheNodes, mdCacheChars);
  const blocks = children.length > 12000 && isValidElement<{ children?: ReactNode }>(inner)
    ? Children.toArray(inner.props.children) : null;
  return <div className="md-body">{blocks?.length ? blocks.map((block, index) => (
    <ViewportBlock key={index} estimate={Math.min(1600, Math.max(48, nodeText(block).length / 55 * 24))}>{block}</ViewportBlock>
  )) : inner}</div>;
});

export default function RichMarkdown({ live, ...props }: MarkdownProps & { live?: boolean }) {
  return live ? <RichStream native={!props.components}>{props.children}</RichStream> : <RichContent {...props} />;
}
