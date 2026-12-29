/** plan-20261213-files-unified：复用常规文件树；每份审查固定文件列表，不让下一轮变化打断阅读。 */
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { previewApi } from "../../api/client";
import type { DiffPreview } from "../../store/panel";
import { Button, Dialog, Input, Menu, Segmented, Tooltip } from "../ui";
import { IconChevronLeft, IconChevronRight } from "../icons";
import { Changes, type useWorkspaceChanges } from "./Changes";
import { action, icon } from "./Common";
import { projectFile, type PreviewRequest } from "./operations";
import { reviewPatch, reviewPaths } from "./fileReview";

// 和常规右栏共用 Vue 树、预览工具栏及创建表单；只注入房间自己的选择/引用/变更适配。
const legacyFiles = typeof location === "undefined" || new URLSearchParams(location.search).get("legacy") === "1";
const FileTreePanel = lazy(() => legacyFiles
  ? import("../panel/FileTreePanel").then(m => ({ default: m.FileTreePanel }))
  : import("../../plugins/panels/Files").then(m => ({ default: m.FileTreePanel })));

type Props = {
  roomId: number; projectId: number; root: string; workspace: ReturnType<typeof useWorkspaceChanges>;
  wide: boolean; setWide: (value: boolean) => void;
  visible: boolean; revision: string; request: PreviewRequest | undefined;
  path: string | null; onSelect: (path: string | null, context?: Omit<PreviewRequest,"id"|"path">) => void;
  onReference: (path: string) => void;
};

export function WorkbenchFiles({roomId, projectId, root, workspace, visible, wide, setWide, revision, request, path, onSelect, onReference}: Props) {
  const [screen, setScreen] = useState<"tree" | "changes">("tree");
  const [filter, setFilter] = useState("");
  const [retry, setRetry] = useState(0);
  const [resolved, setResolved] = useState<{ key: string; diff: DiffPreview } | null>(null);
  const externalResource = request?.resource ?? null;
  const selected = externalResource ? "" : projectFile(path ?? undefined, root);
  const active = request && (externalResource || projectFile(request.path, root) === selected) ? request : undefined;
  const fromCard = Boolean(active?.paths?.length);
  const changes = workspace.changes;
  const windows = /^(?:[a-z]:|[\\/]{2})/i.test(root);
  const file = changes.find(c => c.path === selected || windows && c.path.toLowerCase() === selected.toLowerCase());
  const staged = active?.staged ?? Boolean(file?.staged);
  const review = active?.mode === "diff";
  const patch = useMemo(() => review && active?.patch ? reviewPatch(selected, active.patch, root) : null, [active?.patch, selected, review, root]);
  const key = JSON.stringify([roomId, projectId, selected, active?.id, review, retry, staged, revision]);
  const diff = patch ?? (resolved?.key === key ? resolved.diff : null);
  const paths = useMemo(() => reviewPaths(active?.paths ?? changes.map(c => c.path), selected, root), [active?.paths, changes, selected, root]);
  const index = paths.indexOf(selected);
  const open = (next: string) => {
    const change = changes.find(c => c.path === next);
    onSelect(next, { mode: review || change?.git === "删除" ? "diff" : "content", paths: fromCard ? paths : undefined,
      staged: change?.staged, patch: active?.patches?.[next], patches: active?.patches });
  };
  useEffect(() => {
    if (!visible || !selected || !review || patch || (!active?.staged && !file && !workspace.loaded)) return;
    const controller = new AbortController();
    if (!file?.git && active?.staged == null) {
      setResolved({ key, diff: { path: selected, before: null, after: null, truncated: false,
        reason: "未找到可核对的历史补丁或工作区变更，不能还原修改前的内容。" } });
      return;
    }
    void previewApi.comparison(roomId, projectId, selected, staged, controller.signal).then(data => {
      if (!controller.signal.aborted) setResolved({key, diff: {...data, path: selected}});
    }).catch(e => {
      if (!controller.signal.aborted) setResolved({ key, diff: { path: selected, before: null, after: null, truncated: false,
        deleted: file?.git === "删除", reason: String(e) } });
    });
    return () => controller.abort();
  }, [key, visible, workspace.loaded, file?.git, patch, selected, review, roomId, projectId, staged, active?.staged]);
  const refresh = () => { workspace.refresh(); setRetry(n => n + 1); };
  const fromChanges = screen === "changes" && !selected && !externalResource;
  const body = <div className="co-wb-files co-file-hub">
    <div className="co-files-bar">
      <Segmented size="sm" aria-label="选择文件来源" value={screen} options={[
        { value: "tree", label: "目录", icon: icon("folder", 14) },
        { value: "changes", label: "变更", count: changes.length },
      ]} onChange={next => { setScreen(next); onSelect(null); }} />
      <div className="co-row co-files-actions">
        {selected && !externalResource && !diff?.deleted && action("引用到输入框", icon("paperClip", 14), () => onReference(selected))}
        {action("刷新文件和变更", icon("reload", 14), refresh)}
        {!wide && action("放大文件工作台", icon("fullscreen", 14), () => setWide(true))}
      </div>
    </div>
    {selected && (review || file || fromCard) && <div className="file-review-navigation co-file-nav">
      {review ? <span className="resource-origin">{patch ? "本轮补丁" : staged ? "暂存区" : file?.git ? "工作区" : "文件审查"}</span>
        : file?.git || active?.patch ? <Button size="xs" variant="ghost" icon={icon("diff",14)} onClick={() => onSelect(selected,{ mode:"diff", paths:active?.paths, patch:active?.patch, patches:active?.patches })}>对比</Button>
        : <span className="resource-origin">{fromCard ? "本轮文件" : "成员报告"}</span>}
      {paths.length > 1 && index >= 0 && <div className="resource-actions">
        <Tooltip content="上一个文件"><Button iconOnly size="xs" variant="ghost" icon={<IconChevronLeft size={14}/>} disabled={index < 1} aria-label="上一个变更文件" onClick={() => open(paths[index-1])} /></Tooltip>
        <Menu className="co-file-menu" trigger={<Button size="xs" variant="ghost" aria-label="切换变更文件">{index+1} / {paths.length}</Button>}
          entries={paths.map(item => ({key:item, label:item, active:item===selected, onSelect:() => open(item)}))} />
        <Tooltip content="下一个文件"><Button iconOnly size="xs" variant="ghost" icon={<IconChevronRight size={14}/>} disabled={index+1>=paths.length} aria-label="下一个变更文件" onClick={() => open(paths[index+1])} /></Tooltip>
      </div>}
    </div>}
    {fromChanges && <div className="co-wb-scroll">
      <div className="co-wb-sticky"><Input size="sm" prefix={icon("search",14)} value={filter} placeholder="筛选变更路径…" aria-label="筛选变更路径" clearable onChange={e => setFilter(e.target.value)} /></div>
      <Changes {...workspace} query={filter.trim()} onPreview={p => onSelect(p)}
        onDiff={item => onSelect(item.path, { mode: "diff", staged: item.staged })} />
    </div>}
    {path && !selected && !externalResource && <div role="alert" className="resource-notice">仅支持预览当前项目内的文件。</div>}
    <div className="co-file-browser" hidden={fromChanges}>
      <Suspense fallback={<p className="co-wb-empty">正在准备文件…</p>}>
        <FileTreePanel visible={visible && !fromChanges} collaboration={{
          roomId, projectId, requestId: active?.id ?? 0, path: selected || null,
          line: active?.line ?? null, target: externalResource,
          revision: revision + ":" + retry,
          status: workspace.status, refresh,
          select: (p, target) => onSelect(p, target ? { mode: "content", resource: target, title: p ?? undefined } : undefined),
          reference: onReference, diff, comparing: review && !diff,
        }}/>
      </Suspense>
    </div>
  </div>;
  return wide ? <Dialog open title="文件工作台" width={1360} onClose={() => setWide(false)}>
    <div className="co-wb co-file-dialog">{body}</div>
  </Dialog> : body;
}
