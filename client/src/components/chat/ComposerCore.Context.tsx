import { useRef, useId, useState, useContext, useEffect } from "react";
import { useToolbarFit } from "../composer/useToolbarFit";
import { useChatStore, patchSession, findSession, useCurrentSession, type BrowserRef } from "../../store/chat";
import { ConvoScopeContext, useScoped } from "./convoScope";
import { useUiStore } from "../../store/ui";
import { selectSessionWorkflowBusy, useWorkflowStore } from "../../store/workflow";
import { useSideChatStore } from "../../store/sideChat";
import { draftOwner,useDraftsStore, normalizeDraftMode, normalizeApprovalMode, type ApprovalMode } from "../../store/drafts";
import { useMicroAppsStore } from "../../store/microapps";
import { useI18n } from "../../store/i18n";
import { useMentionCandidates } from "../composer/useMentionCandidates";
import {
    api, type AttachmentInfo, type MenuItemSummary, type PermissionProfileOut, type SessionOut,
  } from "../../api/client";
import { type ComposerCoreProps, type ComposerRef } from "./ComposerCore.shared";

function useComposerCoreContext({ variant = "default", onStarted, followFocusRequest = true }: ComposerCoreProps) {
  const { t } = useI18n();
  const isHome = variant === "home";
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const isRunning = useScoped("isRunning");
  /* plan-723-3029 R3：切回会话的复位窗口里 isRunning 被置空（供渲染层可信），但服务端 turn 可能仍在跑。
   * 行为口（发送/停止/排队三态、停止键）要按「可能在跑」保守处理，否则停止键会退化成发送键。
   * 它只在这里参与交互判定，绝不传给任何渲染态。 */
  const runtimeHintTurnId = useScoped("runtimeHintTurnId");
  const isSideScope = useContext(ConvoScopeContext) != null;
  const supportsQueue = !isHome && !isSideScope;
  const queueMessageMode = useUiStore((s) => s.queueMessageMode);
  const turnRunning = supportsQueue && (isRunning || runtimeHintTurnId != null);
  const currentSessionId = useScoped("currentSessionId");
  const currentProjectId = useChatStore((s) => s.currentProjectId);
  // 会话级「执行中」：主代理轮次在跑、后台工作流在跑（含工作流结束后等待唤醒主代理的空档）、或后台子代理未结束——任一即算。
  // 工作流可能已不占用任何轮次（如「开始执行」只启动了程序），停止按钮要能中断它与子代理，也要能取消待送达的唤醒。
  const workflowBusy = useWorkflowStore((s) => selectSessionWorkflowBusy(s, currentSessionId));
  const pendingSubagents = useScoped("pendingSubagents");
  // plan-723-3029 R3：hint 存在也算 busy——仅影响交互判定，不进渲染态
  const busy = isRunning || runtimeHintTurnId != null || workflowBusy || pendingSubagents > 0;
  const stopSessionExecution = useScoped("stopSessionExecution");
  const projects = useChatStore((s) => s.projects);
  const models = useChatStore((s) => s.models);
  const lastReasoningEffort = useChatStore((s) => s.lastReasoningEffort);
  const lastModelId = useChatStore((s) => s.lastModelId);
  const queuedInputs = useScoped("queuedInputs");
  const isCompacting = useScoped("isCompacting");
  const usage = useScoped("usage");
  const pendingApproval = useScoped("pendingApproval");
  const approvalQueue = useScoped("approvalQueue");
  const approvalQueueLength = approvalQueue.length;
  const pendingPlan = useScoped("pendingPlan");

  // plan-156-620：子会话不在主会话列表里——不走 findSession 时模型 / 执行模式 / 权限模式会回落默认值
  const mainSession = useCurrentSession();
  /** 作用域内的会话记录：侧边对话里 `currentSessionId` 来自 ConvoScope（侧边会话 id），
   *  而 `useCurrentSession()` 读的是主会话——深度等会话级配置必须按作用域 id 取，
   *  否则会把主会话的档位写进侧边会话（串话）。侧边会话不进主仓库的会话表，
   *  查不到时单独拉一次会话详情。 */
  const scopedSession = useChatStore((s) => (isHome || currentSessionId == null ? undefined : findSession(s, currentSessionId)));
  /** 拉取到的会话详情与其 id 绑定：切换侧边会话后旧详情还在 state 里，不能直接拿来用 */
  const [scopedFetched, setScopedFetched] = useState<{ id: number; session: SessionOut } | null>(null);
  useEffect(() => {
    if (isHome || currentSessionId == null || scopedSession) return;
    let cancelled = false;
    api.getSession(currentSessionId)
      .then((s) => { if (!cancelled&&s.id===currentSessionId) setScopedFetched({ id: currentSessionId, session: s }); })
      .catch(() => { /* 拉取失败：深度退回草稿值，不影响使用 */ });
    return () => { cancelled = true; };
  }, [isHome, currentSessionId, scopedSession]);

  /** plan-546: 草稿 key——home 变体固定 "home"，会话变体取 sessionId（"new"=无会话兜底，不持久化） */
  const draftKey = isHome ? "home" : currentSessionId != null ? String(currentSessionId) : "new";
  /** 挂载时读取一次草稿：重挂载即恢复文字/附件/深度；home 另含模型/模式/工作目录 */
  const initialDraft = useRef(
    draftKey !== "new" ? useDraftsStore.getState().getDraft(draftKey) : null
  ).current;

  /** 深度所属的会话记录：主对话取主会话，侧边对话取侧边会话（可能需单独拉详情） */
  const effortSession = isHome
    ? undefined
    : (scopedSession ?? (scopedFetched && scopedFetched.id === currentSessionId ? scopedFetched.session : undefined));

  const currentSession=isSideScope?effortSession:mainSession;
  // plan-676: 首页本地目标（无会话 id 不能调 goal API，先入 home 草稿，随创建一次落准）
  const [homeGoalText, setHomeGoalText] = useState<string | null>(() => initialDraft?.goalText ?? null);

  // plan-671: 目标模式状态（胶囊与菜单入口的数据源）
  const goalText = isHome ? homeGoalText : (currentSession?.goal_text ?? null);
  const goalStatus = isHome ? (homeGoalText ? "active" : "none") : (currentSession?.goal_status ?? "none");
  const goalTurnsUsed = currentSession?.goal_turns_used ?? 0;
  // plan-128-518：目标是执行模式菜单的第四项——选中即“待命”，下一条发送的消息就是目标（无二次弹窗）。
  // 待命态只存在于输入框本地；发送后目标写入会话（goal_status=active），由目标胶囊接管展示。
  const [goalArmed, setGoalArmed] = useState(false);
  /** 目标模式是否生效：待命中，或会话已有激活目标 */
  const goalOn = goalArmed || goalStatus === "active";
  // 切换会话 / 回首页时待命态复位（待命只属于当前输入框，不跨会话携带）
  useEffect(() => { setGoalArmed(false); }, [currentSessionId]);
  // 工具条收窄：用 state 持有节点（问答 / 审批态下工具条不渲染，之后再出现时需要重新观察）
  const [toolbarEl, setToolbarEl] = useState<HTMLDivElement | null>(null);
  useToolbarFit(toolbarEl);
  /** goal.completed 后的 3 秒过渡展示（label「已完成」→ 淡出） */
  const [goalCompletedVisible, setGoalCompletedVisible] = useState(false);
  const prevGoalStatusRef = useRef(goalStatus);
  useEffect(() => {
    if (prevGoalStatusRef.current !== "completed" && goalStatus === "completed") {
      setGoalCompletedVisible(true);
      const t = setTimeout(() => setGoalCompletedVisible(false), 3000);
      prevGoalStatusRef.current = goalStatus;
      return () => clearTimeout(t);
    }
    prevGoalStatusRef.current = goalStatus;
  }, [goalStatus]);
  const goalPillVisible = (isHome ? homeGoalText != null : currentSessionId != null)
    && (goalStatus === "active" || (goalStatus === "completed" && goalCompletedVisible));
  /** 续跑轮次上限（胶囊可见时从后端拉取，避免硬编码配置） */
  const [goalMaxTurns, setGoalMaxTurns] = useState(10);
  useEffect(() => {
    if (goalPillVisible && currentSessionId != null) {
      api.getSessionGoal(currentSessionId)
        .then((out) => { if (out.max_turns > 0) setGoalMaxTurns(out.max_turns); })
        .catch(() => { /* 拉取失败沿用当前值 */ });
    }
  }, [goalPillVisible, currentSessionId]);

  const applyGoalOut = (out: { text?: string | null; status: string; turns_used?: number }) => {
    if (currentSessionId == null) return;
    setScopedFetched(prev=>prev?.id===currentSessionId?{...prev,session:{...prev.session,
      goal_text:out.text??null,goal_status:(out.status||"none") as SessionOut["goal_status"],goal_turns_used:out.turns_used??0,
    }}:prev);
    useChatStore.setState((s) => patchSession(s, currentSessionId, (x) => ({
      ...x,
      goal_text: out.text ?? null,
      goal_status: (out.status || "none") as typeof x.goal_status,
      goal_turns_used: out.turns_used ?? 0,
    })));
  };

  const cancelGoal = () => {
    setGoalArmed(false);
    // plan-676: 首页移除 = 清本地暂存与草稿
    if (isHome || currentSessionId == null) {
      setHomeGoalText(null);
      useDraftsStore.getState().patchDraft("home", { goalText: null });
      return;
    }
    void api.cancelSessionGoal(currentSessionId)
      .then((out) => applyGoalOut(out))
      .catch(() => { /* 取消失败保持现状 */ });
  };

  const completeGoal = () => {
    if (currentSessionId == null) return;
    void api.completeSessionGoal(currentSessionId)
      .then((out) => applyGoalOut(out))
      .catch(() => { /* 完成失败保持现状 */ });
  };

  // v40: 输入与附件为组件本地状态；回滚回填经 composerBackfill 按 key 一次性消费
  // plan-546: 初值从草稿恢复（组件按会话 key 重挂载，草稿 store 保证跨导航/重启不丢）
  const [input, setInput] = useState(() => initialDraft?.text ?? "");
  const [attachments, setAttachments] = useState<AttachmentInfo[]>(() => initialDraft?.attachments ?? []);
  /** plan-238-1210 (A2): 引用 chips（@文件 / $技能）。
   *  不再内嵌进输入文本（那是双层高亮层错位的根源），改为输入框上方可单独删除的 chips；
   *  发送时拼装成可读引用行追加到消息文本，保证模型仍能看到引用。 */
  const [refs, setRefs] = useState<ComposerRef[]>(() => initialDraft?.refs ?? []);
  /** 本会话/首页独立的思考深度（null=未指定，按下方回退链取值）。
   *  会话变体优先用会话记录里的档位——深度是**会话级配置**，不跟随其它会话的改动。 */
  const [effort, setEffort] = useState<string | null>(() => {
    const fromSession = effortSession?.reasoning_effort ?? null;
    return fromSession ?? initialDraft?.reasoningEffort ?? null;
  });
  /** 展示与发送用的档位：本 key 草稿 → 全局最近 → 冷启动模型最高档（activeModel 就绪后计算，见下方） */
  // activeEffort 在 activeModel 定义之后计算（需依赖 sessionModelId 所选模型的档位）

  /** 首页变体在会话创建前暂存的模型选择（发送时写入新会话） */
  const [homeModelId, setHomeModelId] = useState<number | null>(() => initialDraft?.modelId ?? null);

  // plan-230-1144 M2: 模式列表外置（permission_profiles API），composerMode 不再限死字面量联合
  const [permProfiles, setPermProfiles] = useState<PermissionProfileOut[]>([]);
  useEffect(() => {
    let cancelled = false;
    api.listPermissionProfiles()
      .then((ps) => { if (!cancelled) setPermProfiles(ps); })
      .catch(() => { /* 失败回退静态三项菜单 */ });
    return () => { cancelled = true; };
  }, []);

  // plan-75-332: 执行模式——内置 3 档（agent / plan / readonly）。
  // 存量草稿/会话里的旧值（default / accept_edits）经 normalizeDraftMode 归一化为 agent，
  // 否则模式菜单会因为选项里没有旧值而"一个都不高亮"。
  const [composerMode, setComposerMode] = useState<string>(
    isHome
      ? normalizeDraftMode(initialDraft?.mode)
      : normalizeDraftMode(currentSession?.permission_mode??(isSideScope?"readonly":"agent"))
  );

  // plan-75-332: 权限模式（与执行模式正交）——询问审批 / 自动审批 / 完全访问。
  // 会话级持久化到 session.approval_mode；首页先入草稿，随创建一次落准。
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(
    isHome
      ? normalizeApprovalMode(initialDraft?.approvalMode)
      : normalizeApprovalMode(currentSession?.approval_mode as string)
  );

  useEffect(() => {
    if (!isHome&&currentSession?.permission_mode) {
      setComposerMode(normalizeDraftMode(currentSession.permission_mode));
    }
  }, [currentSession?.permission_mode, currentSessionId,isHome]);

  useEffect(() => {
    if (!isHome&&currentSession?.approval_mode) {
      setApprovalMode(normalizeApprovalMode(currentSession.approval_mode as string));
    }
  }, [currentSession?.approval_mode, currentSessionId,isHome]);

  // 确认计划不是授权本身。仅当明确回执指向本侧聊、用户仍处于计划模式，
  // 并且该会话详情二次核实为 agent，才同步当前输入框。主区和其他桶不参与。
  const receipt=useSideChatStore(s=>isSideScope&&currentSessionId!=null?s.convos[currentSessionId]?.modeReceipt:undefined);
  const observed=useRef(receipt);
  useEffect(()=>{
    if(receipt===observed.current)return;
    observed.current=receipt;
    if(!receipt||isHome||!isSideScope||currentSessionId==null||composerMode!=="plan")return;
    const sid=currentSessionId;
    const owns=draftOwner(String(sid));
    let disposed=false;
    void api.getSession(sid).then(session=>{
      if(disposed||!owns()||session.id!==sid||session.permission_mode!=="agent")return;
      if(useSideChatStore.getState().convos[sid]?.modeReceipt!==receipt)return;
      setScopedFetched(old=>old?.id===sid?{id:sid,session:{...old.session,permission_mode:"agent"}}:old);
      setComposerMode(mode=>mode==="plan"?"agent":mode);
    }).catch(()=>{/* 尚未核实，保留原模式。 */});
    return ()=>{disposed=true;};
  },[receipt,currentSessionId,composerMode,isHome,isSideScope]);

  // plan-219: 空态首页快捷 chips 预填输入框（detail.text 非空时写入并聚焦）
  useEffect(() => {
    if(isSideScope)return;
    const onPrefillEvt = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: string; ifEmpty?: boolean; origin?: string }>).detail;
      const text = detail?.text;
      if (!text) return;
      if (detail?.origin === "command-center") {
        if (e.defaultPrevented || !taRef.current?.isConnected) return;
        e.preventDefault(); // 告知命令面板已有编辑器接手，不重复派发。
        setInput(prev => prev.startsWith(text) ? prev : text + prev);
        taRef.current.focus({ preventScroll:true });
        return;
      }
      // plan-20261009-ui U2：首页示例对话点击填入——输入框已有内容时保持不动，不覆盖用户正在写的文字
      setInput((prev) => (detail?.ifEmpty && prev.trim() ? prev : text));
      taRef.current?.focus();
    };
    window.addEventListener("chatcoder:composer-prefill", onPrefillEvt);
    return () => window.removeEventListener("chatcoder:composer-prefill", onPrefillEvt);
  }, [isSideScope]);

  // 「聚焦输入框」请求（新建任务、切换会话、离开设置页之后派发）：此前全项目没有监听方，派发等于空转
  useEffect(() => {
    if (!followFocusRequest) return;
    const onFocusEvt = () => taRef.current?.focus();
    window.addEventListener("chatcoder:focus-composer", onFocusEvt);
    return () => window.removeEventListener("chatcoder:focus-composer", onFocusEvt);
  }, [followFocusRequest]);

  // 会话 229: 拉取可用技能（失败静默——技能菜单/分区整体不渲染）
  useEffect(() => {
    const controller = new AbortController();
    api.listSkillMenu(controller.signal)
      .then((items) => { if (!controller.signal.aborted) setSkills(items.filter((s) => s.is_active)); })
      .catch(() => { /* 可选菜单失败不影响输入 */ });
    return () => controller.abort();
  }, []);

  /** plan-282-1441（#9）：/ 菜单的「连接器」分区——已启用的 MCP（含内置与插件贡献）
   *  plan-59-286：未启用的不入菜单（避免误选），但记下数量在分区底部给"去启用"的出口。 */
  useEffect(() => {
    const controller = new AbortController();
    api.listMcpMenu(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setMcpServers(items.filter((m) => m.is_active));
        setDisabledMcpCount(items.filter((m) => !m.is_active).length);
      })
      .catch(() => { /* 可选菜单失败不影响输入 */ });
    return () => controller.abort();
  }, []);

  /** plan-282-1441（#9）：/ 菜单的「插件」分区——已**启用**的插件（未启用不参与补全） */
  useEffect(() => {
    const controller = new AbortController();
    api.pluginMenu(controller.signal)
      .then(items => { if (!controller.signal.aborted) setPlugins(items); })
      .catch(() => { /* 未安装插件也不影响菜单其他分区 */ });
    return () => controller.abort();
  }, []);

  /** plan-693-2868（P1）：拉一次已安装微应用清单（store 内部去重，重复挂载不会重复请求）。
   *  取不到时按空清单处理 → 菜单展示空态，不影响其它分区。 */
  useEffect(() => { void useMicroAppsStore.getState().load(); }, []);

  const sendTurn = useScoped("sendTurn");
  const cancelTurn = useScoped("cancelTurn");
  const updateQueuedInput = useScoped("updateQueuedInput");
  const flushQueuedInput = useScoped("flushQueuedInput");
  const respondApproval = useScoped("respondApproval");

  const composerBrowserRefs = useScoped("composerBrowserRefs").filter((ref) => ref.sessionId === undefined || ref.sessionId === currentSessionId);
  const removeComposerBrowserRef = useScoped("removeComposerBrowserRef");
  const clearComposerBrowserRefs = useScoped("clearComposerBrowserRefs");
  const [browserRefPreview, setBrowserRefPreview] = useState<BrowserRef | null>(null);

  const [uploading, setUploading] = useState(false);
  const [fileFailures, setFileFailures] = useState<string[]>([]);
  const pendingUploads = useRef(0);
  const [dragOver, setDragOver] = useState(false);
  /** plan-20261025-composer：模型与思考深度合并为同一个浮层，一个开关 */
  const [showModels, setShowModels] = useState(false);
  const [showSlash, setShowSlash] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashQuery, setSlashQuery] = useState("");
  // plan-20261009-ui U2：+ 浮窗（执行模式 / 目标 / 插件·技能·连接器），与其它浮窗互斥
  const [showPlus, setShowPlus] = useState(false);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const modeChipRef = useRef<HTMLButtonElement>(null);
  // plan-75-332: 权限模式菜单（输入框左侧）——与其它浮窗互斥展开
  const [showApprovalMenu, setShowApprovalMenu] = useState(false);
  const [showAt, setShowAt] = useState(false);
  const [atIndex, setAtIndex] = useState(0);
  const [atQuery, setAtQuery] = useState("");
  const slashListId = useId();
  const mentionListId = useId();
  const mentions = useMentionCandidates(showAt, atQuery, effortSession?.project_id ?? currentProjectId, isHome ? null : currentSessionId);
  const atItems = mentions.items;
  const selectedAtIndex = Math.min(atIndex, Math.max(0, atItems.length - 1));
  // 会话 229: 技能列表（/ 菜单技能区 + $ 补全菜单共用）
  const [skills, setSkills] = useState<MenuItemSummary[]>([]);
  /** plan-282-1441（#9）：/ 菜单「连接器」分区数据源（已启用的 MCP） */
  const [mcpServers, setMcpServers] = useState<MenuItemSummary[]>([]);
  /** plan-59-286：未启用连接器数量——在分区里给一行"去启用"的出口，
   *  否则用户装了连接器却在引用菜单里看不到，也不知道原因。 */
  const [disabledMcpCount, setDisabledMcpCount] = useState(0);
  /** plan-282-1441（#9）：/ 菜单「插件」分区数据源（已安装且已启用的插件） */
  const [plugins, setPlugins] = useState<Awaited<ReturnType<typeof api.pluginMenu>>>([]);
  /** plan-693-2868（P1）：/ 菜单「微应用」分区数据源——与工具卡「查看界面」共用同一份缓存
   *  （store/microapps.ts）。接口在 P4 落地前必然取不到：空清单 → 菜单展示「还没有微应用」空态。 */
  const microapps = useMicroAppsStore((s) => s.items);
  const [showSkills, setShowSkills] = useState(false);
  const [skillIndex, setSkillIndex] = useState(0);
  const [skillQuery, setSkillQuery] = useState("");
  /** plan-693-2868 回归修复：`/` 菜单每次打开都对齐一次微应用清单。
   *  此前只在挂载时拉一次（见上面的 load effect），新建 / 导入 / 安装之后菜单里永远是旧列表，
   *  必须重启应用才看得到新应用。`showSlash` 只在「关 → 开」这一刻翻转（输入框 onChange 里按 `/`
   *  判定），所以这个 effect 不会进击键热路径；store 侧再按 ttl 去重，正常输入不会反复扫磁盘库。 */
  useEffect(() => {
    if (showSlash) void useMicroAppsStore.getState().refreshIfStale();
  }, [showSlash]);
  /** 同一时刻只开一个输入框浮窗（+ / 权限 / 模型与思考深度） */
  const closeFloats = () => {
    setShowPlus(false);
    setShowApprovalMenu(false);
    setShowModels(false);
  };
  /** / @ $ 弹层容器：用于"键盘上下键切换时把选中项滚入可视区"。
   *  弹层有 max-height + overflow-y:auto，此前只改 index 不滚动内容区，
   *  选中项一旦超出可视区就看不到（用户看不到自己选到哪一项）。 */
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const skillMenuRef = useRef<HTMLDivElement>(null);
  const atMenuRef = useRef<HTMLDivElement>(null);

  const prevApprovalRef = useRef(pendingApproval);
  useEffect(() => {
    const hadApproval =
      prevApprovalRef.current != null && prevApprovalRef.current.detail?.kind === "question";
    prevApprovalRef.current = pendingApproval;
    if (hadApproval && pendingApproval == null) {
      setTimeout(() => taRef.current?.focus(), 80);
    }
  }, [pendingApproval]);
  return {
    onStarted, t, isHome, taRef, fileRef, isRunning, runtimeHintTurnId, isSideScope, queueMessageMode, turnRunning,
    currentSessionId, currentProjectId, busy, stopSessionExecution, projects, models, lastReasoningEffort,
    lastModelId, queuedInputs, isCompacting, usage, approvalQueue, approvalQueueLength, pendingPlan,
    currentSession, setScopedFetched, draftKey, initialDraft, effortSession, homeGoalText, setHomeGoalText,
    goalText, goalStatus, goalTurnsUsed, goalArmed, setGoalArmed, goalOn, setToolbarEl, goalPillVisible,
    goalMaxTurns, applyGoalOut, cancelGoal, completeGoal, input, setInput, attachments, setAttachments, refs,
    setRefs, effort, setEffort, homeModelId, setHomeModelId, permProfiles, composerMode, setComposerMode,
    approvalMode, setApprovalMode, sendTurn, cancelTurn, updateQueuedInput, flushQueuedInput, respondApproval,
    composerBrowserRefs, removeComposerBrowserRef, clearComposerBrowserRefs, browserRefPreview,
    setBrowserRefPreview, uploading, setUploading, fileFailures, setFileFailures, pendingUploads, dragOver,
    setDragOver, showModels, setShowModels, showSlash, setShowSlash, slashIndex, setSlashIndex, slashQuery,
    setSlashQuery, showPlus, setShowPlus, plusBtnRef, modeChipRef, showApprovalMenu, setShowApprovalMenu, showAt,
    setShowAt, atIndex, setAtIndex, atQuery, setAtQuery, slashListId, mentionListId, mentions, atItems,
    selectedAtIndex, skills, mcpServers, disabledMcpCount, plugins, microapps, showSkills, setShowSkills,
    skillIndex, setSkillIndex, skillQuery, setSkillQuery, closeFloats, slashMenuRef, skillMenuRef, atMenuRef,
  } as const;
}

export { useComposerCoreContext };
