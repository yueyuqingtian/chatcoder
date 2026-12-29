import { readonly, shallowRef, toRaw, watch, type Ref } from "vue";
import { api } from "../../../client/src/api/client";
import type { NativeScope } from "../native/scope";

export type ReviewFileItem = Readonly<{
  path: string;
  action: string;
  additions?: number | null;
  deletions?: number | null;
}>;

export type TurnReviewDiff = Readonly<{
  path: string;
  before: string | null;
  after: string | null;
  deleted: boolean;
  truncated: boolean;
  reason?: string | null;
}>;

export type TurnReviewMode = "side" | "inline" | "marked";

export type TurnReviewState = Readonly<{
  serial: number;
  sessionId: number;
  projectId: number | null;
  turnId: number;
  files: readonly ReviewFileItem[];
  index: number;
  phase: "loading" | "ready" | "error";
  error?: string;
  diff?: TurnReviewDiff;
}>;

const MODE_KEY = "chatcoder.turn-diff-mode";

export function loadTurnReviewMode(): TurnReviewMode | undefined {
  try {
    const raw = localStorage.getItem(MODE_KEY);
    if (raw === "side" || raw === "inline" || raw === "marked") return raw;
  } catch { /* ignore */ }
  return undefined;
}

export function saveTurnReviewMode(mode: TurnReviewMode) {
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* ignore */ }
}

type Slot = {
  id: number;
  view: Ref<TurnReviewState | null>;
  controller?: AbortController;
  stopWatch?: () => void;
};

const slots = new WeakMap<NativeScope, Slot>();
const none = readonly(shallowRef<TurnReviewState | null>(null));

function ensureSlot(scope: NativeScope): Slot {
  const key = toRaw(scope);
  let slot = slots.get(key);
  if (!slot) {
    slot = { id: 0, view: shallowRef(null) };
    slots.set(key, slot);
  }
  if (!slot.stopWatch) {
    slot.stopWatch = watch(
      () => [scope.route, scope.sessionId, scope.projectId] as const,
      () => {
        const cur = slot!.view.value;
        if (cur && (scope.route !== "chat" || cur.sessionId !== scope.sessionId || cur.projectId !== scope.projectId)) {
          clearTurnFileReview(scope);
        }
      },
      { flush: "sync" },
    );
  }
  return slot;
}

export function turnFileReviewView(scope: NativeScope) {
  return scope ? readonly(ensureSlot(scope).view) : none;
}

export function clearTurnFileReview(scope: NativeScope) {
  const slot = slots.get(toRaw(scope));
  if (!slot) return;
  slot.controller?.abort();
  slot.controller = undefined;
  slot.view.value = null;
}

export function openTurnFileReview(
  scope: NativeScope,
  params: { sessionId: number; projectId: number | null; turnId: number; files: readonly ReviewFileItem[]; index: number },
) {
  if (!params.files.length || params.index < 0 || params.index >= params.files.length) return false;
  const slot = ensureSlot(scope);
  slot.controller?.abort();
  const ctl = new AbortController();
  slot.controller = ctl;
  const serial = ++slot.id;
  const target = params.files[params.index];
  slot.view.value = {
    serial,
    sessionId: params.sessionId,
    projectId: params.projectId,
    turnId: params.turnId,
    files: params.files,
    index: params.index,
    phase: "loading",
  };
  scope.openPanel("files");
  void api
    .getFileDiff(params.turnId, target.path, undefined, undefined, true)
    .then((d) => {
      if (ctl.signal.aborted || slot.view.value?.serial !== serial) return;
      slot.view.value = {
        ...slot.view.value,
        phase: "ready",
        diff: {
          path: target.path,
          before: d.before ?? null,
          after: d.after ?? null,
          deleted: d.action === "deleted",
          truncated: !!d.truncated,
          reason: d.reason ?? null,
        },
      };
    })
    .catch((e) => {
      if (ctl.signal.aborted || slot.view.value?.serial !== serial) return;
      slot.view.value = {
        ...slot.view.value,
        phase: "error",
        error: e instanceof Error && e.message.trim() ? e.message.trim() : "无法读取本轮变更",
      };
    });
  return true;
}

export function stepTurnFileReview(scope: NativeScope, index: number) {
  const cur = ensureSlot(scope).view.value;
  if (!cur || index < 0 || index >= cur.files.length || index === cur.index) return;
  openTurnFileReview(scope, {
    sessionId: cur.sessionId,
    projectId: cur.projectId,
    turnId: cur.turnId,
    files: cur.files,
    index,
  });
}
