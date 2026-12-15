import assert from "node:assert/strict";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import rehypeHighlight from "rehype-highlight";
import { fencedCode, tableMarkdown, tableRows, nodeText } from "../src/components/ui/markdownData.ts";
const source = "| 项目 | 状态 |\n| :--- | ---: |\n" + "| **长表格** | `已完成` |\n".repeat(400);
const tree = ReactMarkdown({ children: source, remarkPlugins: [remarkGfm] });
assert.equal(tableRows(tree).length, 401);
const copied = tableMarkdown(tree);
assert.equal(copied.split("\n").length, 402);
assert.ok(copied.includes("**长表格**"));
assert.ok(copied.includes("`已完成`"));
assert.ok(copied.includes(":--- | ---:"));
assert.ok(nodeText(tree).includes("长表格"));
console.log("400 行表格完整复制、格式与列对齐回归通过");

// plan-20261213-2：验证真实解析器传入的节点，避免把行内代码的悬停底色带到整段围栏里。
const code = renderToStaticMarkup(ReactMarkdown({
  children: ["行内 `value`", "", "~~~ts", "const value = 1", "~~~", "", "~~~", "  保留缩进", "~~~",
    "", "~~~html preview", "<p>预览</p>", "~~~"].join("\n"),
  rehypePlugins: [rehypeHighlight],
  components: {
    code: ({ children }) => createElement("code", { className: "md-inline-code" }, children),
    pre: ({ children }) => createElement("pre", {}, fencedCode(children)),
  },
}));
assert.equal(code.match(/md-inline-code/g)?.length, 1);
assert.match(code, /<code class="md-inline-code">value<\/code>/);
assert.match(code, /<pre><code class="[^"]*language-ts[^"]*"><span class="hljs-keyword">const/);
assert.match(code, /<pre><code>  保留缩进/);
assert.match(code, /data-meta="preview"/);
console.log("行内代码、代码块、语法高亮和预览标记回归通过");
