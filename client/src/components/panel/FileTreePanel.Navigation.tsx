import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { api, previewApi, type PreviewSource, type TreeNode } from "../../api/client";
import { useUiStore } from "../../store/ui";
import type { MenuItem } from "../ui/ContextMenu";
import {
    RESULT_H, ROW_H, ancestorNodePaths, flatten, pathKey, relativeTo, replaceChildren, toNodePath,
    type FileTreePanelInput, type FlatRow,
  } from "./FileTreePanel.shared";
import { useFileTreePanelSelection } from "./FileTreePanel.Selection";

function useFileTreePanelNavigation(viewProps: FileTreePanelInput) {
  const fromSelection = useFileTreePanelSelection(viewProps);
  const {
    visible, sessionId, collaboration, currentProjectId, previewRequestId, previewTarget, previewPath,
    setPreviewPath, currentPreview, tree, setTree, openPaths, openPathsRef, setOpenPaths, filter, setFilter,
    setShowHidden, showHiddenRef, loadingTree, searchMode, searchResults, context, setContext, create, setCreate,
    rename, setRename, deleting, setDeleting, editValue, setEditValue, setEditError, setMutating, mutationLock,
    cursor, setCursor, setContentError, crumbsRef, narrow, setTreeCollapsed, treeRef, pendingReveal, project,
    projectRoot, workspaceKey, workspaceRef, projectSource, previewRel, previewNode, previewKey, treeGeneration,
    refreshRequest, loadChildren, loadTree,
  } = fromSelection;

  // 只接受经预览服务验证过的本项目路径；不把模型生成的相对路径直接交给桌面端。
  const openExternal = async (path: string, target: "default" | "explorer" | "vscode" | "idea" = "default") => {
    const source = projectSource(path);
    if (!source) return;
    try {
      const resource = await previewApi.location(source);
      if (workspaceRef.current !== workspaceKey || !currentPreview()) return;
      const full = resource.path;
      const desktop = window.chatcoderAPI;
      if (target === "default") {
        if (!desktop?.openPath) throw new Error("默认应用打开仅在桌面端可用");
        const error = await desktop.openPath(full);
        if (error) throw new Error(error);
        return;
      }
      const app = target;
      const result = app === "explorer" && desktop?.showItemInFolder
        ? await desktop.showItemInFolder(full)
        : desktop?.openInApp ? await desktop.openInApp(app, full) : await api.openPathOnHost(full, app);
      if (result && !result.ok) throw new Error(result.error ?? "打开应用失败");
    } catch (error) { setContentError(String(error)); }
  };
  const linkedFile = (source: PreviewSource) => {
    void previewApi.resolve(source).then(data => {
      if (currentPreview()?.requestId !== previewRequestId || workspaceRef.current !== workspaceKey) return;
      if (data.kind === "directory") void revealDirectory(data.path);
      else if (collaboration && (source.source === "local_ref" || source.source === "upload")) {
        collaboration.select(data.name || data.path, source);
      } else {
        setPreviewPath(data.path);
      }
    }).catch(error => {
      if (currentPreview()?.requestId === previewRequestId) setContentError(String(error));
    });
  };

  /* ── 虚拟化的目录树 ── */
  const remoteSearch = searchMode !== "tree" && Boolean(filter.trim());
  // plan-20261213-2：同名结果先读文件名，再用第二行区分目录。行高与虚拟列表测量同步。
  // plan-20261213-panel-detail：虚拟行和文字同步缩放，双行搜索结果不挤压下一行。
  const fontSize = useUiStore((s) => s.globalFontSize);
  const rowHeight = remoteSearch
    ? Math.max(RESULT_H, Math.ceil(fontSize * 2.7) + 8)
    : Math.max(ROW_H, Math.ceil(fontSize * 1.5) + 6);
  const treeId = useId();
  const rows = useMemo<FlatRow[]>(() => {
    if (!remoteSearch) return flatten(tree, openPaths, filter);
    return searchResults.map((rel) => {
      const parts = rel.replaceAll("\\", "/").split("/");
      const name = parts.pop() || rel;
      return {
        node: { path: toNodePath(projectRoot, rel), name, type: "file" as const },
        directory: parts.join("/") || "项目根目录",
        depth: 0, open: false, hit: null,
      };
    });
  }, [tree, openPaths, filter, remoteSearch, searchResults, projectRoot]);
  const indexByPath = useMemo(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => m.set(pathKey(r.node.path), i));
    return m;
  }, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => treeRef.current,
    estimateSize: () => rowHeight,
    overscan: 14,
  });
  useLayoutEffect(() => { virtualizer.measure(); }, [virtualizer, rowHeight]);
  const cursorIndex = cursor ? indexByPath.get(pathKey(cursor)) : undefined;
  const virtualRows = virtualizer.getVirtualItems();
  const activeDescendant = virtualRows.some((v) => v.index === cursorIndex) ? treeId + "-" + cursorIndex : undefined;

  // 行列表更新后兑现待定位请求（展开祖先目录是异步的，不能在同一拍里 scrollToIndex）
  useEffect(() => {
    const target = pendingReveal.current;
    if (!target) return;
    const i = indexByPath.get(pathKey(target));
    if (i == null) return;
    pendingReveal.current = null;
    virtualizer.scrollToIndex(i, { align: "auto" });
  }, [indexByPath, virtualizer]);

  /** plan-20261019-motion-sweep：目录展开 / 收起的过渡窗口。
   *  虚拟列表的行是绝对定位 + transform，展开时下方的行整体位移、新露出的行凭空出现——此前全是瞬切。
   *  这里只在「用户点开 / 收起目录」的这一小段时间里：① 给行的位移挂过渡（.is-toggling）；
   *  ② 给新露出的后代行入场动画（revealDirPath 标出是哪个目录刚被展开）。
   *  过滤输入、滚动、窗口缩放引起的行位置变化不在窗口内，不会有拖泥带水的滑动。 */
  const [toggling, setToggling] = useState(false);
  const [revealDirPath, setRevealDirPath] = useState<string | null>(null);
  const toggleTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (toggleTimer.current != null) window.clearTimeout(toggleTimer.current);
  }, []);
  const toggleDir = (path: string) => {
    const key = pathKey(path);
    const opening = !openPathsRef.current.has(key);
    setOpenPaths((prev) => {
      const next = new Set(prev);
      if (opening) next.add(key);
      else next.delete(key);
      return next;
    });
    if (opening) void loadChildren(path);
    setToggling(true);
    setRevealDirPath(opening ? path : null);
    if (toggleTimer.current != null) window.clearTimeout(toggleTimer.current);
    // 200ms 位移 + 最多 12 行 × 16ms 的错峰，留出余量再复位
    toggleTimer.current = window.setTimeout(() => {
      toggleTimer.current = null;
      setToggling(false);
      setRevealDirPath(null);
    }, 480);
  };
  /** 刚被展开的目录的后代行在 rows 里的下标区间（含端点）；没有进行中的展开则为 null */
  const revealRange = useMemo(() => {
    if (revealDirPath == null) return null;
    const di = indexByPath.get(pathKey(revealDirPath));
    if (di == null) return null;
    const base = rows[di].depth;
    let end = di;
    while (end + 1 < rows.length && rows[end + 1].depth > base) end += 1;
    return end > di ? ([di + 1, end] as const) : null;
  }, [revealDirPath, rows, indexByPath]);

  const activate = (row: FlatRow) => {
    setCursor(row.node.path);
    if (row.node.type === "dir") toggleDir(row.node.path);
    else {
      if (remoteSearch) void revealNode(row.node.path);
      setPreviewPath(row.node.path);
    }
  };

  const onTreeKeyDown = (e: React.KeyboardEvent) => {
    if (rows.length === 0) return;
    const cur = cursor != null ? indexByPath.get(pathKey(cursor)) ?? -1 : -1;
    const go = (i: number) => {
      const next = Math.max(0, Math.min(rows.length - 1, i));
      setCursor(rows[next].node.path);
      virtualizer.scrollToIndex(next, { align: "auto" });
    };
    switch (e.key) {
      case "F2":
        if (rows[cur] && canModify(rows[cur].node)) { e.preventDefault(); startRename(rows[cur].node); }
        break;
      case "ContextMenu":
      case "F10": {
        if (e.key === "F10" && !e.shiftKey) break;
        const rect = treeRef.current?.getBoundingClientRect();
        if (rows[cur] && rect) { e.preventDefault(); setContext({ x: rect.left + 12, y: rect.top + 14, node: rows[cur].node }); }
        break;
      }
      case "ArrowDown": e.preventDefault(); go(cur + 1); break;
      case "ArrowUp": e.preventDefault(); go(cur < 0 ? 0 : cur - 1); break;
      case "Home": e.preventDefault(); go(0); break;
      case "End": e.preventDefault(); go(rows.length - 1); break;
      case "ArrowRight": {
        const r = rows[cur];
        if (!r || r.node.type !== "dir") break;
        e.preventDefault();
        if (!r.open) toggleDir(r.node.path);
        else if (rows[cur + 1] && rows[cur + 1].depth > r.depth) go(cur + 1);
        break;
      }
      case "ArrowLeft": {
        const r = rows[cur];
        if (!r) break;
        e.preventDefault();
        if (r.node.type === "dir" && r.open && !filter.trim()) { toggleDir(r.node.path); break; }
        for (let i = cur - 1; i >= 0; i--) if (rows[i].depth < r.depth) { go(i); break; }
        break;
      }
      case "Enter":
      case " ": {
        const r = rows[cur];
        if (!r) break;
        e.preventDefault();
        activate(r);
        break;
      }
      default: break;
    }
  };

  /** plan-771-3177：全库结果可能位于目录树预加载深度之外。 */
  const revealNode = async (node: string, directory = false, closePreview = false, explicit = true) => {
    const source = projectSource(node);
    if (!source || workspaceRef.current !== workspaceKey) return;
    const generation = treeGeneration.current;
    const root = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    const rel = relativeTo(root, node);
    const dirs = [root, ...ancestorNodePaths(root, pathKey(node) === pathKey(root) ? "" : rel)];
    if (directory && pathKey(node) !== pathKey(root)) dirs.push(node);
    try {
      const lists = await Promise.all(dirs.map((dir) => previewApi.children({ ...source, path: dir }, undefined, 1, showHiddenRef.current)));
      const panel = currentPreview();
      if (generation !== treeGeneration.current || workspaceRef.current !== workspaceKey || !panel) return;
      if ((closePreview || !explicit) && panel.requestId !== previewRequestId) return;
      setTree((old) => lists.reduce((nodes, data, index) => replaceChildren(nodes, index === 0 ? data.path : dirs[index], data.children),
        old.length ? old : [{ name: project?.name ?? root, path: lists[0]?.path ?? root, type: "dir", children: [] }]));
      if (explicit) { setFilter(""); setTreeCollapsed(false); }
      setCursor(node); pendingReveal.current = node;
      setOpenPaths((old) => new Set([...old, ...dirs.map(pathKey), ...lists.map((entry) => pathKey(entry.path))]));
      if (closePreview) setPreviewPath(null);
    } catch (error) {
      if (generation === treeGeneration.current) setContentError(String(error));
    }
  };
  useEffect(() => {
    if (!visible || !previewNode || previewTarget || refreshRequest.current || tree.length === 0 ||
      !previewKey.startsWith(pathKey(projectRoot) + "/") || indexByPath.has(previewKey) || filter.trim()) return;
    // 从 Git 或聊天打开的深层文件可能不在已预读的目录里，沿路径补齐。
    void revealNode(previewNode, false, false, false);
  }, [visible, previewRequestId, previewNode, workspaceKey, loadingTree]);
  const revealDirectory = (node: string) => revealNode(node, true, true);
  const revealDir = (dirRel: string) => { void revealDirectory(toNodePath(projectRoot, dirRel)); };

  const canModify = (node: TreeNode) => pathKey(node.path) !== pathKey(projectRoot)
    && !relativeTo(projectRoot, node.path).split("/").some((part) => part.toLowerCase() === ".git");
  const startCreate = (type: "file" | "dir", parent = "") => {
    setRename(null); setCreate({ parent, type }); setEditValue(""); setEditError("");
  };
  const startRename = (node: TreeNode) => {
    setCreate(null); setCursor(node.path); setRename(node);
    setEditValue(relativeTo(projectRoot, node.path).split("/").pop() ?? node.name); setEditError("");
  };
  const handleMutation = async (operation: () => Promise<void>, onError: (error: string) => void) => {
    if (mutationLock.current) return;
    mutationLock.current = true;
    setMutating(true);
    try { await operation(); }
    catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { mutationLock.current = false; setMutating(false); }
  };
  const parentOf = (path: string) => relativeTo(projectRoot, path).split("/").slice(0, -1).join("/");
  const selectAfterMutation = async (relative: string, directory: boolean) => {
    if (relative.split("/").some((part) => part.startsWith(".")) && !showHiddenRef.current) {
      const target = toNodePath(projectRoot, relative);
      setFilter(""); setCursor(target); pendingReveal.current = target;
      setOpenPaths((old) => new Set([...old, ...ancestorNodePaths(projectRoot, relative).map(pathKey)]));
      setShowHidden(true);
      return;
    }
    await loadTree();
    await revealNode(toNodePath(projectRoot, relative), directory);
  };
  const saveEdit = () => {
    const value = editValue.trim();
    if (currentProjectId == null || !value) return;
    setEditError("");
    void handleMutation(async () => {
      if (create) {
        const data = await api.projectFileCreate(currentProjectId, {
          path: [create.parent, value].filter(Boolean).join("/"), type: create.type, session_id: sessionId,
        });
        setCreate(null);
        await selectAfterMutation(data.relative_path, data.type === "dir");
      } else if (rename) {
        if (/[\\/]/.test(value)) throw new Error("请输入同级的新名称");
        const previous = relativeTo(projectRoot, rename.path);
        const next = [parentOf(rename.path), value].filter(Boolean).join("/");
        if (previous === next) { setRename(null); return; }
        const data = await api.projectFileRename(currentProjectId, { src: previous, dst: next, session_id: sessionId });
        const panel = currentPreview();
        if (panel?.path) {
          const open = relativeTo(projectRoot, panel.path);
          if (open === previous || open.startsWith(previous + "/")) setPreviewPath(toNodePath(projectRoot, data.relative_path + open.slice(previous.length)));
        }
        setRename(null);
        if (rename.type === "dir") {
          const from = pathKey(rename.path);
          const to = pathKey(data.path);
          setOpenPaths((paths) => new Set(Array.from(paths, (path) =>
            path === from || path.startsWith(from + "/") ? to + path.slice(from.length) : path)));
        }
        await selectAfterMutation(data.relative_path, data.type === "dir");
      }
    }, setEditError);
  };
  const deleteEntry = () => {
    if (!deleting || currentProjectId == null) return;
    setEditError("");
    void handleMutation(async () => {
      const path = relativeTo(projectRoot, deleting.path);
      await api.projectFileDelete(currentProjectId, { path, recursive: deleting.type === "dir", session_id: sessionId });
      const panel = currentPreview();
      if (panel?.path) {
        const open = relativeTo(projectRoot, panel.path);
        if (open === path || open.startsWith(path + "/")) setPreviewPath(null);
      }
      setDeleting(null);
      const deleted = pathKey(deleting.path);
      setOpenPaths((paths) => new Set(Array.from(paths).filter((entry) => entry !== deleted && !entry.startsWith(deleted + "/"))));
      setFilter("");
      await loadTree();
    }, setEditError);
  };
  const copyPath = (path: string) => void navigator.clipboard.writeText(path).catch((error: unknown) => setContentError(String(error)));
  const referenceFile = (path: string) => {
    if (collaboration) return collaboration.reference(relativeTo(projectRoot, path));
    window.dispatchEvent(new CustomEvent("chatcoder:composer-file-reference", {
      detail: { sessionId, path: relativeTo(projectRoot, path) },
    }));
  };
  const revealExternal = (path: string) => {
    const desktop = window.chatcoderAPI?.showItemInFolder;
    if (desktop && pathKey(path) !== pathKey(projectRoot)) {
      void desktop(path).then((result) => {
        if (result && !result.ok) setContentError(result.error || "无法在资源管理器中定位");
      }).catch((error: unknown) => setContentError(String(error)));
    } else {
      void api.openPathOnHost(path).catch((error: unknown) => setContentError(String(error)));
    }
  };
  const contextItems = context ? (() => {
    const node = context.node;
    const directory = node.type === "dir";
    const root = pathKey(node.path) === pathKey(projectRoot);
    const parent = directory ? (root ? "" : relativeTo(projectRoot, node.path)) : parentOf(node.path);
    const items: MenuItem[] = [
      { label: directory ? "展开 / 折叠" : "预览文件", onClick: () => directory ? toggleDir(node.path) : setPreviewPath(node.path) },
      { label: "复制相对路径", onClick: () => copyPath(root ? "." : relativeTo(projectRoot, node.path)) },
      { label: "复制绝对路径", onClick: () => copyPath(node.path) },
      { label: "在资源管理器中显示", onClick: () => revealExternal(node.path) },
    ];
    if (directory) items.push({ label: "在此处打开终端", onClick: () => {
      void api.openPathOnHost(node.path, "terminal").catch((error: unknown) => setContentError(String(error)));
    } });
    else items.push(
      // 主栏解除 inert 需要一帧。不要让退场中的菜单把焦点先还给文件树。
      { label: "引用到对话", restoreFocus: !!collaboration || sessionId == null, onClick: () => referenceFile(node.path) },
      ...(window.chatcoderAPI?.openPath ? [{ label: "用默认应用打开", onClick: () => { void openExternal(node.path); } }] : []),
      { label: "用 VS Code 打开", onClick: () => { void openExternal(node.path, "vscode"); } },
      { label: "用 IntelliJ IDEA 打开", onClick: () => { void openExternal(node.path, "idea"); } },
    );
    if (root || canModify(node)) items.splice(1, 0,
      { label: directory ? "新建文件…" : "新建同级文件…", onClick: () => startCreate("file", parent) },
      { label: directory ? "新建文件夹…" : "新建同级文件夹…", onClick: () => startCreate("dir", parent) },
    );
    return canModify(node) ? [...items,
      { label: "重命名", onClick: () => startRename(node) },
      { label: "创建副本", onClick: () => {
        if (currentProjectId == null) return;
        void handleMutation(async () => {
          const result = await api.projectFileDuplicate(currentProjectId, { path: relativeTo(projectRoot, node.path), session_id: sessionId });
          await selectAfterMutation(result.relative_path, directory);
        }, setContentError);
      } },
      { label: directory ? "删除目录…" : "删除文件…", danger: true, onClick: () => { setEditError(""); setDeleting(node); } },
    ] : items;
  })() : [];
  const expandFirstLevels = () => {
    const paths = new Set<string>();
    const visit = (nodes: TreeNode[], depth: number) => {
      for (const node of nodes) if (node.type === "dir") {
        if (node.children == null) continue;
        paths.add(pathKey(node.path));
        if (depth > 1 && node.children) visit(node.children, depth - 1);
      }
    };
    visit(tree, 3);
    setOpenPaths((old) => new Set([...old, ...paths]));
  };

  const pathParts = previewRel.split("/").filter(Boolean);
  const fileName = pathParts[pathParts.length - 1] ?? "";
  const dirParts = pathParts.slice(0, -1);
  useLayoutEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [previewPath, narrow]);
  return {
    fromSelection, openExternal, linkedFile, remoteSearch, rowHeight, treeId, rows, virtualizer, virtualRows,
    activeDescendant, toggling, revealRange, activate, onTreeKeyDown, revealNode, revealDirectory, revealDir,
    startCreate, saveEdit, deleteEntry, copyPath, referenceFile, revealExternal, contextItems, expandFirstLevels,
    fileName, dirParts,
  } as const;
}

export { useFileTreePanelNavigation };
