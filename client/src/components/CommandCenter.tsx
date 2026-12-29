/** 命令中心（v7 完全对齐 ZCode / S2 升级 plan-41-197）：Cmd/Ctrl+K。
 * 结构：搜索框 + Tab（全部/操作/任务/文件）+ 分组列表
 * 分组：最近任务（相对时间）/ 建议（新任务、打开工作区、设置）/ 面板（侧边栏、终端）
 * 查询时追加斜杠命令与设置项（归入"操作"）。
 *
 * S2 改动（plan-41-197）：
 *  - 弹窗放大（640 → 720px，行高/内距同步放大），观感不再局促；
 *  - 「文件」tab 落地真实文件搜索（复用 GET /projects/:id/files/search），
 *    点击结果直接打开右侧文件面板并定位到该文件；
 *  - 僵尸功能修复：斜杠命令原派发 `chatcoder:insert-slash` 事件但全仓无监听方
 *    （点了没反应），现改为复用已实现的 `chatcoder:composer-prefill` 通道，
 *    把命令写入输入框并聚焦，用户可继续补参数后发送。
 */
import * as Modal from "@radix-ui/react-dialog";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { CommandPalette, CommandPreview } from "../plugins/CommandCenterPort";
import type { Palette, Tab as TabKey, Result } from "../../../frontend/src/commands/Palette";
import { api, previewApi } from "../api/client";
import { nextResult, splitResultPath, searchScope } from "../utils/workspaceNavigation";
import { useChatStore } from "../store/chat";
import { useBot } from "./collaboration/store";
import { Dialog } from "./ui";
import { usePanelStore } from "../store/panel";
import { translate, useI18n } from "../store/i18n";
import { formatRelativeTime } from "../utils/time";
import { SETTINGS_INDEX } from "./settings";
import { settingTerms } from "./settings/SearchIndex";
import { ClassicPalette } from "./CommandCenter.Classic";

const classic = () => new URLSearchParams(location.search).get("legacy") === "1";

interface Entry {
  icon: Result["icon"];
  label: string;
  hint?: string; // 右侧快捷键或相对时间
  run: () => void;
}
interface Group { title: string; items: Entry[] }

/** 打开工作区目录（Ctrl+O / 命令中心共用） */
async function openWorkspace() {
  const dir = await window.chatcoderAPI?.selectDirectory?.();
  if (dir) await useChatStore.getState().createProject(dir);
}

/** S2：把文件打开到右侧文件面板（折叠时自动展开）并定位 */
function openFileAt(path: string) {
  const panel = usePanelStore.getState();
  panel.openPanel();
  panel.openTab("files");
  panel.setPreviewPath(path);
}

// plan-20261213-pages：新任务页没有右栏，窄窗口也会自动收起。此时只读预览，不创建会话或改变面板偏好。
interface FileTarget { project: number; path: string; session: number | null }

function FilePeek({ target, onClose }: { target: FileTarget; onClose: () => void }) {
  const { language } = useI18n();
  const en = language === "en";
  const [file, setFile] = useState<{ content?: string; truncated?: boolean }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let expired = false;
    const request = target.session == null
      ? api.readProjectFile(target.project, target.path)
      : previewApi.text({ source: "project", project_id: target.project, session_id: target.session, path: target.path });
    request.then((result) => { if (!expired) setFile(result); })
      .catch(() => { if (!expired) setFailed(true); });
    return () => { expired = true; };
  }, [target]);
  return (
    <Dialog open onClose={onClose} size="wide" title={splitResultPath(target.path).name} subtitle={target.path}>
      {!classic() ? <CommandPreview en={en} failed={failed} file={file} />
        : failed ? <div role="alert">{en ? "Text preview unavailable." : "暂时无法以文本预览此文件。"}</div>
        : !file ? <div role="status">{en ? "Loading…" : "读取中…"}</div>
          : <>{file.truncated && <div role="status">{en ? "Partial preview" : "只预览部分内容"}</div>}
            <pre className="cmd-file-peek">{file.content || (en ? "Empty file" : "空文件")}</pre></>}
    </Dialog>
  );
}

export function CommandCenter({ panelFits }: { panelFits: boolean }) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<TabKey>("all");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const pending = useRef<{ text:string; session:number | null; project:number | null } | null>(null);
  const listId = useId();
  const en = language === "en";
  const [peek, setPeek] = useState<FileTarget | null>(null);
  // 关闭、操作或文件检索时无需订阅会话目录；结果只展示前八个，不为此复制整张表。
  const sessions = useChatStore((s) => open && (tab === "all" || tab === "task") ? s.sessions : null);
  const switchSession = useChatStore((s) => s.switchSession);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const currentProjectId = useChatStore((s) => s.currentProjectId);

  // S2：文件搜索结果（「文件」tab）——debounce 200ms，避免逐键打后端
  const [search, setSearch] = useState<{ key: string; files: string[]; failed?: boolean } | null>(null);
  const fileQuery = tab === "file" && open ? query.trim() : "";
  const fileKey = searchScope(currentProjectId, currentSessionId, fileQuery);
  // 结果必须属于当前关键字、项目与工作树；下一请求尚在防抖时，Enter 也不能打开上一轮的文件。
  const fileResults = search?.key === fileKey ? search.files : [];
  const fileLoading = !!fileKey && search?.key !== fileKey;

  const slashCommands = useMemo(() => [
    { cmd: "/plan", desc: t("cmd.slash_plan") },
    { cmd: "/workflow", desc: t("cmd.slash_workflow") },
    { cmd: "/chat", desc: t("cmd.slash_chat") },
    { cmd: "/clear", desc: t("cmd.slash_clear") },
    { cmd: "/compact", desc: t("cmd.slash_compact") },
    { cmd: "/init", desc: t("cmd.slash_init") },
  ], [t]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.isComposing || e.repeat || e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (!(document.activeElement instanceof HTMLElement && document.activeElement.closest(".cmd-center"))) {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        pending.current = null;
        setPeek(null);
        e.preventDefault();
        setOpen((v) => !v);
        setQuery("");
        setTab("all");
        setActive(0);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void openWorkspace();
      }
    };
    window.addEventListener("keydown", handler);
    return () => { pending.current = null; window.removeEventListener("keydown", handler); };
  }, []);

  // 新建任务（Ctrl+N 或面板内「新建任务」）时命令中心若开着，一并收起
  useEffect(() => {
    const onNewTask = () => { pending.current = null; opener.current = null; setOpen(false); setPeek(null); };
    window.addEventListener("chatcoder:new-task", onNewTask);
    return () => window.removeEventListener("chatcoder:new-task", onNewTask);
  }, []);

  useEffect(() => {
    if (!fileKey || currentProjectId == null) { setSearch(null); return; }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      api.projectFileSearch(currentProjectId, fileQuery, 60, false, { sessionId: currentSessionId, signal })
        .then((files) => { if (!signal.aborted) setSearch({ key: fileKey, files }); })
        .catch(() => { if (!signal.aborted) setSearch({ key: fileKey, files: [], failed: true }); });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [fileKey, fileQuery, currentProjectId, currentSessionId]);

  const runEntry = (entry: Entry) => {
    // 普通关闭才返回发起位置；执行跳转后焦点由目标控件接手。
    opener.current = null;
    setOpen(false);
    entry.run();
  };

  const openResult = (path: string) => {
    if (currentProjectId == null) return;
    opener.current = null;
    setOpen(false);
    if (!panelFits || currentSessionId == null || useBot.getState().enabled) {
      setPeek({ project: currentProjectId, path, session: currentSessionId });
      return;
    }
    window.dispatchEvent(new CustomEvent("chatcoder:leave-settings"));
    openFileAt(path);
  };

  // 结果与可见的侧栏名一致；兼容旧名称、双语页头和关键词，避免切语言后找不到同一页。
  const settingRoutes = useMemo(() => SETTINGS_INDEX.map(item => ({
    key:item.key, label:translate("settings.tab." + item.key, language), search:settingTerms(item),
  })), [language]);

  const groups = useMemo<Group[]>(() => {
    if (!open) return [];
    const q = query.trim().toLowerCase();
    const out: Group[] = [];
    const wantTask = tab === "all" || tab === "task";
    const wantAction = tab === "all" || tab === "action";

    // 最近任务
    if (wantTask && sessions) {
      const matches: Entry[] = [];
      for (const s of sessions) {
        if (s.status === "archived" || (q && !(s.title || `#${s.id}`).toLowerCase().includes(q))) continue;
        matches.push({
          icon: "chat",
          label: s.title || (en ? `Session #${s.id}` : `会话 #${s.id}`),
          hint: formatRelativeTime(s.last_activity_at, language),
          run: () => {
            if (useBot.getState().enabled) useBot.getState().toggle(false);
            if (s.id !== currentSessionId) void switchSession(s.id);
            window.dispatchEvent(new CustomEvent("chatcoder:leave-settings"));
          },
        });
        if (matches.length === 8) break;
      }
      if (matches.length > 0) out.push({ title: t("cmd.recent_tasks"), items: matches });
    }

    // 建议
    if (wantAction) {
      const suggest = ([
        {
          icon: "new", label: t("cmd.new_task"), hint: "Ctrl+N",
          // plan-404-1892（图5）：会话级字段由 startNewTask 统一清空；这里经事件交给 App，与 Ctrl+N 同一路径
          // （命令中心可能从设置页打开，此时需要先离开设置页并回到会话页）
          run: () => window.dispatchEvent(new CustomEvent("chatcoder:new-task")),
        },
        { icon: "project", label: t("cmd.open_workspace"), hint: "Ctrl+O", run: () => { void openWorkspace(); } },
        { icon: "settings", label: t("cmd.settings"), run: () => window.dispatchEvent(new CustomEvent("chatcoder:open-settings")) },
      ] satisfies Entry[]).filter((e) => !q || e.label.toLowerCase().includes(q));
      if (suggest.length > 0) out.push({ title: t("cmd.suggestions"), items: suggest });
    }

    // 面板
    if (wantAction && !q) {
      out.push({
        title: t("cmd.panel"),
        items: [
          {
            icon: "sidebar", label: t("cmd.toggle_sidebar"), hint: "Ctrl+B",
            run: () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true })),
          },
          { icon: "terminal", label: t("cmd.toggle_terminal"), hint: "Ctrl+J", run: () => usePanelStore.getState().openTab("terminal") },
          { icon: "terminal", label: t("cmd.add_terminal_tab"), run: () => usePanelStore.getState().openNewTab("terminal") },
        ],
      });
    }

    // 查询时：斜杠命令 + 设置项（归入"操作"）
    if (wantAction && q) {
      const slash = slashCommands.filter((c) => c.cmd.includes(q) || c.desc.toLowerCase().includes(q))
        .map((c): Entry => ({
          icon: "slash", label: c.cmd, hint: c.desc,
          // S2 修复：原派发 `chatcoder:insert-slash` 无监听方（僵尸功能），
          // 改用已实现的 composer-prefill 通道写入输入框并聚焦。
          run: () => { pending.current = { text:c.cmd + " ", session:currentSessionId, project:currentProjectId }; },
        }));
      const words = q.split(/\s+/);
      const settingEntries = settingRoutes.filter(it => words.every(word => it.search.includes(word)))
        .map((it): Entry => ({
          icon: "settings", label: it.label, hint: t("cmd.settings"),
          run: () => window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: it.key } })),
        }));
      const ops = [...slash, ...settingEntries];
      if (ops.length > 0) out.push({ title: t("cmd.tab_action"), items: ops });
    }

    return out;
  }, [open, query, tab, sessions, currentSessionId, currentProjectId, switchSession, t, en, language, slashCommands, settingRoutes]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const count = tab === "file" ? fileResults.length : flat.length;
  const selected = Math.max(0, Math.min(active, count - 1));
  useEffect(() => { setActive(0); }, [query, tab, currentProjectId, currentSessionId]);
  useEffect(() => {
    if (!open || !count) return;
    document.getElementById(listId + "-option-" + selected)?.scrollIntoView({ block: "nearest" });
  }, [open, selected, count, listId, tab, query]);
  // Portal 暂时还没插入时，父组件的 open effect 会找不到列表。直接跟踪实际挂载节点。
  const resize = useRef<{ node: HTMLDivElement; observer: ResizeObserver } | null>(null);
  const bindList = useCallback((node: HTMLDivElement | null) => {
    if (resize.current?.node === node) return;
    resize.current?.observer.disconnect();
    resize.current = null;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      const row = node.querySelector('[aria-selected="true"]');
      if (!row || !node.isConnected) return;
      const bounds = node.getBoundingClientRect(), active = row.getBoundingClientRect();
      if (active.bottom > bounds.bottom + 1 || active.top < bounds.top - 1) row.scrollIntoView({ block: "nearest" });
    });
    observer.observe(node);
    resize.current = { node, observer };
  }, []);

  // Radix 还在锁焦点时不能把指针交给编辑器。仅在对话框完成离场后，交给原任务。
  const afterClose = (event: Event) => {
    event.preventDefault();
    const task = pending.current;
    if (!task) { opener.current?.focus({ preventScroll: true }); return; }
    const handoff = (frame: number) => {
      if (pending.current !== task) return;
      const state = useChatStore.getState();
      if (state.currentProjectId !== task.project || state.currentSessionId !== task.session || useBot.getState().enabled) {
        pending.current = null;
        return;
      }
      const detail = { origin:"command-center", text:task.text };
      const delivered = !window.dispatchEvent(new CustomEvent("chatcoder:composer-prefill", { cancelable:true, detail }));
      if (delivered || frame >= 8) { pending.current = null; return; }
      // 设置等页面没有编辑器；回到工作区并等首帧挂载。打开另一面板或切换任务即失效。
      if (!frame) window.dispatchEvent(new CustomEvent("chatcoder:leave-settings"));
      requestAnimationFrame(() => handoff(frame+1));
    };
    handoff(0);
  };

  if (peek) return <FilePeek target={peek} onClose={() => setPeek(null)} />;
  if (!open) return null;
  const selectTab = (key: TabKey) => { setTab(key); inputRef.current?.focus(); };
  const choose = (index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    if (tab === "file") openResult(fileResults[index]);
    else runEntry(flat[index]);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229 || count === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive(nextResult(selected, count, e.key === "ArrowDown" ? 1 : -1));
    }
    if (e.key === "Enter") { e.preventDefault(); choose(selected); }
  };

  // 交给可替换视图的只有可见条目和有界回调，不含会话对象、请求或命令执行器。
  const palette: Palette = {
    en, listId, query, tab, selected, count, placeholder: t("cmd.placeholder"),
    tabs: { all:t("cmd.tab_all"), action:t("cmd.tab_action"), task:t("cmd.tab_task"), file:t("cmd.tab_file") },
    groups: tab === "file" ? [{
      title: t("cmd.tab_file") + " · " + fileResults.length,
      items: fileResults.map(path => {
        const { name, dir } = splitResultPath(path);
        return { icon:"file" as const, label:name, dir };
      }),
    }] : groups.map(group => ({
      title:group.title, items:group.items.map(({ icon, label, hint }) => ({ icon, label, hint })),
    })),
    busy: fileLoading, failed: !!fileKey && search?.key === fileKey && !!search.failed,
    empty: tab !== "file" ? t("cmd.no_match")
      : currentProjectId == null ? (en ? "Choose a project in the sidebar first." : "请先在左侧选择项目，再搜索项目内的文件")
      : !query.trim() ? (en ? "Search by filename or path" : "输入文件名或路径片段开始搜索")
      : fileLoading ? (en ? "Searching…" : "搜索中…")
      : search?.failed ? (en ? "Unable to search. Try again." : "搜索失败，请重试。") : t("cmd.no_match"),
    bind: el => { inputRef.current = el; }, bindList, change:setQuery, switchTo:selectTab, hover:setActive, choose, key:onKey,
  };
  const Body = classic() ? ClassicPalette : CommandPalette;
  return (
    <Modal.Root open onOpenChange={setOpen}>
      <Modal.Portal>
        <Modal.Overlay className="cmd-center-overlay">
          <Modal.Content className="cmd-center" aria-describedby={undefined}
            onOpenAutoFocus={(e) => { e.preventDefault(); inputRef.current?.focus(); }}
            onCloseAutoFocus={afterClose}
            onEscapeKeyDown={(e) => { if (e.isComposing || e.keyCode === 229) e.preventDefault(); }}>
            <Modal.Title className="cmd-center-heading">{t("cmd.placeholder")}</Modal.Title>
            <Body view={palette} />
          </Modal.Content>
        </Modal.Overlay>
      </Modal.Portal>
    </Modal.Root>
  );
}
