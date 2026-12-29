/** 单段快路只放行不含 CommonMark / GFM / 数学 / 路径语义的文字。
 * 长段继续沿用具有视口延迟挂载的富文本。任何疑问交回完整解析器。 */
const simple = /^[\p{L}\p{N}\p{M}\p{So} ，。？！；、：…“”‘’（）]+$/u;

export function isPlainParagraph(source: string): boolean {
  return source.length > 0 && source.length <= 12000 && source.trim() === source && simple.test(source);
}

/** 活动尾部不进历史缓存。只检查追加的部分；遇到替换、截短或拆开的代理对从头验证。
 * 逐词输入可能在空格处短暂停住，这不应让本来没有标记的文字切换解析器。 */
export function liveParagraph() {
  let previous = "";
  let safe = false;
  return (source: string) => {
    if (!source || source.length > 96000 || source[0] === " ") {
      previous = "";
      return safe = false;
    }
    if (source === previous) return safe;
    if (safe && source.startsWith(previous)) safe = simple.test(source.slice(previous.length));
    else if (!previous || !source.startsWith(previous) || /[\uD800-\uDBFF]$/.test(previous))
      safe = simple.test(source);
    previous = source;
    return safe;
  };
}

/** 仅解析完全无歧义的标题、单段和紧凑列表。任何可选语法原样交回完整管线。 */
export type OutlineBlock =
  | { tag: "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"; text: string }
  | { tag: "ul" | "ol"; items: string[] };
type Heading = Exclude<OutlineBlock["tag"], "p" | "ol" | "ul">;

export function outlineBlocks(source: string): OutlineBlock[] | null {
  if (source.length > 12000 || !source.includes("\n") || source.trim() !== source || source.includes("\r")) return null;
  const parts = source.split("\n\n");
  if (parts.length > 40 || source.includes("\n\n\n")) return null;
  const blocks: OutlineBlock[] = [];
  for (const part of parts) {
    if (isPlainParagraph(part)) {
      blocks.push({ tag: "p", text: part });
      continue;
    }
    const title = /^(#{1,6}) ([^\n]+)$/.exec(part);
    if (title && isPlainParagraph(title[2])) {
      blocks.push({ tag: ("h" + title[1].length) as Heading, text: title[2] });
      continue;
    }
    // 空行分隔的同类列表应解析为松散列表。嵌套、待办、跳号不进入快路。
    const tag = part.startsWith("- ") ? "ul" : part.startsWith("1. ") ? "ol" : null;
    if (!tag || blocks.at(-1)?.tag === tag) return null;
    const lines = part.split("\n");
    if (lines.length > 60) return null;
    const items: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const marker = tag === "ul" ? "- " : String(i+1) + ". ";
      if (!lines[i].startsWith(marker)) return null;
      const text = lines[i].slice(marker.length);
      if (!isPlainParagraph(text)) return null;
      items.push(text);
    }
    blocks.push({ tag, items });
  }
  return blocks;
}
