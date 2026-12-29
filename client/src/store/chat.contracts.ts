import type { StoreApi } from "zustand";
import type {
    ArtifactOut, AttachmentInfo, ComposerRefOut, FileChangeOut, MergeReportOut,
    MessageOut, ModelOut, ProjectOut, ProviderOut, RollbackAffected, RollbackConflict, RollbackPreviewFile,
    SessionOut, TaskOut, TaskSuggestionOut, TurnOut,
  } from "../api/client";
import { type QuestionAttachments } from "./questionDrafts";
import type { MessageDelivery } from "../components/composer/queueDelivery";
import type { CompactSummaryPayload } from "@chatcoder/shared/events";
import {
    type ApprovalExplainState, type ApprovalQueueItem, type BrowserRef, type PlanCardInfo, type QueuedInput,
    type RevertFilesOutcome, type RunningToolResult, type SessionSlice, type SubagentMeta, type TodoItem,
    type UsageCacheTotals, type UsageDetail,
  } from "./chat.models";

interface ChatState {
  projects: ProjectOut[];
  sessions: SessionOut[];
  models: ModelOut[];
  providers: ProviderOut[];
  currentProjectId: number | null;
  currentSessionId: number | null;
  /** v2.2 分桶：按 sessionId 隔离的会话状态（切换零重载 + 状态不串）。 */
  sessionState: Record<number, SessionSlice>;
  /** 当前会话全部消息（含 turn_id，供 timeline 分组）。 */
  messages: MessageOut[];
  turns: TurnOut[];
  tasks: TaskOut[];
  /** v12: 当前会话产物聚合（Artifact 表，含 title/summary/files）。 */
  artifacts: ArtifactOut[];
  /** plan-20261120-non-tool-capture：撤销/回滚后强制通知摘要面板重拉产物清单。 */
  productsRefreshTick: number;
  /** 当前正在运行的 turnId（无则 null）。 */
  runningTurnId: number | null;
  isRunning: boolean;
  /** plan-723-3029 R3：缓存快照里「离开该会话那一刻可能在跑」的 turn id——**只服务行为口**
   *  （发送排队 / 停止按钮 / 心跳兜底 / cancelTurn），绝不参与任何渲染态。
   *  背景：_sliceToView 把 runningTurnId / isRunning 复位成空（否则进入会话首帧用陈旧运行态点亮
   *  工具汇总行的扫光），但这两个字段同时是「行为开关」，复位后到 refreshTurns() 返回前有一个
   *  listTurns RTT 的空窗：这期间后端可能真的还有 turn 在跑，行为口若按「空闲」处理就会双发
   *  （后端 create_turn 无会话级并发守卫）、停止键退化成发送键、cancelTurn 直接 return。
   *  于是把快照当时的 turn id 挪到这里：渲染继续只认真实运行态，行为口按「可能在跑」保守处理。
   *  清空时机：refreshTurns 写入真实运行态、WS turn.started、cancelTurn 成功、轮次终态收尾、切会话复位。 */
  runtimeHintTurnId: number | null;
  /** 中断后可续跑的 turn（status=interrupted）。 */
  interruptedTurnId: number | null;
  /** 流式文本缓冲：agentId -> 文本（token.delta 累积）。 */
  streamingBuffers: Record<number, string>;
  /** 思考缓冲：agentId -> 思考文本。 */
  thinkingBuffers: Record<number, string>;
  /** 上下文占用（最新 usage.update）。 */
  usage: UsageDetail | null;
  /** plan-282-1421（第10项）：会话累计缓存统计（"平均缓存命中率"数据源）。
   *  每次 usage.update（主代理）累加 input/cached，样本数用于判断是否值得展示。 */
  usageCacheTotals: UsageCacheTotals;
  /** v6.5: 是否正在压缩上下文（用于页面反馈）。 */
  isCompacting: boolean;
  /** v35: turn 级瞬态状态提示（重试/恢复），来自 turn.status 广播，不落库；null=无。 */
  turnStatus: string | null;
  /** v30: 压缩进度信息（compact.started 载荷）。v42: 消息流不再渲染统计卡片，
   *  仅保留事件状态（保留字段以便后续面板复用/回归，不再抛给消息流尾部）。 */
  compactingInfo: { usedTokens?: number; contextWindow?: number; ratio?: number } | null;
  /** v30: 最近一次压缩结果（compact.summary 载荷，压缩完成后消息流渲染摘要卡）。 */
  lastCompact: CompactSummaryPayload | null;
  /** 待审批请求（队首）。 */
  pendingApproval: { approvalId: string; detail: Record<string, unknown> } | null;
  /** 待审批队列：并行子代理可能同时请求审批，前一个未作答时后一个入队而不是覆盖它（否则前者无人应答、超时失败）。 */
  approvalQueue: ApprovalQueueItem[];
  /** plan-75-332: 审批卡「解释」状态（骨架 → 流式填充），按 approvalId 键控。
   *  生命周期：explainApproval 置 loading → delta 累加 → done/error 终态 →
   *  approval.request / approval.response / respondApproval / cancelTurn 清空。 */
  approvalExplain: ApprovalExplainState | null;
  /** 回滚/撤销后回填输入框的草稿（v40 按 key 隔离：key="home"|"new"|sessionId，
   * 仅 draftKey 匹配的 Composer 实例消费一次，避免跨会话/首页串扰）。 */
  composerBackfill: {
    key: string; text: string; attachments: AttachmentInfo[];
    /** 引用是追加，区别于撤销回填；右栏引用还需要显露主输入区。 */
    quoteSource?: "right-panel" | "workflow-card";
    /** S16（plan-41-197）：撤回回填的引用 chips（@文件 / $技能 / 连接器 / 插件）。
     *  此前只回填正文与附件，撤回后引用样式丢失（用户反馈）。 */
    refs?: Array<{ kind: string; value: string; label: string }>;
  } | null;
  /** 浏览器标注/截图贴条列表。 */
  composerBrowserRefs: BrowserRef[];
  /** v6/v38: 计划确认状态（方案文档生成后等待确认，含任务标题、归属 turnId 与文档路径）。 */
  pendingPlan: { task: string; turnId?: number; planDocPath?: string } | null;
  /** v7: /plan 待确认的 plan turn（旧兼容字段）。 */
  pendingPlanTurn: { turnId: number; task: string } | null;
  /** 计划卡片按 turnId 持久化字典：按时间线固定展示，执行与完成后不消失 */
  plansByTurn: Record<number, PlanCardInfo>;
  /** v6: 已审查的产物文件（path -> true），用于审查清单展示。 */
  reviewedFiles: Record<string, boolean>;
  /** v9: 回滚确认弹窗数据（点击回滚先预览，确认后执行）。v12: 含连带影响统计。 */
  rollbackPending: { turnId: number; files: RollbackPreviewFile[]; conflicts: RollbackConflict[]; affected: RollbackAffected } | null;
  /** v11: turn 完成后的变更审核清单缓存（turnId -> FileChangeOut[]）。 */
  turnChanges: Record<number, FileChangeOut[]>;
  /** plan-20261026-round-changes：变更清单缓存对应的整组签名（基底轮键 -> `[基底轮, ...续跑轮]`）。
   *  与 turnChanges 同生命周期：缓存失效时必须一并清掉，否则卡片会误判「已加载最新」。 */
  turnChangesSig: Record<number, string>;
  /** plan-20261018-turn-changes: 撤销顺序锁——本会话当前唯一允许撤销文件改动的 turn。
   *  后端按 rollback_writes 实际残留计算；非该值的轮次卡片撤销按钮禁用。 */
  latestChangeTurnId: number | null;
  /** plan-20261018-turn-changes-fix: 锁是否已成功拉取过。
   *  `latestChangeTurnId === null` 有两种含义——「还没拉到」（切会话瞬间 / 请求失败）与
   *  「后端确实没有可撤销的轮次」；卡片需要区分，否则会把加载态误报成「有更新轮次未撤销」。 */
  revertLockLoaded: boolean;
  /** v15: 当前 turn 模型自主维护的执行清单（todo.updated 事件）。 */
  todos: TodoItem[] | null;
  /** plan-20261023-ownerfix：清单归属的会话 id（事件到达时记录）。切会话后若与
   *  currentSessionId 不一致，进度模块忽略它，避免右侧「进程」显示上一个会话的清单。 */
  todosSessionId: number | null;
  /** plan-282-1492: 清单所属 turnId（todo.updated 载荷）——清单是否仍"活着"靠它判定。 */
  todosTurnId: number | null;
  /** 续接清单：上一轮未完成、本轮模型尚未更新的清单（显示为「待续接」，不当作本轮进度） */
  todosCarried: boolean;
  /** v15: 清单是否已持久化到任务区块（已持久化时由任务卡片展示，内嵌卡片隐藏）。 */
  todoPersisted: boolean;
  /** v15: 子代理实时活动（agentId -> 最新工具调用摘要，来自 tool.call 事件）。 */
  agentActivity: Record<number, string>;
  /** v7(B): 运行中命令/工具的实时输出（call_key -> 累积文本，来自 tool.output 事件） */
  runningToolOutput: Record<string, string>;
  /** v7(H): 运行中工具结果实时视图（call_key -> 摘要，来自 tool.result 事件，含 change_stat） */
  runningToolResults: Record<string, RunningToolResult>;
  /** v19: 子代理元信息（agentId -> 名称/turn/任务/状态）——消息流子代理卡片数据源。 */
  subagentMeta: Record<number, SubagentMeta>;
  /** plan-20261116-subagent-live-stats：子代理运行期累计 token（agentId -> 累计值）。
   *  后端 task.token_usage 只在子代理收尾（_finish_done → _sync_task）才写入，
   *  运行期 REST 恒返回 0，面板头部只能等跑完才显示。这里按每步 usage.update
   *  （agent_kind=sub，prompt+completion）在前端累加，口径与后端 total_tokens 一致。
   *  agentId 是全局自增主键，跨会话不会撞键，因此不随会话切片保存/恢复。 */
  subagentTokens: Record<number, number>;
  /** v39: 后台子代理运行数（>0 且主 turn 未运行时显示「等待子代理结束…」并保持会话转圈）。 */
  pendingSubagents: number;
  /** v19: 子代理线程消息桶（threadId=agentId -> 落库消息），右面板完整会话数据源。 */
  subagentMessages: Record<number, MessageOut[]>;
  /** v19: 子代理流式缓冲（threadId -> 文本/思考），主消息流不再混入子代理内容。 */
  subagentStreams: Record<number, string>;
  subagentThinking: Record<number, string>;
  /** v19: 拉取会话子代理列表（REST 重建卡片，历史会话可用）。 */
  loadSessionSubagents: () => Promise<void>;
  /** v2.2: 消息流滚动目标（任务卡步骤点击穿透 / turn 导航）。 */
  scrollTarget: { threadId?: number; turnId?: number } | null;
  /** v18: 全局最近选择的思考深度档位（空态首页选择跨入会话后由 ComposerBox 承接）。 */
  lastReasoningEffort: string | null;
  /** plan-546: 全局最近使用的模型 id（新空态首页默认模型 = 最近一次会话/首页所用模型）。 */
  lastModelId: number | null;
  /** v2.2 (对齐 zcode 3.8): 输入队列——运行中发送的消息排队，turn 完成后自动续发。 */
  queuedInputs: QueuedInput[];
  loading: boolean;
  /** plan-387-1825 C3：正在加载一个**尚未缓存**的会话（switchSession 的首次加载路径）。
   *  与 `loading` 分开：`loading` 是 loadBootstrap（首屏拉项目/会话列表）语义，
   *  且全客户端无消费点；切会话时消息流已清空成空态、界面会闪一次
   *  「选择或创建会话」文案。本字段专供消息流骨架屏消费。
   *  缓存命中路径**不置位**，保证零闪烁直接显示旧内容。 */
  sessionLoading: boolean;
  /** 系统级错误（后端连接失败 / 启动加载失败 / 配置读写失败）→ 右上角 Toast。
   *  任务执行/会话运行类错误不得写这里（plan-308-1542 需求1）：它们只进 flowError。 */
  error: string | null;
  /** 任务执行/会话运行类错误 → **只**在消息流末尾渲染错误卡（不弹右上角 Toast）。
   *  来源：sendTurn 失败、turn.failed、计划确认失败、重试/回滚/审查失败等。 */
  flowError: {
    text: string; turnId: number | null; at: number; recovery?: "home-draft";
    retrySource?: import("../../../frontend/src/core/failedReply").FailedReply;
  } | null;
  /** plan-41-228：已被末尾错误卡「关闭」的 turn——该 turn 内落的 ERROR 消息不再渲染，
   *  避免同一条错误关闭后又以另一种样式冒出来。内存态：切换会话 / 刷新即清空。 */
  hiddenTurnErrors: number[];
  /** plan-308-1542 需求3-A：AI 自动合并的实时进度（merge.progress 广播累积）。
   *  仅在合并弹窗内渲染（像消息流一样实时追加行），done 时带汇总报告。 */
  mergeProgress: {
    mergeId: string | null;
    running: boolean;
    lines: Array<{ phase: string; text: string; at: number; ok?: boolean | null; path?: string | null; tool?: string | null }>;
    report: MergeReportOut | null;
  } | null;
  wsConnected: boolean;
  /** plan-156-619 S5：主会话 id → 其下子会话列表（左栏子会话行的数据源）。
   *  `list_sessions` 会过滤掉 side_parent_id 非空的会话，因此子会话必须单独拉取；
   *  WS 只做增量（session.updated 等），刷新后由本桶重建。
   *  plan-549-2281：子会话创建已下线，桶里只有历史存量。 */
  subsessionsByParent: Record<number, SessionOut[]>;
  /** plan-156-619 S10：当前会话待处理的后续任务建议（消息流底部卡片数据源）。
   *  取消（dismiss）后由后端置 dismissed 并移除本地状态，刷新不会复活。 */
  pendingSuggestion: TaskSuggestionOut | null;
  /** plan-278-1391: 添加同路径已归档项目时的提示（前端弹「恢复并打开」确认框）。 */
  archivedProjectPrompt: { projectId: number; name: string; path: string } | null;

  // 动作
  loadBootstrap: () => Promise<void>;
  /** plan-156-620：一次请求重建全部子会话桶（启动 / 重连时调用）。
   *  plan-549-2281：子会话创建已下线，这里只服务「历史子会话仍然可见可打开」。 */
  loadSubsessionIndex: () => Promise<void>;
  /** plan-156-619 S10：拉取当前会话的建议（切换会话 / 刷新后重建卡片）。 */
  loadSuggestion: (sessionId: number) => Promise<void>;
  /** plan-156-619 S10：取消建议（后端置 dismissed，本地清空）。 */
  dismissSuggestion: () => Promise<void>;
  /** plan-560-2311 E4：接受建议后在当前会话开新一轮，并统一收尾运行态与消息刷新。
   *  只返回结果，**不清 pendingSuggestion**——卡片等刷新完成后再自行移除，
   *  这样刷新失败导致的错误信息仍写在挂载中的组件上。 */
  acceptSuggestion: (suggestionId: number) => Promise<{ ok: boolean; error?: string; stale?: boolean }>;
  loadModels: () => Promise<void>;
  createProject: (path: string, name?: string, look?: { icon?: string | null; color?: string | null }) => Promise<ProjectOut | null>;
  /** plan-20261009-ui U1：编辑项目名称 / 外观（项目弹窗编辑模式） */
  updateProjectLook: (id: number, patch: { name?: string; icon?: string | null; color?: string | null }) => Promise<boolean>;
  /** plan-278-1391: 恢复被归档项目并选中（确认「恢复并打开」后调用）。 */
  restoreArchivedProject: (projectId: number) => Promise<void>;
  /** plan-278-1391: 关闭归档项目提示（用户取消）。 */
  dismissArchivedProjectPrompt: () => void;
  selectProject: (projectId: number) => Promise<void>;
  createSession: (projectId: number, title?: string, opts?: { model_id?: number | null; permission_mode?: string; approval_mode?: string; reasoning_effort?: string | null; goal_text?: string | null }) => Promise<number | null>;
  switchSession: (sessionId: number, fromHist?: boolean) => Promise<void>;
  /** 会话前进/后退历史（侧栏 logo 区与折叠态标题栏共用，zcode 顶部导航箭头） */
  sessionHist: number[];
  sessionHistIdx: number;
  histGo: (dir: -1 | 1) => void;
  deleteSession: (sessionId: number) => Promise<void>;
  /** plan-20261025-shell（需求 8）：归档会话；归档的是当前会话时自动回退（成功返回 true） */
  archiveSession: (sessionId: number) => Promise<boolean>;
  renameSession: (sessionId: number, title: string) => Promise<void>;
  forkingSessions: Record<number, boolean>;
  sessionLoadError: boolean;
  forkSession: (sessionId: number) => Promise<void>;
/** plan-547: 返回新 turn id（null=未创建，如运行中入队/发送失败），供队列续发失败回队判断。
 *  plan-20261120-queue-message-mode：delivery="immediate" 时在运行中直接注入当前 turn；默认 "queue" 入队。 */
sendTurn: (content: string, attachments?: Record<string, unknown>[], reasoningEffort?: string, mode?: string | null, modelId?: number | null, refs?: ComposerRefOut[], delivery?: MessageDelivery, queued?:()=>void, uncertain?:()=>void) => Promise<number | null>;
cancelTurn: () => Promise<void>;
  /** 停止按钮的全量停止：中断主代理（连带子代理）、后台子代理与运行中的工作流（暂停保留进度） */
  stopSessionExecution: () => Promise<void>;
  forceStop: () => Promise<void>;
resumeTurn: () => Promise<void>;
  /** 返回是否回滚成功；失败时错误已写入 error，调用方可据此重新预览 */
  rollbackTurn: (turnId: number, restoreToComposer?: boolean, allowPartial?: boolean) => Promise<boolean>;
  /** v9: 请求回滚预览（拉取文件级回滚对比），返回是否成功（失败时 error 已设置）。 */
  requestRollbackPreview: (turnId: number) => Promise<boolean>;
  /** v9: 确认执行回滚（预览弹窗点确认后调用）。 */
  confirmRollback: (opts?: { restoreToComposer?: boolean; allowPartial?: boolean }) => Promise<void>;
  /** v9: 取消回滚（关闭弹窗）。 */
  cancelRollback: () => void;
  confirmPlan: (task: string) => Promise<void>;
  /** v38 (plan-482): 确认/取消方案文档（不再涉及 group/steps 编辑）。
   *  turnId 可选：重启/历史恢复的计划卡没有 pendingPlan，需显式传入
   *  才能操作（否则按钮点击被静默短路，点了没反应）。 */
  confirmPlanTurn: (accepted: boolean, turnId?: number) => Promise<void>;
  /** v15: 重试失败/已取消的步骤。 */
  retryTask: (taskId: number) => Promise<void>;
  /** 取消方案（落库版）：= confirmPlanTurn(false)，重启后卡片按钮不复活。 */
  dismissPlan: (turnId?: number) => void;
  respondApproval: (approvalId: string, approved: boolean, remember?: boolean, answer?: Record<string, unknown>, rememberScope?: "session" | "global", files?: QuestionAttachments) => boolean;
  /** plan-238-1188: 提问向导作答草稿写回（null 清空）。 */
  /** plan-75-332: 请求 AI 解释当前审批项（骨架先显示，内容流式填充）。 */
  explainApproval: (approvalId: string) => void;
  /** plan-75-332: 清空解释状态（审批结束/取消/卡片卸载时调用）。 */
  resetApprovalExplain: () => void;
  markFileReviewed: (path: string, reviewed: boolean) => void;
  /** plan-404-1892（图3）：按路径审核——优先归到 turnChanges 中该文件所属的 turn（复用 reviewFiles
   *  的乐观更新 + 持久化 + 串会话校验）；无 turn 归属的产物清单文件回退本地 reviewedFiles。
   *  修复目的：面板与消息流共用同一份审核口径，不再各读各的。 */
  reviewPath: (path: string, reviewed: boolean) => void;
  /** plan-404-1892（图5）：进入新任务空态——清空全部会话级数据（复用 _resetSessionState），
   *  保留 currentProjectId 与右面板 tab；sessionState 分桶不动（切回旧会话仍可恢复）。 */
  startNewTask: () => void;
  /** v11: 拉取指定 turn 的变更审核清单。
   *  plan-20261026-round-changes: extraTurnIds 传整组续跑轮，结果仍写在基底轮键上。 */
  loadTurnChanges: (turnId: number, extraTurnIds?: readonly number[], mode?: import("./changeReads").ReadMode) => Promise<void>;
  /** v11: 批量审核（乐观更新 + PUT 持久化，失败回滚并 toast）。 */
  reviewFiles: (turnId: number, paths: string[], reviewed: boolean) => Promise<void>;
  /** plan-20261018-turn-changes: 拉取撤销顺序锁（切会话 / 撤销后 / WS 撤销事件）。 */
  loadRevertLock: (sessionId: number) => Promise<void>;
  /** plan-20261018-turn-changes: 仅撤销该轮文件改动（不动消息）。返回是否成功。
   *  plan-20261026-round-changes: extraTurnIds 传整组续跑轮，一次撤销整组。 */
  revertTurnFiles: (turnId: number, allowPartial?: boolean, extraTurnIds?: readonly number[]) => Promise<RevertFilesOutcome>;
  refreshMessages: () => Promise<void>;
  refreshTurns: () => Promise<void>;
  refreshTasks: () => Promise<void>;
  /** v12: 刷新当前会话产物聚合（随 refreshTasks 一并拉取）。 */
  refreshArtifacts: () => Promise<void>;
  setComposerDraft: (key: string, text: string) => void;
  appendComposerDraft: (text: string) => void;
  /** 添加浏览器标注引用。 */
  addComposerBrowserRef: (ref: BrowserRef) => void;
  /** 移除单个浏览器标注引用。 */
  removeComposerBrowserRef: (id: string) => void;
  /** 清空所有浏览器标注引用。 */
  clearComposerBrowserRefs: (sessionId?: number | null) => void;
  clearError: () => void;
  /** plan-308-1542 需求1：把任务执行类错误投递到消息流（附带归属 turnId，可为 null）。 */
  setFlowError: (text: string, turnId?: number | null) => void;
  /** plan-308-1542 需求1：清除消息流错误卡（新一轮开始 / 用户关闭）。 */
  clearFlowError: () => void;
  /** plan-41-228：关闭末尾错误卡时联动隐藏对应 turn 内的 ERROR 消息（同一条错误只呈现一次）。 */
  dismissTurnError: (turnId: number | null) => void;
  /** plan-308-1542 需求3-A：写入/追加 AI 合并进度（merge.progress 事件消费点）。 */
  applyMergeProgress: (payload: Record<string, unknown>) => void;
  /** 重置合并进度（打开合并弹窗时）。 */
  resetMergeProgress: () => void;
  addMessage: (msg: MessageOut) => void;
  /** v2.2: 请求消息流滚动到某子代理线程首条消息（任务卡步骤穿透）。 */
  requestScrollTo: (target: { threadId?: number; turnId?: number }) => void;
  clearScrollTarget: () => void;
  /** v2.2: 更新/删除排队输入（patch=null 表示删除）。 */
  updateQueuedInput: (id: string, patch: Partial<QueuedInput> | null) => void;
  /** plan-547: 立即发送排队项——经注入 API 在运行 turn 的下次 LLM 调用前传达给 AI。 */
  flushQueuedInput: (id: string) => Promise<void>;
  /** v2.2: turn 结束后自动续发队列头（内部调用）。 */
  _drainQueue: () => Promise<void>;
  handleWs: (event: string, payload: Record<string, unknown>, replay?: boolean) => void;
  /** v37: 订阅全局状态通道（跨会话运行态/活动时间），侧栏实时更新。 */
  connectGlobalEvents: () => void;
  /** v37: 断开全局通道订阅（应用卸载时调用）。 */
  disconnectGlobalEvents: () => void;
}

type ChatSet = StoreApi<ChatState>["setState"];

type ChatGet = StoreApi<ChatState>["getState"];

type EventInput = { set: ChatSet; get: ChatGet; payload: Record<string, unknown>; isReplay: boolean; replay?: boolean };

type EventAction = (input: EventInput) => void;

export type { ChatGet, ChatSet, ChatState, EventAction, EventInput };
