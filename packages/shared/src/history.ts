/** 时间线快照、文件差异与撤销契约。 */
export interface TurnSnapshotOut {
  id: number;
  session_id: number;
  turn_id: number;
  user_message_id: number | null;
  git_head: string | null;
  file_list: string[] | null;
  new_files: string[] | null;
  rolled_back: boolean;
  created_at: string | null;
}

export interface RollbackResult {
  ok: boolean;
  turn_id: number;
  rolled_back_msgs: number;
  file_recovery: Record<string, unknown>;
  user_message: string | null;
  /** restore_to_composer=True 时回填的附件（图片等），供输入框恢复展示与重发 */
  user_attachments?: Array<Record<string, unknown>> | null;
  /** plan-20261104-session-mentions：撤回后保留会话标题与项目等结构化引用信息 */
  user_refs?: Array<{ kind: "file" | "dir" | "skill" | "mcp" | "plugin" | "session"; value: string; label: string; project_label?: string }> | null;
}

/** 回滚预览：单个文件回滚前后的内容对比（供用户审核确认）。 */
export interface RollbackPreviewFile {
  path: string;
  /** "restore"（恢复）/ "delete"（删除新建文件） */
  action: string;
  /** true=存在用户手动改动冲突，回滚将跳过该文件 */
  conflict: boolean;
  reason: string | null;
  /** 回滚前（当前）文件内容 */
  before: string | null;
  /** 回滚后文件内容 */
  after: string | null;
}

export interface RollbackAffected {
  /** 该 turn 及其之后将被取消的任务数 */
  tasks: number;
  /** 该 turn 及其之后将被软删的消息数 */
  messages: number;
}

/** 回滚冲突：该文件与用户手动改动重叠，默认整体拒绝回滚（plan-20261017-goal12 项 3）。 */
export interface RollbackConflict {
  path: string;
  reason: string;
}

export interface RollbackPreviewOut {
  ok: boolean;
  turn_id: number;
  files: RollbackPreviewFile[];
  conflicts: RollbackConflict[];
  affected: RollbackAffected;
}

/** 变更审核：单文件变更元数据（不含文件全文）。 */
export interface FileChangeOut {
  path: string;
  /** "modified"（修改）/ "added"（新增）/ "deleted"（删除，文件已不在磁盘上）；
   *  本轮新建又被删除的文件净效果为零，不会出现在清单里（plan-20261019-toolcard-v2） */
  action: string;
  /** 新增行数 */
  additions: number;
  /** 删除行数 */
  deletions: number;
  /** 后端持久化审核状态 */
  reviewed: boolean;
}

/** 行级 diff（服务端用 SequenceMatcher 预计算，保证与 +N -M 徽标同源一致）。
 * type: add=新增 del=删除 ctx=上下文；old_no/new_no 为变更前后行号（1-based，ctx 两值相同）。 */
export interface DiffLine {
  type: "add" | "del" | "ctx";
  text: string;
  old_no?: number | null;
  new_no?: number | null;
}

/** 变更审核：单文件 diff（按需拉取，大文件截断）。 */
export interface FileDiffOut {
  path: string;
  /** 写盘前内容（新建文件为 null） */
  before: string | null;
  /** 写盘后内容（本次编辑口径）/ 当前磁盘内容（整轮累积口径） */
  after: string | null;
  /** 变更行数超限已截断 */
  truncated: boolean;
  /** 二进制/大文件说明（不展示文本 diff） */
  reason?: string | null;
  /** 行级 diff（服务端预计算，优先于 before/after 本地 LCS） */
  lines?: DiffLine[] | null;
  /** 新增行数（与 lines 同源，卡片 +N -M 与展开内容据此对齐） */
  additions?: number;
  /** 删除行数 */
  deletions?: number;
  /** true=按 call_key 命中的本次编辑；false=整轮累积（老数据回退） */
  single_edit?: boolean;
  /** plan-20261019-toolcard-v2：added / modified / deleted。deleted = 文件已不在磁盘上，没有「当前内容」可看 */
  action?: "added" | "modified" | "deleted" | null;
}

/** plan-20261018-turn-changes: 仅撤销单轮文件改动的结果（不涉及消息与会话状态）。 */
export interface RevertFilesResult {
  ok: boolean;
  turn_id?: number | null;
  /** plan-20261026-round-changes：整组撤销实际覆盖的轮次（基底轮 + 并入的续跑轮） */
  turn_ids?: number[];
  restored: number;
  deleted: number;
  skipped: number;
  conflicts: RollbackConflict[];
  files: string[];
  /** 失败原因码：order_violation / conflict / no_writes / rolled_back ... */
  code?: string | null;
  reason?: string | null;
  /** order_violation 时：仍需先撤销的更晚轮次 */
  later_turn_ids: number[];
}

/** plan-20261018-turn-changes: 撤销顺序锁——只有 latest_turn_id 这一轮允许撤销。 */
export interface RevertLockOut {
  latest_turn_id: number | null;
  pending_turn_ids: number[];
}
