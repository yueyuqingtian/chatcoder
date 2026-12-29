/** 只接收已由流式分块器识别的顶层、无元信息且尚未闭合的普通代码。
 * 公式、预览、图表、嵌套/缩进、复杂语言标签和超长块仍走原生语义组件。 */
const languages = new Set([
  "ts","typescript","js","javascript","json","css","python","py","rust","rs","go","java","kotlin",
  "c","cpp","csharp","cs","bash","sh","sql","ruby","rb","yaml","yml","swift","php","lua","diff",
]);

export function liveFence(text: string, ceiling: 12_000 | 120_000 = 12_000) {
  if (text.length > ceiling || /[\r\0]/.test(text)) return null;
  const header = /^(`{3}|~{3})([a-z]+)\n/.exec(text);
  if (!header || !languages.has(header[2])) return null;
  const raw = text.slice(header[0].length);
  // 尾行可能是已完整但尚未收到下一行的闭栏标记。由完整解析器决定边界。
  if (!raw.trim() || /^(?:[ \t]{0,3})(?:`{3,}|~{3,})[ \t]*$/m.test(raw)) return null;
  const source = raw.endsWith("\n") ? raw : raw + "\n";
  return { source, language: header[2] };
}

export type ColorToken = string | { name: string; children: ColorToken[] };
export type TokenRow = { text: string; markup: string; tokens: ColorToken[] };

/** 使用本地 worker 的配色，但不把其标记写入 DOM。只识别高亮类和纯文字。
 * 解码结果必须与本行源码逐字一致；任何无法确认的行降级为原始文本。 */
const entities: Record<string,string> = { "&amp;":"&", "&lt;":"<", "&gt;":">", "&quot;":'"', "&#x27;":"'" };
function tokens(text: string, markup: string): ColorToken[] {
  if (markup === text || markup.length > 64000) return [text];
  const result: ColorToken[] = [];
  const stack: ColorToken[][] = [result];
  let value = "";
  for (const match of markup.matchAll(/<[^>]*>|[^<]+|</g)) {
    const part = match[0];
    if (part[0] !== "<") {
      const decoded = part.replace(/&(?:amp|lt|gt|quot|#x27);/g, entity => entities[entity]);
      value += decoded;
      stack[stack.length-1].push(decoded);
    } else if (part === "</span>" && stack.length > 1) {
      stack.pop();
    } else {
      const open = /^<span class="(hljs-[\w-]+(?: [\w-]+)*)">$/.exec(part);
      if (!open || stack.length >= 20) return [text];
      const children: ColorToken[] = [];
      stack[stack.length-1].push({name:open[1],children});
      stack.push(children);
    }
  }
  return stack.length === 1 && value === text ? result : [text];
}

export function coloredRows(value: string, lines: readonly string[], previous: readonly TokenRow[]) {
  const rows = value.split("\n");
  if (rows.length !== lines.length) return [];
  return rows.map((text, index) => {
    const markup = lines[index];
    const old = previous[index];
    return old?.text === text && old.markup === markup ? old : { text, markup, tokens: tokens(text, markup) };
  });
}
