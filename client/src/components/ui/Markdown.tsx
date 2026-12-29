/** 富文本及流式富文本共用同一个异步入口：历史与尾块交接时不会反复挂起。
 * 分包加载期间和异常时仅展示 React 转义的文本，绝不把未解析的字符串作为 HTML。
 */
import { lazy, memo, Suspense } from "react";
import type { Components } from "react-markdown";
import { tableCandidate } from "../../../../frontend/src/core/table";
import { candidate } from "../../../../frontend/src/core/article";
import { isPlainParagraph, outlineBlocks } from "../../../../frontend/src/core/plainText";
import { PlainPort, OutlinePort } from "../../plugins/TranscriptPorts";
import { ErrorBoundary } from "../ErrorBoundary";

export {
  MarkdownLiveContext, MarkdownResourceContext, CodeBlockWrapper, markdownComponents,
  type MarkdownResourceHost,
} from "./MarkdownBlocks";
export { skipLongHighlight } from "./markdownSyntax";

const Formatted = lazy(() => import("./RichMarkdown"));
const GridCandidate=lazy(()=>import("../../plugins/GridPort"));
const ArticleCandidate=lazy(()=>import("./ArticleCandidate"));

export interface MarkdownProps {
  children: string;
  cache?: boolean;
  components?: Components;
}

function TextFallback({ text, live, busy }: { text: string; live: boolean; busy: boolean }) {
  return <div className={live ? "md-body md-body-stream" : "md-body"}
    aria-busy={busy} data-rich-state={busy ? "loading" : "failed"}
    data-rendered-length={live ? text.length : undefined}
    style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</div>;
}

export const MarkdownSurface = memo(function MarkdownSurface(props: MarkdownProps & { live?: boolean }) {
  const { children, live = false, components } = props;
  if (!components && isPlainParagraph(children)) return <PlainPort source={children} live={live} />;
  if (!components && !live) {
    const blocks = outlineBlocks(children);
    if (blocks) return <OutlinePort blocks={blocks} />;
  }
  // 只创建完整解析器的惰性节点；Vue 白名单命中时不真正挂载，也不读取重型资源。
  const rich=<Formatted {...props}/>;
  const tryTable=!live&&!components&&tableCandidate(children)&&typeof location!=="undefined"&&
    new URLSearchParams(location.search).get("legacy")!=="1";
  const tryArticle=!live&&!components&&candidate(children);
  return <ErrorBoundary fallback={<TextFallback text={children} live={live} busy={false} />}>
    <Suspense fallback={<TextFallback text={children} live={live} busy />}>
      {tryTable?<GridCandidate source={children} cache={props.cache} fallback={rich}/>:
        tryArticle?<ArticleCandidate source={children} cache={props.cache} fallback={rich}/>:rich}
    </Suspense>
  </ErrorBoundary>;
});

export const Markdown = memo(function Markdown(props: MarkdownProps) {
  return <MarkdownSurface {...props} />;
});
