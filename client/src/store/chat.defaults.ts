/** v7: 全局最近选择思考深度的 localStorage 持久化 key——重启后仍能恢复上次选择 */
const LAST_REASONING_KEY = "chatcoder.lastReasoningEffort";

function loadLastReasoning(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(LAST_REASONING_KEY);
    return raw || null;
  } catch {
    return null;
  }
}

function saveLastReasoning(value: string | null) {
  if (typeof window === "undefined") return;
  try {
    if (value) localStorage.setItem(LAST_REASONING_KEY, value);
    else localStorage.removeItem(LAST_REASONING_KEY);
  } catch {
    /* localStorage 不可用时静默忽略，仅影响重启后默认档位回退 */
  }
}

/** v7: 导出——ComposerCore 在 changeReasoning/发送时持久化全局最近思考深度 */
export function persistLastReasoning(value: string | null) {
  saveLastReasoning(value);
}

/** 上下文占用详情（输入框圆环）。 */
/** 撤销本轮文件改动的结果：被严格拒绝时带回逐文件原因（plan-20261019-toolcard-v2）。 */
const _forkRequestIds = new Map<number, string>();

export { _forkRequestIds, loadLastReasoning };
