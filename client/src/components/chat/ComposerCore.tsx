/** ComposerCore：输入框共享内核。
 * - 支持三种形态：主页面全功能（有模型/能力/会话/附件）/ 首页居中 / 工具栏简化版
 * - 状态全量接入 useChatStore
 * - 附件上传经 /api/projects/:id/files/upload 或 /api/chat/attachments/upload
 * - 结构化提问时直接替换输入框为全功能向导卡片（对齐参考图 paste-20260829121505.png）
 */
import {
  useRef,
  useId,
  useState,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  type DragEvent,
  type WheelEvent,
} from "react";
import { isBusy } from "../../perf/bus";
import { scrollActiveMenuOption } from "../../utils/menuScroll";
import { questionEnterIndex } from "./questionKeyboard";
import { getPastedFiles } from "./composerPaste";
import { AttachmentFailures, ComposerAttachments, uploadComposerFiles } from "./ComposerAttachments";
import {
  emptyQuestionDraft, rejectQuestionSubmission, startQuestionSubmission, updateQuestionDraft, useQuestionDrafts,
  type QuestionAnswer, type QuestionAnswers, type QuestionAttachments,
} from "../../store/questionDrafts";
// plan-693-2868 P1 收尾：引用 chip 的发送后生命周期（送达清空 / 失败保留），规则在纯函数里
import { refsAfterSend, deliveredFromQueue } from "./composerRefsLifecycle";
import { notify } from "../../store/toast";
import { registerReconcileTask, RECONCILE_ORDER } from "../../perf/reconcile";
import {
  IconPaperclip,
  IconMessageSquare,
  IconChevronLeft,
  IconChevronRight,
  IconX,
  IconTarget,
  IconCheck,
  IconImage,
  IconCode,
  IconTerminal,
  IconBox,
  IconPlug,
  IconFileText,
  IconFolder,
  IconRingProgress,
  IconPuzzle,
  IconSparkles,
  IconLayoutGrid,
} from "../icons";
// plan-20261009-ui U2：输入框重做——+ 浮窗 / 思考深度滑块 / 权限 / 工作区 / 排队托盘拆为独立组件
import { IconPlusX, IconSendStop } from "../iconkit/MorphIcons";
import { PlusMenu, type ModeOption } from "../composer/PlusMenu";
import type { ExtItem } from "../composer/ExtensionPicker";
import { ModelEffortPicker } from "../composer/ModelEffortPicker";
import { ApprovalPicker } from "../composer/ApprovalPicker";
import { WorkspaceChip } from "../composer/WorkspaceChip";
import { QueueTray } from "../composer/QueueTray";
import { resolveEnterDelivery, resolveSendButtonState, type MessageDelivery } from "../composer/queueDelivery";
import { useToolbarFit } from "../composer/useToolbarFit";
import { BUILTIN_MODES, GOAL_MODE, MODE_META, customModeIcon, EFFORT_RANK } from "../composer/modeMeta";
import type { ExtKind } from "../../store/navIntent";
import { Modal } from "../Modal";
import { createPortal } from "react-dom";
// plan-75-332: 审批卡——与 QuestionWizardBox 同构，需要审批时替换输入框主体
import { ApprovalCard } from "./ApprovalCard";
import { useChatStore, persistLastReasoning, patchSession, findSession, useCurrentSession, type BrowserRef, type UsageDetail } from "../../store/chat";
import { ConvoScopeContext, useScoped } from "./convoScope";
import { useUiStore } from "../../store/ui";
import { firstVisiblePending } from "../../store/pendingInteractions";
import { selectSessionWorkflowBusy, useWorkflowStore } from "../../store/workflow";
import { useDraftsStore, normalizeDraftMode, normalizeApprovalMode, type ApprovalMode } from "../../store/drafts";
import { useMicroAppsStore } from "../../store/microapps";
import { useI18n } from "../../store/i18n";
import { parseRefLines } from "../../utils/refLines";
// plan-633-2604（R3）：拖入文件夹——取出目录路径后作为 dir 引用交给 AI（AI 侧用 fs_list 查看）
import { resolveDroppedDir, splitDroppedEntries, type DroppedEntry } from "../../utils/dirDrop";
import { CommandMenu } from "../composer/CommandMenu";
import { MentionMenu } from "../composer/MentionMenu";
import { useMentionCandidates, type MentionItem } from "../composer/useMentionCandidates";
import { baseName } from "../iconkit/FileIcon";
import { api, resolveFileUrl, type AttachmentInfo, type ComposerRefOut, type McpServerOut, type PermissionProfileOut, type PluginMarketItem, type SessionOut, type SkillOut } from "../../api/client";
import { openGallery } from "../../store/gallery";
// plan-75-332: 权限模式菜单说明文案走统一 Tooltip（遵循“禁止新增原生 title”）
import { Button, IconButton, Tooltip, Collapse } from "../ui";
import { TaskStarters } from "../home/TaskStarters";

/** plan-20261009-ui U2：+ 浮窗中执行模式的顺序改为「智能体 → 计划 → 只读」——
 *  最常用的默认模式排在最上，自定义模式排在其后（保持后端返回的相对顺序）。 */
const BUILTIN_MODE_ORDER: readonly string[] = BUILTIN_MODES;
const BROWSER_REF_LABEL: Record<BrowserRef["kind"], string> = {
  element: "元素标注", screenshot: "网页截图", dom: "DOM 快照", console: "控制台求值",
  page: "网页分析", diagnostic: "页面诊断", selection: "选区问 AI",
};

/** v7: 取模型支持的最高思考档位（无支持返回 null）——新建任务冷启动默认 */
function maxEffortOf(reasoningEfforts?: string[] | null): string | null {
  if (!reasoningEfforts || reasoningEfforts.length === 0) return null;
  return reasoningEfforts.reduce((best, cur) =>
    (EFFORT_RANK[cur] ?? -1) > (EFFORT_RANK[best] ?? -1) ? cur : best,
  );
}

export interface ComposerCoreProps {
  variant?: "default" | "chat" | "home" | "compact";
  projectId?: number | null;
  sessionId?: number | null;
  /** 首页变体：会话创建并发出首条消息后回调（宿主用于离开空态页） */
  onStarted?: () => void;
  /** 是否响应「聚焦输入框」请求（chatcoder:focus-composer）：主输入框响应，侧栏子会话输入框不抢焦点 */
  followFocusRequest?: boolean;
}

/** plan-238-1210 (A2): 引用 chips（@文件 / $技能）——不再内嵌进输入文本。
 *  plan-693-2868（P1）：新增 "microapp"（微应用引用，值为 appId）——
 *  与 client.ComposerRefOut、drafts.ComposerRefDraft 三处必须同步，漏一处 tsc 就报错。 */
export type ComposerRefKind = "file" | "dir" | "skill" | "mcp" | "plugin" | "session" | "microapp" | "ui-selection";

export interface ComposerRef {
  project_label?: string;
  /** plan-282-1441（#9）：新增 "mcp"（连接器）与 "plugin"（插件）引用
   *  plan-633-2604（R3）：新增 "dir"（拖入的文件夹，值为目录路径，AI 侧用 fs_list 自行查看）
   *  plan-693-2868（P1）：新增 "microapp"（微应用，值为 appId；version 另存，供「查看界面」按版本开标签）
   *  plan-interactive-ui：新增 "ui-selection"（消息流交互版式勾选引用） */
  kind: ComposerRefKind;
  /** 原始值：文件为工作区相对路径，目录为绝对路径，技能为技能名，连接器/插件为各自名称，微应用为 appId */
  value: string;
  /** 展示名 */
  label: string;
  /** plan-693-2868（P1）：仅微应用引用使用——记录注入时的版本，避免升级后打开成另一个版本 */
  version?: string;
  /** plan-interactive-ui：交互方案引用携带的选中详情与源码摘要 */
  detail?: string;
}

/** 引用 chips → 随消息文本追加的可读引用行（模型可见；后端仍为纯文本透传）。
 *  plan-633-2604（R3）：`workspaceRoot` 为当前项目根目录，用来标注拖入的目录是否在工作区外
 *  （只提示、不自动提权，读取仍走审批策略）。 */
export function buildRefsSuffix(refs: ComposerRef[], workspaceRoot?: string | null): string {
  if (refs.length === 0) return "";
  const files = refs.filter((r) => r.kind === "file").map((r) => `@${r.value}`);
  const skills = refs.filter((r) => r.kind === "skill").map((r) => `$${r.value}`);
  // plan-282-1441（#9）：连接器引用——写明"使用连接器"，引导模型走对应 MCP 工具
  const connectors = refs.filter((r) => r.kind === "mcp").map((r) => r.value);
  const pluginRefs = refs.filter((r) => r.kind === "plugin").map((r) => r.value);
  // plan-633-2604（R3）：目录引用——写明"可用 fs_list 查看"，否则模型不知道这个路径是可以翻开的
  const dirs = refs.filter((r) => r.kind === "dir").map((r) => r.value);
  const lines: string[] = [];
  const sessions = refs.filter((r) => r.kind === "session");
  if (sessions.length) lines.push(`引用会话：${JSON.stringify(sessions.map((r) => ({ id: Number(r.value), title: r.label })))}（可通过会话上下文读取工具分页或按关键词查询）`);
  if (files.length > 0) lines.push(`引用文件：${files.join("、")}`);
  if (dirs.length > 0) lines.push(`引用文件夹：${dirs.map((d) => withOutsideHint(d, workspaceRoot)).join("、")}（可用 fs_list 查看其中内容）`);
  if (skills.length > 0) lines.push(`使用技能：${skills.join("、")}`);
  if (connectors.length > 0) lines.push(`使用连接器：${connectors.join("、")}`);
  if (pluginRefs.length > 0) lines.push(`使用插件：${pluginRefs.join("、")}`);
  // plan-693-2868（P1）：微应用引用——写明 appId（调 microapp_call 靠它定位），
  // 并说明「界面是否打开与本次注入无关」，避免模型误以为用户已经看着界面。
  const microApps = refs.filter((r) => r.kind === "microapp");
  if (microApps.length > 0) {
    lines.push(`使用微应用：${microApps.map((r) => `${r.label}（appId=${r.value}${r.version ? `, version=${r.version}` : ""}）`).join("、")}（用 microapp_call 调用其方法；用户只注入了引用，界面未打开）`);
  }
  const uiSelections = refs.filter((r) => r.kind === "ui-selection");
  if (uiSelections.length > 0) {
    lines.push(`已选交互方案：${uiSelections.map((r) => `${r.label}（${r.value}）`).join("、")}`);
  }
  return lines.join("\n");
}

/** plan-633-2604（R3）：拖入的目录不在当前工作区内时加一句提示（不自动提权）。
 *  用路径前缀比对（统一斜杠 / 大小写，Windows 路径不区分大小写）。 */
function withOutsideHint(dir: string, workspaceRoot?: string | null): string {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const root = workspaceRoot ? norm(workspaceRoot) : "";
  if (!root) return dir;
  const inside = norm(dir) === root || norm(dir).startsWith(`${root}/`);
  return inside ? dir : `${dir}（该目录在工作区外，读取需按审批流程）`;
}

export function ComposerCore({ variant = "default", onStarted, followFocusRequest = true }: ComposerCoreProps) {
  const { t } = useI18n();
  const isHome = variant === "home";
  const taRef = useRef<HTMLTextAreaElement>(null);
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
  const currentSession = useCurrentSession();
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
      .then((s) => { if (!cancelled) setScopedFetched({ id: currentSessionId, session: s }); })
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
      : normalizeDraftMode(currentSession?.permission_mode)
  );

  // plan-75-332: 权限模式（与执行模式正交）——询问审批 / 自动审批 / 完全访问。
  // 会话级持久化到 session.approval_mode；首页先入草稿，随创建一次落准。
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(
    isHome
      ? normalizeApprovalMode(initialDraft?.approvalMode)
      : normalizeApprovalMode(currentSession?.approval_mode as string)
  );

  useEffect(() => {
    if (currentSession?.permission_mode) {
      setComposerMode(normalizeDraftMode(currentSession.permission_mode));
    }
  }, [currentSession?.permission_mode, currentSessionId]);

  useEffect(() => {
    if (currentSession?.approval_mode) {
      setApprovalMode(normalizeApprovalMode(currentSession.approval_mode as string));
    }
  }, [currentSession?.approval_mode, currentSessionId]);

  useEffect(() => {
    const onComposerModeEvt = (e: Event) => {
      const mode = (e as CustomEvent<{ mode: string }>).detail?.mode;
      if (mode) setComposerMode(normalizeDraftMode(mode));
    };
    window.addEventListener("chatcoder:composer-mode", onComposerModeEvt);
    return () => window.removeEventListener("chatcoder:composer-mode", onComposerModeEvt);
  }, []);

  // plan-219: 空态首页快捷 chips 预填输入框（detail.text 非空时写入并聚焦）
  useEffect(() => {
    const onPrefillEvt = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: string; ifEmpty?: boolean }>).detail;
      const text = detail?.text;
      if (!text) return;
      // plan-20261009-ui U2：首页示例对话点击填入——输入框已有内容时保持不动，不覆盖用户正在写的文字
      setInput((prev) => (detail?.ifEmpty && prev.trim() ? prev : text));
      taRef.current?.focus();
    };
    window.addEventListener("chatcoder:composer-prefill", onPrefillEvt);
    return () => window.removeEventListener("chatcoder:composer-prefill", onPrefillEvt);
  }, []);

  // 「聚焦输入框」请求（新建任务、切换会话、离开设置页之后派发）：此前全项目没有监听方，派发等于空转
  useEffect(() => {
    if (!followFocusRequest) return;
    const onFocusEvt = () => taRef.current?.focus();
    window.addEventListener("chatcoder:focus-composer", onFocusEvt);
    return () => window.removeEventListener("chatcoder:focus-composer", onFocusEvt);
  }, [followFocusRequest]);

  // 会话 229: 拉取可用技能（失败静默——技能菜单/分区整体不渲染）
  useEffect(() => {
    let cancelled = false;
    api.listSkills()
      .then((items) => { if (!cancelled) setSkills(items.filter((s) => s.is_active)); })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, []);

  /** plan-282-1441（#9）：/ 菜单的「连接器」分区——已启用的 MCP（含内置与插件贡献）
   *  plan-59-286：未启用的不入菜单（避免误选），但记下数量在分区底部给"去启用"的出口。 */
  useEffect(() => {
    let cancelled = false;
    api.listMcpServers()
      .then((items) => {
        if (cancelled) return;
        setMcpServers(items.filter((m) => m.is_active));
        setDisabledMcpCount(items.filter((m) => !m.is_active).length);
      })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, []);

  /** plan-282-1441（#9）：/ 菜单的「插件」分区——已**启用**的插件（未启用不参与补全） */
  useEffect(() => {
    let cancelled = false;
    api.pluginMarketplace()
      .then((res) => {
        if (cancelled) return;
        setPlugins((res.items ?? []).filter((p) => p.installed && p.enabled));
      })
      .catch(() => { /* 未安装插件也不影响菜单其他分区 */ });
    return () => { cancelled = true; };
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
  const [skills, setSkills] = useState<SkillOut[]>([]);
  /** plan-282-1441（#9）：/ 菜单「连接器」分区数据源（已启用的 MCP） */
  const [mcpServers, setMcpServers] = useState<McpServerOut[]>([]);
  /** plan-59-286：未启用连接器数量——在分区里给一行"去启用"的出口，
   *  否则用户装了连接器却在引用菜单里看不到，也不知道原因。 */
  const [disabledMcpCount, setDisabledMcpCount] = useState(0);
  /** plan-282-1441（#9）：/ 菜单「插件」分区数据源（已安装且已启用的插件） */
  const [plugins, setPlugins] = useState<PluginMarketItem[]>([]);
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

  /** v40 回填消费：composerBackfill 按 key（home/new/sessionId）匹配，仅消费一次 */
  const composerBackfill = useChatStore((s) => s.composerBackfill);
  useEffect(() => {
    const bf = useChatStore.getState().composerBackfill;
    if (!bf || bf.key !== draftKey) return;
    useChatStore.setState({ composerBackfill: null });
    setInput(bf.text);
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
  }, [draftKey, composerBackfill]);

  // plan-771-3177：面板引用文件时保留正在编辑的正文、附件和其他引用。
  useEffect(() => {
    if (isHome || currentSessionId == null || isSideScope) return;
    const onFileReference = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: number; path: string }>).detail;
      if (detail?.sessionId !== currentSessionId || !detail.path) return;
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
    pendingDraftRef.current = { draftKey, flush };
    const t = setTimeout(() => {
      pendingDraftRef.current = null;
      flush();
    }, 300);
    return () => clearTimeout(t);
  }, [draftKey, input, attachments, refs, effort, isHome, homeModelId, composerMode, approvalMode, currentProjectId]);
  // plan-568-2333：真正卸载（切到设置页、关闭侧边对话等）时补发窗口内的最后一笔。
  // 单独一个空依赖 effect：主 effect 的 cleanup 只清定时器，不清 pending，两者不抢同一份值。
  useEffect(() => () => {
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
  // 可用性口径与 ModelPicker 过滤一致：模型启用 + 供应商启用 + trae 需目录可用
  const isUsableModel = (m: (typeof models)[number] | undefined | null): m is (typeof models)[number] =>
    !!m && m.is_active && m.provider_active !== false && !(m.api_format === "trae" && !m.trae_available);
  const fallbackModelId = (models.find(isUsableModel) ?? models[0])?.id ?? null;
  const preferredModelId = isHome
    ? homeModelId ?? lastModelId
    : currentSession?.model_id ?? homeModelId ?? lastModelId;
  // 所选模型被停用/删除（或供应商被禁用）后自动回落到首个可用模型，
  // 避免选择器继续展示一个已不可用的模型（需切换一次才消失的问题）；
  // 模型列表尚未加载完成（空数组）时保持原值，避免启动期闪烁。
  const sessionModelId = (() => {
    if (preferredModelId == null) return fallbackModelId;
    if (models.length === 0) return preferredModelId;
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
  const handleComposerWheel = (e: WheelEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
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
      pendingUploads.current++;
      setUploading(true);
      try {
        const { uploaded, failures } = await uploadComposerFiles(arr);
        if (uploaded.length > 0) {
          // plan-20261106-file-drop：连续拖入或选择文件时，已完成的上传不能覆盖其他批次附件。
          setAttachments((prev) => [...prev, ...uploaded]);
        }
        if (failures.length > 0) {
          setFileFailures((previous) => [...previous, ...failures]);
        }
      } finally {
        if (--pendingUploads.current === 0) setUploading(false);
      }
    },
    [setAttachments]
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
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
    if (resolved.length > 0) {
      setRefs((prev) => {
        const next = [...prev];
        for (const r of resolved) {
          // 同一个目录重复拖入只保留一条
          if (!next.some((x) => x.kind === "dir" && x.value === r.value)) next.push(r);
        }
        return next;
      });
    }
    // 定位失败必须给用户一句话（此前是静默丢弃，用户以为拖成功了）
    if (failures.length > 0) {
      useChatStore.setState({ error: `文件夹添加失败：\n${failures.join("\n")}。请用 @ 手动引用或在桌面版使用` });
    }
  }, []);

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
  }, []);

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
  }, [currentSessionId]);

  /** plan-693-2868（P1）：空态「让 AI 创建」——只把诉求写进输入框，不替用户按发送。
   *  技能正文（microapp-create）在 P2 落地，这里先用一句通用诉求引导。 */
  const requestCreateMicroApp = () => {
    setShowSlash(false);
    const ask = "帮我创建一个微应用：";
    setInput((prev) => (prev.trim() ? prev : ask));
    window.setTimeout(() => taRef.current?.focus(), 0);
  };

  /** plan-693-2868（P1）：空态「去拓展里安装」——落到设置 → 拓展，安装入口在那一页。
   *  （微应用是拓展的第四类，P4 起在拓展页有专属标签；此处在 P4 之前先落到拓展页。） */
  const goInstallMicroApp = () => {
    setShowSlash(false);
    window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: "extensions" } }));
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
        .then(() => {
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
  const handleSend = async (deliveryOverride?: MessageDelivery) => {
    if (!canSend || sending || pendingUploads.current > 0) return;
    setSending(true);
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
        const pId = activeProjectId ?? activeProjects[0]?.id ?? null;
        if (pId == null) {
          useChatStore.setState({ error: "请先选择或新建工作区，再发送消息" });
          return;
        }
        // plan-546/547: 模型与模式随创建一次落准；深度写入新会话草稿；全局最近值同步
        // plan-676: 首页目标同样随创建一次落准（goal_status=active）
        // plan-75-332: 权限模式（approval_mode）同样随创建一次落准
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
          if (useChatStore.getState().currentSessionId === sessionId) {
            useChatStore.setState({ error: "首条消息未发送，草稿已保留在「新建任务」" });
          }
          return;
        }
        if (composerBrowserRefs.length > 0) clearComposerBrowserRefs(currentSessionId);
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
      } finally {
        setSending(false);
      }
      return;
    }
    // 运行中发送 → sendTurn 内部入队，turn 完成后自动续发
    // plan-75-332: 同首页口径——agent 透传 null（引擎默认全量工具），其余模式名一律透传。
    const sendMode = mode === "agent" ? null : mode;
    // plan-128-518：目标待命——先把正文设为会话目标（写库 + 广播），再发送，引擎该 turn 起即按目标模式下发工具与续跑。
    if (goalText0 && currentSessionId != null) {
      try {
        applyGoalOut(await api.setSessionGoal(currentSessionId, goalText0));
      } catch {
        useChatStore.setState({ error: "目标设定失败，请重试" });
        setSending(false);
        return;
      }
    }
    // sendTurn 的 null 既可能是失败也可能是「运行中入队」——队列里多了新项说明本次发送已被接收
    const queuedBefore = new Set(useChatStore.getState().queuedInputs.map((q) => q.id));
    const delivery: MessageDelivery = deliveryOverride ?? queueMessageMode;
    const turnId = await sendTurn(content, attachmentPayload, sendEffort, sendMode, sessionModelId, refPayload, delivery);
    const delivered = turnId != null
      || deliveredFromQueue(queuedBefore, useChatStore.getState().queuedInputs);
    if (goalText0) setGoalArmed(false);
    // 发送失败（既没建出 turn，也没进队列）：正文、附件、草稿原样保留，用户可直接重试。
    // 回归点：此前这里无条件清空，只有引用 chip 按 delivered 保留——后端 500 / 断网时
    // 整段输入连同落盘草稿一起消失，用户无处找回。
    if (!delivered) {
      setSending(false);
      return;
    }
    if (composerBrowserRefs.length > 0) clearComposerBrowserRefs(currentSessionId);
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
    setSending(false);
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

  return (
    <div
      className={`composer${dragOver ? " drag-over" : ""}${isHome ? " composer-home" : ""}`}
      onDragOver={(e) => {
        if (isQuestionMode) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        setDragOver(false);
      }}
      onDrop={handleDrop}
    >
      {isHome && <TaskStarters onPick={(prompt) => {
        // plan-20261212-1：快捷任务仅填入草稿，已有文字和附件保留，发送仍由用户确认。
        setInput((draft) => draft.trim() ? `${draft}\n${prompt}` : prompt);
        taRef.current?.focus({ preventScroll: true });
      }} />}
      {!isHome && historyLoadFailed && <Button variant="ghost" size="xs" onClick={() => { if (currentSessionId != null) void useChatStore.getState().switchSession(currentSessionId); }}>重新加载消息</Button>}
      {/* plan-20261009-ui U2：运行中继续发送的消息排在输入卡上方的独立托盘（原先挤在卡内顶部） */}
      {!isHome && !isQuestionMode && !isApprovalMode && (
        <QueueTray
          items={queuedInputs}
          onFlush={(id) => void flushQueuedInput(id)}
          onRemove={(id) => updateQueuedInput(id, null)}
          onEdit={editQueued}
        />
      )}

      {/* plan-282-1434（B1）：原「计划已就绪」横幅（.composer-plan-bar）已删除。
          确认/取消动作移入计划卡内部下方居中（见 PlanCard 的 footer）——
          此前确认入口在输入框上方、计划内容在消息流里，两者分离，视线要来回跳；
          且该横幅与卡片"待确认"徽标语义重复。 */}

      {/* plan-75-332: 需要审批时把输入框主体替换为 ApprovalCard（与提问卡同构）——
          旧的全屏遮罩弹窗（.approval-overlay）已删除。 */}
      {isQuestionMode ? (
        <QuestionWizardBox
          key={effectivePendingApproval!.approvalId}
          approvalId={effectivePendingApproval!.approvalId}
          detail={effectivePendingApproval!.detail}
          onCancel={() => respondApproval(effectivePendingApproval!.approvalId, false)}
          onSubmit={(answers, files) => respondApproval(effectivePendingApproval!.approvalId, true, false, answers, "session", files)}
        />
      ) : isApprovalMode ? (
        <ApprovalCard
          approvalId={effectivePendingApproval!.approvalId}
          detail={effectivePendingApproval!.detail}
          onDeny={() => respondApproval(effectivePendingApproval!.approvalId, false)}
          onAllowOnce={() => respondApproval(effectivePendingApproval!.approvalId, true)}
          onAlwaysAllow={(scope) =>
            respondApproval(effectivePendingApproval!.approvalId, true, true, undefined, scope)}
          queuedCount={Math.max(0, approvalQueueLength - 1)}
          source={pendingSource}
        />
      ) : (
        <div className={`composer-main${dragOver ? " is-drag-over" : ""}`}>
          {/* plan-282-1421（图4）：拖拽提示内联在输入卡内（不再外挂虚线遮罩）——
              外挂遮罩挂在 .composer 上（含 32px 横向内距）会与真实输入卡错位一圈，
              且与卡片圆角/贴条态圆角对不上。现在边框由 .composer-main 自己承载。 */}
          {dragOver && (
            <div className="composer-drop-hint">
              <IconPaperclip size={16} />
              {/* plan-633-2604（R3）：明确支持拖文件夹（此前只写"添加附件"，用户不会想到可以拖目录） */}
              <span>松开以添加任意格式文件或文件夹</span>
            </div>
          )}
          {/* 紧凑内嵌浏览器标注胶囊块：小巧精致不占空间，点击弹出详情预览 Modal（对齐图 2）
              plan-621-2572：原生 title 迁移为统一 Tooltip */}
          {composerBrowserRefs.length > 0 && (
            <div className="composer-browser-refs">
              {composerBrowserRefs.map((ref) => (
                <Tooltip key={ref.id} content="点击查看标注详情预览">
                  <div
                    className={`composer-browser-ref-card kind-${ref.kind}`}
                    onClick={() => setBrowserRefPreview(ref)}
                  >
                    {ref.thumbUrl ? (
                      <img
                        src={resolveFileUrl(ref.thumbUrl)}
                        alt="缩略图"
                        className="composer-ref-chip-thumb"
                      />
                    ) : (
                      <div className="composer-ref-chip-icon">
                        {ref.kind === "element" && <IconTarget size={13} />}
                        {ref.kind === "screenshot" && <IconImage size={13} />}
                        {ref.kind === "dom" && <IconCode size={13} />}
                        {ref.kind === "console" && <IconTerminal size={13} />}
                        {(ref.kind === "page" || ref.kind === "diagnostic" || ref.kind === "selection") && <IconSparkles size={13} />}
                      </div>
                    )}
                    <div className="composer-ref-card-info">
                      <span className="ref-chip-kind-label">
                        {BROWSER_REF_LABEL[ref.kind]}
                      </span>
                      <span className="composer-ref-card-page">{ref.pageTitle}</span>
                      {ref.selector && <span className="composer-ref-card-selector">{ref.selector}</span>}
                      {ref.note && <span className="composer-ref-card-note-brief">· {ref.note}</span>}
                    </div>
                      <IconButton
                        size="xs"
                        title="移除此标注"
                        icon={<IconX size={11} />}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeComposerBrowserRef(ref.id);
                        }}
                      />
                  </div>
                </Tooltip>
              ))}
            </div>
          )}

          <AttachmentFailures failures={fileFailures}
            onRemove={(i) => setFileFailures((previous) => previous.filter((_, index) => index !== i))} />
          <ComposerAttachments files={attachments} sessionId={currentSessionId} uploading={uploading}
            onRemove={(index) => setAttachments((prev) => prev.filter((_, i) => i !== index))} />
          {/* plan-671: 目标胶囊——输入框内顶部（排队胶囊上方），复用胶囊语言（对齐 zcode 低打扰）。
              plan-676: 首页变体仅 label+文本+移除（无轮次计数/完成打勾——会话未创建无续跑语义） */}
          {/* plan-128-518：目标待命——已选「目标」模式但还没发送，提示“下一条消息就是目标”，可点 × 退出 */}
          {goalArmed && !goalPillVisible && (
            <div className="goal-pill">
              <span className="goal-pill-label">目标</span>
              <span className="goal-pill-text">下一条消息将作为目标，自动推进直到达成</span>
              <Tooltip content="退出目标模式">
                <button className="goal-pill-btn" onClick={() => setGoalArmed(false)} aria-label="退出目标模式" type="button">
                  <IconX size={11} />
                </button>
              </Tooltip>
            </div>
          )}
          {goalPillVisible && (
            <Tooltip content={goalText ?? ""}>
              <div
                className={`goal-pill${isRunning ? " running" : ""}${goalStatus === "completed" ? " done" : ""}`}
              >
                <span className="goal-pill-label">
                  {goalStatus === "completed" ? "已完成" : isRunning ? "推进中" : "目标"}
                </span>
                <span className="goal-pill-text">{goalText}</span>
                {goalStatus === "active" && !isHome && (
                  <span className="goal-pill-count">{goalTurnsUsed}/{goalMaxTurns}</span>
                )}
                {goalStatus === "active" && !isHome && (
                  <Tooltip content="确认目标已达成（停止自动续跑）">
                    <button
                      className="goal-pill-btn"
                      onClick={completeGoal}
                      aria-label="确认目标已达成"
                      type="button"
                    >
                      <IconCheck size={11} />
                    </button>
                  </Tooltip>
                )}
                {goalStatus === "active" && (
                  <Tooltip content={isHome ? t("composer.remove_goal") : t("composer.cancel_goal")}>
                    <button
                      className="goal-pill-btn"
                      onClick={cancelGoal}
                      aria-label={isHome ? t("composer.remove_goal") : t("composer.cancel_goal")}
                      type="button"
                    >
                      <IconX size={11} />
                    </button>
                  </Tooltip>
                )}
              </div>
            </Tooltip>
          )}
          {/* plan-238-1210 (A2): 引用 chips 行（@文件 / $技能）——不再内嵌进输入文本，
              从结构上消除"透明 textarea + 标签高亮层"的排版错位问题。 */}
          {refs.length > 0 && (
            <div className="composer-refs">
              {refs.map((r, i) => {
                const removeTip = r.kind === "file" ? "移除文件引用"
                  : r.kind === "session" ? "移除会话引用"
                  : r.kind === "dir" ? "移除文件夹引用"
                  : r.kind === "mcp" ? "移除连接器引用"
                  : r.kind === "plugin" ? "移除插件引用"
                  : r.kind === "microapp" ? "移除微应用引用"
                  : r.kind === "ui-selection" ? "移除交互方案引用"
                  : "移除技能引用";
                return (
                  <Tooltip key={`${r.kind}-${r.value}-${i}`} content={r.kind === "session" ? `${r.label} · ${r.project_label || "会话"} · #${r.value}` : r.value}>
                    <span
                      className={`composer-ref-chip composer-ref-${r.kind}`}
                    >
                      <span className="composer-ref-icon">
                        {/* plan-282-1441（#9）：四类引用用不同图标区分（文件/技能/连接器/插件）
                            plan-633-2604（R3）：拖入的文件夹用文件夹图标 */}
                        {r.kind === "file" ? <IconFileText size={12} />
                          : r.kind === "session" ? <IconMessageSquare size={12} />
                          : r.kind === "dir" ? <IconFolder size={12} />
                          : r.kind === "mcp" ? <IconPlug size={12} />
                          : r.kind === "plugin" ? <IconPuzzle size={12} />
                          : r.kind === "microapp" ? <IconBox size={12} />
                          : r.kind === "ui-selection" ? <IconLayoutGrid size={12} />
                          : <IconSparkles size={12} />}
                      </span>
                      <span className="composer-ref-name">{r.label}</span>
                      <Tooltip content={removeTip}>
                        <button
                          type="button"
                          className="composer-ref-remove"
                          aria-label={removeTip}
                          onClick={() => setRefs((prev) => prev.filter((_, idx) => idx !== i))}
                        >
                          <IconX size={10} />
                        </button>
                      </Tooltip>
                    </span>
                  </Tooltip>
                );
              })}
            </div>
          )}
          <div className="composer-input-wrap">
            <textarea
              ref={taRef}
              className="composer-input"
              aria-haspopup="listbox"
              aria-expanded={showAt || slashVisible}
              aria-controls={showAt ? mentionListId : slashVisible ? slashListId : undefined}
              aria-activedescendant={showAt && atItems.length ? `${mentionListId}-${selectedAtIndex}` : slashVisible && slashItems.length ? `${slashListId}-${selectedSlashIndex}` : undefined}
              placeholder={placeholderText}
              spellCheck={false}
              value={input}
              rows={1}
              onPaste={handlePaste}
              onWheel={handleComposerWheel}
              onInput={(e) => resizeTextarea(e.currentTarget)}
              onChange={(e) => {
              const v = e.target.value;
              setInput(v);
              const pos = e.target.selectionStart;
              const slashMatch = v.slice(0, pos).match(/(?:^|\s)\/([^\s]*)$/);
              setShowSlash(Boolean(slashMatch));
              setSlashQuery(slashMatch ? slashMatch[1].toLowerCase() : "");
              if (slashMatch) setSlashIndex(0);
              // @ 文件搜索：提示 @ 后面的查询词
              const atMatch = v.slice(0, pos).match(/@([^\s]*)$/);
              if (atMatch) {
                setShowAt(true);
                setAtQuery(atMatch[1].toLowerCase());
                setAtIndex(0);

              } else {
                setShowAt(false);
                setAtQuery("");
              }
              // 会话 229: $ 技能补全菜单（与 /、@ 菜单互斥）
              const skillMatch = v.slice(0, pos).match(/\$([^\s]*)$/);
              if (skillMatch) {
                setShowSkills(true);
                setSkillQuery(skillMatch[1].toLowerCase());
                setSkillIndex(0);
                setShowSlash(false);
                setSlashQuery("");
                setShowAt(false);
              } else {
                setShowSkills(false);
                setSkillQuery("");
              }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              // plan-20261009-ui U2：Shift+Tab 在「智能体 → 计划 → 只读」间循环（+ 浮窗内有提示）
              if (e.key === "Tab" && e.shiftKey && !slashVisible && !showSkills && !showAt) {
                e.preventDefault();
                cycleMode();
                return;
              }
              // plan-238-1210 (A2): 文本中不再有 @/$ 引用片段（已改为 chips），
              // 原"整词删除拦截"随之移除——Backspace/Delete 回归原生行为。
              if (slashVisible) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashIndex((i) => (i + 1) % Math.max(1, slashItems.length));
                  kbScrollRef.current = "slash";
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashIndex((i) => (i - 1 + Math.max(1, slashItems.length)) % Math.max(1, slashItems.length));
                  kbScrollRef.current = "slash";
                  return;
                }
                if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  if (slashItems.length > 0) pickSlashItem(slashItems[selectedSlashIndex]);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setShowSlash(false);
                  return;
                }
              }
              // 会话 229: $ 技能补全菜单键盘导航
              if (showSkills) {
                const n = filteredSkills.length;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSkillIndex((i) => (i + 1) % Math.max(1, n));
                  kbScrollRef.current = "skill";
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSkillIndex((i) => (i - 1 + Math.max(1, n)) % Math.max(1, n));
                  kbScrollRef.current = "skill";
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey && !e.altKey && n > 0) {
                  e.preventDefault();
                  insertSkill(filteredSkills[Math.min(skillIndex, n - 1)].name, false);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setShowSkills(false);
                  return;
                }
              }
              if (showAt) {
                const n = atItems.length;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setAtIndex((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + Math.max(1, n)) % Math.max(1, n));
                  kbScrollRef.current = "at";
                  return;
                }
                if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  if (n > 0) pickAtItem(atItems[selectedAtIndex]);
                  return;
                }
                if (e.key === "Escape") { e.preventDefault(); setShowAt(false); return; }
              }
              const enterDelivery = resolveEnterDelivery({
                key: e.key,
                altKey: e.altKey,
                shiftKey: e.shiftKey,
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                queueMode: queueMessageMode,
                isTurnRunning: turnRunning,
              });
              if (enterDelivery != null) {
                e.preventDefault();
                void handleSend(enterDelivery);
                return;
              }
              if (e.key === "Escape") {
                setShowSlash(false);
                setSlashQuery("");
                setShowAt(false);
                setShowSkills(false);
                // 没有菜单可关时，Esc = 取消本轮已选引用：chip 属于「这一次的意图」，
                // 不能留到下一轮（否则下一条消息又会带上同一枚引用）。
                setRefs((prev) => (prev.length > 0 ? [] : prev));
              }
            }}
            />
          </div>
          {/* plan-20261009-ui U2：工具条重做——
              左：+（模式 / 目标 / 插件·技能·连接器）· 附件 · 执行模式胶囊 · 权限模式胶囊；
              右：上下文圆环（会话）· 模型与思考深度（plan-20261025-composer 合并为一枚无图标文字触发器）·
              发送/停止/排队（同一按钮形变）。已移除语音按钮（功能未实现）。 */}
          <div className="composer-toolbar cc-toolbar" ref={setToolbarEl}>
            <div className="composer-tools-left cc-tools-left">
              <div className="cc-anchor">
                <Tooltip content="模式、目标与拓展" side="top" disabled={showPlus}>
                  <button
                    ref={plusBtnRef}
                    type="button"
                    className={"cc-plus" + (showPlus ? " is-open" : "")}
                    aria-haspopup="menu"
                    aria-expanded={showPlus}
                    aria-label="模式、目标与拓展"
                    onClick={() => { const next = !showPlus; closeFloats(); setShowPlus(next); }}
                  >
                    <IconPlusX open={showPlus} size={16} />
                  </button>
                </Tooltip>
                <PlusMenu
                  open={showPlus}
                  onClose={() => setShowPlus(false)}
                  anchorRefs={[plusBtnRef, modeChipRef]}
                  modes={modeOptions}
                  mode={shownMode}
                  onModeChange={pickMode}
                  exts={extItems}
                  onPickExt={pickExt}
                />
              </div>
              <Tooltip content={t("composer.attach_tip")} side="top">
                <button type="button" className="cc-icon-btn" aria-label={t("composer.attach_tip")} onClick={() => fileRef.current?.click()}>
                  <IconPaperclip size={16} />
                </button>
              </Tooltip>
              <Tooltip content={t("composer.mode_title") + "：" + modeShort + " · Shift+Tab 切换"} side="top" disabled={showPlus}>
                <button
                  ref={modeChipRef}
                  type="button"
                  className={"cc-chip cc-mode-chip tone-" + modeTone + (showPlus ? " is-open" : "")}
                  aria-label={t("composer.mode_title") + "：" + modeShort}
                  onClick={() => { const next = !showPlus; closeFloats(); setShowPlus(next); }}
                >
                  {modeMeta ? modeMeta.icon(14) : customModeIcon(14)}
                  <span className="cc-chip-label">{modeShort}</span>
                </button>
              </Tooltip>
              <ApprovalPicker
                open={showApprovalMenu}
                onToggle={() => { const next = !showApprovalMenu; closeFloats(); setShowApprovalMenu(next); }}
                onClose={() => setShowApprovalMenu(false)}
                value={approvalMode}
                onChange={changeApprovalMode}
              />
              <input
                ref={fileRef}
                type="file"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files) void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
            <div className="composer-right cc-tools-right">
              {!isHome && (
                <div className="composer-usage">
                  <UsageRing pct={usagePct} usage={usage} compacting={isCompacting} />
                </div>
              )}
              <ModelEffortPicker
                models={models}
                value={sessionModelId}
                onChange={changeModel}
                open={showModels}
                onToggle={() => { const next = !showModels; closeFloats(); setShowModels(next); }}
                onClose={() => setShowModels(false)}
                effort={activeEffort}
                onEffortChange={changeReasoning}
              />
              {/* plan-547 → plan-20261009-ui U2：发送 / 停止 / 排队为同一个按钮的三种形态（图标弹性形变，位置不跳）——
                  空闲：发送；执行中（含后台工作流 / 子代理）且输入为空：停止；主代理轮次运行中有输入：加入排队；仅后台执行时有输入：直接发送。 */}
              {(() => {
                // 执行中：输入为空 → 停止（中断主代理、子代理与工作流）；主代理轮次运行中有输入 → 跟随「队列消息」设置；仅后台执行时有输入 → 直接发送
                // plan-723-3029 R3：hint 存在（切回会话的复位窗口）时与真在跑同构；渲染态仍只认 isRunning，不受 hint 影响。
                const sendState = resolveSendButtonState({
                  isHome,
                  busy,
                  isTurnRunning: turnRunning,
                  hasContent: hasSendContent,
                  uploading,
                  queueMode: queueMessageMode,
                });
                const tip = sending && sendState !== "stop"
                  ? "正在提交消息…"
                  : uploading
                  ? "附件上传中，请稍候…"
                  : sendState === "stop"
                  ? "停止：中断主代理、子代理与工作流"
                  : turnRunning
                  ? (queueMessageMode === "immediate"
                      ? "直接发送（Enter）· 排队入列（Alt+Enter）"
                      : "排队入列（Enter）· 直接发送（Alt+Enter）")
                  : "发送（Enter）";
                return (
                  <Tooltip content={tip} side="top">
                    <button
                      type="button"
                      className={"cc-send is-" + sendState}
                      disabled={sendState !== "stop" && (!canSend || sending)}
                      aria-label={tip}
                      onClick={() => (sendState === "stop" ? handleCancel() : void handleSend(queueMessageMode))}
                    >
                      <IconSendStop mode={sendState} size={16} />
                    </button>
                  </Tooltip>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* plan-20261009-ui U2：输入卡左下——当前工作区（首页可选；会话开始后只读展示） */}
      {!isQuestionMode && !isApprovalMode && (
        <div className="cc-under">
          <WorkspaceChip
            projects={activeProjects}
            currentId={isHome ? activeProjectId ?? null : sessionProject?.id ?? null}
            locked={!isHome}
            branch={!isHome && sessionProject?.is_worktree ? sessionProject.worktree_branch ?? null : null}
            onSelect={(id) => useChatStore.setState({ currentProjectId: id })}
          />
        </div>
      )}

      {/* plan-282-1421（图4）：原 .composer-drag-overlay 外挂虚线遮罩已移除，
          拖拽提示改由 .composer-main.is-drag-over 的边框 + 卡内 .composer-drop-hint 承载。 */}

      {/* 浏览器标注详情预览弹窗（对齐图 2） */}
      <Modal
        open={browserRefPreview !== null}
        onClose={() => setBrowserRefPreview(null)}
        title={
          browserRefPreview
            ? `${BROWSER_REF_LABEL[browserRefPreview.kind]} · ${browserRefPreview.pageTitle}`
            : "标注预览"
        }
        width={720}
      >
        {browserRefPreview && (
          <div className="browser-ref-preview-modal">
            {browserRefPreview.thumbUrl && (
              <div className="browser-ref-preview-shot-wrap">
                <Tooltip content="点击查看大图">
                  <img
                    src={resolveFileUrl(browserRefPreview.thumbUrl)}
                    alt="标注截图"
                    className="browser-ref-preview-shot"
                    onClick={() => {
                      const u = browserRefPreview.thumbUrl;
                      if (u) {
                        openGallery(
                          [{ url: resolveFileUrl(u), name: `${browserRefPreview.pageTitle || "标注"}-截图.png` }],
                          0,
                        );
                      }
                    }}
                  />
                </Tooltip>
              </div>
            )}
            <div className="browser-ref-preview-details">
              <div className="browser-ref-preview-row">
                <span className="browser-ref-preview-label">来源</span>
                <span className="browser-ref-preview-value">{browserRefPreview.url}</span>
              </div>
              {browserRefPreview.selector && (
                <div className="browser-ref-preview-row">
                  <span className="browser-ref-preview-label">CSS 选择器</span>
                  <code className="browser-ref-preview-code">{browserRefPreview.selector}</code>
                </div>
              )}
              {browserRefPreview.text && <div className="browser-ref-preview-note">{browserRefPreview.text}</div>}
              {browserRefPreview.note && <div className="browser-ref-preview-note">{browserRefPreview.note}</div>}
            </div>
          </div>
        )}
      </Modal>

      <div className="mention-anchor">
        <Collapse open={slashVisible} lazy>
          <CommandMenu ref={slashMenuRef} items={slashItems} index={selectedSlashIndex} listId={slashListId}
            disabledMcpCount={disabledMcpCount} microAppEmpty={microAppEmpty}
            onIndex={(i) => { kbScrollRef.current = null; setSlashIndex(i); }} onPick={pickSlashItem}
            onCreateMicroApp={requestCreateMicroApp} onInstallMicroApp={goInstallMicroApp}
            onClose={() => setShowSlash(false)} onManageExtensions={() => {
              setShowSlash(false);
              window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: "extensions" } }));
            }} />
        </Collapse>
      </div>

      {showSkills && filteredSkills.length > 0 && (
        <div className="composer-menu composer-slash" ref={skillMenuRef}>
          <div className="composer-menu-title">技能（$）</div>
          {filteredSkills.map((s, idx) => (
            <button
              key={`s-${s.id}`}
              className={idx === skillIndex ? "active" : ""}
              onMouseEnter={() => { kbScrollRef.current = null; setSkillIndex(idx); }}
              onClick={() => insertSkill(s.name, false)}
            >
              <IconBox size={12} />
              <strong>${s.name}</strong>
              <span>{s.display_name || s.description || ""}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mention-anchor">
        <Collapse open={showAt} lazy>
          <MentionMenu ref={atMenuRef} model={mentions} index={selectedAtIndex} listId={mentionListId}
            onFocusInput={() => setTimeout(() => taRef.current?.focus(), 0)}
            onIndex={(i) => { kbScrollRef.current = null; setAtIndex(i); }} onPick={pickAtItem} onClose={() => setShowAt(false)} />
        </Collapse>
      </div>

      {/* plan-75-332: 原「普通工具审批弹窗」（.approval-overlay 遮罩 + 四按钮卡片）已删除——
          审批改为 ApprovalCard 直接替换输入框主体（见上方渲染分支），
          四个动作（拒绝 / 允许一次 / 本会话始终允许 / 全局始终允许）全部保留。 */}
    </div>
  );
}

/* plan-75-332: 原审批参数视图（APPROVAL_FIELD_LABELS / clipApprovalText / safeJsonText /
 * formatApprovalValue / approvalArgRows / ApprovalArgsView）已随旧遮罩弹窗一并移除——
 * 参数渲染逻辑迁至 ApprovalCard.tsx（与卡片本身放在一起，避免跨文件找同一件事）。 */

/** token 数量格式化（k 单位，去掉多余的 .0）；圆环浮层与旧调用共用的工具函数。 */
function formatK(value: number): string {
  return (Math.max(0, value) / 1000).toFixed(value >= 10000 ? 0 : 1).replace(/\.0$/, "");
}

/** plan-282-1421（第10项）：上下文占用圆环 + 浮层重做。
 *
 * 相对旧实现的改动（对齐参考图 6）：
 *  - **hover/focus 即显示**（不再需要点击）；点击可"钉住"以便移入浮层查看细节；
 *  - **两档信息**：基础态只给「上下文容量 used/window（pct%）」+ 进度条 + 「平均缓存命中率」；
 *    详细态（拿到供应商真实数据：source=api_last 或带 breakdown）才追加实时缓存率、
 *    输入/输出/思考输出拆分与分项 breakdown；
 *  - **压缩中**不再显示文字徽标，圆环自身变旋转加载弧；
 *  - 尺寸迭代：26 → 20px（与其他图标同视觉重量）→ 10px（用户嫌大，缩半）
 *    → **16px（10px 看不清，回调；描边同步 1.5px）**。
 */
function UsageRing({
  pct,
  usage,
  compacting,
}: {
  pct: number;
  usage: UsageDetail | null;
  compacting?: boolean;
}) {
  /** 鼠标在浮层/圆环上时为 true */
  const [hovering, setHovering] = useState(false);
  /** 点击钉住（允许鼠标移入浮层内部滚动查看） */
  const [pinned, setPinned] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const cacheTotals = useChatStore((s) => s.usageCacheTotals);

  const open = (hovering || pinned) && !!usage;

  const color = compacting
    ? "var(--warning)"
    : pct > 80
    ? "var(--error)"
    : pct > 50
    ? "var(--warning)"
    : "var(--success)";

  /** 平均缓存命中率（本任务内累计口径；样本不足时不展示） */
  const avgCacheRate = cacheTotals.samples > 0 && cacheTotals.inputSum > 0
    ? Math.round((cacheTotals.cachedSum / cacheTotals.inputSum) * 100)
    : null;

  // 点击外部关闭"钉住"
  useEffect(() => {
    if (!pinned) return;
    const handler = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setPinned(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [pinned]);

  // 切换会话/收起时复位钉住态
  useEffect(() => {
    if (!usage) setPinned(false);
  }, [usage]);

  return (
    <div
      className="composer-usage-ring-wrap"
      ref={wrapRef}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      <button
        className="composer-usage-ring"
        data-compacting={compacting || undefined}
        aria-label={compacting ? "正在整理上下文" : `上下文占用 ${pct}%`}
        aria-expanded={open}
        onClick={() => setPinned((v) => !v)}
        onFocus={() => setHovering(true)}
        onBlur={() => setHovering(false)}
        type="button"
      >
        {/* 压缩中：圆环变旋转加载弧（替代原"压缩中"文字徽标） */}
        <IconRingProgress
          value={pct / 100}
          size={16}
          strokeWidth={1.5}
          loading={Boolean(compacting)}
          trackColor="var(--border)"
          indicatorColor={color}
        />
      </button>

      {open && usage && (
        <div
          className="usage-pop"
          role="tooltip"
          onMouseEnter={() => setHovering(true)}
          onMouseLeave={() => setHovering(false)}
        >
          {/* ── 基础态：容量 + 百分比 + 进度条 + 平均缓存命中率 ── */}
          <div className="usage-pop-head">
            <span className="usage-pop-title">{compacting ? "正在整理上下文" : "上下文容量"}</span>
            <span className="usage-pop-pct">{pct}%</span>
          </div>
          <div className="usage-pop-bar" aria-hidden>
            <span style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color }} />
          </div>
          <div className="usage-pop-amount">
            {formatK(usage.total)}k / {formatK(usage.context_window)}k
          </div>
          {/* plan-282-0: 标注占用口径——压缩后本地估算覆盖显示时，明确告知用户
              该数字为估算（真实占用以下一次 API 响应为准），避免"压缩后占用很低"
              的误判（实测估算 14.4% 而真实 69%）。 */}
          {usage.source === "est_after_compact" && (
            <div className="usage-pop-row">
              <span className="usage-pop-key">数据来源</span>
              <span className="usage-pop-val">压缩后估算（下次请求校准）</span>
            </div>
          )}
          {usage.source === "est" && (
            <div className="usage-pop-row">
              <span className="usage-pop-key">数据来源</span>
              <span className="usage-pop-val">本地估算</span>
            </div>
          )}
          <div className="usage-pop-row">
            <span className="usage-pop-key">平均缓存命中率</span>
            <span className="usage-pop-val">{avgCacheRate == null ? "—" : `${avgCacheRate}%`}</span>
          </div>
          {/* plan-282-1434（B3）：浮层瘦身——删除实时缓存命中率、缓存命中、输出、思考输出、
               模型、数据来源与占用构成明细。这些信息要么与"上下文容量"主题无关，
               要么在任务执行之外并不可得；保留的三项（容量/百分比+进度条/平均缓存命中率）
               已能回答"窗口还剩多少、缓存省了多少"这两个核心问题。 */}
        </div>
      )}
    </div>
  );
}

/** 直接替换输入框的向导式提问卡片组件（对齐参考图 paste-20260829121505.png） */
/** v36 紧急修复：模型可能把选择题选项写成 [{label, description}] 对象数组（工具 schema 要求 string[]）。
 *  对象被当作 React 子元素渲染会直接抛 React #31「Objects are not valid as a React child」整页崩溃。
 *  这里统一压成展示文本：label — description（缺 label 用 description，其余 JSON 化兜底）。 */
function normalizeQuestionOption(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const pick = (keys: string[]): string => {
      for (const k of keys) {
        const v = rec[k];
        if (typeof v === "string" && v.trim()) return v.trim();
      }
      return "";
    };
    const label = pick(["label", "text", "title", "value", "name"]);
    const desc = pick(["description", "desc", "detail", "hint"]);
    if (label && desc) return `${label} — ${desc}`;
    if (label || desc) return label || desc;
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  return String(raw ?? "");
}

/** 原生支持 field-sizing 时，自定义回答的高度完全由内容驱动（见 .question-wizard-custom-input），
 *  输入、切题清空、返回上一题恢复多行答案都由浏览器自动撑高 / 回落，不再依赖 JS 测高的执行时机。
 *  Electron 44（Chromium 142）支持；不支持的环境仍走下面的 JS 兜底。 */
const supportsFieldSizing =
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

function QuestionWizardBox({
  approvalId,
  detail,
  onCancel,
  onSubmit,
}: {
  /** plan-238-1188: 作答草稿在 store 中按 approvalId 键控，必须显式传入。 */
  approvalId: string;
  detail: Record<string, unknown>;
  onCancel: () => void;
  onSubmit: (answers: QuestionAnswers, files: QuestionAttachments) => boolean;
}) {
  const draft = useQuestionDrafts((state) => state[approvalId]) ?? emptyQuestionDraft;
  const sessionId = useScoped("currentSessionId");
  const { answers, uploading, submitting, error } = draft;
  const stepIndex = draft.step;
  const questionKey = String(stepIndex);
  const customText = draft.custom[questionKey] ?? "";
  const files = draft.files[questionKey] ?? [];
  const customInputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const wizardRef = useRef<HTMLDivElement>(null);
  const setCustomText = (text: string) => updateQuestionDraft(approvalId, (current) => ({
    custom: { ...current.custom, [questionKey]: text }, error: "",
  }));
  const addFiles = async (selected: File[]) => {
    if (!selected.length || submitting) return;
    updateQuestionDraft(approvalId, (current) => ({ uploading: current.uploading + 1, error: "" }));
    const { uploaded, failures } = await uploadComposerFiles(selected);
    if (!useQuestionDrafts.getState()[approvalId]) return;
    updateQuestionDraft(approvalId, (current) => ({
      files: { ...current.files, [questionKey]: [...(current.files[questionKey] ?? []), ...uploaded] },
      uploading: current.uploading - 1,
      ...(failures.length ? { error: failures.join("；") } : {}),
    }));
  };
  // plan-278-1391: 选项浮窗——单行截断的长选项在悬停/键盘聚焦时完整展示。
  const [optTip, setOptTip] = useState<
    { text: string; top: number; left: number; maxWidth: number; placement: "top" | "bottom" } | null
  >(null);

  /** 仅当选项文本确实被单行截断时才弹浮窗（短选项不打扰）。 */
  const showOptTip = (
    e: React.MouseEvent<HTMLButtonElement> | React.FocusEvent<HTMLButtonElement>,
    text: string,
  ) => {
    const btn = e.currentTarget;
    const span = btn.querySelector<HTMLElement>(".question-wizard-opt-text");
    const el = span ?? btn;
    if (el.scrollWidth <= el.clientWidth + 1) {
      setOptTip(null);
      return;
    }
    const r = btn.getBoundingClientRect();
    const maxWidth = Math.min(560, Math.max(180, window.innerWidth * 0.9));
    // 粗略估算高度用于决定向上/向下翻转（真实高度由 CSS max-height + 滚动兜底）
    const estH = Math.min(240, Math.ceil(text.length / 42) * 18 + 18);
    const spaceBelow = window.innerHeight - r.bottom - 8;
    const placement: "top" | "bottom" =
      spaceBelow < estH && r.top - 8 - estH > 0 ? "top" : "bottom";
    const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - maxWidth - 8));
    setOptTip({
      text,
      top: placement === "top" ? r.top - 6 : r.bottom + 6,
      left,
      maxWidth,
      placement,
    });
  };
  const hideOptTip = () => setOptTip(null);

  const writeDraft = (next: { stepIndex: number; answers: Record<string, QuestionAnswer> }) => {
    updateQuestionDraft(approvalId, () => ({ step: next.stepIndex, answers: next.answers }));
  };

  const questions = (Array.isArray(detail.questions) ? detail.questions : []) as Array<{
    question?: unknown;
    options?: unknown;
    allow_custom?: unknown;
    multiple?: unknown;
  }>;
  const total = questions.length;
  const currentQ = questions[stepIndex] ?? {};
  // v36 紧急修复：选项统一归一化为文本——模型曾把 options 写成 [{label, description}] 对象，
  // 直接渲染对象会抛 React #31 把整个应用打成错误页。
  const currentOptions = Array.isArray(currentQ.options)
    ? (currentQ.options as unknown[]).map(normalizeQuestionOption)
    : [];
  const allowCustom = currentQ.allow_custom !== false;
  /** 多选题：ta3 官方 schema 用 multiple 表达「可同时选多个」，其他供应商也可能写 multiSelect */
  const multiple = currentQ.multiple === true || currentQ.multiple === "true"
    || (currentQ as { multiSelect?: unknown }).multiSelect === true;
  /** 是否渲染自定义输入行：
   *  1) 多选题始终保留一行「补充自定义输入」（勾选项之外还能自己写）；
   *  2) 模型只提开放式问题、不给选项时也必须有输入行——否则选项区整块不渲染，
   *     卡片只剩「忽略」可用（用户实测）。 */
  const showCustom = allowCustom || currentOptions.length === 0;
  /** 当前题已存的答案：单选/自定义输入是字符串，多选是「勾选选项 + 自定义补充」的数组 */
  const rawAnswer = answers[String(stepIndex)];
  const answerList = Array.isArray(rawAnswer)
    ? rawAnswer.map((x) => String(x ?? "")).filter((x) => x.trim() !== "")
    : typeof rawAnswer === "string" && rawAnswer !== "" ? [rawAnswer] : [];
  /** 已勾选的选项——按选项原始顺序排列，勾选/回填的位置都稳定 */
  const pickedOptions = currentOptions.filter((opt) => answerList.includes(opt));
  /** 答案里的自定义补充（不在选项内的文本） */
  const answerCustom = customText;
  /** 单选等价物：选中项或自定义文本（多选态下不参与导航） */
  const currentAnswer = multiple ? "" : (answerList[0] ?? "");

  /** 自定义回答高度随内容自适应（上限见 CSS 的 max-height）。
   *  原生支持 field-sizing（见 supportsFieldSizing）时高度由浏览器按内容算，这里直接跳过；
   *  兜底分支按「当前文本 + 题号」重算：此前内联 height 只在 onChange 写入，
   *  切到下一题文本被清空后高度仍是上一题的多行值（用户反馈「换题不回落为 1 行」）。 */
  useLayoutEffect(() => {
    if (supportsFieldSizing) return;
    const el = customInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [customText, stepIndex, showCustom]);

  /** 键盘高亮项下标：0..选项数-1 为选项，紧随其后的一行为自定义回答（无自定义行时不会落到它上） */
  const customIdx = currentOptions.length;
  const optionCount = currentOptions.length + (showCustom ? 1 : 0);
  /** 切题时的高亮落点：该题已有答案则落在答案上（回到上一题可直接回车确认原答案），否则第一项 */
  const initialKbIndex = (): number => {
    if (multiple) {
      const pickedIdx = currentOptions.findIndex((opt) => pickedOptions.includes(opt));
      if (pickedIdx >= 0) return pickedIdx;
      return answerCustom && showCustom ? customIdx : 0;
    }
    const i = currentOptions.indexOf(currentAnswer);
    if (i >= 0) return i;
    return currentAnswer && showCustom ? customIdx : 0;
  };
  /** 高亮状态记下「在哪一题、停在哪一项」：题号一变就回到该题的默认落点。
   *  这里用派生而不是 effect 重置——切题（如点「上一题」）后紧跟的按键，不能读到还没重置的旧下标。 */
  const [kbState, setKbState] = useState<{ step: number; idx: number } | null>(null);
  const kbIndex = kbState && kbState.step === stepIndex ? kbState.idx : initialKbIndex();
  const setKbIndex = (idx: number) => setKbState({ step: stepIndex, idx });

  /** 多选答案：按选项原始顺序收集勾选项，自定义补充追加在末尾（空串不入列） */
  const buildMultiAnswer = (picked: string[], custom: string): string[] => {
    const ordered = currentOptions.filter((opt) => picked.includes(opt));
    const extra = custom.trim();
    return extra ? [...ordered, extra] : ordered;
  };
  /** 当前题是否已有可提交的答案：单选看选中项或自定义文本，多选看勾选项与自定义补充 */
  const hasAnswer = files.length > 0 || (multiple
    ? pickedOptions.length > 0 || customText.trim() !== ""
    : !!(customText.trim() || currentAnswer));
  /** 提交一题：末题提交回答，其余跳到下一题（提交成功路径会清空草稿） */
  const commitAnswer = (value: QuestionAnswer) => {
    const current = useQuestionDrafts.getState()[approvalId] ?? emptyQuestionDraft;
    if (current.uploading || current.submitting) return;
    const updated = { ...current.answers, [questionKey]: value };
    if (stepIndex < total - 1) {
      writeDraft({ stepIndex: stepIndex + 1, answers: updated });
      return;
    }
    const missing = questions.findIndex((_, index) => {
      const key = String(index);
      const answer = updated[key];
      return !current.files[key]?.length && !(Array.isArray(answer) ? answer.length : answer?.trim());
    });
    if (missing >= 0) {
      writeDraft({ stepIndex: missing, answers: updated });
      return;
    }
    writeDraft({ stepIndex, answers: updated });
    startQuestionSubmission(approvalId);
    if (!onSubmit(updated, current.files)) {
      rejectQuestionSubmission(approvalId, "会话连接尚未恢复，请稍后重试。");
    }
  };

  const handlePickOption = (opt: string) => {
    if (submitting || uploading > 0) return;
    // 多选：只切换勾选、不跳题——用户还要继续勾其它项或补充自定义输入，由底栏按钮提交
    if (multiple) {
      const picked = pickedOptions.includes(opt)
        ? pickedOptions.filter((x) => x !== opt)
        : [...pickedOptions, opt];
      writeDraft({ stepIndex, answers: { ...answers, [String(stepIndex)]: buildMultiAnswer(picked, customText) } });
      return;
    }
    if (files.length > 0) {
      setCustomText("");
      writeDraft({ stepIndex, answers: { ...answers, [questionKey]: opt } });
      return;
    }
    setCustomText("");
    commitAnswer(opt);
  };

  const handleNextCustom = () => {
    if (multiple) {
      if (!hasAnswer) return;
      commitAnswer(buildMultiAnswer(pickedOptions, customText));
      return;
    }
    const text = customText.trim() || currentAnswer;
    if (!text && !files.length) return;
    commitAnswer(text);
  };

  /** 键盘：Tab / Shift+Tab、↑↓ 切换高亮项，回车确认高亮项（与底部「上下键切换 · 回车确认」一致）。
   *  只在焦点落在页面本身或卡片内时接管；焦点在侧栏输入框、设置页、弹窗等处时不抢按键。
   *  挂到 window 上：提问卡出现后不必先点一下卡片，键盘即可操作。 */
  const kbHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  kbHandlerRef.current = (e: KeyboardEvent) => {
    const ae = document.activeElement;
    if (ae && ae !== document.body && !wizardRef.current?.contains(ae)) return;
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || optionCount === 0) return;
    if (ae?.closest("[data-question-control]") || (e.key === "Tab" && ae !== document.body)) return;
    // 自定义回答已含换行：上下键交给光标在多行文本内移动，不抢占选项导航
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && ae === customInputRef.current && customText.includes("\n")) return;
    const hl = questionEnterIndex(kbIndex, optionCount, customIdx, ae === customInputRef.current);
    if (e.key === "Tab" || e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const back = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey);
      const nextIdx = back ? (hl - 1 + optionCount) % optionCount : (hl + 1) % optionCount;
      setKbIndex(nextIdx);
      // plan-20261105-question-custom：离开输入行时释放焦点，让显式导航后的回车仍能选择选项。
      if (nextIdx !== customIdx && ae === customInputRef.current) customInputRef.current?.blur();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (e.repeat) return; // 按住回车的自动重复不连续确认多道题
      if (hl < customIdx) {
        handlePickOption(currentOptions[hl]);
      } else if (multiple ? hasAnswer : (files.length > 0 || customText.trim())) {
        // 多选：停在自定义行回车即提交（勾选项 + 自定义补充）；单选沿用「有输入才提交」
        handleNextCustom();
      } else {
        // 自定义行还没有输入：回车只把焦点交给输入框，不替用户确认别处的答案
        customInputRef.current?.focus();
      }
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => kbHandlerRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const taskTag = String(detail.task_tag || detail.agent_name || "问答偏好");

  return (
    <div className="composer-question-wizard" ref={wizardRef}
      onDragOver={(event) => {
        if (!showCustom || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!showCustom) return;
        const dropped = splitDroppedEntries(event.dataTransfer);
        if (dropped.dirs.length) {
          updateQuestionDraft(approvalId, () => ({ error: "请选择文件作为回答附件。" }));
        }
        void addFiles(dropped.files);
      }}>
      <div className="question-wizard-header">
        <div className="question-wizard-title-group">
          <span className="question-wizard-tag">{taskTag}</span>
          <Tooltip content={String(currentQ.question ?? "")}>
            <span className="question-wizard-title-text">
              {String(currentQ.question ?? "请确认执行偏好")}
            </span>
          </Tooltip>
        </div>
        <div className="question-wizard-pager">
          {/* 题型标注：多选题（ta3 官方 multiple）与单选在交互上完全不同，卡片必须自带说明 */}
          <span className={`question-wizard-mode${multiple ? " is-multiple" : ""}`}>
            {currentOptions.length ? (multiple ? "多选" : "单选") : "开放题"}
          </span>
          <Tooltip content="上一题">
            <button
              type="button"
              className="question-wizard-pager-btn"
              data-question-control
              disabled={submitting || stepIndex === 0}
              onClick={() => writeDraft({ stepIndex: Math.max(0, stepIndex - 1), answers })}
              aria-label="上一题"
            >
              <IconChevronLeft size={13} />
            </button>
          </Tooltip>
          <span>
            {stepIndex + 1}/{total}
          </span>
          <Tooltip content="下一题">
            <button
              type="button"
              className="question-wizard-pager-btn"
              data-question-control
              disabled={submitting || stepIndex >= total - 1}
              onClick={() => writeDraft({ stepIndex: Math.min(total - 1, stepIndex + 1), answers })}
              aria-label="下一题"
            >
              <IconChevronRight size={13} />
            </button>
          </Tooltip>
        </div>
      </div>

      {(currentOptions.length > 0 || showCustom) && (
        <div className="question-wizard-options" data-multiple={multiple ? "true" : undefined}>
          {currentOptions.map((opt, optIdx) => {
            const isSelected = multiple ? pickedOptions.includes(opt) : currentAnswer === opt;
            return (
              // S16（plan-41-197）：移除原生 title——它与自定义浮窗（showOptTip）同时出现，
              // 聚焦/悬停时会叠两个提示框（用户反馈“两处展示浮窗”）。
              <button
                key={opt}
                type="button"
                className={`question-wizard-opt-btn${isSelected ? " selected" : ""}${kbIndex === optIdx ? " is-kb" : ""}`}
                onClick={() => handlePickOption(opt)}
                disabled={submitting || uploading > 0}
                aria-pressed={multiple ? isSelected : undefined}
                onMouseEnter={(e) => showOptTip(e, opt)}
                onMouseLeave={hideOptTip}
                onFocus={(e) => showOptTip(e, opt)}
                onBlur={hideOptTip}
              >
                <span className="question-wizard-opt-num">{optIdx + 1}.</span>
                <span className="question-wizard-opt-text">{opt}</span>
                {/* 多选：右侧固定槽位的勾选标记（槽位常驻，切换不抖） */}
                {multiple && (
                  <span className="question-wizard-opt-check" aria-hidden="true">
                    {isSelected && <IconCheck size={11} />}
                  </span>
                )}
              </button>
            );
          })}

          {showCustom && (
            <div className={`question-wizard-custom-row${kbIndex === customIdx ? " is-kb" : ""}`}>
              {/* plan-20261118-question-answer-layout：附件和正文共用边界，切题时按题更新折叠内容。 */}
              <Collapse key={questionKey} open={files.length > 0 || uploading > 0} lazy className="question-wizard-attachments">
                <ComposerAttachments files={files} sessionId={sessionId} uploading={uploading > 0}
                  onRemove={submitting ? undefined : (index) => updateQuestionDraft(approvalId, (current) => ({
                    files: { ...current.files, [questionKey]: (current.files[questionKey] ?? []).filter((_, i) => i !== index) },
                    error: "",
                  }))} />
              </Collapse>
              <div className="question-wizard-custom-line">
                <label className="question-wizard-custom-editor">
                  {currentOptions.length > 0 && (
                    <span className="question-wizard-opt-num" aria-hidden="true">{currentOptions.length + 1}.</span>
                  )}
                  <textarea
                    ref={customInputRef}
                    className="question-wizard-custom-input"
                    rows={1}
                    aria-label="自定义回答"
                    placeholder={currentOptions.length === 0 ? "输入回答" : multiple ? "补充说明" : "输入自定义回答"}
                    value={customText}
                    disabled={submitting}
                    onPaste={(event) => {
                      const pasted = getPastedFiles(event.clipboardData);
                      if (pasted.length) {
                        event.preventDefault();
                        event.stopPropagation();
                        void addFiles(pasted);
                      }
                    }}
                    onChange={(e) => {
                      const text = e.target.value;
                      setCustomText(text);
                      writeDraft({ stepIndex, answers: {
                        ...answers, [questionKey]: multiple ? buildMultiAnswer(pickedOptions, text) : text,
                      } });
                      setKbIndex(customIdx);
                    }}
                    onFocus={() => setKbIndex(customIdx)}
                  />
                </label>
                <Tooltip content="添加回答附件">
                  <Button type="button" variant="ghost" size="xs" iconOnly data-question-control
                    icon={<IconPaperclip size={14} />} aria-label="添加回答附件" disabled={submitting}
                    onClick={() => fileInputRef.current?.click()} />
                </Tooltip>
              </div>
              <input ref={fileInputRef} type="file" multiple hidden
                onChange={(event) => {
                  const selected = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  void addFiles(selected);
                }} />
            </div>
          )}
        </div>
      )}
      {error && <div className="question-wizard-error" role="alert">{error}</div>}

      <div className="question-wizard-footer">
        <div className="question-wizard-hint">
          <span>{currentOptions.length > 0 ? (multiple ? "上下键切换 · 回车勾选" : "上下键切换 · 回车确认") : "回车确认"}</span>
          {showCustom && <span>Shift+回车换行</span>}
        </div>
        <div className="question-wizard-actions">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCancel}
            disabled={submitting}
            data-question-control
          >
            忽略
          </Button>
          {/* plan-20261020-pts：原借用计划卡私有按钮类 .plan-inline-confirm（已随计划卡重做删除），改用统一按钮 */}
          <Button
            variant="primary"
            size="sm"
            onClick={handleNextCustom}
            disabled={!hasAnswer || uploading > 0 || submitting}
            loading={submitting}
            data-question-control
          >
            {stepIndex < total - 1 ? "继续" : "提交回答"}
          </Button>
        </div>
      </div>
      {/* plan-278-1391: 选项全文浮窗（portal 到 body，避免被输入框容器裁剪） */}
      {optTip && createPortal(
        <div
          className="question-wizard-opt-tooltip"
          role="tooltip"
          style={{
            top: optTip.top,
            left: optTip.left,
            maxWidth: optTip.maxWidth,
            transform: optTip.placement === "top" ? "translateY(-100%)" : undefined,
          }}
        >
          {optTip.text}
        </div>,
        document.body,
      )}
    </div>
  );
}
