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
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api, previewApi } from "../api/client";
import { nextResult, splitResultPath, searchScope } from "../utils/workspaceNavigation";
import { useChatStore } from "../store/chat";
import { useBot } from "./collaboration/store";
import { Button, Dialog } from "./ui";
import { usePanelStore } from "../store/panel";
import { useI18n } from "../store/i18n";
import { formatRelativeTime } from "../utils/time";
import { SETTINGS_INDEX, type SettingsTab } from "./settings";
import {
  IconFileText, IconFolderOpen, IconLayers, IconMessageSquare, IconPanelLeft,
  IconPlus, IconSearch, IconSettings, IconTerminal, IconZap,
} from "./icons";

type TabKey = "all" | "action" | "task" | "file";

interface Entry {
  icon: React.ReactNode;
  label: string;
  hint?: string; // 右侧快捷键或相对时间
  run: () => void;
}
interface Group { title: string; items: Entry[] }

function highlight(text: string, q: string) {
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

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
      {failed ? <div role="alert">{en ? "Text preview unavailable." : "暂时无法以文本预览此文件。"}</div>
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
  const inputRef = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const listId = useId();
  const en = language === "en";
  const [peek, setPeek] = useState<FileTarget | null>(null);
  const sessions = useChatStore((s) => s.sessions);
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
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // 新建任务（Ctrl+N 或面板内「新建任务」）时命令中心若开着，一并收起
  useEffect(() => {
    const onNewTask = () => { opener.current = null; setOpen(false); setPeek(null); };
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

  const groups = useMemo<Group[]>(() => {
    const q = query.trim().toLowerCase();
    const out: Group[] = [];
    const wantTask = tab === "all" || tab === "task";
    const wantAction = tab === "all" || tab === "action";

    // 最近任务
    if (wantTask) {
      const matches = sessions
        .filter((s) => s.status !== "archived" && (!q || (s.title || `#${s.id}`).toLowerCase().includes(q)))
        .slice(0, 8)
        .map((s): Entry => ({
          icon: <IconMessageSquare size={14} />,
          label: s.title || `会话 #${s.id}`,
          hint: formatRelativeTime(s.last_activity_at, language),
          run: () => {
            if (useBot.getState().enabled) useBot.getState().toggle(false);
            if (s.id !== currentSessionId) void switchSession(s.id);
            window.dispatchEvent(new CustomEvent("chatcoder:leave-settings"));
          },
        }));
      if (matches.length > 0) out.push({ title: t("cmd.recent_tasks"), items: matches });
    }

    // 建议
    if (wantAction) {
      const suggest: Entry[] = [
        {
          icon: <IconPlus size={14} />, label: t("cmd.new_task"), hint: "Ctrl+N",
          // plan-404-1892（图5）：会话级字段由 startNewTask 统一清空；这里经事件交给 App，与 Ctrl+N 同一路径
          // （命令中心可能从设置页打开，此时需要先离开设置页并回到会话页）
          run: () => window.dispatchEvent(new CustomEvent("chatcoder:new-task")),
        },
        { icon: <IconFolderOpen size={14} />, label: t("cmd.open_workspace"), hint: "Ctrl+O", run: () => { void openWorkspace(); } },
        { icon: <IconSettings size={14} />, label: t("cmd.settings"), run: () => window.dispatchEvent(new CustomEvent("chatcoder:open-settings")) },
      ].filter((e) => !q || e.label.toLowerCase().includes(q));
      if (suggest.length > 0) out.push({ title: t("cmd.suggestions"), items: suggest });
    }

    // 面板
    if (wantAction && !q) {
      out.push({
        title: t("cmd.panel"),
        items: [
          {
            icon: <IconPanelLeft size={14} />, label: t("cmd.toggle_sidebar"), hint: "Ctrl+B",
            run: () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true })),
          },
          { icon: <IconTerminal size={14} />, label: t("cmd.toggle_terminal"), hint: "Ctrl+J", run: () => usePanelStore.getState().openTab("terminal") },
          { icon: <IconTerminal size={14} />, label: t("cmd.add_terminal_tab"), run: () => usePanelStore.getState().openNewTab("terminal") },
        ],
      });
    }

    // 查询时：斜杠命令 + 设置项（归入"操作"）
    if (wantAction && q) {
      const slash = slashCommands.filter((c) => c.cmd.includes(q) || c.desc.toLowerCase().includes(q))
        .map((c): Entry => ({
          icon: <IconZap size={14} />, label: c.cmd, hint: c.desc,
          // S2 修复：原派发 `chatcoder:insert-slash` 无监听方（僵尸功能），
          // 改用已实现的 composer-prefill 通道写入输入框并聚焦。
          run: () => window.dispatchEvent(new CustomEvent("chatcoder:composer-prefill", { detail: { text: `${c.cmd} ` } })),
        }));
      const settingEntries = SETTINGS_INDEX.filter((it) => it.label.toLowerCase().includes(q) || it.keywords.toLowerCase().includes(q))
        .map((it): Entry => ({
          icon: <IconSettings size={14} />, label: it.label, hint: t("cmd.settings"),
          run: () => window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: it.key as SettingsTab } })),
        }));
      const ops = [...slash, ...settingEntries];
      if (ops.length > 0) out.push({ title: t("cmd.tab_action"), items: ops });
    }

    return out;
  }, [query, tab, sessions, currentSessionId, switchSession, t, language, slashCommands]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const count = tab === "file" ? fileResults.length : flat.length;
  const selected = Math.max(0, Math.min(active, count - 1));
  const optionId = (i: number) => listId + "-option-" + i;
  useEffect(() => { setActive(0); }, [query, tab, currentProjectId, currentSessionId]);
  useEffect(() => {
    if (!open || !count) return;
    document.getElementById(listId + "-option-" + selected)?.scrollIntoView({ block: "nearest" });
  }, [open, selected, count, listId, tab, query]);
  const optionProps = (idx: number) => ({
    id: optionId(idx), role: "option", "aria-selected": idx === selected,
    className: "cmd-center-item" + (idx === selected ? " active" : ""),
    onMouseMove: () => { if (idx !== selected) setActive(idx); },
    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
  });

  if (peek) return <FilePeek target={peek} onClose={() => setPeek(null)} />;
  if (!open) return null;
  let rowIdx = -1;
  return (
    <Modal.Root open onOpenChange={setOpen}>
      <Modal.Portal>
        <Modal.Overlay className="cmd-center-overlay">
          <Modal.Content className="cmd-center" aria-describedby={undefined}
            onOpenAutoFocus={(e) => { e.preventDefault(); inputRef.current?.focus(); }}
            onCloseAutoFocus={(e) => { e.preventDefault(); opener.current?.focus({ preventScroll: true }); }}
            onEscapeKeyDown={(e) => { if (e.isComposing || e.keyCode === 229) e.preventDefault(); }}>
            <Modal.Title className="cmd-center-heading">{t("cmd.placeholder")}</Modal.Title>
            <div className="cmd-center-input-wrap">
              <IconSearch size={15} />
              <input
                ref={inputRef}
                className="cmd-center-input" role="combobox" aria-label={t("cmd.placeholder")}
                aria-autocomplete="list" aria-controls={listId} aria-expanded="true"
                aria-activedescendant={count ? optionId(selected) : undefined}
                placeholder={t("cmd.placeholder")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || count === 0) return;
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setActive(nextResult(selected, count, e.key === "ArrowDown" ? 1 : -1));
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (tab === "file") openResult(fileResults[selected]);
                    else runEntry(flat[selected]);
                  }
                }}
              />
            </div>
            <div className="cmd-center-tabs">
              {([["all", t("cmd.tab_all")], ["action", t("cmd.tab_action")], ["task", t("cmd.tab_task")], ["file", t("cmd.tab_file")]] as [TabKey, string][]).map(([k, label]) => (
                <Button key={k} variant="ghost" size="sm" aria-pressed={tab === k}
                  onClick={() => { setTab(k); inputRef.current?.focus(); }}>
                  {k === "all" && <IconLayers size={12} />}
                  {k === "action" && <IconZap size={12} />}
                  {k === "task" && <IconMessageSquare size={12} />}
                  {k === "file" && <IconFileText size={12} />}
                  {label}
                </Button>
              ))}
            </div>
            <div id={listId} className="cmd-center-list" role="listbox" aria-label={en ? "Results" : "搜索结果"} aria-busy={fileLoading}>
              {tab === "file" ? (
                currentProjectId == null ? (
                  <div className="cmd-center-empty">{en ? "Choose a project in the sidebar first." : "请先在左侧选择项目，再搜索项目内的文件"}</div>
                ) : !query.trim() ? (
                  <div className="cmd-center-empty">{en ? "Search by filename or path" : "输入文件名或路径片段开始搜索"}</div>
                ) : fileLoading ? (
                  <div className="cmd-center-empty" role="status">{en ? "Searching…" : "搜索中…"}</div>
                ) : search?.failed ? (
                  <div className="cmd-center-empty" role="alert">{en ? "Unable to search. Try again." : "搜索失败，请重试。"}</div>
                ) : fileResults.length === 0 ? (
                  <div className="cmd-center-empty">{t("cmd.no_match")}</div>
                ) : (
                  <div className="cmd-center-group">
                    <div className="cmd-center-group-title">{t("cmd.tab_file")} · {fileResults.length}</div>
                    {fileResults.map((p, i) => {
                      const { name, dir } = splitResultPath(p);
                      return (
                        <div key={p} {...optionProps(i)} onClick={() => openResult(p)}>
                          <span className="cmd-center-item-icon"><IconFileText size={14} /></span>
                          <span className="cmd-center-item-label is-file">
                            <span className="cmd-center-file-name">{highlight(name, query.trim())}</span>
                            {dir && <span className="cmd-center-file-dir">{highlight(dir, query.trim())}</span>}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )
              ) : (
                <>
                  {groups.map((g) => (
                    <div className="cmd-center-group" key={g.title}>
                      <div className="cmd-center-group-title">{g.title}</div>
                      {g.items.map((item) => {
                        rowIdx++;
                        const idx = rowIdx;
                        return (
                          <div
                            key={idx}
                            {...optionProps(idx)}
                            onClick={() => runEntry(item)}
                          >
                            <span className="cmd-center-item-icon">{item.icon}</span>
                            <span className="cmd-center-item-label">{highlight(item.label, query.trim())}</span>
                            {item.hint && <span className="cmd-center-item-hint">{item.hint}</span>}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                  {flat.length === 0 && (
                    <div className="cmd-center-empty">{t("cmd.no_match")}</div>
                  )}
                </>
              )}
            </div>
            <div className="cmd-center-footer" aria-hidden="true">
              <span>↑ ↓ {en ? "Navigate" : "选择"}</span><span>Enter {en ? "Open" : "打开"}</span><span>Esc {en ? "Close" : "关闭"}</span>
            </div>
          </Modal.Content>
        </Modal.Overlay>
      </Modal.Portal>
    </Modal.Root>
  );
}
