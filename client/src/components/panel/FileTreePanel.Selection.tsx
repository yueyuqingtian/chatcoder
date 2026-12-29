import { useEffect, useMemo, useRef, useState } from "react";
import { api, previewApi, type PreviewSource, type TreeNode } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { bucketKeyOf, usePanelStore } from "../../store/panel";
import { recordComponentRender } from "../../perf/metrics";
import { isBusy, subscribe } from "../../perf/bus";
import {
    NARROW_PX, TREE_COLLAPSED_KEY, WIDE_PX, ancestorNodePaths, fillExpandedDirectories, loadTreeCollapsed, pathKey,
    relativeTo, replaceChildren, toMonacoLang, toNodePath, type FileTreePanelInput,
  } from "./FileTreePanel.shared";

function useFileTreePanelSelection({ visible = true, sessionId = null, collaboration }: FileTreePanelInput) {
  recordComponentRender("filePanel");
  const session = useChatStore((s) => collaboration ? undefined : s.sessions.find(x => x.id === sessionId));
  const currentProjectId = collaboration?.projectId ?? session?.project_id ?? null;
  const projects = useChatStore((s) => s.projects);
  const bucket = usePanelStore(s => collaboration ? undefined : s.buckets[bucketKeyOf(sessionId)]);
  const previewRequestId = collaboration?.requestId ?? bucket?.previewRequestId ?? 0;
  const previewTarget = collaboration?.target ?? bucket?.previewTarget ?? null;
  const previewPath = collaboration?.path ?? bucket?.previewPath ?? null;
  const previewLine = collaboration?.line ?? bucket?.previewLine ?? null;
  const selectRegularFile = usePanelStore(s => s.setPreviewPath);
  const setPreviewPath = collaboration?.select ?? selectRegularFile;
  const turnFileReview = bucket?.turnFileReview ?? null;
  const diffPreview = collaboration?.diff ?? bucket?.diffPreview ?? null;
  const planCollapsePending = bucket?.planCollapsePending ?? false;
  const turnChanges = useChatStore(s => collaboration ? undefined : s.turnChanges);
  const hostRef = useRef(collaboration);
  hostRef.current = collaboration;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function currentPreview() {
    if (!mounted.current) return null;
    if (collaboration) return hostRef.current;
    const panel = usePanelStore.getState();
    return panel.activeBucket === bucketKeyOf(sessionId) ? { path: panel.previewPath, requestId: panel.previewRequestId } : null;
  }
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [openPaths, updateOpenPaths] = useState<Set<string>>(new Set());
  const openPathsRef = useRef(openPaths);
  const setOpenPaths = (value: Set<string> | ((paths: Set<string>) => Set<string>)) => {
    const next = typeof value === "function" ? value(openPathsRef.current) : value;
    openPathsRef.current = next;
    updateOpenPaths(next);
  };
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;
  const [loadingTree, setLoadingTree] = useState(true);
  const [searchMode, setSearchMode] = useState<"tree" | "path" | "content">("tree");
  const [extension, setExtension] = useState("");
  const [searchResults, setSearchResults] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [gitMarks, setGitMarks] = useState<Map<string, string>>(new Map());
  const [context, setContext] = useState<{ x: number; y: number; node: TreeNode } | null>(null);
  const [create, setCreate] = useState<{ parent: string; type: "file" | "dir" } | null>(null);
  const [rename, setRename] = useState<TreeNode | null>(null);
  const [deleting, setDeleting] = useState<TreeNode | null>(null);
  const [editValue, setEditValue] = useState("");
  const [editError, setEditError] = useState("");
  const [mutating, setMutating] = useState(false);
  const mutationLock = useRef(false);
  /** 键盘光标（路径）：与「当前预览文件」是两回事——可以先移动再回车打开 */
  const [cursor, setCursor] = useState<string | null>(null);
  const contentLang = toMonacoLang(null, previewPath ?? "");
  const [contentError, setContentError] = useState<string | null>(null);
  useEffect(()=>setContentError(null),[previewPath,previewTarget]);
  // v11: 变更对比 / 当前内容 视图切换（仅当 diff 与当前文件匹配时生效）
  const [diffLayout, setDiffLayout] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"diff" | "content">("diff");
  // v17: Markdown 文件支持 预览/源码 切换（默认预览渲染）
  const panelRef = useRef<HTMLDivElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [treeCollapsed, setTreeCollapsed] = useState(loadTreeCollapsed);
  // 计划模式查看完整计划：目录树自动收起，给计划正文腾出宽度。只改本次状态，不覆盖用户记住的偏好；
  // 用户仍可用按钮手动展开。请求只在面板可见时消费（打开计划时文件标签通常是随后才激活的）。
  useEffect(() => {
    if (!visible || !planCollapsePending) return;
    setTreeCollapsed(true);
    usePanelStore.getState().ackPlanCollapse();
  }, [visible, planCollapsePending]);
  const toggleTree = () => setTreeCollapsed((v) => {
    const next = !v;
    try { localStorage.setItem(TREE_COLLAPSED_KEY, next ? "1" : "0"); } catch { /* 存储不可用时只在本次生效 */ }
    return next;
  });
  const treeRef = useRef<HTMLDivElement>(null);
  /** 待定位的路径：展开祖先目录后，等行列表更新再滚动到它 */
  const pendingReveal = useRef<string | null>(null);

  const project = projects.find((p) => p.id === currentProjectId);
  const projectRoot = session?.worktree_path || project?.path || "";
  const workspaceKey = JSON.stringify([currentProjectId, projectRoot, sessionId, collaboration?.roomId]);
  const workspaceRef = useRef(workspaceKey);
  workspaceRef.current = workspaceKey;
  const projectSource = (path: string): Extract<PreviewSource,{source:"project"|"collaboration"}> | null => {
    if (currentProjectId == null) return null;
    if (collaboration) return {source:"collaboration", room_id:collaboration.roomId, project_id:currentProjectId, path};
    return sessionId == null ? null : {source:"project", session_id:sessionId, project_id:currentProjectId, path};
  };
  const resourceSource = previewTarget ?? (previewPath ? projectSource(previewPath) : null);
  /** 预览文件的相对路径 / 树节点路径 / 比较键 */
  const previewRel = previewPath ? relativeTo(projectRoot, previewPath) : "";
  const previewNode = previewPath ? toNodePath(projectRoot, previewRel) : "";
  const previewKey = previewNode ? pathKey(previewNode) : "";

  // 面板宽度分档（只在跨过阈值时更新状态，拖分隔条逐帧改宽度不会逐帧重渲染）
  // plan-20261016-ux（问题 10）：宽面板（全屏）档——没有预览时目录树也收成侧栏，右侧给空态说明
  const [wide, setWide] = useState(false);
  // plan-20261017-goal12 项 8：拖拽 / 窗口运动期间不切换布局档（跨阈值时目录树与空态会整块跳变），
  // 记下最新宽度，松手后由 PerfBus 通知统一落档，让 CSS 过渡一次性平滑完成。
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    let pendingWidth: number | null = null;
    const apply = (w: number) => {
      setNarrow(w < NARROW_PX);
      setWide(w >= WIDE_PX);
    };
    const ro = new ResizeObserver(([entry]) => {
      const w = entry.contentRect.width;
      if (isBusy()) { pendingWidth = w; return; }
      pendingWidth = null;
      apply(w);
    });
    ro.observe(el);
    const off = subscribe((busy) => {
      if (busy || pendingWidth == null) return;
      apply(pendingWidth);
      pendingWidth = null;
    });
    return () => { ro.disconnect(); off(); };
  }, []);

  /** plan-75-334 阶段2：文件加载依赖从**整个 turnChanges** 收窄为「当前预览路径的变更签名」。
   *  此前任意 turn 的任意文件变化都会重读当前预览文件并刷新编辑器内容；
   *  现在只有「当前预览路径确实发生变更」时才触发加载。
   *
   *  签名取命中文件的**变更元数据**（action/additions/deletions）而非仅位置：
   *  同一文件在同一个 turn 中被二次修改（行数变化）也会换签名 → 重新读盘，
   *  保持「文件落盘后重新读取真实磁盘内容」的语义；其它文件变化则签名不变、不读盘。 */
  const previewChangeSignature = useMemo(() => {
    // previewTarget（文件树/变更卡直接打开的 project 源）同样要按写盘事件刷新，
    // 否则 AI 改完图片后已打开的面板会一直停在旧图上。
    const diskPath = previewPath ?? (previewTarget?.source === "project" ? previewTarget.path : null);
    if (!diskPath) return "";
    if (!turnChanges) return collaboration?.revision ?? "";
    const norm = diskPath.replace(/\\/g, "/");
    const parts: string[] = [];
    for (const key of Object.keys(turnChanges)) {
      for (const c of turnChanges[Number(key)] ?? []) {
        if (String(c?.path ?? "").replace(/\\/g, "/") !== norm) continue;
        parts.push(`${key}:${c.action}:${c.additions}:${c.deletions}`);
      }
    }
    return parts.join("|");
  }, [turnChanges, previewPath, previewTarget, collaboration?.revision]);

  // v11: 当前是否处于 diff 视图（diffPreview 与预览文件匹配）
  const hasDiff = diffPreview != null && diffPreview.path === previewPath;
  /** 本轮被删除的文件：磁盘上已没有，只能看变更对比 */
  const isDeletedDiff = hasDiff && diffPreview!.deleted === true;
  const showDiff = (turnFileReview ? turnFileReview.mode === "diff" : viewMode === "diff" || isDeletedDiff) && hasDiff;

  /** plan-20261018-turn-changes: diff 的 model 唯一键。
   *  连续点不同轮次的「审查」时，@monaco-editor/react 会复用同一 model URI；
   *  旧 model 在卸载时被 dispose，新实例又用同一 URI，于是抛
   *  "TextModel got disposed before DiffEditorWidget model got reset"。
   *  用「文件 + 两侧内容规模」生成唯一键，让每次不同的 diff 各自持有独立 model。 */
  const diffModelKey = diffPreview
    ? `${diffPreview.path}#${(diffPreview.before ?? "").length}-${(diffPreview.after ?? "").length}`
    : "";

  /** plan-20261018-turn-changes: Monaco 的 dispose/create 竞态规避。
   *  @monaco-editor/react 在 React 卸载阶段 dispose 旧 TextModel，而同一批 effect
   *  里新实例又 createModel/setModel，monaco 0.55 会抛
   *  "TextModel got disposed before DiffEditorWidget model got reset"（仅控制台报错，
   *  但会污染日志）。这里先让旧实例卸载，隔一帧再挂载新实例，把两步彻底错开。 */
  const [mountedDiffKey, setMountedDiffKey] = useState("");
  useEffect(() => {
    if (!showDiff || !diffModelKey) {
      setMountedDiffKey("");
      return;
    }
    if (mountedDiffKey === diffModelKey) return;
    setMountedDiffKey("");                       // 第一步：卸载旧实例
    const timer = window.setTimeout(() => setMountedDiffKey(diffModelKey), 60);  // 第二步：延迟挂载
    return () => window.clearTimeout(timer);
    // 刻意不依赖 mountedDiffKey：否则 setMountedDiffKey("") 会再次触发本 effect，
    // 定时器被反复清理，diff 永远挂不上。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showDiff, diffModelKey]);

  // v11: 新 diff 到达时默认回到「变更对比」视图（用户手动切换「当前内容」不受影响）
  useEffect(() => {
    if (diffPreview != null && diffPreview.path === previewPath) {
      setViewMode("diff");
    }
  }, [diffPreview, previewPath]);

  const treeGeneration = useRef(0);
  const refreshRequest = useRef<AbortController | null>(null);
  const loadedScope = useRef("");
  const loadChildren = async (path: string) => {
    const source = projectSource(path);
    if (!source) return;
    const generation = treeGeneration.current;
    const isCurrent = () => generation === treeGeneration.current;
    const hidden = showHiddenRef.current;
    const read = async (dir: string) => (await previewApi.children({ ...source, path: dir }, undefined, 1, hidden)).children;
    try {
      const children = await read(path);
      if (!isCurrent()) return;
      const branch: TreeNode = { name: "", path, type: "dir", children };
      const skipped = new Set<string>();
      await fillExpandedDirectories(branch, openPathsRef.current, read, isCurrent, skipped);
      if (!isCurrent()) return;
      setTree((old) => replaceChildren(old, path, children));
      if (skipped.size) setContentError("部分子目录暂时无法读取，可折叠后重新打开。");
    } catch (error) {
      if (isCurrent()) setContentError(String(error));
    }
  };
  const loadTree = async () => {
    if (workspaceRef.current !== workspaceKey) return;
    setContentError(null);
    const generation = ++treeGeneration.current;
    refreshRequest.current?.abort();
    const source=projectSource("");
    if (!source) { setTree([]); setLoadingTree(false); return; }
    const controller = new AbortController();
    refreshRequest.current = controller;
    const hidden = showHiddenRef.current;
    const isCurrent = () => workspaceRef.current === workspaceKey &&
      generation === treeGeneration.current && !controller.signal.aborted;
    setLoadingTree(true);
    try {
      const data = await previewApi.children(source, controller.signal, 8, hidden);
      if (!isCurrent()) return;
      const root: TreeNode = { name: project?.name ?? data.path, path: data.path, type: "dir", children: data.children };
      if (tree.length === 0) setOpenPaths((old) => new Set([...old, pathKey(data.path)]));
      const read = async (dir: string) => (await previewApi.children({ ...source, path: dir }, controller.signal, 1, hidden)).children;
      const skipped = new Set<string>();
      let expanded: Set<string>;
      do {
        expanded = openPathsRef.current;
        await fillExpandedDirectories(root, expanded, read, isCurrent, skipped);
      } while (isCurrent() && expanded !== openPathsRef.current);
      if (!isCurrent()) return;
      setTree(data.children.length ? [root] : []);
      if (skipped.size) setContentError("部分目录暂时无法读取，可折叠后重新打开。");
    } catch (e) {
      if (isCurrent()) setContentError(String(e));
    } finally {
      if (isCurrent()) {
        refreshRequest.current = null;
        setLoadingTree(false);
      }
    }
  };
  useEffect(() => {
    setTree([]); setOpenPaths(new Set()); setCursor(null); setContext(null); setCreate(null); setRename(null); setDeleting(null);
    return () => { refreshRequest.current?.abort(); treeGeneration.current++; loadedScope.current = ""; };
  }, [currentProjectId, projectRoot, sessionId]);
  useEffect(() => {
    const scope = JSON.stringify([workspaceKey, showHidden, collaboration?.revision]);
    if (!visible || loadedScope.current === scope) return;
    loadedScope.current = scope;
    void loadTree();
  }, [visible, workspaceKey, showHidden, collaboration?.revision]);

  useEffect(() => {
    setSearchResults([]);
    setSearchError("");
    if (!visible || currentProjectId == null || searchMode === "tree" || !filter.trim()) {
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api.projectFileSearch(currentProjectId, filter, 100, showHidden, {
        sessionId, mode: searchMode, extension, signal: controller.signal,
      }).then((paths) => {
        if (!controller.signal.aborted) setSearchResults(paths);
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) setSearchError(String(error));
      }).finally(() => {
        if (!controller.signal.aborted) setSearching(false);
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [visible, currentProjectId, sessionId, showHidden, searchMode, filter, extension]);

  const refreshMarks = async (stillCurrent: () => boolean) => {
    if (currentProjectId == null) return;
    try {
      const status = collaboration ? collaboration.status : await api.gitStatusAll(currentProjectId, { sessionId });
      if (!status) { if (stillCurrent()) setGitMarks(new Map()); return; }
      const marks = new Map<string, string>();
      for (const group of [status.staged, status.unstaged, status.untracked, status.conflicts]) {
        for (const file of group) {
          const rel = file.path.replace(/\\/g, "/");
          marks.set(pathKey(toNodePath(projectRoot, rel)), file.code === "??" ? "U" : file.code.slice(0, 1));
          for (const parent of ancestorNodePaths(projectRoot, rel)) marks.set(pathKey(parent), "•");
        }
      }
      if (stillCurrent()) setGitMarks(marks);
    } catch {
      if (stillCurrent()) setGitMarks(new Map());
    }
  };
  useEffect(() => {
    if (!visible) return;
    let current = true;
    const refresh = () => void refreshMarks(() => current);
    refresh();
    if (collaboration) return () => { current = false; };
    const timer = window.setInterval(refresh, 10000);
    return () => { current = false; window.clearInterval(timer); };
  }, [visible, currentProjectId, projectRoot, sessionId, turnChanges, collaboration?.status]);

  useEffect(() => {
    if (!previewPath) return;
    const dirs = [projectRoot, ...ancestorNodePaths(projectRoot, previewRel)].map(pathKey);
    pendingReveal.current = previewNode;
    setCursor(previewNode);
    if (dirs.length === 0) return;
    setOpenPaths((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const d of dirs) { if (!next.has(d)) { next.add(d); changed = true; } }
      return changed ? next : prev;
    });
  }, [previewPath, projectRoot]);
  return {
    visible, sessionId, collaboration, currentProjectId, previewRequestId, previewTarget, previewPath, previewLine,
    setPreviewPath, turnFileReview, diffPreview, currentPreview, tree, setTree, openPaths, openPathsRef,
    setOpenPaths, filter, setFilter, showHidden, setShowHidden, showHiddenRef, loadingTree, searchMode,
    setSearchMode, extension, setExtension, searchResults, searching, searchError, gitMarks, context, setContext,
    create, setCreate, rename, setRename, deleting, setDeleting, editValue, setEditValue, editError, setEditError,
    mutating, setMutating, mutationLock, cursor, setCursor, contentLang, contentError, setContentError, diffLayout,
    setDiffLayout, viewMode, setViewMode, panelRef, crumbsRef, narrow, treeCollapsed, setTreeCollapsed, toggleTree,
    treeRef, pendingReveal, project, projectRoot, workspaceKey, workspaceRef, projectSource, resourceSource,
    previewRel, previewNode, previewKey, wide, previewChangeSignature, hasDiff, isDeletedDiff, showDiff,
    diffModelKey, mountedDiffKey, treeGeneration, refreshRequest, loadChildren, loadTree, refreshMarks,
  } as const;
}

export { useFileTreePanelSelection };
