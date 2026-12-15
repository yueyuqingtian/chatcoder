/** plan-20261213-files-unified：图片和文字均来自已校验的项目资源，不嵌入外部文档服务。 */
import { useEffect, useState } from "react";
import { previewApi, type PreviewSource, type SlideDeck } from "../../api/client";
import { Button, Segmented } from "../ui";
import { IconChevronLeft, IconChevronRight } from "../icons";
import { ResourceLoading } from "./ResourceLoading";

export default function PresentationPreview({ source }: { source: PreviewSource }) {
  const [deck, setDeck] = useState<SlideDeck | null>(null);
  const [page, setPage] = useState(0);
  const [mode, setMode] = useState<"page" | "outline">("page");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify(source);
  useEffect(() => {
    const ac = new AbortController();
    setPage(0); setError(""); setDeck(null);
    void previewApi.slides(source, ac.signal)
      .then(data => { if (!ac.signal.aborted) setDeck(data); })
      .catch(e => { if (!ac.signal.aborted) setError(String(e)); });
    return () => ac.abort();
  }, [key, revision]);
  if (error) return <div role="alert" className="resource-state">{error}<Button size="sm" onClick={() => setRevision(n => n + 1)}>重试</Button></div>;
  if (!deck) return <ResourceLoading>正在读取幻灯片…</ResourceLoading>;
  const slide = deck.slides[page];
  const count = deck.slides.length;
  if (!slide) return <div className="resource-state">没有可供预览的页面</div>;
  const go = (next: number) => setPage(Math.min(count - 1, Math.max(0, next)));
  return <div className="resource-document cc-presentation">
    <div className="resource-tools resource-format-tools">
      <Segmented size="sm" value={mode} aria-label="幻灯片视图" onChange={setMode}
        options={[{value:"page",label:"页面"},{value:"outline",label:"文字"}]} />
      <div className="resource-actions">
        <Button size="xs" variant="ghost" iconOnly aria-label="上一页" icon={<IconChevronLeft size={14} />} disabled={!page} onClick={() => go(page-1)} />
        <span aria-live="polite">{page+1} / {count}</span>
        <Button size="xs" variant="ghost" iconOnly aria-label="下一页" icon={<IconChevronRight size={14} />} disabled={page === count-1} onClick={() => go(page+1)} />
      </div>
    </div>
    <section className="cc-slides" aria-label={"第 " + (page+1) + " 张幻灯片"} tabIndex={0}
      onKeyDown={e => {
        const next = ["ArrowRight","PageDown"].includes(e.key) ? page+1 : ["ArrowLeft","PageUp"].includes(e.key) ? page-1 : e.key === "Home" ? 0 : e.key === "End" ? count-1 : null;
        if (next === null) return;
        e.preventDefault(); e.stopPropagation(); go(next);
      }}>
      {mode === "page" && <div className="cc-slide-frame" key={page} style={{aspectRatio:deck.width+"/"+deck.height,background:slide.background}}>
        {slide.items.map((item,i) => <div key={i} style={{
          position:"absolute", left:(item.x/deck.width)*100+"%", top:(item.y/deck.height)*100+"%",
          width:(item.w/deck.width)*100+"%",height:(item.h/deck.height)*100+"%",overflow:"hidden",
          fontSize:(item.font/deck.width)*100+"cqw",lineHeight:1.16,fontWeight:item.bold?700:400,
          color:item.color,background:item.fill||"transparent",textAlign:item.align,whiteSpace:"pre-wrap",overflowWrap:"anywhere",
        }}>{item.image && deck.media[item.image] && <img alt="" style={{width:"100%",height:"100%",objectFit:"contain"}} src={deck.media[item.image]} />}{item.text}</div>)}
      </div>}
      <p className="resource-notice">简化预览 · 母版、图表和动画请在演示软件中查看。</p>
      {mode === "outline" && <div key={page} className="cc-slide-text">{slide.items.filter(i => i.text).map((i,n) => <p key={n}>{i.text}</p>)}
        {!slide.items.some(i => i.text) && <p>此页没有可提取的文字</p>}</div>}
    </section>
  </div>;
}
