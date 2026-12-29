import { IDLE_AGENT, useBrowserStore, type BrowserTabState } from "../store/browser";
import { bucketKeyOf, usePanelStore } from "../store/panel";
import { hostSleep, withTimeout, type FrameRecord } from "./frames";

const idleTimers = new Map<string, number>();

// 宿主等待走主进程计时：应用窗口被遮挡时页面定时器被节流到秒级（plan-20261015-browser-perf R1）
const sleep = hostSleep;

function errText(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  // Electron 把页面脚本异常包装成固定英文提示，换成可读说明。
  // plan-20261020-pts：服务端已把运行时错误包装成带回的值，到这里的多为脚本语法错误，其次才是页面跳转
  if (/Script failed to execute/i.test(s)) return "页面脚本执行失败（多为脚本语法错误，也可能是页面正在跳转或被弹窗阻塞）";
  return s;
}

function hostFocus(): HTMLElement | null {
  const a = document.activeElement as HTMLElement | null;
  if (!a || a === document.body || a.tagName === "WEBVIEW" || a.tagName === "IFRAME") return null;
  return a;
}

/** 点击期间守住宿主焦点：网页一抢到焦点就还原（窗口压到毫秒级），结束时再兜底检查一次。 */
function guardFocus(el: any, prev: HTMLElement | null): () => void {
  if (!prev) return () => {};
  const restore = () => {
    const act = document.activeElement as HTMLElement | null;
    if (act !== prev && (!act || act === document.body || act.tagName === "WEBVIEW")) {
      try { prev.focus({ preventScroll: true }); } catch { /* 元素已卸载 */ }
    }
  };
  try { el.addEventListener("focus", restore); } catch { /* ignore */ }
  return () => {
    try { el.removeEventListener("focus", restore); } catch { /* ignore */ }
    restore();
  };
}

// ── 面板 / 标签 ─────────────────────────────────────────
function numericSid(sid: string): number | null {
  const n = Number(sid);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 该会话的浏览器标签此刻是否正被用户看着（决定是否播放可视化动画） */
function tabOnScreen(sid: string, tabId: string): boolean {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
  const panel = usePanelStore.getState();
  if (!panel.onScreen) return false;
  if (panel.activeBucket !== bucketKeyOf(numericSid(sid))) return false;
  if (!panel.activeKey || !panel.activeKey.startsWith("browser-")) return false;
  const st = useBrowserStore.getState().getSessionState(sid);
  return st.activeTabId === tabId && st.tabView === "preview";
}

/** 会话面板里确保有浏览器标签（不展开面板；面板折叠时设为当前标签，用户一展开就看到） */
function ensurePanelTab(sid: string) {
  usePanelStore.getState().ensureTabIn(numericSid(sid), "browser");
}

function tabsOf(sid: string): BrowserTabState[] {
  return useBrowserStore.getState().ensureSession(sid).tabs;
}

// ── 可视化与活动态 ───────────────────────────────────────
function begin(sid: string, tabId: string, label: string, count: boolean) {
  const t = idleTimers.get(sid);
  if (t) { window.clearTimeout(t); idleTimers.delete(sid); }
  const store = useBrowserStore.getState();
  const prev = store.getSessionState(sid).agent;
  const now = Date.now();
  const fresh = prev.phase === "idle" || now - prev.updatedAt > 20000;
  store.patchAgent(sid, {
    phase: "working",
    tabId,
    label: label || prev.label || "正在操作浏览器",
    steps: (fresh ? 0 : prev.steps) + (count ? 1 : 0),
    startedAt: fresh ? now : prev.startedAt,
    updatedAt: now,
  });
}

function scheduleIdle(sid: string) {
  const old = idleTimers.get(sid);
  if (old) window.clearTimeout(old);
  idleTimers.set(sid, window.setTimeout(() => {
    const store = useBrowserStore.getState();
    if (store.getSessionState(sid).agent.phase !== "working") return;
    store.patchAgent(sid, { phase: "done", highlight: null, updatedAt: Date.now() });
    idleTimers.set(sid, window.setTimeout(() => {
      idleTimers.delete(sid);
      const s2 = useBrowserStore.getState();
      if (s2.getSessionState(sid).agent.phase === "done") s2.patchAgent(sid, { ...IDLE_AGENT });
    }, 4000));
  }, 1800));
}

async function mainExec(rec: FrameRecord | null, op: string, args: Record<string, unknown>): Promise<any> {
  const api = window.chatcoderAPI;
  if (!api?.browserAgentExec) throw new Error("当前环境不支持该操作");
  const res = await api.browserAgentExec(rec?.wcId ?? 0, op, args);
  if (!res?.ok) throw new Error(res?.error || "浏览器操作失败");
  return res.result;
}

function loadErrorText(raw: string, url: string): string {
  raw = raw.replace(/^Error invoking remote method '[^']*':\s*/i, "").replace(/^Error:\s*/i, "");
  if (/ERR_CONNECTION_REFUSED|-102/.test(raw)) return `连接被拒绝（${url}）——如果是本地开发地址，请确认开发服务器已启动`;
  if (/ERR_UNSAFE_PORT|-312/.test(raw)) return `该端口被浏览器视为不安全端口，无法访问（${url}）`;
  if (/ERR_CONNECTION_TIMED_OUT|-118/.test(raw)) return `连接超时（${url}）`;
  if (/ERR_NAME_NOT_RESOLVED|-105/.test(raw)) return `域名无法解析（${url}）`;
  if (/ERR_INTERNET_DISCONNECTED|-106/.test(raw)) return "网络未连接";
  if (/ERR_CERT/.test(raw)) return `证书错误（${url}）`;
  if (/ERR_ABORTED|-3\b/.test(raw)) return "加载被中止（可能被新的跳转替代）";
  return raw.slice(0, 200);
}

export {
    begin, ensurePanelTab, errText, guardFocus, hostFocus, loadErrorText, mainExec, numericSid, scheduleIdle,
    sleep, tabOnScreen, tabsOf, withTimeout,
  };
