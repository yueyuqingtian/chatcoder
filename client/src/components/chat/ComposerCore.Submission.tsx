import { useRef, useState, useEffect, useMemo, useLayoutEffect } from "react";
import { refsAfterSend } from "./composerRefsLifecycle";
import { type ModeOption } from "../composer/PlusMenu";
import type { ExtItem } from "../composer/ExtensionPicker";
import { type MessageDelivery } from "../composer/queueDelivery";
import { GOAL_MODE, MODE_META, customModeIcon } from "../composer/modeMeta";
import { openExtensionMarket, type ExtKind } from "../../store/navIntent";
import { useChatStore, persistLastReasoning, patchSession } from "../../store/chat";
import { firstVisiblePending } from "../../store/pendingInteractions";
import { useDraftsStore, normalizeDraftMode, type ApprovalMode } from "../../store/drafts";
import { useUiStore } from "../../store/ui";
import { isUsableModel } from "../../utils/modelAvailability";
import { parseRefLines } from "../../utils/refLines";
import { api, type AttachmentInfo, type ComposerRefOut, type PermissionProfileOut } from "../../api/client";
import { BUILTIN_MODE_ORDER, buildRefsSuffix, type ComposerCoreProps, type ComposerRef } from "./ComposerCore.shared";
import { useComposerCoreAttachments } from "./ComposerCore.Attachments";

function useComposerCoreSubmission(viewProps: ComposerCoreProps) {
  const fromAttachments = useComposerCoreAttachments(viewProps);
  const { clearTriggerPrefix, insertSkill, insertConnector, insertPlugin, insertMicroApp } = fromAttachments;
  const { skipDraftSyncRef, sessionModelId, activeEffort, activeProjectId, projectRootPath } = fromAttachments.fromSuggestions;
  const {
    onStarted, t, isHome, taRef, isRunning, runtimeHintTurnId, isSideScope, queueMessageMode, turnRunning,
    currentSessionId, currentProjectId, stopSessionExecution, projects, approvalQueue, pendingPlan, currentSession,
    setScopedFetched, draftKey, effortSession, homeGoalText, setHomeGoalText, goalStatus, goalArmed, setGoalArmed,
    goalOn, applyGoalOut, cancelGoal, input, setInput, attachments, setAttachments, refs, setRefs, setEffort,
    setHomeModelId, permProfiles, composerMode, setComposerMode, approvalMode, setApprovalMode, sendTurn,
    cancelTurn, updateQueuedInput, composerBrowserRefs, removeComposerBrowserRef, uploading, fileFailures,
    pendingUploads, setShowModels, setShowSlash, setSlashQuery, showPlus, setShowPlus, setShowApprovalMenu,
    setShowAt, skills, mcpServers, plugins, microapps,
  } = fromAttachments.fromSuggestions.fromContext;

  /** plan-693-2868（P1）：空态「让 AI 创建」——只把诉求写进输入框，不替用户按发送。
   *  技能正文（microapp-create）在 P2 落地，这里先用一句通用诉求引导。 */
  const requestCreateMicroApp = () => {
    setShowSlash(false);
    const ask = "帮我创建一个微应用：";
    setSlashQuery("");
    const field=taRef.current;
    if(!field||field.value!==input)return;
    const pos=field.selectionStart;
    if(!/(^|\s)\/$/.test(input.slice(0,pos)))return;
    const next=input.slice(0,pos-1)+ask+input.slice(pos);
    // 在按钮退场之前同步交还焦点。原生替换保留选区；双入口收到相同值时无须二次写入。
    field.setRangeText(ask,pos-1,pos,"end");
    field.focus({preventScroll:true});
    setInput(next);
  };

  /** 与工具启动台一致，直接落在可导入包的微应用市场。 */
  const goInstallMicroApp = () => {
    setShowSlash(false);
    openExtensionMarket("microapp");
  };

  /** 会话 229: / 菜单项选择（命令走原逻辑，技能/连接器/插件/微应用走插入） */
  const pickSlashItem = (item: { kind: "cmd" | "skill" | "mcp" | "plugin" | "microapp"; key: string }) => {
    if (item.kind === "cmd") pickSlash(item.key);
    else if (item.kind === "mcp") {
      const m = mcpServers.find((x) => x.name === item.key);
      insertConnector(item.key, m?.display_name || item.key);
    } else if (item.kind === "plugin") {
      const pl = plugins.find((x) => x.name === item.key);
      insertPlugin(item.key, pl?.displayName || item.key);
    } else if (item.kind === "microapp") {
      const app = microapps.find((x) => x.appId === item.key);
      insertMicroApp(item.key, app?.name || item.key, app?.version);
    } else insertSkill(item.key, true);
  };

  const pickSlash = (cmd: string) => {
    if (cmd === "/clear") {
      // 清空当前会话视图（与命令中心「新任务」一致的本地重置语义）
      useChatStore.setState({
        messages: [], turns: [], tasks: [], runningTurnId: null, isRunning: false,
        // plan-723-3029 R3：本地重置同步清掉行为口 hint，否则输入框会继续判为「可能在跑」
        runtimeHintTurnId: null,
        interruptedTurnId: null, streamingBuffers: {}, thinkingBuffers: {}, usage: null,
        pendingApproval: null, approvalQueue: [], pendingPlan: null, reviewedFiles: {},
      });
      setInput("");
      setShowSlash(false);
      setSlashQuery("");
      return;
    }
    if (cmd === "/plan") {
      // plan-20261213-collab-v2：切换模式仅清除触发的 `/plan` 片段，保留输入框已有正文。
      pickMode("plan");
      clearTriggerPrefix(/(^|\s)\/[^\s]*$/);
      setShowSlash(false);
      setSlashQuery("");
      return;
    }
    if (cmd === "/workflow") {
      // plan-workflow-collab：经 pickMode 进入，目标模式激活时一并退出（与菜单选择一致）
      pickMode("workflow");
      clearTriggerPrefix(/(^|\s)\/[^\s]*$/);
      setShowSlash(false);
      setSlashQuery("");
      return;
    }
    if (cmd === "/full") {
      pickMode("default");
      clearTriggerPrefix(/(^|\s)\/[^\s]*$/);
      setShowSlash(false);
      setSlashQuery("");
      return;
    }
    if (cmd === "/read") {
      pickMode("readonly");
      clearTriggerPrefix(/(^|\s)\/[^\s]*$/);
      setShowSlash(false);
      setSlashQuery("");
      return;
    }
    setInput(`${cmd} `);
    setShowSlash(false);
    setSlashQuery("");
    taRef.current?.focus();
  };

  /** plan-20261009-ui U2：已移除语音输入（功能未实现，按钮误导）与「选择本地目录」直建项目——
   *  新建项目统一走项目弹窗（工作区胶囊 → 新建项目）。 */

  const changeModel = (modelId: number) => {
    if (!isHome && currentSessionId != null) {
      // plan-166-767: 切换模型等待后端落库成功后再更新本地 state；失败回滚提示。
      // 配合发送请求携带 model_id（权威值），消除「前端已切、后端未变」竞态。
      setShowModels(false);
      void api.updateSession(currentSessionId, { model_id: modelId })
        .then((row) => {
          if(row.id===currentSessionId)setScopedFetched(prev=>prev?.id===currentSessionId?{
            ...prev,session:{...prev.session,model_id:row.model_id??modelId}
          }:prev);
          useChatStore.setState((s) => ({
            ...patchSession(s, currentSessionId, (x) => ({ ...x, model_id: modelId })),
            lastModelId: modelId,
          }));
          // plan-20261017-ux-overhaul：切换当下不再写分隔线（发送时由后端按需写入），无需再拉消息
        })
        .catch(() => {
          useChatStore.setState({ error: "切换模型失败，请重试" });
        });
    } else {
      setHomeModelId(modelId);
      useChatStore.setState({ lastModelId: modelId });
      setShowModels(false);
    }
  };

  const changeReasoning = (e: string | null) => {
    // 深度是**会话级配置**：会话变体写该会话的 reasoning_effort（落库，切会话/重启/换设备都保持），
    // 首页变体只写本 key 草稿 + 全局最近值（新建任务承接最近一次选择）。
    // plan-20261009-ui：滑块可以连续拖动，每越过一档就调用一次——这里不关浮窗，
    // 用户拖完点外部 / 按 Esc 自然收起（此前选一档就关，无法连续调整）
    setEffort(e);
    useChatStore.setState({ lastReasoningEffort: e });
    persistLastReasoning(e);
    if (isHome || currentSessionId == null || !e) return;
    // 本地会话列表立刻同步（切走再回来/其它入口读 session.reasoning_effort 都能看到新值）；
    // 侧边对话不在主仓库会话表里，单独更新拉取到的详情，否则同步 effect 会用旧值把它改回去
    useChatStore.setState((s) => patchSession(s, currentSessionId, (x) => ({
      ...x, reasoning_effort: e,
    })));
    setScopedFetched((prev) => (prev && prev.id === currentSessionId
      ? { id: prev.id, session: { ...prev.session, reasoning_effort: e } }
      : prev));
    void api.updateSession(currentSessionId, { reasoning_effort: e }).catch(() => {
      useChatStore.setState({ error: "思考深度保存失败，请重试" });
    });
  };

  /** plan-75-332: 切换执行模式（只读 / 计划 / 智能体）。旧值先归一化再落库，避免写入脏值。 */
  const setMode = (mode: string) => {
    const next = normalizeDraftMode(mode);
    const prev = composerMode;
    setComposerMode(next);
    setShowPlus(false);
    if (currentSessionId != null) {
      // plan-75-332 R2: 保存失败必须回滚并提示——否则界面显示与实际落库不一致，
      // 用户以为已切换、重进会话又变回去（权限模式同样处理）。
      void api.updateSession(currentSessionId, { permission_mode: next }).catch((e) => {
        setComposerMode(prev);
        useChatStore.setState((s) => ({
          ...patchSession(s, currentSessionId, (x) => ({ ...x, permission_mode: prev })),
          error: `执行模式保存失败：${String(e)}`,
        }));
      });
      useChatStore.setState((s) => patchSession(s, currentSessionId, (x) => ({ ...x, permission_mode: next })));
    }
  };

  /** plan-128-518：模式菜单的统一入口。
   *  选「目标」= 切到智能体能力边界并“待命”，下一条发送的消息即目标（无二次弹窗）；
   *  选其它模式 = 退出目标（目标激活中则一并结束，避免续跑轮在受限模式下空转）。 */
  const pickMode = (name: string) => {
    if (name === GOAL_MODE) {
      if (composerMode !== "agent") setMode("agent");
      setGoalArmed(true);
      setShowPlus(false);
      window.setTimeout(() => taRef.current?.focus(), 0);
      return;
    }
    if (goalOn) {
      setGoalArmed(false);
      if (goalStatus === "active") cancelGoal();
    }
    setMode(name);
    // 菜单关闭后焦点交还输入框，Shift+Tab 等输入框内的快捷键紧接着就能用
    window.setTimeout(() => taRef.current?.focus(), 0);
  };

  /** plan-75-332: 切换权限模式（询问审批 / 自动审批 / 完全访问）。
   *  会话内立即 PATCH 持久化；首页只改本地状态，随创建会话一次落准。 */
  const changeApprovalMode = (mode: ApprovalMode) => {
    const prev = approvalMode;
    setApprovalMode(mode);
    setShowApprovalMenu(false);
    if (currentSessionId != null) {
      // plan-75-332 R2: 保存失败回滚（见 setMode 注释）——权限模式决定后续操作是否弹审批，
      // 显示与落库不一致会让用户误判拦截行为。
      void api.updateSession(currentSessionId, { approval_mode: mode }).catch((e) => {
        setApprovalMode(prev);
        useChatStore.setState((s) => ({
          ...patchSession(s, currentSessionId, (x) => ({ ...x, approval_mode: prev })),
          error: `权限模式保存失败：${String(e)}`,
        }));
      });
      useChatStore.setState((s) => patchSession(s, currentSessionId, (x) => ({ ...x, approval_mode: mode })));
    }
  };


  // plan-633-2604（R3）：只有引用 chips（典型是刚拖进来的文件夹）也算有话可说——
  // 发送时引用会被拼成「可查看目录：…」引用行，模型据此去看目录，正文可以是空的。
  const historyLoadFailed = useChatStore((s) => !isHome && !isSideScope && s.sessionLoadError);
  const historyUnavailable = useChatStore((s) => !isHome && !isSideScope && (s.sessionLoading || s.sessionLoadError));
  /** plan-693-2868（P1）曾把微应用 chip 定为「发送后保留」（便于连续追问同一个应用），
   *  实际表现是缺陷：发完消息 chip 还挂在输入框上，看起来像引用没提交；后续输入还会把它
   *  同步回草稿，切走再切回来又出现（跨会话、跨消息重复携带）。
   *  现在不再按 kind 留例外——所有引用都是「这一次的意图」，生命周期见 composerRefsLifecycle。 */
  const hasSendContent = Boolean(input.trim() || attachments.length > 0 || composerBrowserRefs.length > 0
    || refs.length > 0);
  const canSend = !historyUnavailable && !uploading && !fileFailures.length && hasSendContent;

  const handleCancel = () => {
    // 停止 = 中断本会话的一切执行：运行中的主代理（连带子代理）、后台子代理、运行中的工作流（暂停，保留进度）
    // plan-723-3029 R3：hint 存在时 isRunning 已复位，但停止仍必须下发——
    // cancelTurn 会走「向后端补查 running turn」那条分支（见 chat.ts）。
    if (isRunning || runtimeHintTurnId != null) void cancelTurn();
    void stopSessionExecution();
  };

  const [sending, setSending] = useState(false);
  const sendingNow=useRef(false);
  // 即使用户在回执到达前重输相同文字，也视作新草稿。IME、附件和引用同样建立新版本。
  const version=useMemo(()=>({}),[draftKey,input,attachments,refs]);
  const visible=useRef<typeof version|null>(null);
  useLayoutEffect(()=>{
    visible.current=version;
    return ()=>{visible.current=null;};
  },[version]);
  const handleSend = async (deliveryOverride?: MessageDelivery) => {
    if (!canSend || sendingNow.current || pendingUploads.current > 0 || visible.current!==version) return;
    sendingNow.current=true;
    setSending(true);
    try{
      await dispatch(deliveryOverride);
    }finally{
      sendingNow.current=false;
      if(visible.current)setSending(false);
    }
  };
  const dispatch=async(deliveryOverride?:MessageDelivery)=>{
    // 浏览器标注/截图引用 → 转换为消息附件 + 结构化文本，随消息一并发送
    // （此前仅 clearComposerBrowserRefs() 丢弃引用，导致标注既不在消息里、AI 也收不到）
    const refAttachments: Record<string, unknown>[] = [];
    const refTextParts: string[] = [];
    for (const ref of composerBrowserRefs) {
      if (ref.attachment) refAttachments.push({ ...ref.attachment });
      const lines: string[] = [];
      lines.push(`[浏览器标注 · ${ref.pageTitle}] 页面: ${ref.url}`);
      if (ref.kind === "element") {
        if (ref.selector) lines.push(`元素: ${ref.selector}`);
        if (ref.bbox) lines.push(`位置: (${ref.bbox.x}, ${ref.bbox.y}) 尺寸: ${ref.bbox.width}×${ref.bbox.height}px`);
        if (ref.styleDigest) lines.push(`样式: ${ref.styleDigest}`);
        if (ref.text) lines.push(`内容: ${ref.text}`);
        if (ref.note) lines.push(`说明: ${ref.note}`);
        if (ref.thumbUrl) lines.push(`截图: ${ref.thumbUrl}`);
      } else if (ref.kind === "dom" && ref.text) {
        lines.push(`快照: ${ref.text}`);
      } else if (ref.kind === "console" && ref.text) {
        lines.push(`求值: ${ref.text}`);
      } else if (ref.kind === "screenshot" && ref.note) {
        lines.push(`说明: ${ref.note}`);
      } else if (ref.text && (ref.kind === "page" || ref.kind === "diagnostic" || ref.kind === "selection")) {
        lines.push(ref.text);
      }
      refTextParts.push(lines.join("\n"));
    }
    const refsSuffix = buildRefsSuffix(refs, projectRootPath);
    // plan-308-1542 需求2：引用芯片的**结构化**副本——随消息落库，消息流据此渲染
    // 与输入框一致的带图标芯片（纯文本后缀继续保留，模型上下文不变）。
    const refPayload = refs.map((r) => ({ ...r }));
    const hasPriorText = Boolean(input.trim()) || refTextParts.length > 0;
    const content = (input.trim() ? input.trim() : "") +
      (refTextParts.length ? `${input.trim() ? "\n\n" : ""}${refTextParts.join("\n\n")}` : "") +
      (refsSuffix ? `${hasPriorText ? "\n\n" : ""}${refsSuffix}` : "");
    const attachmentPayload = [...attachments.map((a) => ({ ...a })), ...refAttachments];
    // plan-128-518：目标模式待命中——这条消息的正文就是目标；目标不是后端执行模式，能力边界按智能体处理
    const goalText0 = goalArmed ? input.trim() : "";
    const mode = composerMode === GOAL_MODE ? "agent" : composerMode;

    const sendEffort = activeEffort ?? undefined;
    const usedModelId = sessionModelId;

    if (isHome) {
      try {
        // plan-20261216-qa-onboarding：首次提交以实际可选范围为准，不建空会话、不悄悄换项目。
        const pId = activeProjectId;
        const en = useUiStore.getState().language === "en";
        const current = useChatStore.getState();
        if (!isUsableModel(current.models.find(model => model.id === usedModelId))) {
          useChatStore.setState({ error: en
            ? "Enable a provider and model before sending. Your draft is still here."
            : "请先在模型管理中启用服务商和模型，草稿已保留" });
          return;
        }
        if (pId == null || current.currentProjectId !== pId ||
            !current.projects.some(project => !project.archived && project.id === pId)) {
          useChatStore.setState({ error: en
            ? "Choose or add a project before sending. Your draft is still here."
            : "请先选择或新建工作区，再发送消息" });
          return;
        }
        // plan-546/547: 模型与模式随创建一次落准；深度写入新会话草稿；全局最近值同步
        // plan-676: 首页目标同样随创建一次落准（goal_status=active）
        // plan-75-332: 权限模式（approval_mode）同样随创建一次落准
        // plan-20261216-letterpress：发起创建前就获取不可变草稿身份，不能把等待中的后续输入纳入本次清理。
        const submittedDraft = fromAttachments.fromSuggestions.captureDraft();
        const sessionId = await useChatStore.getState().createSession(pId, input.trim().slice(0, 30) || "新对话", {
          model_id: usedModelId,
          permission_mode: mode,
          approval_mode: approvalMode,
          // 深度随创建一次落准：新会话诞生即有自己的档位，不依赖全局最近值兜底
          reasoning_effort: sendEffort ?? null,
          goal_text: goalText0 || homeGoalText,
        });
        if (sessionId == null || useChatStore.getState().currentSessionId !== sessionId) return;
        useDraftsStore.getState().patchDraft(String(sessionId), { reasoningEffort: sendEffort ?? null });
        if (usedModelId != null) useChatStore.setState({ lastModelId: usedModelId });
        // plan-75-332: agent（智能体模式）即原来的 default，透传 null 让引擎走默认全量工具；
        // 其余模式（含自定义模式名）必须透传，否则后端按默认解析出全量工具集，
        // 出现"选了受限模式但模型仍看到全量工具"的错位。
        const sendMode = mode === "agent" ? null : mode;
        const turnId = await sendTurn(content, attachmentPayload, sendEffort, sendMode, usedModelId, refPayload);
        // plan-20261122-message-send：创建会话只完成了第一步，首条消息确认后才能清首页草稿。
        if (turnId == null) {
          // plan-20261216-letterpress：首条失败时没有可重试的历史消息。保留原始报错和草稿，
          // 只在本会话的现有错误卡上提供返回动作，避免第二条通知遮住卡片或跳转其他会话。
          const state = useChatStore.getState();
          if (state.currentSessionId === sessionId) {
            if (state.flowError && state.flowError.turnId == null) {
              useChatStore.setState({ flowError: { ...state.flowError, recovery: "home-draft" } });
            } else {
              useChatStore.setState({ error: "首条消息未发送，草稿已保留在「新建任务」" });
            }
          }
          return;
        }
        if (useChatStore.getState().currentSessionId !== sessionId
            || useDraftsStore.getState().getDraft("home") !== submittedDraft) return;
        for(const item of composerBrowserRefs)removeComposerBrowserRef(item.id);
        skipDraftSyncRef.current = true;
        setInput("");
        setAttachments([]);
        setRefs((prev) => refsAfterSend(prev, true));
        setEffort(null);
        setShowSlash(false);
        setShowAt(false);
        // 发送后清空首页草稿：再点新建任务得到全新空态首页（模式默认、模型/深度承接最近值）
        useDraftsStore.getState().clearDraft("home");
        setHomeGoalText(null);
        setGoalArmed(false);
        onStarted?.();
      } catch (error) {
        useChatStore.setState({ error: String(error) });
      }
      return;
    }
    const submittedDraft=fromAttachments.fromSuggestions.captureDraft();
    const ownsView=()=>visible.current!==null&&(isSideScope||useChatStore.getState().currentSessionId===currentSessionId);
    // 运行中发送 → sendTurn 内部入队，turn 完成后自动续发
    // plan-75-332: 同首页口径——agent 透传 null（引擎默认全量工具），其余模式名一律透传。
    const sendMode = mode === "agent" ? null : mode;
    // plan-128-518：目标待命——先把正文设为会话目标（写库 + 广播），再发送，引擎该 turn 起即按目标模式下发工具与续跑。
    if (goalText0 && currentSessionId != null) {
      try {
        const result=await api.setSessionGoal(currentSessionId, goalText0);
        // 主发送函数会读取“此刻”的活动会话；等待目标回执时切走，不得误把原任务发往下一会话。
        if(!ownsView())return;
        applyGoalOut(result);
      } catch {
        if(ownsView())useChatStore.setState({ error: "目标设定失败，请重试" });
        return;
      }
    }
    // 只接受本次请求的服务端回执或其自身的同步入队信号。切换后其他会话的入队不能充当成功。
    let queued=false;
    const delivery:MessageDelivery=deliveryOverride??queueMessageMode;
    const turnId=await sendTurn(content,attachmentPayload,sendEffort,sendMode,sessionModelId,refPayload,delivery,
      ()=>{queued=true;});
    const delivered=turnId!=null||queued;
    if(!delivered)return;
    for(const item of composerBrowserRefs)removeComposerBrowserRef(item.id);
    if(!ownsView()){
      // 已卸载的工作区只能清理原来那份已持久化草稿。新版本、后来进入的草稿不受影响。
      const drafts=useDraftsStore.getState();
      if(submittedDraft&&drafts.getDraft(draftKey)===submittedDraft)drafts.clearDraftText(draftKey);
      return;
    }
    if(goalText0)setGoalArmed(false);
    if(visible.current!==version||pendingUploads.current>0||taRef.current&&taRef.current.value!==input)return;
    skipDraftSyncRef.current = true;
    setInput("");
    setAttachments([]);
    // 引用 chip：送达（含入队）→ 清空，避免"看起来引用没提交"以及下一条消息重复携带。
    setRefs((prev) => refsAfterSend(prev, delivered));
    setShowSlash(false);
    setShowAt(false);
    // v7: 发送后仅清文字/附件，保留思考深度等输入框配置——深度按会话持久化（重进/重启不丢）
    if (draftKey !== "new") {
      useDraftsStore.getState().clearDraftText(draftKey);
    }
  };

  /** plan-75-332 R2 / plan-20261009-ui U2：执行模式数据源——内置模式按「智能体 → 计划 → 只读」排序，
   *  自定义模式排后；API 未就绪时用静态三项兜底。 */
  const modeMenuProfiles = useMemo(() => {
    const base: PermissionProfileOut[] = permProfiles.length > 0
      ? permProfiles
      : ([{ name: "agent" }, { name: "workflow" }, { name: "plan" }, { name: "readonly" }] as PermissionProfileOut[]);
    const rank = (n: string) => {
      const i = BUILTIN_MODE_ORDER.indexOf(n);
      return i < 0 ? BUILTIN_MODE_ORDER.length : i;
    };
    return [...base].sort((a, b) => rank(a.name) - rank(b.name));
  }, [permProfiles]);

  /** Shift+Tab 将切到的下一个内置模式（目标锁定时循环被锁住，此时不给提示） */
  const nextBuiltinMode = goalOn
    ? null
    : BUILTIN_MODE_ORDER[(BUILTIN_MODE_ORDER.indexOf(composerMode) + 1) % BUILTIN_MODE_ORDER.length];
  /** + 浮窗的模式项：内置模式取 modeMeta（图标 + 短名 + 一行说明），自定义模式取配置的名称与描述；
   *  ⇧ Tab 提示挂在下一个会被切到的模式上（此前固定挂在「计划」上，与实际切换的目标不一致） */
  const modeOptions: ModeOption[] = useMemo(() => {
    const base = modeMenuProfiles.map((p) => {
      const meta = MODE_META[p.name];
      return meta
        ? { name: p.name, label: t(meta.shortKey), desc: t(meta.descKey), icon: meta.icon(16), kbd: p.name === nextBuiltinMode ? "⇧ Tab" : undefined }
        : { name: p.name, label: p.display_name || p.name, desc: p.description || "自定义执行模式", icon: customModeIcon(16) };
    });
    // plan-128-518：“目标”排在内置三项之后、自定义模式之前
    const gm = MODE_META[GOAL_MODE];
    const goalOpt: ModeOption = { name: GOAL_MODE, label: t(gm.shortKey), desc: t(gm.descKey), icon: gm.icon(16) };
    const at = base.findIndex((o) => !BUILTIN_MODE_ORDER.includes(o.name));
    return at < 0 ? [...base, goalOpt] : [...base.slice(0, at), goalOpt, ...base.slice(at)];
  }, [modeMenuProfiles, t, nextBuiltinMode]);
  /** 菜单中的“当前项”：目标生效时高亮“目标”，否则是真实执行模式 */
  const shownMode = goalOn ? GOAL_MODE : composerMode;
  const modeMeta = MODE_META[shownMode];
  const modeShort = modeMeta
    ? t(modeMeta.shortKey)
    : (permProfiles.find((x) => x.name === shownMode)?.display_name ?? shownMode);
  const modeTone = modeMeta?.tone ?? "neutral";

  /** Shift+Tab：在内置执行模式间循环（智能体 → 工作流 → 计划 → 只读；输入框聚焦时生效，菜单打开时同样生效） */
  const cycleMode = () => {
    // plan-128-518：目标模式下锁定模式循环（续跑中途被切走会让目标空转），需要退出请在菜单里选其它模式
    if (goalOn) return;
    const order = BUILTIN_MODE_ORDER;
    const i = order.indexOf(composerMode);
    setMode(order[(i + 1) % order.length]);
    // 从 + 浮窗触发时焦点停在菜单按钮上：切完交还输入框，连续按 Shift+Tab 不必再点一次
    window.setTimeout(() => taRef.current?.focus(), 0);
  };
  // cycleMode 每次渲染都是新函数：经 ref 取最新闭包，供下方菜单打开期间的监听使用
  const cycleModeRef = useRef(cycleMode);
  cycleModeRef.current = cycleMode;
  // + 浮窗打开时焦点在菜单按钮 / 子浮窗搜索框上，输入框的 onKeyDown 收不到 Shift+Tab；
  // 菜单里标着的「⇧ Tab」提示在这里补实，行为与输入框内一致
  useEffect(() => {
    if (!showPlus) return;
    const onKey = (e: KeyboardEvent) => {
      // 输入框已处理过（preventDefault）的不再重复循环
      if (e.key !== "Tab" || !e.shiftKey || e.defaultPrevented) return;
      e.preventDefault();
      cycleModeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showPlus]);

  /** + 浮窗「插件 / 技能 / 连接器」树的数据（只含已启用项，与 / 菜单同源） */
  const extItems = useMemo<Record<ExtKind, ExtItem[]>>(() => {
    const httpsOnly = (u: unknown) => (typeof u === "string" && u.startsWith("https://") ? u : undefined);
    const marketIcon = (meta?: Record<string, unknown> | null) => httpsOnly((meta || {}).market_icon_url);
    return {
      plugin: plugins.map((p) => ({ key: p.name, name: p.displayName || p.name, desc: p.descriptionZh || p.description || p.category || "", iconUrl: httpsOnly(p.logo) })),
      skill: skills.map((sk) => ({ key: sk.name, name: sk.display_name || sk.name, desc: sk.description || "", iconUrl: marketIcon(sk.meta) })),
      connector: mcpServers.map((m) => ({ key: m.name, name: m.display_name || m.name, desc: m.description || "", iconUrl: marketIcon(m.meta) })),
    };
  }, [plugins, skills, mcpServers]);

  /** 从拓展树插入引用 chip（与 / 菜单插入同一语义：发送时追加「使用插件/技能/连接器」引用行） */
  const pickExt = (kind: ExtKind, item: ExtItem) => {
    const refKind: ComposerRef["kind"] = kind === "connector" ? "mcp" : kind;
    setRefs((prev) => (prev.some((r) => r.kind === refKind && r.value === item.key)
      ? prev
      : [...prev, { kind: refKind, value: item.key, label: item.name }]));
    window.setTimeout(() => taRef.current?.focus(), 0);
  };

  /** 排队项「编辑」：移出队列并回填输入框（已有正文时追加在后面，不覆盖用户正在写的内容） */
  const editQueued = (q: { id: string; content: string; attachments?: Record<string, unknown>[]; refs?: ComposerRefOut[] }) => {
    updateQueuedInput(q.id, null);
    // plan-128-518：排队项的 content 里带着拼接的「使用技能：…」引用行，直接回填会变成原始文字。
    // 剪掉引用行后把结构化 refs（旧队列项无 refs 时从文本解析兜底）恢复成输入框 chips。
    const parsed = parseRefLines(q.content);
    const restored: ComposerRef[] = ((q.refs && q.refs.length > 0 ? q.refs : parsed.refs) as ComposerRef[])
      .map((r) => ({ ...r }));
    const body = parsed.text;
    setInput((cur) => (cur.trim() ? (body ? `${cur}\n${body}` : cur) : body));
    if (restored.length > 0) {
      setRefs((prev) => [...prev, ...restored.filter((r) => !prev.some((p) => p.kind === r.kind && p.value === r.value))]);
    }
    const atts = (q.attachments ?? []) as unknown as AttachmentInfo[];
    if (atts.length > 0) setAttachments((prev) => [...prev, ...atts]);
    window.setTimeout(() => taRef.current?.focus(), 0);
  };

  /** 当前会话所在项目（会话态工作区胶囊只读展示） */
  const sessionProject = projects.find((p) => p.id === (currentSession?.project_id ?? currentProjectId)) ?? null;

  /** 会话隔离修复：提问 / 审批卡只渲染**当前会话**的队首（pendingApproval 随会话切片存取）。
   *  此前在「当前会话无队首」时回退到跨会话索引里最早的一条，导致 A 会话的提问卡出现在 B 会话，
   *  且作答时回执按提交方会话广播，原会话的索引条目永远不消失、卡片反复回到第 1 题。
   *  其他会话的等待统一由侧栏等待标记提示，用户主动切过去处理。 */
  // plan-20261103-interactions：按所属会话的即时配置过滤，避免切换首帧沿用上一会话的本地权限状态。
  const effectivePendingApproval = firstVisiblePending(approvalQueue, currentSessionId, effortSession?.approval_mode);

  /** 来源子代理：审批卡要根据来源反查子代理标题。
   *  plan-549-2281：改按 agent_id + subagent_title 取，不再查子会话桶——并行执行已统一到子代理。 */
  const subagentMeta = useChatStore((s) => s.subagentMeta);
  /** 审批来源：只有「子代理发起」才需要标注（detail 的 is_subagent 由后端下发）。
   *  标题优先取 detail.subagent_title（后端随审批下发），缺失时回退本会话 subagentMeta 的名称；
   *  两者都拿不到就只留 #编号——猜一个名字比不显示更容易误导用户。 */
  const pendingSource = useMemo(() => {
    const detail = effectivePendingApproval?.detail;
    if (!detail || detail.is_subagent !== true) return null;
    const agentId = typeof detail.agent_id === "number" && detail.agent_id > 0 ? detail.agent_id : 0;
    const title = String(detail.subagent_title ?? "") || (agentId > 0 ? subagentMeta[agentId]?.name ?? "" : "");
    if (agentId === 0 && !title) return null;
    return { kind: "subagent" as const, agentId, title };
  }, [effectivePendingApproval, subagentMeta]);

  // 是否处于 AI 结构化提问阶段（直接替换输入框主体）
  const isQuestionMode = !isHome && effectivePendingApproval?.detail?.kind === "question";

  // plan-75-332: 是否处于工具审批阶段——与提问同构：审批卡直接替换输入框主体，
  // 不再用全屏遮罩弹窗（遮罩会把用户的视线与操作位置从输入区移开）。
  const isApprovalMode = !isHome && effectivePendingApproval != null && !isQuestionMode;

  /** 会话 229: 输入框 placeholder（textarea 文字透明后由标签层渲染，保持视觉一致） */
  const placeholderText = goalArmed
    ? t("composer.goal_placeholder")
    : isHome
    ? t("composer.placeholder_home")
    : pendingPlan
    ? t("composer.placeholder_plan")
    : turnRunning
    ? t(queueMessageMode === "immediate" ? "composer.placeholder_running_immediate" : "composer.placeholder_running_queue")
    : t("composer.placeholder_followup");
  return {
    fromAttachments, requestCreateMicroApp, goInstallMicroApp, pickSlashItem, changeModel, changeReasoning,
    pickMode, changeApprovalMode, historyLoadFailed, hasSendContent, canSend, handleCancel, sending, handleSend,
    modeOptions, shownMode, modeMeta, modeShort, modeTone, cycleMode, extItems, pickExt, editQueued,
    sessionProject, effectivePendingApproval, pendingSource, isQuestionMode, isApprovalMode, placeholderText,
  } as const;
}

export { useComposerCoreSubmission };
