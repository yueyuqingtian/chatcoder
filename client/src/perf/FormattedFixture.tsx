/** 仅 CHATCODER_PERF_FIXTURE=1 编译；不创建会话，不访问数据库。 */
import { useState } from "react";
import { StreamingMarkdown } from "../components/chat/StreamingMarkdown";
import { PromptBubble } from "../components/chat/UserBubble";
import { Markdown, MarkdownSurface } from "../components/ui/Markdown";

export function FormattedFixture() {
  const [value, setValue] = useState("原生文字");
  const [streaming, setStreaming] = useState(true);
  return <main>
    <textarea aria-label="测试输入" value={value} onChange={ev => setValue(ev.currentTarget.value)} />
    <button onClick={() => setStreaming(!streaming)}>{streaming ? "结束输出" : "开始输出"}</button>
    {new URLSearchParams(location.search).get("bubble") === "1" && (
      <div data-test="bubble-probe" style={{width:"640px"}}>
        <PromptBubble text={value} identity="synthetic-bubble" />
      </div>)}
    <article data-test="formatted-probe">{new URLSearchParams(location.search).get("reference")==="1"
      ? <MarkdownSurface live={streaming} components={{}}>{value}</MarkdownSurface>
      : streaming
      ? <StreamingMarkdown>{value}</StreamingMarkdown>
      : <Markdown>{value}</Markdown>}</article>
    {new URLSearchParams(location.search).get("streamproof") === "1" && (
      <aside data-test="live-comparison"><MarkdownSurface live={streaming} components={{}}>{value}</MarkdownSurface></aside>)}
    {new URLSearchParams(location.search).get("proof") === "1" && (
      <aside data-test="semantic-probe"><Markdown components={{}}>{value}</Markdown></aside>)}
  </main>;
}
