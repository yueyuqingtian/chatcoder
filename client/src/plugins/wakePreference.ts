/** 主窗口级偏好，脱离自动化面板后仍会在所有运行结束时释放。
 * 只在状态切换时调用 IPC；Web、宠物及小应用窗口均不持有电源租约。 */
import { useChatStore } from "../store/chat";

const key = "chatcoder.keepAwake";
let preferred = false;
try { preferred = localStorage.getItem(key) === "1"; } catch { /* 仅本窗口 */ }
const observers = new Set<() => void>();
export const wakePreference = {
  subscribe(cb: () => void) { observers.add(cb); return () => { observers.delete(cb); }; },
  get() { return preferred; },
  set(on: boolean) {
    if (on === preferred) return;
    preferred = on;
    try { localStorage.setItem(key, on ? "1" : "0"); } catch { /* 仅本窗口 */ }
    observers.forEach(cb => cb());
  },
};

export function watchMainActivity() {
  const publish = window.chatcoderAPI?.setKeepAwake;
  if (!publish || window.top !== window) return () => {};
  let disposed = false, requested = false;
  function sync() {
    const state = useChatStore.getState();
    const next = !disposed && preferred && (state.isRunning ||
      state.sessions.some(item => item.has_running || item.workflow_running));
    if (requested === next) return;
    requested = next;
    void publish!(next).catch(() => { if (requested === next) requested = !next; });
  }
  const preference = wakePreference.subscribe(sync);
  const activity = useChatStore.subscribe((state, previous) => {
    if (state.isRunning !== previous.isRunning || state.sessions !== previous.sessions) sync();
  });
  function finish() {
    if (disposed) return;
    disposed = true;
    preference(); activity(); sync();
    window.removeEventListener("pagehide", finish);
  }
  window.addEventListener("pagehide", finish);
  sync();
  return finish;
}
