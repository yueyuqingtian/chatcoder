import { memo } from "react";
import { MarkdownSurface } from "../ui/Markdown";

/** 纯文本用 Vue 更新，富文本经统一的按需入口进入增量分块。 */
export const StreamingMarkdown = memo(function StreamingMarkdown({ children }: { children: string }) {
  return <MarkdownSurface live>{children}</MarkdownSurface>;
});
