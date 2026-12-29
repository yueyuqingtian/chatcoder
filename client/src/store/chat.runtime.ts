import type { TurnReceipt } from "./turnReceipt";
import type { StoreApi } from "zustand";
import { type ChatState } from "./chat.contracts";

/** 本地临时态只有一个所有者。等待流式刷新和会话切换的内容不能进入持久化状态。 */
class ChatRuntime {
  private store: StoreApi<ChatState> | null = null;
  bind(store: StoreApi<ChatState>) { this.store = store; }
  current() {
    if (!this.store) throw new Error("会话存储尚未初始化");
    return this.store;
  }
  _sessionNavigationVersion = 0;
  // 同一会话内串行，另一个会话不会因为网络未回执而被意外放进自己的无人队列。
  readonly sendingSessions=new Set<number>();
  readonly turnReceipts = new Map<number, TurnReceipt>();
  readonly drainingSessions=new Set<number>();
  _wsUnsub: (() => void) | null = null;
  _globalWsUnsub: (() => void) | null = null;
  _globalOpenUnsub: (() => void) | null = null;
  _workflowRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  _heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  _subsessionIndexSeq = 0;
  _pendingToken: Record<string, string> = {};
  _pendingThinking: Record<string, string> = {};
  _pendingToolOutput: Record<string, string> = {};
  _pendingThread: Record<string, number> = {};
  _streamDoneText: Record<string, string> = {};
  _flushScheduled = false;
  _lastFlushAt = 0;
  _highLoadUntil = 0;
}

const chatRuntime = new ChatRuntime();

export { chatRuntime };
