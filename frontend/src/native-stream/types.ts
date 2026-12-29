import type { MessageOut, TurnOut } from "@chatcoder/shared";
import type { MessageSearch, TaskSuggestionOut } from "../../../client/src/api/client";
import type { FailedReply } from "../core/failedReply";
import type { StoppedReply } from "../core/stoppedReply";
import type { SavedToolDiff,SavedToolTarget } from "./savedToolEdit";

export type NativeStreamEvent = {
  event: string;
  payload: Record<string, unknown>;
  seq?: number;
  replay?: boolean;
};
export interface NativeApproval {
  id: string;
  sessionId: number;
  detail: Record<string,unknown>;
  error?: string;
  explanation?: {
    risk?: string;
    summary?: string;
    advice?: string;
    detail?: string;
    delta?: string;
    source?: string;
    model_name?: string;
    reasoning_effort?: string;
    note?: string;
  };
}
// UTF-16 end offsets of contiguous actually received channels; no copied text.
export type FlowChannel="live"|"thinking";
export type FlowOrder={session:number;turn:number;live:number;thinking:number;runs:readonly {channel:FlowChannel;end:number}[]};
export type LiveUserMark={id:number;textEnd:number;thinkingEnd:number;toolArrival?:number;originalId?:number};
export interface NativeStreamState {
  flowOrder?:FlowOrder|null;
  liveMarks?:readonly LiveUserMark[];
  toolTrimmed?:boolean;
  approvals?: readonly NativeApproval[];
  sessionId: number | null;
  messages: readonly MessageOut[];
  turns: readonly TurnOut[];
  live: string;
  thinking: string;
  running: boolean;
  runId?: number | null;
  error?: string;
  errorTurnId?: number | null;
  errorOwner?: FailedReply | null;
  toolEvents?: Readonly<Record<string,Record<string,unknown>>>;
  status?: string;
  compactFailure?:string;
  compacting?: { usedTokens?: number; contextWindow?: number; ratio?: number } | null;
  preview?: StoppedReply | null;
  toolOutput?: Readonly<Record<string, string>>;
}
export interface NativeStreamHost {
  read(): NativeStreamState;
  /** 必须同步合并。行只换数组快照，不把大数组做成深层 reactive。 */
  write(patch: Partial<NativeStreamState>): void;
  /** 用宿主已有的 REST 聚合、版本校验和快照保护；此处不读网络。 */
  refresh(): void;
  /** 只发给对应子线程。省略时也绝不能把它的增量并入主会话。 */
  thread?(frame: NativeStreamEvent): void;
}
export interface NativeReplayPayload {
  sessionId: number;
  turnId: number;
  messageId: number;
  text: string;
  attachments?: Record<string,unknown>[];
  refs?: Record<string,unknown>[];
}
export type CompactRestoreReceipt = Readonly<{busy:boolean; acknowledged:boolean; verified?:boolean}>;
/** Embedder-owned read lease. Object identity changes even when the previous lane becomes active again. */
export interface NativeTranscriptFindScope {
  accept(term:string):boolean;
  hasItem(id:number):boolean;
  search(term:string,signal:AbortSignal,before?:number):Promise<MessageSearch>;
  window(id:number,signal:AbortSignal):Promise<boolean>;
}
export interface NativeTranscriptModel extends NativeStreamState {
  /** Main workbench only; the selected initial REST page may prove a local reading anchor. */
  readingPosition?():import("./readingPosition").ReadingPositionPort|undefined;
  /** The explicitly opened read-only bookmark window does not drive automatic historical reads. */
  bookmarkWindow?:boolean;
  /** undefined uses the existing transcript search; null blocks a temporarily unowned embedder. */
  findScope?:NativeTranscriptFindScope|null;
  compactRestoreReceipt?(messageId:number,compactionId:string):CompactRestoreReceipt|undefined;
  /** Read-only, current main transcript and a REST-proven tool result only. */
  /** Embedded child only. Predicate accepts objects from this reader's exact guarded page. Never a main-turn action port. */
  childThreadReader?:boolean;
  childTrace?:{session_id:number;id:number;thread:number;identity(m:MessageOut):string|undefined;matchesNotice(m:MessageOut):boolean;requested(m:MessageOut):boolean};
  turnChanges?:ReturnType<typeof import("./turnChanges").turnChangesReader>;
  savedToolEdit?:{
    readonly revision:number;
    target(message:MessageOut):SavedToolTarget|undefined;
    openPanel?(message:MessageOut,event:MouseEvent,visible:()=>boolean):boolean;
    read(message:MessageOut,current:()=>boolean,signal:AbortSignal):Promise<SavedToolDiff|null>;
  };
  localSendOnly?:boolean;
  projectId?: number | null;
  projectPath?: string;
  loading: boolean;
  embedded?: boolean;
  /** 隔离工作区的上传票据只能用一次，恢复草稿或重试必须重选。 */
  singleUseFiles?: boolean;
  more: boolean;
  loadingEarlier?: boolean;
  newer?: boolean;
  loadingLater?: boolean;
  onWindow?(id:number,signal?:AbortSignal): Promise<boolean>;
  onLater?():void;
  onLatest?():void;
  /** 只有明确的阅读动作可令尚未返回的再生成不再抢回尾部；真实浏览意图还会解除撤回书签后的暂压状态。 */
  onBrowse?(trusted?:boolean):void;
  tailRequest?:number;
  en?: boolean;
  disabled?: boolean;
  syncError?: string;
  syncPending?: boolean;
  suggestion?: TaskSuggestionOut | null;
  suggestionBusy?: boolean;
  suggestionError?: string;
  onEarlier(): void;
  onAction(action: string, payload: unknown): void | Promise<unknown>;
}
