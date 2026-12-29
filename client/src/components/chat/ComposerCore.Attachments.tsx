import { useCallback, useEffect, type DragEvent, type WheelEvent } from "react";
import { isBusy } from "../../perf/bus";
import { getPastedFiles } from "./composerPaste";
import { uploadComposerFiles } from "./ComposerAttachments";
import { notify } from "../../store/toast";
import { registerReconcileTask, RECONCILE_ORDER } from "../../perf/reconcile";
import { useDraftInbox } from "./draftInbox";
import { resolveDroppedDir, splitDroppedEntries, type DroppedEntry } from "../../utils/dirDrop";
import { baseName } from "../iconkit/FileIcon";
import { type ComposerCoreProps, type ComposerRef } from "./ComposerCore.shared";
import { useComposerCoreSuggestions } from "./ComposerCore.Suggestions";

function useComposerCoreAttachments(viewProps: ComposerCoreProps) {
  const fromSuggestions = useComposerCoreSuggestions(viewProps);
  const { resizeTextarea } = fromSuggestions;
  const {
    taRef, currentSessionId, input, setInput, setRefs, isSideScope,
    setDragOver, setShowSlash, skills, setShowSkills,
  } = fromSuggestions.fromContext;
  const beginBatch=useDraftInbox(fromSuggestions.fromContext);

  useEffect(() => {
    if (taRef.current) resizeTextarea(taRef.current);
    // 切换会话后草稿回填/面板重新可见，必须重测高度
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, currentSessionId]);

  // 窗口/面板宽度变化会改变换行高度，同步重测
  useEffect(() => {
    let raf = 0;
    // 运动中跳过重测（判定统一走 PerfBus：窗口运动 / 拖分隔条 / 面板过渡）
    const inMotion = () => isBusy();
    const remeasure = () => {
      // 运动期跳过：resizeTextarea = height:"auto" 写入 + scrollHeight 读取，
      // 是强制同步布局；拖窗口/拖面板每帧跑一次会直接拖垮帧预算（鼠标失灵来源之一）。
      if (inMotion()) return;
      if (taRef.current) resizeTextarea(taRef.current);
    };
    const onResize = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(remeasure);
    };
    window.addEventListener("resize", onResize);
    // 运动结束补测一次（窗口 motion 解除 / 分隔条松手）：换行宽度在拖拽中已变，
    // 输入框高度须按终宽重测。顺带修掉旧缺陷：拖面板不产生 window resize，
    // 输入框高度此前从不重测，折行变化后停留旧值。
    const onMotionEnd = (e: Event) => {
      if ((e as CustomEvent<{ active?: boolean }>).detail?.active === false) remeasure();
    };
    // RFL-6（S6）：注册进唯一收敛序列——order 70 输入框 remeasure。
    const offReconcile = registerReconcileTask("composer-remeasure", RECONCILE_ORDER.composerRemeasure,
      "输入框重测", remeasure);
    // plan-20261107-model-input：普通点击不应重测高度；多行输入临时收缩会在菜单挂载期间触发滚动。
    // 宽度变化由 ResizeObserver 覆盖，拖拽结束由 motion / reconcile 补测。
    window.addEventListener("chatcoder:window-motion", onMotionEnd);
    return () => {
      offReconcile();
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("chatcoder:window-motion", onMotionEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 输入框自身宽度变化时重测高度：侧边对话首次布局完成（宽度从 0 / 二十余像素 → 正常值）、
  // 标签切入动画、拖动分隔条，都属于「不产生 window resize 的宽度变化」，
  // 之前只能等 pointerup 碰巧纠正。只认宽度：写 height 本身也会触发 ResizeObserver，
  // 按宽度过滤可避免自激循环。
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    let raf = 0;
    let lastW = -1;
    let pending = false;
    const measure = () => {
      // 运动期（拖分隔条 / 面板展开折叠）必须跳过，与既有 remeasure 同一口径：
      // resizeTextarea 先写 height:auto 再读 scrollHeight（强制同步布局），
      // 每帧执行会让输入框高度反复塌陷又写回 —— 中间列容器高度随之抖动，
      // 消息流的滚动锚点（capture → 等宽度稳定 → 像素校正）就在半程布局上执行，
      // 表现为「展开 / 折叠 / 拖拉左右面板后消息流位置不再保持」。
      if (isBusy()) { pending = true; return; }
      pending = false;
      if (taRef.current) resizeTextarea(taRef.current);
    };
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (Math.abs(w - lastW) < 1) return;
      lastW = w;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    });
    ro.observe(el);
    // 运动结束补测一次：首次打开侧边对话时宽度变化发生在面板动画期间，
    // 当时只记了 pending；不补测就会让高度停在旧值（问题回到原点）。
    const onMotionEnd = (e: Event) => {
      if ((e as CustomEvent<{ active?: boolean }>).detail?.active !== false || !pending) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    window.addEventListener("chatcoder:window-motion", onMotionEnd);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("chatcoder:window-motion", onMotionEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** plan-238-1210 (A2): 滚动回到了 textarea 自身——到顶/到底时把滚轮让给外层
   *  消息流，其余情况留在输入框内滚动（不再有 wrap 滚动容器）。 */
  const handleComposerWheel = (e: WheelEvent<HTMLTextAreaElement> | globalThis.WheelEvent) => {
    const el = e.currentTarget;
    if (!(el instanceof HTMLTextAreaElement)) return;
    const { scrollTop, scrollHeight, clientHeight } = el;
    const atTop = scrollTop <= 0;
    const atBottom = Math.ceil(scrollTop + clientHeight) >= scrollHeight;
    if ((e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom)) {
      return;
    }
    e.stopPropagation();
  };

  const addFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const arr = Array.from(fileList);
      if (arr.length === 0) return;
      // plan-20261107-long-paste：连续粘贴时，所有批次完成前都必须等待附件，防止发送时遗漏。
      const done=beginBatch();
      if(!done)return;
      try {
        done(await uploadComposerFiles(arr));
      } catch {
        done({failures:["附件上传未完成，请重新选择。"]});
      }
    },
    [beginBatch]
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent | ClipboardEvent) => {
      if (!e.clipboardData) return;
      const files = getPastedFiles(e.clipboardData);
      if (files.length > 0) {
        e.preventDefault();
        if (!Array.from(e.clipboardData.items).some((item) => item.kind === "file" && item.getAsFile())) {
          notify.info("长文本已转为 TXT 附件，正在上传；上传失败可重新粘贴。");
        }
        void addFiles(files);
      }
    },
    [addFiles]
  );

  /** plan-633-2604（R3）：拖入的文件夹 → dir 引用。
   *  文件夹不走附件上传（拖入的目录会变成 size=0 的 File，后端判 unsupported 直接 415，用户还看不到提示），
   *  这里只取它的路径作为引用随消息发给模型——模型侧用已有的 fs_list 工具自己翻目录内容。 */
  const addDirs = useCallback(async (dirs: DroppedEntry[]) => {
    const done=beginBatch();
    if(!done)return;
    const resolved: ComposerRef[] = [];
    const failures: string[] = [];
    for (const d of dirs) {
      const entry = d.entry as FileSystemDirectoryEntry | null;
      if (!entry) continue;
      try {
        const path = await resolveDroppedDir(entry, d.file);
        if (path) resolved.push({ kind: "dir", value: path, label: baseName(path) || entry.name });
      } catch (error) {
        failures.push(`${entry.name}：${error instanceof Error ? error.message : "无法定位文件夹"}`);
      }
    }
    done({refs:resolved,failures});
  }, [beginBatch]);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(false);
      // plan-633-2604（R3）：必须在事件内同步拆出 entry / File（事件结束后 DataTransfer 会被清空）。
      // 目录 → dir 引用（交给 AI 用 fs_list 看）；普通文件 → 原有上传附件流程。
      const { dirs, files } = splitDroppedEntries(e.dataTransfer);
      if (files.length > 0) void addFiles(files);
      if (dirs.length > 0) void addDirs(dirs);
    },
    [addFiles, addDirs]
  );

  /** 会话 229: 清掉触发菜单的前缀片段（保留前导空白），光标落回原位置。
   *  plan-238-1210 (A2): 技能引用改走 chips，只清触发词、不注入 `$name`。 */
  const clearTriggerPrefix = (pattern: RegExp) => {
    const pos = taRef.current?.selectionStart ?? input.length;
    const before = input.slice(0, pos).replace(pattern, (_m: string, ws?: string) => ws ?? "");
    setInput(before + input.slice(pos));
    setTimeout(() => {
      if (taRef.current) {
        taRef.current.focus();
        taRef.current.selectionStart = taRef.current.selectionEnd = before.length;
        resizeTextarea(taRef.current);
      }
    }, 0);
  };

  /** 会话 229: 选择技能（/ 菜单或 $ 菜单）→ plan-238-1210 (A2): 追加引用 chip。 */
  const insertSkill = (name: string, fromSlash: boolean) => {
    clearTriggerPrefix(fromSlash ? /(^|\s)\/[^\s]*$/ : /(^|\s)\$[^\s]*$/);
    // plan-282-1441（#9）：chip 展示可读名，value 仍是技能标识（$name 语义依赖它）
    const label = skills.find((s) => s.name === name)?.display_name || name;
    setRefs((prev) => (prev.some((r) => r.kind === "skill" && r.value === name)
      ? prev
      : [...prev, { kind: "skill", value: name, label }]));
    setShowSlash(false);
    setShowSkills(false);
  };

  /** plan-282-1441（#9）：选择连接器（/ 菜单）→ 追加 MCP 引用 chip。
   *  发送时会在消息里写明"使用连接器"，让模型明确走该 MCP；是否真正注入工具仍由
   *  MCP 的启用状态决定（服务端 get_agent_mcp_servers）。 */
  const insertConnector = (name: string, label: string) => {
    clearTriggerPrefix(/(^|\s)\/[^\s]*$/);
    setRefs((prev) => (prev.some((r) => r.kind === "mcp" && r.value === name)
      ? prev
      : [...prev, { kind: "mcp", value: name, label }]));
    setShowSlash(false);
  };

  /** plan-282-1441（#9）：选择插件（/ 菜单）→ 追加插件引用 chip。
   *  插件本身不是工具，它通过贡献技能/连接器生效；这里写明"使用插件"，
   *  让模型知道该按该插件的工作流（其技能）来做事。 */
  const insertPlugin = (name: string, label: string) => {
    clearTriggerPrefix(/(^|\s)\/[^\s]*$/);
    setRefs((prev) => (prev.some((r) => r.kind === "plugin" && r.value === name)
      ? prev
      : [...prev, { kind: "plugin", value: name, label }]));
    setShowSlash(false);
  };

  /** plan-693-2868（P1）：选择微应用（/ 菜单）→ 追加微应用引用 chip。
   *  这里**只注入引用、不打开右侧面板**（产品要求：注入 ≠ 打开界面；
   *  打开面板只发生在用户显式点「查看界面」，见工具卡 MicroAppCallView）。
   *  value 存 appId，label 存显示名，version 单独记下供「查看界面」按版本开标签。 */
  const insertMicroApp = (appId: string, label: string, version?: string) => {
    clearTriggerPrefix(/(^|\s)\/[^\s]*$/);
    setRefs((prev) => (prev.some((r) => r.kind === "microapp" && r.value === appId)
      ? prev
      : [...prev, { kind: "microapp", value: appId, label, version }]));
    setShowSlash(false);
  };

  /** plan-693-2868（P4）：跨组件注入入口——左面板「拓展 → 微应用」的「注入到输入框」。
   *
   *  为什么用事件而不是共享 store：chip 的权威构造在**这个组件里**（去重规则、label/version
   *  口径）。外面各写一份必然漂移；事件只传 {appId,label,version}，由这里按同一份规则追加。
   *  与 / 菜单一样**不打开右侧面板**（§7 P1 验收：注入不弹窗）。
   *
   *  这里直接写 setRefs 而不是复用 insertMicroApp：后者会先 clearTriggerPrefix，
   *  而那是给「/ 菜单刚敲完前缀」用的，依赖当时的 input 与光标位置；
   *  外部按钮注入时输入框里没有触发词，去清反而可能吃掉用户已输入的内容。 */
  useEffect(() => {
    if(isSideScope)return; // 外层“注入”只更新与主草稿对应的输入框。
    const onInjectMicroApp = (e: Event) => {
      const detail = (e as CustomEvent<{ appId?: string; label?: string; version?: string }>).detail;
      const appId = String(detail?.appId || "").trim();
      if (!appId) return;
      const label = String(detail?.label || appId);
      const version = detail?.version;
      setRefs((prev) => (prev.some((r) => r.kind === "microapp" && r.value === appId)
        ? prev
        : [...prev, { kind: "microapp", value: appId, label, version }]));
      setShowSlash(false);
      // 焦点回输入框：用户点完「注入」通常接着打字
      window.setTimeout(() => taRef.current?.focus(), 0);
    };
    window.addEventListener("chatcoder:composer-microapp", onInjectMicroApp);
    return () => window.removeEventListener("chatcoder:composer-microapp", onInjectMicroApp);
  }, [isSideScope]);

  // plan-interactive-ui：交互界面卡片「填入输入框」→ 注入/替换同名方案引用并可选预填批注
  useEffect(() => {
    const onInjectUiSelection = (e: Event) => {
      const detail = (e as CustomEvent<{
        sessionId?: number | null;
        value?: string;
        label?: string;
        detailText?: string;
        note?: string;
      }>).detail;
      if(isSideScope&&detail?.sessionId==null)return;
      if (detail?.sessionId !== undefined && detail.sessionId !== currentSessionId) return;
      const value = String(detail?.value || "").trim();
      if (!value) return;
      const label = String(detail?.label || value);
      const detailText = detail?.detailText;
      setRefs((prev) => {
        const next: ComposerRef = { kind: "ui-selection", value, label, ...(detailText ? { detail: detailText } : {}) };
        const idx = prev.findIndex((r) => r.kind === "ui-selection" && r.value === value);
        if (idx >= 0) {
          const copy = prev.slice();
          copy[idx] = next;
          return copy;
        }
        return [...prev, next];
      });
      const note = String(detail?.note || "").trim();
      if (note) {
        setInput((prev) => (prev.trim() ? `${prev.trim()}\n${note}` : note));
      }
      setShowSlash(false);
      window.setTimeout(() => taRef.current?.focus(), 0);
    };
    window.addEventListener("chatcoder:composer-ui-selection", onInjectUiSelection);
    return () => window.removeEventListener("chatcoder:composer-ui-selection", onInjectUiSelection);
  }, [currentSessionId,isSideScope]);
  return {
    fromSuggestions, handleComposerWheel, addFiles, handlePaste, handleDrop, clearTriggerPrefix, insertSkill,
    insertConnector, insertPlugin, insertMicroApp,
  } as const;
}

export { useComposerCoreAttachments };
