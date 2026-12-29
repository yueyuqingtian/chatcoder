/** 消息流里报错的持久化（对齐老版 client/src/store/dismissedErrors.ts 并扩展未关闭报错按会话持久化）。
 *
 * 1. 已叉掉的报错（库内 ERROR 消息或尾部运行报错）以稳定键写入 localStorage，切会话/重启后不再出现；
 * 2. 未叉掉的尾部运行报错按会话 id 写入 localStorage，切会话或重启后重新进入仍会展示，直到用户显式叉掉或发起新轮次。
 */
import { shallowRef } from "vue";

const STORAGE_KEY = "chatcoder.dismissed-errors";
const ACTIVE_STORAGE_KEY = "chatcoder.active-errors";
const MAX_KEYS = 400;
const MAX_ACTIVE_SESSIONS = 120;

export interface ActiveSessionError {
  text: string;
  turnId?: number | null;
  owner?: { turn: number; message: number } | null;
  updatedAt?: number;
}

function load(): string[] {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function loadActiveMap(): Record<string, ActiveSessionError> {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(ACTIVE_STORAGE_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, ActiveSessionError> : {};
  } catch {
    return {};
  }
}

function persistActiveMap(map: Record<string, ActiveSessionError>): void {
  const entries = Object.entries(map)
    .sort((a, b) => Number(a[1]?.updatedAt ?? 0) - Number(b[1]?.updatedAt ?? 0))
    .slice(-MAX_ACTIVE_SESSIONS);
  try {
    globalThis.localStorage?.setItem(ACTIVE_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* 存储不可用时仅在本次运行内生效 */
  }
}

export function errorKey(msgId: number | string, text: string): string {
  return `${msgId}:${String(text ?? "").trim().slice(0, 32)}`;
}

export function trailingErrorKey(sessionId: number, turnId: number | null | undefined, text: string): string {
  return `trailing:${sessionId}:${turnId ?? "op"}:${String(text ?? "").trim().slice(0, 32)}`;
}

const dismissedSet = shallowRef<ReadonlySet<string>>(new Set(load()));

export function isErrorDismissed(key: string): boolean {
  return dismissedSet.value.has(key);
}

export function dismissError(key: string): void {
  if (!key || dismissedSet.value.has(key)) return;
  const list = [...dismissedSet.value, key].slice(-MAX_KEYS);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    /* 存储不可用时仅在本次运行内生效 */
  }
  dismissedSet.value = new Set(list);
}

export function saveActiveError(sessionId: number | null | undefined, entry: ActiveSessionError): void {
  if (sessionId == null || !entry.text?.trim()) return;
  const key = trailingErrorKey(sessionId, entry.turnId, entry.text);
  if (entry.turnId != null && isErrorDismissed(key)) return;
  const map = loadActiveMap();
  map[String(sessionId)] = {
    text: entry.text,
    turnId: entry.turnId ?? null,
    owner: entry.owner ?? null,
    updatedAt: Date.now(),
  };
  persistActiveMap(map);
}

export function loadActiveError(sessionId: number | null | undefined): ActiveSessionError | null {
  if (sessionId == null) return null;
  const entry = loadActiveMap()[String(sessionId)];
  if (!entry || typeof entry.text !== "string" || !entry.text.trim()) return null;
  if (isErrorDismissed(trailingErrorKey(sessionId, entry.turnId, entry.text))) return null;
  return entry;
}

export function clearActiveError(sessionId: number | null | undefined): void {
  if (sessionId == null) return;
  const map = loadActiveMap();
  if (!(String(sessionId) in map)) return;
  delete map[String(sessionId)];
  persistActiveMap(map);
}

/** 供 conversation.ts 单行调用，保持宿主文件低于 800 行。 */
export function syncActiveErrorState(state: {
  sessionId: number | null;
  error?: string;
  errorTurnId?: number | null;
  errorOwner?: unknown;
}): void {
  if (state.sessionId == null || !state.error) return;
  if (isErrorDismissed(trailingErrorKey(state.sessionId, state.errorTurnId, state.error))) {
    state.error = undefined; state.errorTurnId = null; state.errorOwner = null;
  } else {
    saveActiveError(state.sessionId, {
      text: state.error, turnId: state.errorTurnId ?? null,
      owner: (state.errorOwner ?? null) as { turn: number; message: number } | null,
    });
  }
}

export function restoreActiveErrorState(sid: number, state: {
  error?: string;
  errorTurnId?: number | null;
  errorOwner?: unknown;
}): void {
  if (state.error && isErrorDismissed(trailingErrorKey(sid, state.errorTurnId, state.error))) {
    state.error = undefined; state.errorTurnId = null; state.errorOwner = null;
    return;
  }
  if (!state.error) {
    const saved = loadActiveError(sid);
    if (saved) {
      state.error = saved.text; state.errorTurnId = saved.turnId ?? null; state.errorOwner = saved.owner ?? null;
    }
  }
}
