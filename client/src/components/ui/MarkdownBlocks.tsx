/** Markdown —— 统一 Markdown 渲染（plan-282-1416：实现迁入组件库）
 *
 * 迁移说明：原先实现在 `components/MarkdownContent.tsx`，现移入组件库统一维护，
 * 旧路径保留 re-export 桥（23 处调用与 StreamingMarkdown 的 markdownComponents 共用零改动）。
 *
 * 相对路径修正：本文件位于 components/ui/，故对 store/api/icons 引用上移一级。
 *
 * 排版：元素级样式由 global.css 的 `.md-*` 规则承载（聊天作用域 / release-notes
 * 各自覆盖），本文件只负责渲染管线：
 *  - remark-gfm + remark-math、rehype-highlight + rehype-katex；
 *  - 代码块头部「语言 + 复制」——复制为图标按钮（去文字噪音，保留 aria-label）；
 *  - 文件链接先校验存在性再允许点击，避免点空。
 */
import { useState, useCallback, useRef, useEffect, useContext, createContext, type ReactNode } from "react";
import { FileIcon } from "../iconkit/FileIcon";
import type { Components } from "react-markdown";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCheck,
  IconCode,
  IconCopy,
  IconEye,
  IconImage,
  IconInfo,
  IconMaximize,
  IconNoWrap,
  IconPanelRight,
  IconSparkles,
  IconWrapText,
  IconZap,
} from "../icons";
import { usePanelStore } from "../../store/panel";
import { useChatStore } from "../../store/chat";
import { useUiStore } from "../../store/ui";
import { previewApi, resolveFileUrl, type PreviewSource, type PreviewStat } from "../../api/client";
import { openGallery } from "../../store/gallery";
import { TableBlock } from "./TableBlock";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { Tooltip } from "./Tooltip";
import { fencedCode, nodeText } from "./markdownData";
import {
  buildPreviewSource,
  formatLineBadge,
  looksLikeCodePath,
  parseMarkdownTarget,
  uploadPreviewSourceFromUrl,
  type MarkdownScope,
} from "./markdownLinks";
import { parseCalloutChildren, type CalloutKind } from "./callout";
import { LongCode } from "./LongCode";
import { MermaidBlock } from "./MermaidBlock";
import { InteractiveSandbox } from "../chat/InteractiveSandbox";

/** 流式尾块上下文：未闭合围栏期间为 true，防止 Mermaid / HTML 预览在半截输出时反复重绘报错。 */
export const MarkdownLiveContext = createContext(false);

/** plan-20261213-md-attachments：Markdown 资源宿主上下文（常规模式走全局会话与右面板，协作模式由房间注入）。 */
export interface MarkdownResourceHost extends MarkdownScope {
  openFile?: (path: string, line?: number | null) => void;
  openResource?: (source: PreviewSource, options?: { title?: string; line?: number | null }) => void;
}
export const MarkdownResourceContext = createContext<MarkdownResourceHost | null>(null);

const AUTO_PREVIEW_LANGS = new Set(["html-preview", "interactive-html", "chatcoder-ui"]);
const PREVIEWABLE_LANGS = new Set(["html", "htm", "svg", ...AUTO_PREVIEW_LANGS]);

/** 轻量资源探测缓存（previewQuery → PreviewStat）；设上限防止长会话无界增长。 */
const STAT_CACHE_LIMIT = 1000;
const statCache = new Map<string, PreviewStat>();
function statCacheSet(key: string, value: PreviewStat): void {
  if (!statCache.has(key) && statCache.size >= STAT_CACHE_LIMIT) {
    statCache.delete(statCache.keys().next().value as string);
  }
  statCache.set(key, value);
}

function useMarkdownHost(): MarkdownResourceHost {
  const provided = useContext(MarkdownResourceContext);
  const regSessionId = useChatStore((s) => (provided ? null : s.currentSessionId));
  const regProjectId = useChatStore((s) => {
    if (provided) return null;
    const sess = s.sessions.find((x) => x.id === s.currentSessionId);
    return sess?.project_id ?? s.currentProjectId ?? null;
  });
  const regRoot = useChatStore((s) => {
    if (provided) return "";
    const sess = s.sessions.find((x) => x.id === s.currentSessionId);
    const pid = sess?.project_id ?? s.currentProjectId;
    const projPath = s.projects.find((p) => p.id === pid)?.path ?? "";
    return sess?.worktree_path || projPath;
  });

  if (provided) return provided;
  return {
    mode: "regular",
    projectId: regProjectId,
    sessionId: regSessionId,
    roomId: null,
    roundId: null,
    root: regRoot,
    openFile: (path, line) => {
      const panel = usePanelStore.getState();
      panel.setPreviewPath(path, line ?? null);
      panel.openPanel();
      panel.openTab("files");
    },
    openResource: (source, options) => {
      usePanelStore.getState().openResource(source, regSessionId, options?.line ?? null);
    },
  };
}

export function CodeBlockWrapper({ children, live = false }: { children: ReactNode; live?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [userView, setUserView] = useState<"preview" | "code" | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const liveContext = useContext(MarkdownLiveContext);
  const isLive = live || liveContext;
  const codeWordWrap = useUiStore((s) => s.codeWordWrap);
  const setPrefs = useUiStore((s) => s.setPrefs);
  const preRef = useRef<HTMLPreElement>(null);
  const source = nodeText(children);

  // 从子节点中提取 language-xxx 标记与可选围栏元信息（如 ```html preview）
  let detectedLang = "";
  let codeMeta = "";
  if (children && typeof children === "object" && "props" in children) {
    const childProps = (children as { props?: { className?: string; "data-meta"?: string } }).props;
    const className = childProps?.className || "";
    const m = className.match(/language-([a-zA-Z0-9_-]+)/);
    if (m && m[1]) {
      detectedLang = m[1].toLowerCase();
    }
    codeMeta = (childProps?.["data-meta"] || "").toLowerCase();
  }

  const handleCopy = useCallback(() => {
    const text = source;
    if (!text) return;
    // plan-621-2572：捕获剪贴板权限拒绝或无焦点异常，避免未捕获 Promise rejection
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {
      /* 忽略剪贴板权限拒绝，避免未捕获异常 */
    });
  }, [source]);

  if (detectedLang === "mermaid") {
    return <MermaidBlock source={source} live={isLive} />;
  }

  const isPreviewable = PREVIEWABLE_LANGS.has(detectedLang);
  const isAutoPreview = AUTO_PREVIEW_LANGS.has(detectedLang)
    || ((detectedLang === "html" || detectedLang === "htm") && /\bpreview\b/.test(codeMeta));
  const showPreview = isPreviewable && !isLive && (userView ? userView === "preview" : isAutoPreview);
  const sandboxHtml = detectedLang === "svg"
    ? `<div style="display:flex;justify-content:center;align-items:center">${source}</div>`
    : source;
  const cacheKey = isPreviewable ? `md:${detectedLang}:${source.length}:${source.slice(0, 64)}` : "";

  // plan-seamless-flow-ui：内联 HTML/SVG 预览态去掉外层代码块重边框，改为透明无框画布 + 退让式单行眉标
  if (showPreview) {
    return (
      <div className="iui-canvas iui-inline-embed" role="region" aria-label="交互预览">
        <div className="iui-eyebrow">
          <div className="iui-eyebrow-left">
            <span className="iui-eyebrow-icon" aria-hidden="true">
              <IconSparkles size={14} />
            </span>
            <span className="iui-eyebrow-title">交互预览</span>
            <span className="iui-eyebrow-kind">{detectedLang}</span>
          </div>
          <div className="iui-eyebrow-tools">
            <Tooltip content="查看源码" side="top">
              <button
                className="md-code-action-btn"
                onClick={() => setUserView("code")}
                aria-label="查看源码"
                type="button"
              >
                <IconCode size={14} />
              </button>
            </Tooltip>
            <Tooltip content="大窗查看" side="top">
              <button
                className="md-code-action-btn"
                onClick={() => setModalOpen(true)}
                aria-label="大窗查看"
                type="button"
              >
                <IconMaximize size={13} />
              </button>
            </Tooltip>
            <Tooltip content={copied ? "已复制到剪贴板" : "复制源码"} side="top">
              <button
                className={`md-code-copy-btn${copied ? " copied" : ""}`}
                onClick={handleCopy}
                aria-label={copied ? "已复制" : "复制源码"}
                type="button"
              >
                {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              </button>
            </Tooltip>
          </div>
        </div>
        <div className="iui-stage-seamless">
          <InteractiveSandbox html={sandboxHtml} cacheKey={cacheKey} title={`${detectedLang} 交互预览`} />
        </div>
        <Dialog
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          className="iui-modal-dialog"
          bodyClassName="iui-modal-body"
          title="交互预览"
          subtitle="在安全沙箱大窗中查看与体验界面"
          width={1400}
          actions={
            <Tooltip content={copied ? "已复制到剪贴板" : "复制源码"} side="bottom">
              <button
                className={`md-code-copy-btn${copied ? " copied" : ""}`}
                onClick={handleCopy}
                aria-label={copied ? "已复制" : "复制源码"}
                type="button"
              >
                {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              </button>
            </Tooltip>
          }
        >
          <div className="iui-modal-stage">
            <InteractiveSandbox
              html={sandboxHtml}
              fillHeight
              flush={false}
              title={`${detectedLang} 大窗交互预览`}
            />
          </div>
        </Dialog>
      </div>
    );
  }

  return (
    <div className="md-code-block" role="region" aria-label="代码块">
      <div className="md-code-head">
        <span className="md-code-lang">
          <IconCode size={15} />
          <span>{detectedLang || "代码"}</span>
        </span>
        <div className="md-code-actions">
          {isPreviewable && !isLive && (
            <Tooltip content="在安全沙箱中预览交互效果" side="top">
              <Button variant="ghost" size="xs" iconOnly
                onClick={() => setUserView("preview")}
                aria-label="预览效果"
                aria-pressed={false}
                type="button"
                icon={<IconEye size={15} />}
              />
            </Tooltip>
          )}
          <Tooltip content={codeWordWrap ? "当前：自动换行（点击关闭）" : "当前：不自动换行（点击开启）"} side="top">
            <Button variant="ghost" size="xs" iconOnly
              onClick={() => setPrefs({ codeWordWrap: !codeWordWrap })}
              aria-label={codeWordWrap ? "关闭自动换行" : "开启自动换行"}
              aria-pressed={codeWordWrap}
              type="button"
              icon={codeWordWrap ? <IconWrapText size={15} /> : <IconNoWrap size={15} />}
            />
          </Tooltip>
          {/* plan-282-1416：复制按钮图标化（原「复制」文字改为纯图标 + aria-label），
              头部更安静，同时保留已复制反馈（图标换勾 + copied 态着色） */}
          {/* plan-20261016-ux（问题 8）：悬停提示改用统一 Tooltip（不再用原生 title） */}
          <Tooltip content={copied ? "已复制到剪贴板" : "复制代码"} side="top">
            <Button variant="ghost" size="xs" iconOnly
              data-copied={copied || undefined}
              onClick={handleCopy}
              aria-label={copied ? "已复制" : "复制代码"}
              type="button"
              icon={copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
            />
          </Tooltip>
        </div>
      </div>
      <pre className={`md-code-pre${codeWordWrap ? " is-wrapped" : ""}`} ref={preRef}>{source.length > 12000
        ? <LongCode source={source} language={detectedLang} live={isLive} /> : children}</pre>
    </div>
  );
}

/** plan-20261213-md-attachments：统一文件/图片/音视频/文档附件链接。
 *  支持项目内相对路径、Windows/POSIX 绝对路径、file:// URI、#L 行号与 :line 锚点；
 *  点击后直接在当前模式的右侧面板（常规 RightPanel / 协作 RightWorkbench）预览或定位行号。 */
function FileLink({ href, children }: { href?: string; children?: ReactNode }) {
  const host = useMarkdownHost();
  const isLive = useContext(MarkdownLiveContext);
  const parsed = parseMarkdownTarget(href, host.root);
  const labelText = nodeText(children);
  const isCodeLabel = looksLikeCodePath(labelText);

  const source: PreviewSource | null =
    parsed.kind === "local"
      ? buildPreviewSource(parsed, host)
      : parsed.kind === "api-url"
        ? uploadPreviewSourceFromUrl(parsed.url)
        : null;
  const cacheKey = source ? JSON.stringify(source) : "";

  const [stat, setStat] = useState<PreviewStat | null>(() => (cacheKey && statCache.has(cacheKey) ? statCache.get(cacheKey)! : null));

  useEffect(() => {
    if (!source || !cacheKey) {
      setStat(null);
      return;
    }
    const cached = statCache.get(cacheKey);
    if (cached && (cached.exists || !isLive)) {
      setStat(cached);
      return;
    }
    const ac = new AbortController();
    previewApi
      .stat(source, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        if (res.exists || !isLive) statCacheSet(cacheKey, res);
        setStat(res);
      })
      .catch(() => {
        if (!ac.signal.aborted) setStat({ exists: false, is_dir: false, kind: "missing", name: "", path: "", size: 0 });
      });
    return () => ac.abort();
    // cacheKey 已完整表达 source 依赖，isLive 用于流式落定后补探测一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, isLive]);

  if (parsed.kind === "external") {
    return (
      <a className="md-a" href={parsed.href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  if (parsed.kind === "anchor") {
    return (
      <a className="md-a" href={parsed.hash}>
        {children}
      </a>
    );
  }
  if (parsed.kind === "api-url" && !source) {
    return (
      <a className="md-a" href={resolveFileUrl(parsed.url)} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  if (parsed.kind !== "local" && parsed.kind !== "api-url") {
    return <code className="md-inline-code md-file-link-disabled">{children}</code>;
  }

  const fileName = stat?.name || parsed.fileName;
  const isDir = stat?.is_dir ?? (parsed.kind === "local" ? parsed.isDirHint : false);
  const line = parsed.kind === "local" ? parsed.line : null;
  const endLine = parsed.kind === "local" ? parsed.endLine : null;
  const lineBadge = formatLineBadge(line, endLine);
  const showLineBadge = Boolean(lineBadge && !labelText.includes(`:${line}`) && !labelText.includes(`L${line}`));
  const displayPath = parsed.kind === "local" ? (parsed.relativePath ?? parsed.filePath) : parsed.fileName;
  const mediaKind = parsed.mediaKind;
  const canOpen = Boolean(source && stat?.exists);

  const openInPanel = () => {
    if (!canOpen || !source) return;
    if (parsed.kind === "local" && parsed.relativePath && !isDir && host.openFile) {
      host.openFile(parsed.relativePath, line);
      return;
    }
    if (host.openResource) {
      host.openResource(source, { title: fileName, line });
    }
  };

  if (!canOpen) {
    const missingHint = stat && !stat.exists ? `文件不存在或无法预览：${displayPath}` : displayPath;
    return (
      <Tooltip content={missingHint} side="top">
        <span className={"md-file-link-disabled" + (isCodeLabel ? " is-code" : " is-label")}>
          <FileIcon name={fileName} folder={isDir} size={14} />
          <span>{children}</span>
          {showLineBadge && <span className="md-file-line">{lineBadge}</span>}
        </span>
      </Tooltip>
    );
  }

  const actionHint = isDir
    ? "点击在右侧目录定位"
    : mediaKind === "image"
      ? "点击在右侧面板查看图片"
      : line
        ? `点击在右侧面板查看第 ${line} 行`
        : "点击在右侧面板查看";

  return (
    <Tooltip content={`${displayPath} · ${actionHint}`} side="top">
      <a
        className={
          "md-a md-file-link"
          + (isCodeLabel ? " is-code" : " is-label")
          + (mediaKind === "image" || mediaKind === "video" || mediaKind === "audio" ? " is-media" : "")
        }
        href={href}
        onClick={(e) => {
          e.preventDefault();
          openInPanel();
        }}
      >
        <FileIcon name={fileName} folder={isDir} size={14} />
        <span className="md-file-link-text">{children}</span>
        {showLineBadge && <span className="md-file-line">{lineBadge}</span>}
      </a>
    </Tooltip>
  );
}

/** plan-20261213-md-attachments：Markdown 内联图片与嵌入音视频组件。
 *  自动将本地/项目内/已引用外部图片映射到受控预览地址，提供圆角轻框、点击全屏放大、
 *  悬停右侧面板查看入口与失效优雅降级卡，避免裂图。 */
function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const host = useMarkdownHost();
  const isLive = useContext(MarkdownLiveContext);
  const parsed = parseMarkdownTarget(src, host.root);
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const wasLiveRef = useRef(isLive);

  const previewSource: PreviewSource | null =
    parsed.kind === "local"
      ? buildPreviewSource(parsed, host)
      : parsed.kind === "api-url"
        ? uploadPreviewSourceFromUrl(parsed.url)
        : null;

  const baseUrl =
    parsed.kind === "external"
      ? parsed.href
      : parsed.kind === "data-image"
        ? parsed.src
        : parsed.kind === "api-url"
          ? resolveFileUrl(parsed.url)
          : parsed.kind === "local" && previewSource
            ? previewApi.contentUrl(previewSource, false, retry || undefined)
            : "";

  const fileName =
    parsed.kind === "local" || parsed.kind === "api-url"
      ? parsed.fileName
      : alt || "image";
  const mediaKind =
    parsed.kind === "local" || parsed.kind === "api-url"
      ? parsed.mediaKind
      : "image";
  const displayPath = parsed.kind === "local" ? (parsed.relativePath ?? parsed.filePath) : src || "";

  // 当 src 变化时复位加载状态
  useEffect(() => {
    setLoaded(false);
    setFailed(false);
    setRetry(0);
  }, [src, host.roomId, host.sessionId, host.projectId]);

  // 流式阶段若因落盘/快照竞态短暂加载失败，流式结束后自动重试一次
  useEffect(() => {
    const settled = wasLiveRef.current && !isLive;
    wasLiveRef.current = isLive;
    if (settled && failed && previewSource && retry < 1) {
      setFailed(false);
      setRetry((n) => n + 1);
    }
  }, [isLive, failed, previewSource, retry]);

  const openRight = () => {
    if (!previewSource) return;
    if (parsed.kind === "local" && parsed.relativePath && host.openFile) {
      host.openFile(parsed.relativePath, parsed.line);
      return;
    }
    host.openResource?.(previewSource, { title: alt || fileName });
  };

  if (mediaKind === "video" && baseUrl) {
    return (
      <span className="md-media-card is-video">
        <video className="md-video" src={baseUrl} controls preload="metadata" />
        <span className="md-media-bar">
          <FileIcon name={fileName} size={14} />
          <span className="md-media-name">{alt || fileName}</span>
          {previewSource && (host.openResource || host.openFile) && (
            <Tooltip content="在右侧面板查看" side="top">
              <Button type="button" variant="ghost" size="xs" iconOnly aria-label="在右侧面板查看"
                icon={<IconPanelRight size={14} />} onClick={openRight} />
            </Tooltip>
          )}
        </span>
      </span>
    );
  }

  if (mediaKind === "audio" && baseUrl) {
    return (
      <span className="md-media-card is-audio">
        <span className="md-media-bar">
          <FileIcon name={fileName} size={15} />
          <span className="md-media-name">{alt || fileName}</span>
          {previewSource && (host.openResource || host.openFile) && (
            <Tooltip content="在右侧面板查看" side="top">
              <Button type="button" variant="ghost" size="xs" iconOnly aria-label="在右侧面板查看"
                icon={<IconPanelRight size={14} />} onClick={openRight} />
            </Tooltip>
          )}
        </span>
        <audio className="md-audio" src={baseUrl} controls preload="metadata" />
      </span>
    );
  }

  if (!baseUrl || failed) {
    return (
      <Tooltip content={displayPath ? `路径：${displayPath}` : "图片地址无效"} side="top">
        <span className="md-img-fallback" role="img" aria-label={alt || fileName}>
          <IconImage size={15} />
          <span className="md-img-fallback-name">{alt || fileName || "图片"}</span>
          <span className="md-img-fallback-hint">无法加载</span>
          {previewSource && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="md-img-fallback-btn"
              onClick={() => { setFailed(false); setRetry((n) => n + 1); }}
            >
              重试
            </Button>
          )}
        </span>
      </Tooltip>
    );
  }

  const openInGallery = () => {
    const el = imgRef.current;
    const body = el?.closest(".md-body");
    if (el && body) {
      const imgs = Array.from(body.querySelectorAll<HTMLImageElement>("img.md-img")).filter((n) => n.currentSrc || n.src);
      const idx = imgs.indexOf(el);
      if (imgs.length > 0 && idx >= 0) {
        openGallery(imgs.map((n) => ({ url: n.currentSrc || n.src, name: n.alt || "image" })), idx);
        return;
      }
    }
    openGallery([{ url: baseUrl, name: alt || fileName || "image" }], 0);
  };

  return (
    <span className={"md-media-card is-image" + (loaded ? " is-loaded" : " is-loading")}>
      <img
        ref={imgRef}
        className="md-img"
        src={baseUrl}
        alt={alt || fileName || ""}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => {
          setLoaded(false);
          setFailed(true);
        }}
        onClick={openInGallery}
      />
      <span className="md-media-actions" onClick={(e) => e.stopPropagation()}>
        {previewSource && (host.openResource || host.openFile) && (
          <Tooltip content="在右侧面板查看" side="top">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              iconOnly
              aria-label="在右侧面板查看图片"
              icon={<IconPanelRight size={14} />}
              onClick={openRight}
            />
          </Tooltip>
        )}
        <Tooltip content="全屏放大查看" side="top">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            iconOnly
            aria-label="全屏放大查看图片"
            icon={<IconMaximize size={13} />}
            onClick={openInGallery}
          />
        </Tooltip>
      </span>
    </span>
  );
}

function calloutIcon(kind: CalloutKind): ReactNode {
  if (kind === "tip") return <IconSparkles size={14} />;
  if (kind === "important") return <IconZap size={14} />;
  if (kind === "warning") return <IconAlertTriangle size={14} />;
  if (kind === "caution") return <IconAlertCircle size={14} />;
  return <IconInfo size={14} />;
}

/** 共享 markdown 组件映射——MarkdownContent 与 StreamingMarkdown（流式增量）共用，保证渲染一致 */
export const markdownComponents: Components = {
  code({ children }) { return <code className="md-inline-code">{children}</code>; },
  pre({ children }) { return <CodeBlockWrapper>{fencedCode(children)}</CodeBlockWrapper>; },
  h1({ children }) { return <h1 className="md-h1">{children}</h1>; },
  h2({ children }) { return <h2 className="md-h2">{children}</h2>; },
  h3({ children }) { return <h3 className="md-h3">{children}</h3>; },
  // plan-621-2572：补齐 h4/h5/h6 组件映射，与 flow.css 中对应的阶梯样式挂钩
  h4({ children }) { return <h4 className="md-h4">{children}</h4>; },
  h5({ children }) { return <h5 className="md-h5">{children}</h5>; },
  h6({ children }) { return <h6 className="md-h6">{children}</h6>; },
  p({ children }) { return <p className="md-p">{children}</p>; },
  ul({ children }) { return <ul className="md-ul">{children}</ul>; },
  ol({ children }) { return <ol className="md-ol">{children}</ol>; },
  li({ children }) { return <li className="md-li">{children}</li>; },
  strong({ children }) { return <strong className="md-strong">{children}</strong>; },
  a({ href, children }) {
    return <FileLink href={href}>{children}</FileLink>;
  },
  /** markdown 图片与音视频媒体：支持本地/项目内/已引用外部路径预览、点击放大与右侧查看 */
  img({ src, alt }) {
    return <MarkdownImage src={src} alt={alt} />;
  },
  blockquote({ children }) {
    const callout = parseCalloutChildren(children);
    if (callout) {
      return (
        <div className={`md-callout tone-${callout.tone}`} role="note">
          <div className="md-callout-head">
            {calloutIcon(callout.kind)}
            <span>{callout.title}</span>
          </div>
          {callout.body.length > 0 && <div className="md-callout-body">{callout.body}</div>}
        </div>
      );
    }
    return <blockquote className="md-blockquote">{children}</blockquote>;
  },
  // plan-20261016-ux（问题 8）：表格统一走 TableBlock——卡片样式 + 复制 Markdown / 下载 CSV / 展开浮窗
  table({ children }) { return <TableBlock>{children}</TableBlock>; },
  th({ children }) { return <th className="md-th">{children}</th>; },
  td({ children }) { return <td className="md-td">{children}</td>; },
};
