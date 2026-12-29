import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ReadingPosition } from "./ReadingPosition";
import Editor from "./LocalEditor";
import {
  previewApi,
  type PreviewResource,
  type PreviewSource,
} from "../../api/client";
import { MarkdownContent } from "../MarkdownContent";
import { openGallery } from "../../store/gallery";
import { useUiStore } from "../../store/ui";
import { usePanelStore } from "../../store/panel";
import { ResourceLoading } from "./ResourceLoading";
import { IconExternalLink, IconX } from "../icons";
import { Button, Segmented, Tooltip } from "../ui";
const PresentationPreview = lazy(() => import("./PresentationPreview"));
const PdfPreview = lazy(() => import("./PdfPreview"));
const WordPreview = lazy(() => import("./WordPreview"));
const SpreadsheetPreview = lazy(() => new URLSearchParams(window.location.search).get("legacy")==="1"
  ? import("./SpreadsheetPreview")
  : import("../../plugins/panels/Spreadsheet"));
const languages: Record<string, string> = {
  py: "python",
  pyi: "python",
  pyw: "python",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  md: "markdown",
  markdown: "markdown",
  json: "json",
  jsonc: "json",
  yml: "yaml",
  yaml: "yaml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "powershell",
  rs: "rust",
  rb: "ruby",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
  h: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  txt: "plaintext",
};

/** plan-20261103-attachment-preview：查看器生命周期绑定来源，旧请求不得覆盖新目标。 */
export default function ResourcePreview({
  source,
  line,
  onDirectory,
  onProjectLink,
  showName = true,
  onClose,
}: {
  source: PreviewSource;
  line?: number | null;
  onDirectory?: (path: string) => void;
  onProjectLink?: (source: PreviewSource) => void;
  showName?: boolean;
  onClose?: () => void;
}) {
  const [data, setData] = useState<PreviewResource | null>(null);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const host = useRef<HTMLDivElement>(null);
  const key = JSON.stringify(source);
  useEffect(() => {
    const ac = new AbortController();
    setData(null);
    setError("");
    setMode("preview");
    previewApi
      .resolve(source, ac.signal)
      .then((d) => {
        if (ac.signal.aborted) return;
        setData(d);
        if (d.kind === "directory") onDirectory?.(d.path);
      })
      .catch((e) => {
        if (!ac.signal.aborted) setError(String(e));
      });
    return () => ac.abort();
  }, [key]);
  const url = useMemo(
    () => previewApi.contentUrl(source, false, data?.mtime_ns),
    // key 已完整描述 source；mtime_ns 保证文件被改写后换成新 URL，绕过浏览器旧内容缓存。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, data?.mtime_ns],
  );
  const download = async () => {
    try {
      const response = await fetch(previewApi.contentUrl(source, true, data?.mtime_ns));
      if (!response.ok) throw new Error("下载失败");
      const object = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = object;
      a.download = data?.name ?? "附件";
      a.click();
      setTimeout(() => URL.revokeObjectURL(object), 1000);
    } catch (e) {
      setError(String(e));
    }
  };
  const openExternal = async () => {
    const desktop = window.chatcoderAPI?.openPath;
    if (!desktop) return;
    try {
      const loc = await previewApi.location(source);
      const err = await desktop(loc.path);
      if (err) setError(err);
    } catch (e) {
      setError(String(e));
    }
  };
  const originLabel =
    source.source === "attachment"
      ? "消息附件"
      : source.source === "upload"
        ? "待发送附件"
        : source.source === "local_ref"
          ? "本地文件"
          : source.source === "collaboration"
            ? "项目文件"
            : "只读预览";
  const ext = data?.name.split(".").pop()?.toLowerCase() ?? "";
  const markdown = ext === "md" || ext === "markdown";
  const csv = ext === "csv" || ext === "tsv";
  return (
    <div className="resource-preview" ref={host}>
      <div className="resource-tools">
        {showName && (
          <Tooltip content={data?.path || data?.name || "文件预览"} side="bottom">
            <span className="resource-name">{data?.name ?? "文件预览"}</span>
          </Tooltip>
        )}
        <span className="resource-origin">{originLabel}</span>
        <div className="resource-actions">
          {(markdown || csv) && (
            <Segmented
              size="sm"
              value={mode}
              onChange={setMode}
              aria-label="查看方式"
              options={[
                { value: "preview", label: "预览" },
                { value: "source", label: "源码" },
              ]}
            />
          )}
          {window.chatcoderAPI?.openPath && (
            <Tooltip content="用系统默认应用打开" side="bottom">
              <Button variant="ghost" size="xs" iconOnly icon={<IconExternalLink size={14} />}
                onClick={() => void openExternal()} aria-label="用系统默认应用打开" />
            </Tooltip>
          )}
          <Button variant="ghost" size="xs" onClick={() => void download()}>
            下载
          </Button>
          {onClose && <Tooltip content="关闭预览"><Button variant="ghost" size="xs" iconOnly icon={<IconX size={14}/>} onClick={onClose} aria-label="关闭预览"/></Tooltip>}
        </div>
      </div>
      {error ? (
        <div className="resource-state" role="alert">
          <strong>无法预览此文件</strong>
          <p>{error}</p>
        </div>
      ) : !data ? (
        <ResourceLoading>正在读取文件…</ResourceLoading>
      ) : (
        <>
          {data.truncated && (
            <div className="resource-notice">
              文件较大，当前显示前 512KB；下载可查看完整内容。
            </div>
          )}
          <Suspense
            fallback={
              <ResourceLoading>正在准备查看器…</ResourceLoading>
            }
          >
            {data.kind === "directory" ? (
              <div className="resource-state">正在定位目录…</div>
            ) : data.kind === "word" ? (
              <WordPreview url={url} />
            ) : data.kind === "spreadsheet" && mode === "preview" ? (
              <SpreadsheetPreview key={key} source={source} />
            ) : data.kind === "presentation" ? (
              <PresentationPreview source={source} key={key} />
            ) : data.kind === "pdf" ? (
              <PdfPreview key={key} url={url}/>
            ) : data.kind === "image" ? (
              <div className="resource-image">
                <Button variant="ghost" className="resource-image-open" aria-label={`放大查看 ${data.name}`} onClick={() => openGallery([{ url, name: data.name }])}><img src={url} alt={data.name} /></Button>
              </div>
            ) : data.kind === "video" ? (
              <div className="resource-media is-video">
                <video className="resource-video" src={url} controls preload="metadata" />
              </div>
            ) : data.kind === "audio" ? (
              <div className="resource-media is-audio">
                <div className="resource-audio-card">
                  <span className="resource-audio-name">{data.name}</span>
                  <audio className="resource-audio" src={url} controls preload="metadata" />
                </div>
              </div>
            ) : data.kind === "unsupported" ? (
              <div className="resource-state">
                <strong>暂不支持此格式的内置预览</strong>
                <p>
                  {ext === "doc"
                    ? "请将旧版 Word 文档另存为 DOCX 后查看。"
                    : ["ppt", "pps", "pptm", "ppsm"].includes(ext)
                      ? "请使用外部应用打开，或另存为 PPTX 后预览。"
                      : "可下载或使用系统默认应用打开查看。"}
                </p>
                <div className="resource-state-actions">
                  {window.chatcoderAPI?.openPath && (
                    <Button variant="outline" size="sm" icon={<IconExternalLink size={14} />} onClick={() => void openExternal()}>
                      用默认应用打开
                    </Button>
                  )}
                  <Button variant="subtle" size="sm" onClick={() => void download()}>
                    下载文件
                  </Button>
                </div>
              </div>
            ) : markdown && mode === "preview" ? (
              <div className="ft-md-preview resource-markdown">
                <MarkdownContent
                  components={{
                    a: ({ href, children }) => {
                      if (href && /^https?:\/\//i.test(href))
                        return (
                          <a
                            className="md-a"
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {children}
                          </a>
                        );
                      if (
                        !href ||
                        /^[a-z]+:/i.test(href) ||
                        href.startsWith("#")
                      )
                        return <span>{children}</span>;
                      const relClean = href.split(/[?#]/, 1)[0];
                      return (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            const link = { ...source, relative: relClean };
                            if (onProjectLink) onProjectLink(link);
                            else usePanelStore.getState().openResource(link);
                          }}
                        >
                          {children}
                        </Button>
                      );
                    },
                    img: ({ src, alt }) => {
                      if (!src) return null;
                      if (/^https?:\/\//i.test(src)) {
                        return (
                          <img
                            className="md-img"
                            alt={alt ?? ""}
                            src={src}
                            onClick={() => openGallery([{ url: src, name: alt || "image" }], 0)}
                          />
                        );
                      }
                      if (/^[a-z]+:/i.test(src)) {
                        return (
                          <span className="resource-origin">
                            {alt ?? "外部图片未加载"}
                          </span>
                        );
                      }
                      const imgUrl = previewApi.contentUrl(
                        { ...source, relative: src.split(/[?#]/, 1)[0] },
                        false,
                        data.mtime_ns,
                      );
                      return (
                        <img
                          className="md-img"
                          alt={alt ?? ""}
                          src={imgUrl}
                          onClick={() => openGallery([{ url: imgUrl, name: alt || "image" }], 0)}
                        />
                      );
                    },
                  }}
                >
                  {data.content ?? ""}
                </MarkdownContent>
              </div>
            ) : (
              <TextPreview
                key={`${key}:${mode}`}
                source={source}
                content={data.content}
                language={languages[ext] ?? ext}
                line={line}
              />
            )}
          </Suspense>
        </>
      )}
    </div>
  );
}

function TextPreview({
  source,
  content,
  language,
  line,
}: {
  source: PreviewSource;
  content?: string;
  language: string;
  line?: number | null;
}) {
  const fontSize = useUiStore((s) => s.globalFontSize);
  const saved = useContext(ReadingPosition);
  const spot = saved && source.source === "collaboration" && saved.roomId === source.room_id &&
    saved.projectId === source.project_id && saved.path === source.path ? saved : null;
  const editorRef = useRef<{
    setPosition: (p: { lineNumber: number; column: number }) => void;
    revealLineInCenter: (line: number) => void;
  } | null>(null);
  useEffect(() => {
    if (line && editorRef.current && !spot?.view) {
      editorRef.current.setPosition({ lineNumber: line, column: 1 });
      editorRef.current.revealLineInCenter(line);
    }
  }, [line]);
  const [text, setText] = useState(content ?? "");
  const [error, setError] = useState("");
  useEffect(() => {
    if (content !== undefined) return;
    const ac = new AbortController();
    previewApi
      .text(source, ac.signal)
      .then((d) => {
        if (!ac.signal.aborted) setText(d.content ?? "");
      })
      .catch((e) => {
        if (!ac.signal.aborted) setError(String(e));
      });
    return () => ac.abort();
  }, []);
  if (error) return <div className="resource-state">{error}</div>;
  return (
    <Editor
      height="100%"
      language={language}
      value={text}
      theme={
        document.documentElement.getAttribute("data-theme") === "dark"
          ? "vs-dark"
          : "light"
      }
      options={{
        readOnly: true,
        minimap: { enabled: false },
        fontSize,
        automaticLayout: true,
        scrollBeyondLastLine: false,
      }}
      onMount={(editor) => {
        editorRef.current = editor;
        const position = () => {
          if (spot?.view) editor.setScrollPosition(spot.view);
          else if (line) {
            editor.setPosition({ lineNumber: line, column: 1 });
            editor.revealLineInCenter(line);
          }
          // 编辑器释放时一并销毁监听，不多存模型、行内容或用户数据。
          if (spot) editor.onDidScrollChange(e => {
            if (e.scrollTopChanged || e.scrollLeftChanged) {
              spot.view = { scrollTop: e.scrollTop, scrollLeft: e.scrollLeft };
            }
          });
        };
        if (spot && content === undefined && !editor.getModel()?.getValueLength()) {
          const ready = editor.onDidChangeModelContent(() => { ready.dispose(); position(); });
        } else position();
      }}
    />
  );
}
