import { useRef, useEffect, useMemo, useLayoutEffect } from "react";
import { isUsableModel } from "../../utils/modelAvailability";
import { appendComposerQuote } from "../../../../frontend/src/core/composerQuote";
import { scrollActiveMenuOption } from "../../utils/menuScroll";
import { IconTerminal, IconBox, IconPlug, IconPuzzle, IconSparkles } from "../icons";
import { useChatStore, patchSession } from "../../store/chat";
import { draftOwner,useDraftsStore } from "../../store/drafts";
import { type MentionItem } from "../composer/useMentionCandidates";
import { api } from "../../api/client";
import { maxEffortOf, type ComposerCoreProps, type ComposerRef } from "./ComposerCore.shared";
import { useComposerCoreContext } from "./ComposerCore.Context";

/** 右栏向主输入区引用文件、工作流或回答，只传入目标会话让工具临时让位。 */
function revealPanelComposer(sessionId: number) {
  window.dispatchEvent(new CustomEvent("chatcoder:focus-composer", {
    detail: { origin: "right-panel", sessionId },
  }));
}

function useComposerCoreSuggestions(viewProps: ComposerCoreProps) {
  const fromContext = useComposerCoreContext(viewProps);
  const {
    isHome, taRef, isSideScope, currentSessionId, currentProjectId, projects, models, lastReasoningEffort,
    lastModelId, usage, currentSession, draftKey, initialDraft, effortSession, input, setInput, attachments,
    setAttachments, refs, setRefs, effort, setEffort, homeModelId, composerMode, approvalMode, showSlash,
    setShowSlash, slashIndex, setSlashIndex, slashQuery, setSlashQuery, showAt, setShowAt, atIndex, setAtIndex,
    atQuery, setAtQuery, mentions, skills, mcpServers, plugins, microapps, showSkills, skillIndex, skillQuery,
    slashMenuRef, skillMenuRef, atMenuRef,
  } = fromContext;

  /** v40 回填消费：composerBackfill 按 key（home/new/sessionId）匹配，仅消费一次 */
  const composerBackfill = useChatStore((s) => s.composerBackfill);
  useEffect(() => {
    const bf = useChatStore.getState().composerBackfill;
    if (!bf || bf.key !== draftKey) return;
    useChatStore.setState({ composerBackfill: null });
    if (bf.quoteSource) {
      // 仅本人当前主会话接收引用；窗口事件只带目标标记，不广播子会话内容。
      if (isHome || isSideScope || currentSessionId == null || useChatStore.getState().currentSessionId !== currentSessionId) return;
      if (bf.quoteSource === "right-panel") revealPanelComposer(currentSessionId);
      setInput(prev => appendComposerQuote(prev, bf.text));
      taRef.current?.focus({ preventScroll: true });
    } else {
      setInput(bf.text);
    }
    if (bf.attachments.length > 0) setAttachments((prev) => [...prev, ...bf.attachments]);
    // S16（plan-41-197）：撤回回填恢复引用 chips（此前只恢复正文与附件，
    // 发送过的 $技能 / @文件 样式在撤回后丢失）
    if (bf.refs && bf.refs.length > 0) {
      setRefs(bf.refs.map((r) => ({
        ...r,
        kind: r.kind as ComposerRef["kind"],
        value: r.value,
        label: r.label,
      })));
    }
  }, [draftKey, composerBackfill, isHome, isSideScope, currentSessionId]);

  // plan-771-3177：面板引用文件时保留正在编辑的正文、附件和其他引用。
  useEffect(() => {
    if (isHome || currentSessionId == null || isSideScope) return;
    const onFileReference = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: number; path: string }>).detail;
      if (detail?.sessionId !== currentSessionId || !detail.path ||
          useChatStore.getState().currentSessionId !== currentSessionId) return;
      revealPanelComposer(currentSessionId);
      const path = detail.path;
      setRefs((old) => old.some((ref) => ref.kind === "file" && ref.value === path)
        ? old : [...old, { kind: "file", value: path, label: path.split("/").pop() || path }]);
      taRef.current?.focus();
    };
    window.addEventListener("chatcoder:composer-file-reference", onFileReference);
    return () => window.removeEventListener("chatcoder:composer-file-reference", onFileReference);
  }, [isHome, currentSessionId, isSideScope]);

  /** 会话切换（主对话靠重挂载、侧边对话等场景复用同一实例）：chip 属于上一个 key。
   *  不换桶的话，上一会话的微应用/文件引用会显示在新会话的输入框上（看起来像「引用已提交并被
   *  带进下一条消息」）。这里换成目标 key 自己的草稿 chip（通常为空）。
   *  声明在下方草稿同步 effect **之前**：先换桶，同步 effect 再按新 key 落盘就不会把旧 chip 写过去。 */
  const refsKeyRef = useRef(draftKey);
  useEffect(() => {
    if (refsKeyRef.current === draftKey) return;
    refsKeyRef.current = draftKey;
    setRefs(useDraftsStore.getState().getDraft(draftKey)?.refs ?? []);
  }, [draftKey]);

  /** plan-546: 草稿防抖同步——输入/附件/配置变化 300ms 后写入草稿 store；
   * 发送成功后置 skipDraftSyncRef 跳过一次，避免空状态写回导致草稿复活 */
  const skipDraftSyncRef = useRef(false);
  /** plan-568-2333：防抖窗口内「还没落盘的那一笔」。此前 cleanup 只 clearTimeout，
   *  输入后 300ms 内切会话或中途卸载，这段输入与附件就直接丢了（切回来是空的）。
   *  存 flush 闭包而不是 payload，避免在这里复刻 patchDraft 的参数类型。 */
  const owns=useMemo(()=>draftOwner(draftKey),[draftKey]);
  const pendingDraftRef = useRef<{ draftKey: string; flush: () => void } | null>(null);
  useEffect(() => {
    // 切到另一个 key（含「新建」页）时，上一个会话停在窗口里的那笔先落盘再换桶
    const prev = pendingDraftRef.current;
    if (prev && prev.draftKey !== draftKey) {
      pendingDraftRef.current = null;
      prev.flush();
    }
    if (draftKey === "new") return;
    if (skipDraftSyncRef.current) {
      skipDraftSyncRef.current = false;
      // 已发送成功：窗口里那笔属于刚发出去的内容，作废，否则卸载补发会让草稿复活
      pendingDraftRef.current = null;
      return;
    }
    const flush = () => {
      if(!owns())return;
      useDraftsStore.getState().patchDraft(draftKey, {
        text: input,
        attachments,
        refs,
        reasoningEffort: effort,
        ...(isHome
          ? { modelId: homeModelId, mode: composerMode, approvalMode, projectId: currentProjectId }
          : {}),
      });
    };
    const t = setTimeout(() => {
      pendingDraftRef.current = null;
      flush();
    }, 300);
    pendingDraftRef.current = { draftKey, flush: () => { clearTimeout(t); flush(); } };
    return () => clearTimeout(t);
  }, [owns,draftKey, input, attachments, refs, effort, isHome, homeModelId, composerMode, approvalMode, currentProjectId]);
  // plan-20261216-letterpress：先结清本次界面上尚在防抖窗口内的输入。之后的编辑有自己的
  // 不可变快照，创建会话和发送消息两个异步阶段都不能清除它。
  const captureDraft = () => {
    const pending = pendingDraftRef.current;
    if (pending?.draftKey === draftKey) {
      pendingDraftRef.current = null;
      pending.flush();
    }
    return useDraftsStore.getState().getDraft(draftKey);
  };
  // plan-568-2333：真正卸载（切到设置页、关闭侧边对话等）时补发窗口内的最后一笔。
  // 单独一个空依赖 effect：主 effect 的 cleanup 只清定时器，不清 pending，两者不抢同一份值。
  useLayoutEffect(() => () => {
    const pend = pendingDraftRef.current;
    pendingDraftRef.current = null;
    pend?.flush();
  }, []);

  /** plan-546: 首页挂载时若草稿记录了工作目录，恢复全局 currentProjectId（侧栏高亮同步） */
  useEffect(() => {
    if (isHome && initialDraft?.projectId != null) {
      const st = useChatStore.getState();
      if (st.currentProjectId !== initialDraft.projectId) {
        useChatStore.setState({ currentProjectId: initialDraft.projectId });
      }
    }
    // 仅挂载时执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 模型选择：会话内跟随 session.model_id；首页优先草稿模型，其次最近使用模型，最后首个可用模型
  // plan-20261216-qa-onboarding：已有会话兼容历史展示；新任务不能回退到被禁用的首项。
  const fallbackModelId = models.find(isUsableModel)?.id ?? (isHome ? null : models[0]?.id ?? null);
  const preferredModelId = isHome
    ? homeModelId ?? lastModelId
    : currentSession?.model_id ?? homeModelId ?? lastModelId;
  // 所选模型被停用/删除（或供应商被禁用）后自动回落到首个可用模型，
  // 避免选择器继续展示一个已不可用的模型（需切换一次才消失的问题）；
  // 已有会话的模型列表尚未加载完成时保留原展示值。
  const sessionModelId = (() => {
    if (preferredModelId == null) return fallbackModelId;
    if (models.length === 0) return isHome ? null : preferredModelId;
    return isUsableModel(models.find((m) => m.id === preferredModelId)) ? preferredModelId : fallbackModelId;
  })();
  const activeModel = models.find((m) => m.id === sessionModelId) ?? null;
  const supportsReasoning = (activeModel?.reasoning_efforts?.length ?? 0) > 0;
  /** 展示/发送档位。
   *  会话变体：本会话本地选择 → 会话记录（服务端持久化）→ 模型最高档。
   *  首页变体：本 key 草稿 → 全局最近值（新建任务承接最近一次选择）→ 模型最高档。
   *  **会话变体不再回落全局最近值**——否则在一个会话里调深度，所有没有自记录的会话都会跟着变。 */
  const sessionEffort = isHome ? null : (effortSession?.reasoning_effort ?? null);
  const activeEffort = effort ?? sessionEffort
    ?? (isHome ? lastReasoningEffort : null)
    ?? (supportsReasoning ? maxEffortOf(activeModel?.reasoning_efforts) : null);

  /** 会话切换时重置本地档位：右侧侧边对话等场景会复用同一个输入框实例，
   *  不重置就会把上一个会话的深度带进新会话（看起来像串话）。
   *  只随 draftKey（= 会话 key）变化执行，用户在本会话内的改动不受影响。 */
  useEffect(() => {
    if (draftKey === "new") return;
    const d = useDraftsStore.getState().getDraft(draftKey);
    setEffort((effortSession?.reasoning_effort ?? null) ?? d?.reasoningEffort ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  /** 会话档位与本地状态对齐：
   *  ① 会话记录已有值 → 以它为准（其它窗口/设备改过也要跟上）；
   *  ② 会话记录还没有值（功能上线前建的会话）→ 把**本会话草稿里的那次选择**补写进会话记录。
   *  只迁移本会话自己的草稿值（必须与本会话草稿一致），绝不拿全局最近值填充——那正是串话的来源。 */
  const effortSyncRef = useRef<string | null>(null);
  useEffect(() => {
    if (isHome || currentSessionId == null || effortSession == null) return;
    if (sessionEffort) {
      if (effort !== sessionEffort) setEffort(sessionEffort);
      return;
    }
    if (!effort) return;
    // 本地值必须就是本会话草稿里的值，否则是上一个会话残留，不能写进本会话
    if (useDraftsStore.getState().getDraft(draftKey)?.reasoningEffort !== effort) return;
    const mark = `${currentSessionId}:${effort}`;
    if (effortSyncRef.current === mark) return;
    effortSyncRef.current = mark;
    useChatStore.setState((s) => patchSession(s, currentSessionId, (x) => ({
      ...x, reasoning_effort: effort,
    })));
    void api.updateSession(currentSessionId, { reasoning_effort: effort }).catch(() => {
      effortSyncRef.current = null; // 落库失败不阻断使用，下次打开再试
    });
  }, [isHome, currentSessionId, effortSession, sessionEffort, effort, draftKey]);

  /** 上下文占用百分比（usage.total / context_window） */
  const usagePct = useMemo(() => {
    if (!usage || !usage.context_window || usage.context_window <= 0) return 0;
    return Math.min(100, Math.round((usage.total / usage.context_window) * 100));
  }, [usage]);

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const activeProjectId = currentProjectId;
  /** plan-633-2604（R3）：当前项目根目录——用于标注拖入的目录是否在工作区外 */
  const projectRootPath = projects.find((p) => p.id === currentProjectId)?.path ?? null;

  const slashCommands = useMemo(
    () => [
      { cmd: "/clear", desc: "清空当前会话历史" },
      { cmd: "/plan", desc: "切换为规划模式" },
      { cmd: "/workflow", desc: "切换为工作流模式：复杂任务拆成多步协同完成" },
      { cmd: "/full", desc: "切换为完全访问模式" },
      { cmd: "/read", desc: "切换为只读模式" },
    ],
    []
  );

  /** / 菜单过滤词：随光标前的 `(?:^|\s)/[^\s]*` 实时更新（兼容正文中插入「空格 + /」）。 */
  const filteredSlash = useMemo(() => {
    const query = slashQuery;
    return slashCommands.filter((s) => s.cmd.slice(1).toLowerCase().includes(query));
  }, [slashQuery, slashCommands]);

  /** 会话 229: / 菜单技能区（与快捷命令共用 "/" 前缀过滤词） */
  const filteredSlashSkills = useMemo(() => {
    const q = slashQuery;
    if (!q) return skills;
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || (s.display_name ?? "").toLowerCase().includes(q)
    );
  }, [slashQuery, skills]);

  /** plan-282-1441（#9）：/ 菜单「连接器」分区（已启用的 MCP，共用 "/" 过滤词） */
  const filteredSlashMcp = useMemo(() => {
    const q = slashQuery;
    if (!q) return mcpServers;
    return mcpServers.filter(
      (m) => m.name.toLowerCase().includes(q) || (m.display_name ?? "").toLowerCase().includes(q)
    );
  }, [slashQuery, mcpServers]);

  /** 会话 229: $ 补全菜单技能过滤（仅技能） */
  const filteredSkills = useMemo(() => {
    const q = skillQuery;
    if (!q) return skills;
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || (s.display_name ?? "").toLowerCase().includes(q)
    );
  }, [skills, skillQuery]);

  /** plan-282-1441（#9）：/ 菜单「插件」分区（已启用的插件，共用 "/" 过滤词） */
  const filteredSlashPlugins = useMemo(() => {
    const q = slashQuery;
    if (!q) return plugins;
    return plugins.filter(
      (p) => p.name.toLowerCase().includes(q)
        || (p.displayName ?? "").toLowerCase().includes(q)
        || (p.descriptionZh ?? "").toLowerCase().includes(q),
    );
  }, [slashQuery, plugins]);

  /** plan-693-2868（P1）：/ 菜单「微应用」分区（已安装微应用，共用 "/" 过滤词）。
   *  名称 / appId / 描述任一命中即可——用户既可能记得显示名，也可能记得 appId。 */
  const filteredSlashMicroApps = useMemo(() => {
    const q = slashQuery;
    if (!q) return microapps;
    return microapps.filter(
      (m) => m.appId.toLowerCase().includes(q)
        || (m.name ?? "").toLowerCase().includes(q)
        || (m.description ?? "").toLowerCase().includes(q),
    );
  }, [slashQuery, microapps]);

  /** plan-693-2868（P1）：微应用分组空态只在「没装微应用**且**用户没输入过滤词」时出现——
   *  用户已经在按名字筛选时，末尾再压一块空态只是噪音。 */
  const microAppEmpty = microapps.length === 0 && slashQuery === "";

  /** 会话 229: / 菜单扁平项（命令 + 技能 + 连接器 + 插件 + 微应用，键盘导航共用同一索引） */
  const slashItems = useMemo(
    () => [
      ...filteredSlash.map((s) => ({ kind: "cmd" as const, key: s.cmd, label: s.cmd, description: s.desc, icon: <IconTerminal size={16} /> })),
      ...filteredSlashSkills.map((s) => ({ kind: "skill" as const, key: s.name, label: s.display_name || s.name, description: s.display_name ? `$${s.name}${s.description ? ` · ${s.description}` : ""}` : s.description || "技能", icon: <IconSparkles size={16} /> })),
      ...filteredSlashMcp.map((m) => ({ kind: "mcp" as const, key: m.name, label: m.display_name || m.name, description: m.description || m.name, icon: <IconPlug size={16} /> })),
      ...filteredSlashPlugins.map((p) => ({ kind: "plugin" as const, key: p.name, label: p.displayName || p.name, description: p.descriptionZh || p.description || p.category || "插件", icon: <IconPuzzle size={16} /> })),
      // plan-693-2868（P1）：微应用分组排最后——引用它的是「让 AI 去操作某个界面」，
      // 比技能/连接器更少用；排在末尾不挤占常用项的可见区域。
      ...filteredSlashMicroApps.map((m) => ({ kind: "microapp" as const, key: m.appId, label: m.name || m.appId, description: m.description || `${m.appId} · v${m.version}`, icon: <IconBox size={16} /> })),
    ],
    [filteredSlash, filteredSlashSkills, filteredSlashMcp, filteredSlashPlugins, filteredSlashMicroApps]
  );

  const slashVisible = showSlash;
  const selectedSlashIndex = Math.min(Math.max(0, slashIndex), Math.max(0, slashItems.length - 1));

  /** plan-404-1892（图2）：标记「选中项变化来自键盘导航」，仅此时才把选中项滚入可视区。
   *  鼠标悬停（onMouseEnter → setXxxIndex）不得触发滚动——此前悬停到部分可见项会把列表拽动。
   *  值为对应菜单 key，滚动后立即复位。 */
  const kbScrollRef = useRef<"slash" | "skill" | "at" | null>(null);

  /** 把弹层内当前选中项（.active）滚入可视区。
   *  不用 scrollIntoView：它会连带滚动祖先容器（消息流会跟着动），
   *  这里只改弹层自己的 scrollTop，副作用最小。
   *  plan-404-1892：改用 rect 相对位移计算，不再依赖「弹层是子项 offsetParent」的假设。 */
  const scrollActiveIntoView = scrollActiveMenuOption;

  // 键盘 ↑/↓ 切换后选中项必须滚入可视区（仅键盘导航触发，见 kbScrollRef）
  useEffect(() => {
    if (kbScrollRef.current !== "slash") return;
    kbScrollRef.current = null;
    scrollActiveIntoView(slashMenuRef.current);
  }, [slashIndex]);
  useEffect(() => {
    if (kbScrollRef.current !== "skill") return;
    kbScrollRef.current = null;
    scrollActiveIntoView(skillMenuRef.current);
  }, [skillIndex]);
  useEffect(() => {
    if (kbScrollRef.current !== "at") return;
    kbScrollRef.current = null;
    scrollActiveIntoView(atMenuRef.current);
  }, [atIndex]);

  // 列表内容变化（输入过滤 / 菜单开关）时回到顶部：旧滚动位置已不对应同一批项
  useEffect(() => { if (slashMenuRef.current) slashMenuRef.current.scrollTop = 0; },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showSlash, input]);
  useEffect(() => { if (skillMenuRef.current) skillMenuRef.current.scrollTop = 0; },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showSkills, skillQuery]);
  useEffect(() => { if (atMenuRef.current) atMenuRef.current.scrollTop = 0; },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showAt, atQuery, mentions.category, mentions.allProjects, mentions.archived]);

  /** plan-238-1210 (A2): 选择文件 → 追加引用 chip（不再把 @路径 写回输入文本）。
   *  同时清掉用户已敲的 `@查询词`，避免残留半截文本。 */
  const pickAtItem = (item: MentionItem) => {
    const pos = taRef.current?.selectionStart ?? input.length;
    const before = input.slice(0, pos);
    const cleaned = before.replace(/@([^\s]*)$/, "");
    setInput(cleaned + input.slice(pos));
    const ref: ComposerRef = item.kind === "session"
      ? { kind: "session", value: String(item.session.id), label: item.session.title || "未命名会话", project_label: item.session.project_name || "无项目" }
      : { kind: "file", value: item.path, label: item.path.replace(/\\/g, "/").split("/").pop() || item.path };
    setRefs((prev) => prev.some((r) => r.kind === ref.kind && r.value === ref.value) ? prev : [...prev, ref]);
    setShowAt(false); setAtQuery("");
    setTimeout(() => {
      if (taRef.current) {
        taRef.current.focus();
        taRef.current.selectionStart = taRef.current.selectionEnd = cleaned.length;
        resizeTextarea(taRef.current);
      }
    }, 0);
  };

  useEffect(() => {
    setShowAt(false); setAtQuery(""); setAtIndex(0);
    setShowSlash(false); setSlashQuery(""); setSlashIndex(0);
  }, [draftKey]);
  useEffect(() => {
    if (!showAt && !showSlash) return;
    const close = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      if (!target.closest(".mention-menu, .ui-select-content") && target !== taRef.current) {
        setShowAt(false); setShowSlash(false);
      }
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [showAt, showSlash]);

  /** plan-238-1210 (A2): 输入框回归原生渲染——不再有"透明 textarea + 标签高亮层"的
   *  双层结构（两层排版引擎必须逐像素一致，边界无穷：宽度口径/折行/字距/缩放…）。
   *  现在 textarea 直接显示完整文本，滚动由 textarea 自身承担，高度自适应到 400px 上限。 */
  const resizeTextarea = (el: HTMLTextAreaElement, retry = 0) => {
    if (el.getClientRects().length === 0) {
      // 隐藏/未挂载态 scrollHeight 不可靠，等可见后再测（rAF 有限重试）
      if (retry < 30) requestAnimationFrame(() => resizeTextarea(el, retry + 1));
      return;
    }
    // 宽度过窄时不能测：侧边对话首次打开时面板尚未完成布局，textarea 只有二十余像素宽，
    // 占位文字因此被折成多行、scrollHeight 随之变大；写进去的固定高度之后不会自己收回
    // （表现为「首次打开输入框很高，点一下页面才恢复正常」）。等宽度就绪再测。
    if (el.clientWidth < 80) {
      if (retry < 60) requestAnimationFrame(() => resizeTextarea(el, retry + 1));
      return;
    }
    const prev = el.style.height;
    el.style.height = "auto";
    const clamped = Math.max(36, Math.min(el.scrollHeight, 400));
    const next = `${clamped}px`;
    // 高度没变就不重复赋值：拖拽期每次写入都会让输入框重新布局一次，
    // 进而带动整个中间列抖动（消息流滚动位置随之漂移）。
    el.style.height = prev === next ? prev : next;
    // 高度收缩后清掉残留滚动，避免可视区停在中部（"原本有字的地方空白"）
    if (el.scrollHeight <= el.clientHeight + 1 && el.scrollTop !== 0) el.scrollTop = 0;
  };
  return {
    fromContext, skipDraftSyncRef, captureDraft, sessionModelId, activeEffort, usagePct, activeProjects, activeProjectId,
    projectRootPath, filteredSkills, microAppEmpty, slashItems, slashVisible, selectedSlashIndex, kbScrollRef,
    pickAtItem, resizeTextarea,
  } as const;
}

export { useComposerCoreSuggestions };
