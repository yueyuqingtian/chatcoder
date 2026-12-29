/** plan-1223-parity-fixes-1：拆出多会话实时态分桶缓存与草稿注入钩子，保持 conversation.ts 精简（<=800 行）。 */
import { nextTick, type Ref, type ShallowRef } from "vue";
import { perfAllocator } from "../core-plugins/perfAllocator";
import type { NativeStreamState } from "../native-stream/types";
import type { ConversationDraft } from "./conversationActions";
import type { NativeScope } from "./scope";

export type LiveSlice = Pick<
  NativeStreamState,
  "live" | "thinking" | "running" | "runId" | "toolEvents" | "toolOutput" | "flowOrder" | "liveMarks" | "toolTrimmed"
>;

// plan-r0108-13：多会话实时态桶默认上限降至 6 并加 3 分钟空闲 TTL，接入 perfAllocator 统一内存回收。
export function createLiveBucketCache(limit = 6, ttlMs = 180_000) {
  const buckets = new Map<number, { slice: LiveSlice; savedAt: number; bytes: number }>();
  let evictions = 0;

  function estimateBytes(s: LiveSlice): number {
    let bytes = (s.live?.length ?? 0) + (s.thinking?.length ?? 0);
    if (s.toolOutput) for (const v of Object.values(s.toolOutput)) bytes += typeof v === "string" ? v.length : 0;
    return Math.max(64, bytes * 2);
  }

  function pruneExpired(now = Date.now()) {
    for (const [sid, entry] of buckets.entries()) {
      if (now - entry.savedAt > ttlMs) {
        buckets.delete(sid);
        evictions += 1;
      }
    }
  }

  const unregister = perfAllocator.registerCache("live-buckets", {
    trimTo(maxRatio: number) {
      pruneExpired();
      const target = Math.max(0, Math.floor(limit * Math.max(0, Math.min(1, maxRatio))));
      let removed = 0;
      while (buckets.size > target) {
        const oldest = buckets.keys().next().value;
        if (oldest == null) break;
        buckets.delete(oldest);
        removed += 1;
        evictions += 1;
      }
      return removed;
    },
    stats() {
      let bytes = 0;
      for (const e of buckets.values()) bytes += e.bytes;
      return { size: buckets.size, bytes, evictions };
    },
  });

  return {
    saveOnLeave(leaving: number, nextSid: number | null, state: NativeStreamState, historyChecked: number | null) {
      pruneExpired();
      if (state.running && state.runId != null) {
        const slice: LiveSlice = {
          live: state.live,
          thinking: state.thinking,
          running: state.running,
          runId: state.runId,
          toolEvents: state.toolEvents,
          toolOutput: state.toolOutput,
          flowOrder: state.flowOrder,
          liveMarks: state.liveMarks,
          toolTrimmed: state.toolTrimmed,
        };
        buckets.delete(leaving);
        buckets.set(leaving, { slice, savedAt: Date.now(), bytes: estimateBytes(slice) });
        while (buckets.size > limit) {
          const oldest = buckets.keys().next().value;
          if (oldest == null || oldest === nextSid) break;
          buckets.delete(oldest);
          evictions += 1;
        }
      } else if (historyChecked === leaving) {
        buckets.delete(leaving);
      }
    },
    restore(sid: number, state: NativeStreamState) {
      pruneExpired();
      const entry = buckets.get(sid);
      if (entry && entry.slice.running && entry.slice.runId != null) Object.assign(state, entry.slice);
    },
    delete(sid: number) {
      buckets.delete(sid);
    },
    dispose() {
      buckets.clear();
      unregister();
    },
  };
}

export function bindScopeDraftHooks(deps: {
  scope: NativeScope;
  state: NativeStreamState;
  draft: ShallowRef<ConversationDraft>;
  setDraft: (next: Partial<ConversationDraft>) => void;
  uploading: Ref<boolean>;
  busy: Ref<boolean>;
  localManaged: () => boolean;
  stageLocalFiles: (attachments: Record<string, unknown>[], files: File[]) => Record<string, unknown>[] | undefined;
}) {
  const { scope, state, draft, setDraft, uploading, busy, localManaged, stageLocalFiles } = deps;

  function focusComposerAfterInsert() {
    if (scope.full || document.querySelector(".wb-inspector-drawer")) scope.openPanel("");
    void nextTick(() => window.dispatchEvent(new Event("chatcoder:focus-composer")));
  }

  // 浏览器标注以结构化附件卡片进入输入区，支持点击弹窗预览截图/标注/备注，不污染输入框正文。
  scope.addBrowserRef = (id, item) => {
    if (scope.route !== "chat" || scope.sessionId !== id || state.sessionId !== id || uploading.value || localManaged() || busy.value) {
      return false;
    }
    const prev = draft.value.browserRefs ?? [];
    if (prev.length >= 12) {
      scope.notify(scope.language === "en" ? "Up to 12 browser annotations per message." : "单条消息最多添加 12 条网页标注。");
      return false;
    }
    setDraft({ browserRefs: [...prev, item] });
    focusComposerAfterInsert();
    return true;
  };

  // 浏览器只能向发起截图的当前会话添加本地草稿，发送仍由用户确认。
  scope.stageScreenshot = (id, file, quote) => {
    const isImg = file.type.startsWith("image/");
    if (
      scope.route !== "chat"
      || scope.sessionId !== id
      || state.sessionId !== id
      || (isImg && scope.profile && !scope.profile.imageUploads)
      || uploading.value
      || localManaged()
      || busy.value
    ) {
      return false;
    }
    const attachments = stageLocalFiles(draft.value.attachments, [file]);
    if (!attachments) return false;
    setDraft(quote ? { attachments, text: [draft.value.text, quote].filter(Boolean).join("\n") } : { attachments });
    focusComposerAfterInsert();
    return true;
  };

  scope.addQuote = (text, ifEmpty = false) => {
    if (scope.route !== "chat" || !scope.sessionId || typeof text !== "string" || !text.trim()) return false;
    const body = draft.value.text;
    if (!ifEmpty || !body.trim()) setDraft({ text: body ? `${body}\n${text}` : text });
    focusComposerAfterInsert();
    return true;
  };
}
