import type {
    ArtifactOut, AttachmentInfo, ComposerRefOut, FileChangeOut, MessageOut, RollbackAffected,
    RollbackConflict, RollbackPreviewFile, TaskOut, TurnOut, WorkflowNodeBrief,
  } from "../api/client";

export interface RevertFilesOutcome {
  ok: boolean;
  message?: string;
  conflicts?: Array<{ path: string; reason: string }>;
}

export interface UsageDetail {
  input: number;
  cached_input: number;
  output: number;
  reasoning_output: number;
  total: number;
  context_window: number;
  agent_name: string;
  /** v2.2 (对齐 zcode 3.10): 7 类用量分类（system/history/tool_results/thinking/input） */
  breakdown?: Record<string, number>;
  /** v1.1: 占用口径（api_last=最后一次 API 真实占用 / est=本地估算） */
  source?: string;
}

/** v15: 模型自主维护的执行清单项（todo_write 工具事件投影）。 */
export interface TodoItem {
  content: string;
  activeForm?: string;
  status: "pending" | "in_progress" | "completed";
  /** plan-156-619 S6：执行该步骤的子会话 id；缺省 = 主代理自己执行。
   *  进程行据此显示「子会话」chip，点击可跳转到该子会话。 */
  owner?: number | null;
}

/** v7(H): 运行中工具结果实时视图（tool.result 事件投影，含 change_stat） */
export interface RunningToolResult {
  ok: boolean;
  output_preview?: string;
  change_stat?: { path: string; additions: number; deletions: number };
  duration_ms?: number;
  /** plan-20261015-browser-agent：截图类工具的预览（落库前即可在时间线原位显示） */
  image?: ToolImage;
  /** plan-interactive-ui：消息流内嵌交互界面的实时载荷（tool.result 到达即渲染） */
  ui_payload?: Record<string, unknown>;
  /** plan-flow-redesign：良性退出码 1 的中性状态说明（如「无匹配（退出码 1）」） */
  exit_note?: string;
  returncode?: number;
}

/** 截图类工具结果的预览图（服务端 tool_images.persist_tool_image 产出） */
export interface ToolImage {
  url: string;
  width?: number;
  height?: number;
  page?: string;
  title?: string;
}

/** v2.2: 排队输入项（运行中发送的消息进入队列，turn 完成后自动续发）。
 *  plan-230-1144 M2: mode 放宽为 string——自定义权限模式名需随队列项透传。 */
export interface QueuedInput {
  modelId?: number | null;
  id: string;
  content: string;
  attachments?: Record<string, unknown>[];
  reasoningEffort?: string;
  mode?: string | null;
  /** plan-128-518：引用 chips 的结构化副本——排队编辑回填与出队发送都需要（此前只剩拼接后的文字，chip 丢失） */
  refs?: ComposerRefOut[];
  /** plan-547: 点击"立即发送"后的注入中状态（等待 user_input.injected 事件确认后移除） */
  flushing?: boolean;
  /** 接收状态未知时仅供人工核对，不参与续发。 */
  deliveryUnknown?:boolean;
  /** 异常终态之前的排队项，只允许手动发送；与回执未知不同。 */
  paused?: boolean;
}

/** plan-41-227: 原 v42「注入分割标记」（InjectMark）已整体移除。
 *
 *  它在注入消息（"立即发送"）落库时快照当时流式中的 agent，等该段落库后由渲染层
 *  前移到注入消息上方做时间分割；实测造成位置两跳（落库瞬间上跳、turn 结束回落到 id 序）。
 *  现在注入消息的时间线位置**只由落库 id 序决定**（后端广播已带 turn_id）。 */

/** 浏览器引用贴条（元素标注 / 网页截图 / DOM 快照 / 控制台求值）。 */
export interface BrowserRef {
  id: string;
  kind: "element" | "screenshot" | "dom" | "console" | "page" | "diagnostic" | "selection";
  sessionId?: number | null;
  url: string;
  pageTitle: string;
  selector?: string;
  bbox?: { x: number; y: number; width: number; height: number };
  styleDigest?: string;
  text?: string;
  note?: string;
  thumbUrl?: string;
  /** 完整上传结果：发送时必须转为消息附件，否则标注/截图内容不会传给 AI。 */
  attachment?: AttachmentInfo;
  createdAt?: number;
}

/** 计划卡片持久化信息（按时间线固定展示，执行时不消失） */
export interface PlanCardInfo {
  turnId: number;
  task: string;
  planDocPath: string;
  status: "awaiting_confirmation" | "confirmed" | "cancelled" | "completed" | "superseded";
  createdAt?: number;
  /** plan-604: 锚定消息 id（方案汇报正文；缺省兜底 turn 内最后一条 AI 消息）——锚点及之前为规划段，计划卡渲染在规划段末尾 */
  anchorMsgId?: number | null;
}

/**
 * v2.2 会话状态分桶（对齐 zcode 方案 3.21.1）：
 * 单会话的全部可变状态收敛为一个 slice，切换会话时视图零重载、状态不串。
 * 视图字段（messages/turns/...）仍是当前会话的投影，组件选择器无需改动。
 */
/** plan-330-1648 M7: 子代理元信息（agentId → 名称/归属 turn/状态/错误），卡片与面板共用。 */
export interface SubagentMeta {
  name: string;
  turnId: number | null;
  taskId: number | null;
  status: string;
  subagentMode?: string | null;
  subagentRole?: string | null;
  subagentProfileName?: string | null;
  /** v36 (plan-321-1600 M2): 面板头部展示——起止时间（算用时）、变更文件数、token 用量 */
  startedAt?: string | null;
  endedAt?: string | null;
  filesCount?: number;
  tokens?: number;
  /** plan-330-1648 M7: 失败/取消原因——主消息流卡片与子代理面板据此展示（不再只有一个红叉） */
  error?: string | null;
  /** 工作流节点的子代理：面板头部展示所属节点（普通子代理为空） */
  workflow?: WorkflowNodeBrief | null;
  /** 工作流节点的子代理所属程序编号（plan-20261013-wf-order）：启动事件即携带，主消息流据此把节点卡挂到工作流卡之后；REST 回填取自 workflow 简报 */
  programId?: number | null;
  /** 工作流节点的子代理派发时刻（plan-20261013-wf-order）：线程首条消息的 id。主消息流中 id 小于它的消息都先于派发产生，节点卡放在它们之后 */
  spawnMessageId?: number | null;
  /** plan-20261019-subagent-ghost: 线程消息数（REST 回填）。用于识别「没有任何输出、
   *  也没有关联任务」的幽灵条目——它们没有可查看的过程，不该出现在工具卡与面板入口里。 */
  messageCount?: number;
}

/** plan-75-332: 审批卡「解释」状态。
 *  按 approvalId 键控——切换页面/会话后返回仍可恢复；
 *  approval.request 到达时重置，审批结束/取消时清空。 */
/** 待审批项：同一会话可能同时有多个审批（如并行子代理各自请求），按到达顺序排队逐个作答。 */
export interface ApprovalQueueItem {
  approvalId: string;
  detail: Record<string, unknown>;
}

export interface ApprovalExplainState {
  approvalId: string;
  status: "idle" | "loading" | "streaming" | "done" | "error";
  text: string;
  error: string | null;
  /** 实际使用的模型与思考深度（后端在 done 事件回传，供用户核对配置是否生效） */
  model?: string;
  reasoningEffort?: string;
}

export interface SessionSlice {
  sessionLoadError?: boolean;
  messages: MessageOut[];
  turns: TurnOut[];
  tasks: TaskOut[];
  artifacts: ArtifactOut[];
  runningTurnId: number | null;
  isRunning: boolean;
  interruptedTurnId: number | null;
  streamingBuffers: Record<number, string>;
  thinkingBuffers: Record<number, string>;
  usage: UsageDetail | null;
  isCompacting: boolean;
  pendingApproval: { approvalId: string; detail: Record<string, unknown> } | null;
  /** 待审批队列（队首即 pendingApproval），随会话切片保存/恢复 */
  approvalQueue: ApprovalQueueItem[];
  /** plan-238-1188: 提问作答草稿随会话 slice 一起保存/恢复，切走再回来不丢。 */
  /** plan-75-332: 审批卡解释内容（同样随切片保存/恢复）。 */
  approvalExplain: ApprovalExplainState | null;
  /** plan-95/v38: turnId 标记计划卡归属 turn；planDocPath 为后端广播的实际文档路径。
   *  task.proposed 与旧 /plan 流程统一由本状态渲染确认卡（不再有独立 pendingSplit）。 */
  pendingPlan: { task: string; turnId?: number; planDocPath?: string } | null;
  pendingPlanTurn: { turnId: number; task: string } | null;
  /** 计划卡片按 turnId 持久化字典：按时间线固定展示，执行与完成后不消失 */
  plansByTurn: Record<number, PlanCardInfo>;
  reviewedFiles: Record<string, boolean>;
  rollbackPending: { turnId: number; files: RollbackPreviewFile[]; conflicts: RollbackConflict[]; affected: RollbackAffected } | null;
  turnChanges: Record<number, FileChangeOut[]>;
  /** plan-20261026-round-changes：该键加载时对应的整组签名（`[基底轮, ...续跑轮].join(",")`）。
   *  续跑轮并入后签名变化，卡片据此判定「缓存是按单轮拉的」并重新拉取整组。 */
  turnChangesSig: Record<number, string>;
  todos: TodoItem[] | null;
  /** plan-20261023-ownerfix：清单归属会话 id——切换瞬间的迟到事件不得被新会话当作自己的进度。 */
  todosSessionId: number | null;
  /** plan-282-1492：AI 清单所属 turn——判定"这份清单还活着吗"的判据（随会话分桶保存/恢复）。 */
  todosTurnId: number | null;
  /** 续接清单：上一轮未完成、本轮模型尚未更新的清单（显示为「待续接」，不当作本轮进度） */
  todosCarried: boolean;
  todoPersisted: boolean;
  agentActivity: Record<number, string>;
  queuedInputs: QueuedInput[];
  /** v967: 切换瞬间尚未 flush 到 streaming/thinking 缓冲的增量尾巴（不随切走丢失） */
  pendingStreamDeltas: Record<string, string>;
  pendingThinkingDeltas: Record<string, string>;
  pendingThreads: Record<string, number>;
  /** plan-282-1421（第10项）：会话累计缓存统计（用于"平均缓存命中率"） */
  usageCacheTotals?: UsageCacheTotals;
  /** plan-330-1648 M6: 子代理面板数据随会话切片保存/恢复（切走再切回不丢面板内容）。 */
  subagentMessages: Record<number, MessageOut[]>;
  subagentStreams: Record<number, string>;
  subagentThinking: Record<number, string>;
  subagentMeta: Record<number, SubagentMeta>;
  /** v39: 后台子代理运行数——主会话保持“运行中”与「等待子代理结束…」提示的数据源。 */
  pendingSubagents: number;
  /** plan-20261023-ownerfix：切片所属会话的创建时间。
   *  SQLite 主键没有 AUTOINCREMENT，会话被物理删除后 id 会被新会话复用；
   *  缓存按 id 存放，仅凭 id 命中会把上一个同 id 会话的消息/清单恢复到新会话。
   *  命中缓存时与列表里的 created_at 比对，不一致即丢弃该切片。 */
  sessionCreatedAt?: string | null;
}

/** plan-282-1421：会话累计缓存统计。
 *  会话级 usage 接口把 cached_input 写死为 0，只有运行时 usage.update 带真实值，
 *  因此由前端按会话累加，才能给出"实时命中率 + 平均命中率"两个口径。 */
export interface UsageCacheTotals {
  /** 累计输入 token（含缓存命中的部分） */
  inputSum: number;
  /** 累计缓存命中 token */
  cachedSum: number;
  /** 累计样本数（每次 usage.update 计一次，用于判断"是否有足够样本"） */
  samples: number;
}
