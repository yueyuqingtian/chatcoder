/** Markdown AST 后台 Worker（L1-FE-006）：仅解析大文本并剥离无用 position 字段，降低主线程阻塞与结构化克隆开销。 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

export type MdAstNode = {
  type: string;
  value?: string;
  children?: MdAstNode[];
  lang?: string;
  depth?: number;
  start?: number;
  ordered?: boolean;
  checked?: boolean;
  url?: string;
  alt?: string;
  identifier?: string;
};

type RawNode = MdAstNode & { children?: RawNode[]; position?: unknown };

const parse = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze();

function compact(node: RawNode): MdAstNode {
  const out: MdAstNode = { type: node.type };
  if (node.value !== undefined) out.value = node.value;
  if (node.lang !== undefined) out.lang = node.lang;
  if (node.depth !== undefined) out.depth = node.depth;
  if (node.start !== undefined) out.start = node.start;
  if (node.ordered !== undefined) out.ordered = node.ordered;
  if (node.checked !== undefined && node.checked !== null) out.checked = node.checked;
  if (node.url !== undefined) out.url = node.url;
  if (node.alt !== undefined) out.alt = node.alt;
  if (node.identifier !== undefined) out.identifier = node.identifier;
  if (node.children?.length) out.children = node.children.map(compact);
  return out;
}

self.onmessage = (event: MessageEvent<{ id: number; source: string }>) => {
  const { id, source } = event.data ?? {};
  if (typeof id !== "number" || typeof source !== "string") return;
  try {
    const tree = compact(parse.parse(source) as RawNode);
    self.postMessage({ id, tree });
  } catch {
    self.postMessage({ id, tree: null });
  }
};
