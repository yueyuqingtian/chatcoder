/** 后端 API 客户端（v2：项目任务驱动架构）。
 *
 * 端点与 server/app/gateway/routers 一一对应，类型从 packages/shared 导入。
 */
import { del, get, patch, post, postCancel } from "./client.transport";
import { workspacesApi } from "./client.workspaces";
import { sessionsApi } from "./client.sessions";
import { gitApi } from "./client.git";
import { activityApi } from "./client.activity";
import { providersApi } from "./client.providers";
import { extensionsApi } from "./client.extensions";
import { workflowsApi } from "./client.workflows";

export const collaborationHttp = { get, post, patch, del, postCancel };

export const api = {
  ...workspacesApi,
  ...sessionsApi,
  ...gitApi,
  ...activityApi,
  ...providersApi,
  ...extensionsApi,
  ...workflowsApi,
};

export type {
  ProjectOut, SessionOut, TurnOut, MessageOut, TaskOut, ArtifactOut, ModelOut,
  ProviderOut, ProviderCredentialOut, ScannedModel,
  WorktreeOut, WorktreeRepoOut, WorktreeMergeFile, WorktreeMergePreview, WorktreeMergeDirection, MergeReportOut, PluginMarketItem,
  DbConnectionOut, DbPolicyOut, RepoCandidate,
  ExecPolicyRuleOut, HookConfigOut, MemoryEntryOut, ScheduledTaskOut,
  RollbackPreviewFile, RollbackAffected, RollbackConflict, RollbackPreviewOut, FileChangeOut, FileDiffOut,
} from "@chatcoder/shared";

export type { MenuItemSummary } from "./client.menu";
export { DEV_API_PORT, ApiError } from "./client.transport";
export {
    type TreeNode, type ProjectTreeOut, type ComposerRefOut, type SessionMentionCandidate, type TurnCreateBody,
    type RollbackParams, type ArchivePurgeResult, type AuditLogOut, type DiagnosticsOut, type UpdateCheckOut,
    type SkillOut, type PermissionProfileOut, type McpServerOut, type ScanResult, type MicroAppOut,
    type MicroAppOrigin, type MicroAppListOut, type MicroAppVersionOut, type MicroAppDetailOut,
    type MicroAppValidateOut, type MicroAppRemoveOut, type MicroAppImportOut, type CommunityAppOut,
    type CommunityListOut, type CommunityDetailOut, type CommunityInstallOut, type CommunityBlocklistOut,
  } from "./client.workspaceTypes";
export {
    type UsageStatsOut, type UsagePerfSummary, type UsageRecordItem, type UsageRecordsOut, type WorkflowPoolOut,
    type WorkflowTemplateOut, type WorkflowDriftOut, type WorkflowDriftDiffOut, type WorkflowAttemptOut,
    type WorkflowRunStatus, type WorkflowRunOut, type WorkflowNodeOut, type WorkflowFlowOut,
    type WorkflowProgramOut, type WorkflowNodeBrief, type WorkflowEventOut, type TaskSuggestionOut,
    type GitFileEntry, type GitStatusOut, type GitDiffOut, type GitRefOut, type GitLogEntry, type GitCommitFileOut,
    type GitCommitDetailOut, type GitBranchesOut, type GitCardRepoOut, type GitDiffStatOut, type GitRepoOut,
    type GitScope, type GitStashEntry, type GitStashShowFile, type GitStashShowOut, type BrowserBookmarkOut,
    type BrowserHistoryOut, type MessagePage, type MessageSearch, type OutlineAttachment, type OutlineRef,
    type SessionOutlineItem, type SessionOutline,
  } from "./client.timelineTypes";
export {
    type MarketKind, type MarketItem, type MarketCategoryFacet, type MarketBrowseOut, type MarketCatalogOut,
    type GlobalSettingsOut, type GlobalSettingsIn, type BgProcessOut, type PendingApprovalItem,
    type PendingApprovalsOut, type TerminalShellOption, type TerminalOptionsOut,
  } from "./client.settingsTypes";
export {
    type ExecPolicyToolInfo, type RecipeScope, type DesktopRecipe, type DesktopStatus, type SubagentExecutionMode,
    type SubagentProfileOut, type SubagentProfileDetail, type SubagentProfileInput, type Ta3QuotaWindowOut,
    type Ta3QuotaOut, type Ta3QuotaTrendPointOut, type Ta3QuotaTrendOut, type Ta3ModelStatusModelOut,
    type Ta3ModelStatusOut, type Ta3QuotaActionResult, type KiroQuotaBreakdownOut, type KiroQuotaOut,
    type AntigravityQuotaBucketOut, type AntigravityQuotaGroupOut, type AntigravityQuotaSummaryOut,
    type AntigravityQuotaModelOut, type AntigravityQuotaPoolOut, type AntigravityQuotaModelWindowOut,
    type AntigravityQuotaOut, type ProviderAntigravityFields, type UploadOut, type AttachmentInfo,
  } from "./client.providerTypes";
export {
    resolveFileUrl, type ForkHistoryOut, type PreviewSource, type PreviewKind, type PreviewResource,
    type PreviewStat, type SheetMeta, type SheetRegion, previewQuery, type SlideObject, type SlideDeck, previewApi,
  } from "./client.preview";
