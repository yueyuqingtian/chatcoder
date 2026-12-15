/** plan-20261213-md-attachments：Markdown 本地图片与多类型附件路径解析回归测试。 */
import assert from "node:assert/strict";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildPreviewSource,
  formatLineBadge,
  looksLikeCodePath,
  markdownUrlTransform,
  parseMarkdownTarget,
  preprocessMarkdownLocalPaths,
  uploadPreviewSourceFromUrl,
} from "../src/components/ui/markdownLinks.ts";

// 1. Windows 反斜杠与点目录（.gemini / _tmp）和含空格括号路径在 CommonMark 中不丢失反斜杠
const mdSample = [
  "![宽屏对照](C:\\Users\\yueyuqingtian\\.gemini\\_tmp\\wide-shot.png)",
  "[第二位成员完成后的接力状态](C:\\Users\\alice\\AppData\\Local\\Temp\\relay (1).png)",
  "[ProcessRail.tsx](file:///D:/myProject/chatcoder/client/src/components/collaboration/ProcessRail.tsx#L120-L150)",
  "[说明文档](D:\\myProject\\chatcoder\\docs\\guide.pdf \"PDF 说明\")",
  "![引用图][shot1]",
  "行内代码不改写：`![x](C:\\Users\\.gemini\\keep.png)`",
  "```md",
  "![围栏内不改写](C:\\Users\\.gemini\\keep2.png)",
  "```",
  "",
  "[shot1]: C:\\Users\\yueyuqingtian\\.codex\\ref-shot.png",
].join("\n");

const prepared = preprocessMarkdownLocalPaths(mdSample);
assert.ok(prepared.includes("C:/Users/yueyuqingtian/.gemini/_tmp/wide-shot.png"), "反斜杠与点目录应归一化且不被吞掉");
assert.ok(prepared.includes("<C:/Users/alice/AppData/Local/Temp/relay (1).png>"), "含空格括号路径应用尖括号包裹");
assert.ok(prepared.includes("`![x](C:\\Users\\.gemini\\keep.png)`"), "行内代码不得被改写");
assert.ok(prepared.includes("![围栏内不改写](C:\\Users\\.gemini\\keep2.png)"), "代码块围栏内不得被改写");
assert.ok(prepared.includes("[shot1]: C:/Users/yueyuqingtian/.codex/ref-shot.png"), "引用式链接定义应同样归一化");

const seenImgs: string[] = [];
const seenLinks: string[] = [];
renderToStaticMarkup(ReactMarkdown({
  children: prepared,
  remarkPlugins: [remarkGfm],
  urlTransform: markdownUrlTransform,
  components: {
    img: ({ src }) => { seenImgs.push(src ?? ""); return createElement("img", { src }); },
    a: ({ href, children }) => { seenLinks.push(href ?? ""); return createElement("a", { href }, children); },
  },
}));
assert.deepEqual(seenImgs, [
  "C:/Users/yueyuqingtian/.gemini/_tmp/wide-shot.png",
  "C:/Users/yueyuqingtian/.codex/ref-shot.png",
]);
assert.equal(seenLinks.length, 3);
assert.ok(seenLinks[0].includes("relay%20(1).png") || seenLinks[0].includes("relay (1).png"));
assert.equal(seenLinks[1], "file:///D:/myProject/chatcoder/client/src/components/collaboration/ProcessRail.tsx#L120-L150");
assert.equal(seenLinks[2], "D:/myProject/chatcoder/docs/guide.pdf");

// 2. URL 安全白名单：保留本地/file:// 与光栅 data:image，拦截危险协议与远程 UNC
assert.equal(markdownUrlTransform("javascript:alert(1)"), "");
assert.equal(markdownUrlTransform("vbscript:msgbox(1)"), "");
assert.equal(markdownUrlTransform("data:text/html,<script>alert(1)</script>"), "");
assert.equal(markdownUrlTransform("data:image/svg+xml;base64,PHN2Zz4="), "");
assert.equal(markdownUrlTransform("file://evil-host/share/a.png"), "");
assert.equal(markdownUrlTransform("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
assert.equal(markdownUrlTransform("file:///D:/myProject/chatcoder/a.png"), "file:///D:/myProject/chatcoder/a.png");
assert.equal(markdownUrlTransform("D:/myProject/chatcoder/a.png"), "D:/myProject/chatcoder/a.png");
assert.equal(markdownUrlTransform("https://example.com/a.png"), "https://example.com/a.png");

// 3. 目标解析：项目内/项目外、行号范围、媒体分类、同前缀目录防越界
const root = "D:\\myProject\\chatcoder";
const tsxLink = parseMarkdownTarget("file:///D:/myProject/chatcoder/client/src/components/collaboration/ProcessRail.tsx#L120-L150", root);
assert.equal(tsxLink.kind, "local");
assert.equal(tsxLink.relativePath, "client/src/components/collaboration/ProcessRail.tsx");
assert.equal(tsxLink.line, 120);
assert.equal(tsxLink.endLine, 150);
assert.equal(tsxLink.fileName, "ProcessRail.tsx");
assert.equal(tsxLink.mediaKind, "code");
assert.equal(formatLineBadge(tsxLink.line, tsxLink.endLine), "L120-150");

const colonLine = parseMarkdownTarget("client/src/components/collaboration/Progress.tsx:42:10", root);
assert.equal(colonLine.kind, "local");
assert.equal(colonLine.relativePath, "client/src/components/collaboration/Progress.tsx");
assert.equal(colonLine.line, 42);

const externalImg = parseMarkdownTarget("C:/Users/alice/AppData/Local/Temp/shot%201.png", root);
assert.equal(externalImg.kind, "local");
assert.equal(externalImg.relativePath, null);
assert.equal(externalImg.isAbsolute, true);
assert.equal(externalImg.filePath, "C:/Users/alice/AppData/Local/Temp/shot 1.png");
assert.equal(externalImg.mediaKind, "image");

const siblingPrefix = parseMarkdownTarget("D:/myProject/chatcoder2/leak.ts", root);
assert.equal(siblingPrefix.kind, "local");
assert.equal(siblingPrefix.relativePath, null);
assert.equal(siblingPrefix.isAbsolute, true);

const video = parseMarkdownTarget("demos/walkthrough.mp4", root);
assert.equal(video.kind, "local");
assert.equal(video.mediaKind, "video");
const audio = parseMarkdownTarget("assets/note.m4a", root);
assert.equal(audio.kind, "local");
assert.equal(audio.mediaKind, "audio");
const pdf = parseMarkdownTarget("docs/spec.pdf", root);
assert.equal(pdf.kind, "local");
assert.equal(pdf.mediaKind, "pdf");
const office = parseMarkdownTarget("docs/report.docx", root);
assert.equal(office.kind, "local");
assert.equal(office.mediaKind, "office");
const archive = parseMarkdownTarget("dist/build.tar.gz", root);
assert.equal(archive.kind, "local");
assert.equal(archive.mediaKind, "archive");
const folder = parseMarkdownTarget("client/src/components/", root);
assert.equal(folder.kind, "local");
assert.equal(folder.isDirHint, true);
assert.equal(folder.fileName, "components");

// 4. 预览来源构建：协作房间 vs 常规会话、项目内 vs local_ref、上传附件 URL
const collabScope = { mode: "collaboration" as const, projectId: 7, sessionId: null, roomId: 12, roundId: 99, root };
assert.deepEqual(buildPreviewSource(tsxLink, collabScope), {
  source: "collaboration", room_id: 12, project_id: 7, path: "client/src/components/collaboration/ProcessRail.tsx",
});
assert.deepEqual(buildPreviewSource(externalImg, collabScope), {
  source: "local_ref", room_id: 12, round_id: 99, path: "C:/Users/alice/AppData/Local/Temp/shot 1.png",
});

const regularScope = { mode: "regular" as const, projectId: 7, sessionId: 5, roomId: null, root };
assert.deepEqual(buildPreviewSource(tsxLink, regularScope), {
  source: "project", session_id: 5, project_id: 7, path: "client/src/components/collaboration/ProcessRail.tsx",
});
assert.deepEqual(buildPreviewSource(externalImg, regularScope), {
  source: "local_ref", session_id: 5, path: "C:/Users/alice/AppData/Local/Temp/shot 1.png",
});

assert.deepEqual(uploadPreviewSourceFromUrl("/api/uploads/abcdef012345/shot%201.png"), {
  source: "upload", file_id: "abcdef012345", filename: "shot 1.png",
});
assert.equal(uploadPreviewSourceFromUrl("/api/uploads/bad/../../etc/passwd"), null);

assert.equal(looksLikeCodePath("ProcessRail.tsx"), true);
assert.equal(looksLikeCodePath("src/app.py"), true);
assert.equal(looksLikeCodePath("第二位成员完成后的接力状态"), false);
assert.equal(looksLikeCodePath("Wide screen compare"), false);

console.log("Markdown 本地图片与多类型附件解析测试全部通过");
