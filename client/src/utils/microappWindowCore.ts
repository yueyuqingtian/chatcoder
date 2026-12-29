/** 在**独立窗口**里打开一个微应用（拓展页 / 已安装列表 / 右侧面板「在新窗口打开」）。
 *
 *  为什么必须由主窗口渲染层来做这件事（而不是让新窗口自己申请身份）：
 *  宿主桥的上行链路是「微应用页面 → 主进程 → **渲染层** → 后端」，而「uid → 属于哪个会话」
 *  这张表在渲染层的 `microappHost` 单例里。会话上下文（工作区根目录）就是靠它传给后端的。
 *  若新窗口自建一份绑定与 WS 连接：① 多一条 WS、② 同一条回包会被两个窗口各答一次。
 *  所以这里在主窗口渲染层给**窗口实例**登记绑定（每次新建分配唯一 uid，与面板标签及既往窗口互不干扰），
 *  新窗口只负责承载界面。
 *
 *  生命周期约定：
 *  ① 绑定与 `microappHost.start()` 的引用计数活到窗口关闭，并在收到 `microapp:windowClosed`
 *     或确认 V98 早关（`closed: true`）时幂等释放；
 *  ② 同一 appId 已有窗口时主进程只聚焦（`reused`）：本次不当作新实例，立刻释放自身绑定；
 *  ③ 仅当正式桥暴露 `ackMicroAppWindowClose` 时为内置微应用显式请求 `closeReconciliation: 1`：
 *     先登记持有并确认已安装监听，再以宿主返回的不透明 `key` 向宿主 ACK；旧桥、缺失标记或文档失效走现有降级。
 */
import { microappHost } from "../browserAgent/microappHost";
type HandleError=(message:string)=>void;

export interface MicroAppWindowTarget {
  appId: string;
  version?: string;
  entry?: string;
  /** 面板标签的 uid：每次窗口新建会在其基础上派生唯一实例 uid */
  uid?: string;
  /** 标签**所属会话**（`bucketSessionId(桶key)`）：宿主桥据此定位工作区，不能传当前活动会话 */
  sessionId?: number | null;
  /** 外置微应用的前端地址；有值即外置（它有自己的后端，不经宿主桥） */
  externalUrl?: string;
  /** 窗口标题 / 提示里的应用名 */
  name?: string;
}

type HeldEntry = { release: () => void };

function bridge() {
  return typeof window === "undefined" ? undefined : window.chatcoderAPI;
}

/** 桌面端才有独立窗口能力（网页版没有 preload 桥）。 */
export function microAppWindowAvailable(): boolean {
  return Boolean(bridge()?.openMicroAppWindow);
}

/** 窗口实例的会话 id 兜底：调用方没给就当作「无会话」（页面照常显示，但 AI 侧无法定位工作区）。 */
function snapshot(value: number | null | undefined): number | null {
  return value == null || !Number.isFinite(Number(value)) ? null : Number(value);
}

const SAFE_UID_CHARS = /[^A-Za-z0-9._:#-]/g;
function nextNonce(): string {
  const bytes = typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function"
    ? crypto.getRandomValues(new Uint8Array(4))
    : null;
  if (bytes) return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return Math.random().toString(36).slice(2, 10).replace(/[^A-Za-z0-9]/g, "0");
}

function nextWindowUid(baseUid: string | undefined, seq: number): string {
  const suffix = `-w${seq}-${nextNonce()}`;
  const cleaned = (baseUid || "").trim().replace(SAFE_UID_CHARS, "");
  if (!cleaned) return `microapp#w${seq}-${nextNonce()}`.slice(0, 80);
  const maxBase = Math.max(1, 80 - suffix.length);
  return `${cleaned.slice(0, maxBase)}${suffix}`;
}

/** key → 释放函数（解绑 + 引用计数 -1）；按 key 与当前持有句柄幂等回收 */
const held = new Map<string, HeldEntry>();
/** 每次打开尝试的递增序号，配合随机串保证每次新建实例 UID 唯一 */
let windowSeq = 0;
let subscribedApi: Window["chatcoderAPI"] | undefined;
let unsubClosed: (() => void) | undefined;
let unsubLoadFailed: (() => void) | undefined;
let docEpoch = 0;
let watchedWin: Window | undefined;

function releaseEntry(key: string, expected?: HeldEntry): void {
  const current = held.get(key);
  if (!current || (expected && current !== expected)) return;
  held.delete(key);
  try { current.release(); } catch { /* 解绑失败不影响其它窗口 */ }
}

function retireAllHeld(): void {
  docEpoch += 1;
  for (const key of Array.from(held.keys())) releaseEntry(key);
}

function watchDocumentNavigation(): void {
  if (typeof window === "undefined" || watchedWin === window || typeof window.addEventListener !== "function") return;
  watchedWin = window;
  const retire = () => retireAllHeld();
  window.addEventListener("pagehide", retire);
  window.addEventListener("beforeunload", retire);
}

function sameDocumentContext(
  startWin: Window | undefined,
  startDoc: Document | undefined,
  startEpoch: number,
  api: NonNullable<Window["chatcoderAPI"]>,
): boolean {
  if (startEpoch !== docEpoch) return false;
  if (typeof window === "undefined" || window !== startWin) return false;
  if (startDoc && (typeof document === "undefined" || document !== startDoc)) return false;
  return bridge() === api && subscribedApi === api;
}

/** 全局订阅一次「窗口关闭 / 窗口加载失败」：前者释放绑定，后者给用户一条看得见的提示。 */
function ensureSubscribed(fail: HandleError): boolean {
  const api = bridge();
  if (!api?.onMicroAppWindowClosed) return false;
  watchDocumentNavigation();
  if (subscribedApi === api) return true;
  try { unsubClosed?.(); } catch { /* 忽略旧订阅清理异常 */ }
  try { unsubLoadFailed?.(); } catch { /* 忽略旧订阅清理异常 */ }
  unsubClosed = undefined;
  unsubLoadFailed = undefined;
  const closedOff = api.onMicroAppWindowClosed((payload) => {
    const key = typeof payload?.key === "string" ? payload.key : "";
    if (key) releaseEntry(key);
  });
  unsubClosed = typeof closedOff === "function" ? closedOff : undefined;
  const failedOff = api.onMicroAppWindowLoadFailed?.((payload) => {
    const label = String(payload?.name || payload?.appId || "微应用");
    const reason = String(payload?.desc || "").trim();
    fail(
      `「${label}」界面没能加载出来：微应用进程可能已退出，请重新打开。`
      + (reason ? `（${reason}）` : ""),
    );
  });
  unsubLoadFailed = typeof failedOff === "function" ? failedOff : undefined;
  subscribedApi = api;
  return true;
}

/**
 * 打开（或聚焦）微应用的独立窗口。返回 true = 已经在窗口里呈现给用户了。
 * 失败时已用 fail 提示原因，调用方不需要再提示一遍（但可据此决定是否回退到面板）。
 */
export async function openMicroAppWindow(target: MicroAppWindowTarget, fail: HandleError): Promise<boolean> {
  const api = bridge();
  if (!api?.openMicroAppWindow) return false; // 网页版 / 老桌面端：交给调用方决定怎么降级

  const appId = String(target.appId || "").trim();
  if (!appId) return false;
  const name = String(target.name || appId);
  const version = String(target.version || "1.0.0");
  const startWin = typeof window === "object" ? window : undefined;
  const startDoc = typeof document === "object" ? document : undefined;
  const startEpoch = docEpoch;
  const subscribed = ensureSubscribed(fail);

  // ── 外置微应用：主进程直接加载它自己的 http 地址，不需要宿主桥绑定与 closeReconciliation ──
  if (target.externalUrl) {
    const res = await api.openMicroAppWindow({ kind: "external", appId, url: target.externalUrl, name, version });
    if (!res?.ok) {
      fail(`打开「${name}」失败：${res?.error || "未知错误"}`);
      return false;
    }
    return true;
  }

  // ── 内置微应用：为每次新建生成唯一 UID 并绑定（不覆盖既往实例）──
  windowSeq += 1;
  const windowUid = nextWindowUid(target.uid, windowSeq);
  const sessionId = snapshot(target.sessionId);
  const stopHost = microappHost.start(); // 引用计数：面板标签全关掉后桥仍在线
  const unbind = microappHost.bind({ uid: windowUid, sessionId, appId, version });
  let released = false;
  const releaseSelf = () => {
    if (released) return;
    released = true;
    try { unbind(); } finally { stopHost(); }
  };

  const wantsCloseAck = subscribed && typeof api.ackMicroAppWindowClose === "function";
  const opts: MicroAppWindowOpts = {
    kind: "builtin",
    appId,
    version,
    entry: target.entry || "",
    uid: windowUid,
    sessionId,
    name,
    ...(wantsCloseAck ? { closeReconciliation: 1 } : {}),
  };

  let res: MicroAppWindowResult | undefined;
  try {
    res = await api.openMicroAppWindow(opts);
  } catch (err) {
    releaseSelf();
    if (sameDocumentContext(startWin, startDoc, startEpoch, api) || !subscribed) {
      fail(`打开「${name}」失败：${String(err)}`);
    }
    return false;
  }

  if (subscribed && !sameDocumentContext(startWin, startDoc, startEpoch, api)) {
    releaseSelf();
    return false;
  }
  if (!res?.ok) {
    releaseSelf();
    fail(`打开「${name}」失败：${res?.error || "未知错误"}`);
    return false;
  }
  if (res.reused) {
    // 已有窗口：不当作新实例，立刻释放自身绑定也不调用 ACK
    releaseSelf();
    return true;
  }

  const key = typeof res.key === "string" ? res.key : "";
  // ── V98 正式原生关窗对账：仅在桥确有 ACK 且回包显式声明 closeReconciliation === 1 时启用 ──
  if (wantsCloseAck && res.closeReconciliation === 1) {
    if (!key || held.has(key) || !ensureSubscribed(fail) || !sameDocumentContext(startWin, startDoc, startEpoch, api)) {
      releaseSelf();
      return false;
    }
    // 先按不透明 key 建持有（监听已在 open 前就绪），再向宿主 ACK，统一覆盖早关和后关
    const entry: HeldEntry = { release: releaseSelf };
    held.set(key, entry);
    try {
      const ack = await api.ackMicroAppWindowClose!(key);
      if (!sameDocumentContext(startWin, startDoc, startEpoch, api)) {
        releaseEntry(key, entry);
        return false;
      }
      if (!ack?.ok || ack.key !== key || typeof ack.closed !== "boolean") {
        releaseEntry(key, entry);
        if (ack?.error) fail(String(ack.error));
        return false;
      }
      if (ack.closed) {
        // 早关：窗口在 ACK 到达前已关闭，幂等释放本次持有，不自动重开
        releaseEntry(key, entry);
      }
      return true;
    } catch {
      releaseEntry(key, entry);
      return false;
    }
  }

  // ── 旧桥 / 缺标记降级：沿用原 key 持有与 onMicroAppWindowClosed 清理 ──
  if (key) {
    if (held.has(key)) releaseEntry(key);
    held.set(key, { release: releaseSelf });
  } else {
    releaseSelf();
  }
  return true;
}
