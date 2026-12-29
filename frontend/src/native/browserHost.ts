/**
 * plan-ui08-1 桌面端内置浏览器 AI 宿主桥（Vue / Vanilla，无 React 依赖）。
 * 复刻老版 client/src/browserAgent/host.ts 原语分派，接收服务端 browser.host.welcome 与 browser.request，
 * 操作右侧面板真实 webview 并通过 HostPort 调用主进程 browser-agent.cjs。
 */
import { ref } from "vue";
import {hostBatch} from "./browserHostBatch";
import {browserLease,observePage,prepareInput} from "./browserHostObserve";
import {
  findFrameByWcId,
  getFrame,
  waitFrameReady,
  waitNavigationSettled,
  type FrameRecord,
} from "../../../client/src/browserAgent/frames";
import { healParkedFrame } from "../../../client/src/browserAgent/parkGuard";
import { dispatchMouse, drawMarks, probeCheck, probeInstall, sendKeyCombo, zoomOf } from "../../../client/src/browserAgent/host.input";
import { browserState, normalizeUrl, sessionKey, type BrowserTabState } from "../../../client/src/store/browser.vanilla";
import { getBrowserHostPort } from "../ports/hostPort";

const PROTOCOL = 1;
const NOKIT = "__CC_NOKIT__";
const HOST_ID = Math.random().toString(36).slice(2, 10);
const COUNTED_KIT = new Set(["snapshot", "text", "fill", "wait", "scrollTo", "selectAll", "paste"]);

/** AI 请求浏览器时记录对应会话键，驱动右面板与浏览器页签在后台静默挂载（不强行展开右面板）。 */
export const aiBrowserSessions = new Set<string>();
export const aiBrowserSignal = ref(0);
/** 最近一次请求浏览器的会话键：只让这个会话的 browser 页签成为当前页签。 */
export const aiBrowserLast = ref("");
/** AI 正在操作浏览器而该会话面板处于收起状态时记住会话键：用户展开时直接停到 browser 页签。 */
export const aiBrowserPending = ref("");
export function requestBrowserPanel(sid: string) {
  aiBrowserLast.value = sid;
  aiBrowserSessions.add(sid);
  aiBrowserSignal.value += 1;
}

let kitSource = "";
let kitVersion = 0;
let vizSeq = 0;
const agentTab = new Map<string, string>();
const pendingEvents = new Map<string, Array<Record<string, unknown>>>();
const reservedGuestIds = new WeakMap<FrameRecord, number>();
const idleTimers = new Map<string, { done?: number; clear?: number }>();

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e || "浏览器操作失败"));

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(msg)), ms);
    p.then(
      (v) => { window.clearTimeout(t); resolve(v); },
      (e) => { window.clearTimeout(t); reject(e); },
    );
  });
}

class BrowserExecError extends Error {
  notDispatched: boolean;
  constructor(message: string, notDispatched = false) {
    super(message);
    this.name = "BrowserExecError";
    this.notDispatched = notDispatched;
  }
}

async function mainExec(rec: FrameRecord | null, op: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const exec = getBrowserHostPort().exec;
  if (!exec) throw new BrowserExecError("当前桌面宿主未启用浏览器控制能力", true);
  const r = await exec(rec?.wcId || 0, op, args);
  if (!r?.ok) {
    const rawErr = r as Record<string, unknown> | undefined;
    throw new BrowserExecError(r?.error || `浏览器原语 ${op} 执行失败`, rawErr?.notDispatched === true);
  }
  return (r.result || {}) as Record<string, any>;
}

function tabsOf(sid: string): BrowserTabState[] {
  return browserState.getState().getSessionState(sid).tabs;
}

function clearIdleTimer(sid: string) {
  const cur = idleTimers.get(sid);
  if (!cur) return;
  if (cur.done) window.clearTimeout(cur.done);
  if (cur.clear) window.clearTimeout(cur.clear);
  idleTimers.delete(sid);
}

function scheduleIdle(sid: string, receipt?: {stopped:boolean;label:string}) {
  clearIdleTimer(sid);
  const rec: { done?: number; clear?: number } = {};
  const store = browserState.getState();
  if(receipt?.stopped){
    store.patchAgent(sid, {phase:"stopped",label:receipt.label,cursor:null,highlight:null,ripple:null,updatedAt:Date.now()});
  }
  rec.done = window.setTimeout(() => {
    const st = store.getSessionState(sid);
    if (st.agent.phase === "working") {
      store.patchAgent(sid, { phase: "done",label:receipt?.label||"",cursor:null,highlight:null,ripple:null,updatedAt:Date.now() });
    }
    rec.clear = window.setTimeout(() => {
      const st2 = store.getSessionState(sid);
      if (st2.agent.phase === "done" || st2.agent.phase === "stopped") {
        store.patchAgent(sid, { phase: "idle", label: "", steps: 0, highlight: null, ripple: null, updatedAt: Date.now() });
      }
      idleTimers.delete(sid);
    }, 3200);
  }, 1800);
  idleTimers.set(sid, rec);
}

function begin(sid: string, tabId: string, label: string, countStep: boolean) {
  clearIdleTimer(sid);
  requestBrowserPanel(sid);
  const store = browserState.getState();
  const prev = store.getSessionState(sid).agent;
  const now = Date.now();
  store.patchAgent(sid, {
    phase: "working",
    tabId: tabId || prev.tabId,
    label: label || (prev.phase === "working" ? prev.label : ""),
    steps: (prev.phase === "working" ? prev.steps : 0) + Number(countStep),
    startedAt: prev.phase === "working" ? prev.startedAt : now,
    updatedAt: now,
  });
}

function openAgentTab(sid: string, url: string): BrowserTabState {
  const store = browserState.getState();
  const st = store.ensureSession(sid);
  const userBusy = Date.now() - st.userActiveAt < 6000;
  const activate = !userBusy;
  const id = store.newTab(sid, url, { owner: "ai", activate });
  if (!activate) store.updateSessionState(sid, { agentElsewhere: id });
  agentTab.set(sid, id);
  return tabsOf(sid).find((t) => t.id === id)!;
}

// plan-dkbw-1226：默认严格隔离当前会话标签，仅显式传 allowCrossSession=true 时才跨会话借用用户已登录标签。
function findTabAcrossSessions(sid: string, tabId: string, allowCrossSession = false): { sid: string; tab: BrowserTabState } | null {
  const sessions = browserState.getState().sessions;
  const direct = sessions[sid]?.tabs.find((x) => x.id === tabId);
  if (direct) return { sid, tab: direct };
  if (!allowCrossSession) return null;
  for (const [k, st] of Object.entries(sessions)) {
    const hit = st.tabs.find((x) => x.id === tabId);
    if (hit) return { sid: k, tab: hit };
  }
  return null;
}

function collectVisibleTabs(sid: string, allowCrossSession = false): Array<{ sid: string; tab: BrowserTabState; active: boolean }> {
  const state = browserState.getState();
  const cur = state.getSessionState(sid);
  const out: Array<{ sid: string; tab: BrowserTabState; active: boolean }> = [];
  const seen = new Set<string>();
  for (const t of cur.tabs) {
    if (!(t.url || t.src)) continue;
    seen.add(t.id);
    out.push({ sid, tab: t, active: t.id === cur.activeTabId });
  }
  if (!allowCrossSession) return out;
  for (const [k, st] of Object.entries(state.sessions)) {
    if (k === sid) continue;
    for (const t of st.tabs) {
      if (!(t.url || t.src) || seen.has(t.id)) continue;
      seen.add(t.id);
      out.push({ sid: k, tab: t, active: false });
    }
  }
  return out;
}

function resolveTab(
  sid: string,
  explicit?: unknown,
  prefer?: unknown,
  forNav = false,
  allowCrossSession = false,
): { sid: string; tab: BrowserTabState } {
  const store = browserState.getState();
  const st = store.ensureSession(sid);
  if (typeof explicit === "string" && explicit) {
    const hit = findTabAcrossSessions(sid, explicit, allowCrossSession);
    if (!hit) throw new Error(allowCrossSession ? `标签 ${explicit} 不存在` : `当前会话下不存在标签 ${explicit}（已启用跨会话隔离）`);
    agentTab.set(sid, hit.tab.id);
    return hit;
  }
  for (const id of [prefer, agentTab.get(sid)]) {
    if (typeof id === "string" && id) {
      const hit = findTabAcrossSessions(sid, id, allowCrossSession);
      if (hit) { agentTab.set(sid, hit.tab.id); return hit; }
    }
  }
  const active = st.tabs.find((t) => t.id === st.activeTabId);
  if (active && !active.url) {
    store.updateTab(sid, active.id, { owner: "ai" });
    agentTab.set(sid, active.id);
    return { sid, tab: { ...active, owner: "ai" } };
  }
  // 仅在当前会话内复用已打开标签，不默认跨项目/跨会话猜目标。
  if (!forNav && active && (active.url || active.src)) {
    agentTab.set(sid, active.id);
    return { sid, tab: active };
  }
  if (!forNav) {
    const localTabs = collectVisibleTabs(sid, allowCrossSession);
    const anyUser = localTabs.find((x) => x.tab.owner === "user") ?? localTabs[0];
    if (anyUser) {
      agentTab.set(sid, anyUser.tab.id);
      return { sid: anyUser.sid, tab: anyUser.tab };
    }
  }
  return { sid, tab: openAgentTab(sid, "") };
}

async function reserveForAgent(rec: FrameRecord) {
  if (!rec.wcId || reservedGuestIds.get(rec) === rec.wcId) return;
  await mainExec(rec, "reserveForAgent", {}).catch(() => null);
  reservedGuestIds.set(rec, rec.wcId);
}

async function ensureFrame(sid: string, tab: BrowserTabState): Promise<FrameRecord> {
  requestBrowserPanel(sid);
  const cur = tabsOf(sid).find((t) => t.id === tab.id) ?? tab;
  if (!cur.src && !cur.url) throw new Error("当前标签是空白页：请先用 browser_navigate 打开网页");
  const rec = await waitFrameReady(sid, tab.id, 12000);
  if (!rec) throw new Error("浏览器标签未能就绪（页面仍在加载或面板尚未挂载），请稍后重试");
  if (typeof rec.el?.executeJavaScript !== "function") throw new Error("当前环境不支持操作页面");
  await reserveForAgent(rec);
  try { healParkedFrame(rec.el as unknown as Element); } catch { /* ignore */ }
  return rec;
}

async function evalKit(rec: FrameRecord, fn: string, args: unknown, timeoutMs = 15000): Promise<any> {
  const call = `(window.__ccKit && window.__ccKit.v === ${kitVersion}) ? window.__ccKit.call(${JSON.stringify(fn)}, ${JSON.stringify(args ?? {})}) : ${JSON.stringify(NOKIT)}`;
  let r = await withTimeout(Promise.resolve(rec.el.executeJavaScript(call)), timeoutMs, "页面没有响应");
  if (r === NOKIT) {
    if (!kitSource) throw new Error("页面工具包未就绪（与服务端握手尚未完成）");
    await withTimeout(Promise.resolve(rec.el.executeJavaScript(kitSource)), 8000, "注入页面工具包超时");
    r = await withTimeout(Promise.resolve(rec.el.executeJavaScript(call)), timeoutMs, "页面没有响应");
  }
  if (!r || typeof r !== "object") throw new Error("页面工具执行失败");
  if (!r.ok) throw new Error(String(r.error || "页面工具执行失败"));
  return r.value;
}

function showTarget(sid: string, rect: unknown, x?: number, y?: number, zoom = 1) {
  const r = rect && typeof rect === "object" ? (rect as Record<string, number>) : null;
  const patch: Record<string, unknown> = {};
  if (r && Number.isFinite(r.width) && Number.isFinite(r.height)) {
    patch.highlight = { x: r.x * zoom, y: r.y * zoom, width: r.width * zoom, height: r.height * zoom, seq: ++vizSeq };
  }
  if (Number.isFinite(x) && Number.isFinite(y)) patch.cursor = { x: (x as number) * zoom, y: (y as number) * zoom };
  if (Object.keys(patch).length) browserState.getState().patchAgent(sid, patch);
}

async function drainEvents(sid: string, rec: FrameRecord | null): Promise<Array<Record<string, unknown>>> {
  const out = pendingEvents.get(sid) ?? [];
  pendingEvents.delete(sid);
  if (rec?.wcId) {
    try {
      const r = await mainExec(rec, "events", {});
      if (Array.isArray(r?.events)) out.push(...r.events);
    } catch { /* ignore */ }
  }
  return out;
}

async function baseOf(sid: string, tabId: string, rec: FrameRecord | null) {
  const t = tabsOf(sid).find((x) => x.id === tabId);
  return {
    tab: tabId,
    nav_seq: rec?.navSeq ?? 0,
    url: t?.url ?? "",
    title: t?.title ?? "",
    events: await drainEvents(sid, rec),
  };
}

async function netMark(rec: FrameRecord): Promise<number | null> {
  if (!rec.wcId) return null;
  try {
    const r = await mainExec(rec, "netSince", { since: Number.MAX_SAFE_INTEGER });
    return r?.available ? Number(r.seq) || 0 : null;
  } catch { return null; }
}

async function quietAfterNav(rec: FrameRecord, netSeq: number | null, budget: number) {
  const t0 = performance.now();
  try { await evalKit(rec, "watch", {}, 3000); } catch { return; }
  if (rec.wcId) {
    const left = Math.max(0, budget - (performance.now() - t0));
    const r = await mainExec(rec, "settle", { since: netSeq, budget_ms: left, quiet_ms: 40 }).catch(() => null);
    if (r) return;
  }
  await sleep(Math.min(200, budget));
}

async function navigateTab(sid: string, tab: BrowserTabState, a: Record<string, any>) {
  const action = a.action as string | undefined;
  const timeout = Math.max(3000, Math.min(Number(a.timeout_ms) || 30000, 60000));
  const untilLoad = a.wait === "load";
  if (action === "back" || action === "forward" || action === "reload") {
    const rec = await ensureFrame(sid, tab);
    const since = rec.navSeq;
    const domSince = rec.domSeq;
    const netSeq = await netMark(rec);
    if (action === "back") { if (!rec.el.canGoBack()) throw new Error("没有可后退的页面"); rec.el.goBack(); }
    else if (action === "forward") { if (!rec.el.canGoForward()) throw new Error("没有可前进的页面"); rec.el.goForward(); }
    else rec.el.reload();
    await waitNavigationSettled(sid, tab.id, since, timeout, { untilLoad, domSince, graceMs: 1000 });
    if (!untilLoad) await quietAfterNav(rec, netSeq, 450);
    return rec;
  }
  const url = normalizeUrl(String(a.url || ""));
  if (!url) throw new Error("url 不能为空");
  const store = browserState.getState();
  const rec0 = getFrame(sid, tab.id);
  if (rec0?.ready && typeof rec0.el?.loadURL === "function") {
    await reserveForAgent(rec0);
    store.updateTab(sid, tab.id, { url, loading: true, error: undefined });
    const since = rec0.navSeq;
    const domSince = rec0.domSeq;
    const netSeq = await netMark(rec0);
    let done = false;
    let failed = "";
    Promise.resolve(rec0.el.loadURL(url)).then(
      () => { done = true; },
      (e: unknown) => { failed = errText(e); done = true; },
    );
    let navState: "committed" | "dom_ready" | "load" | "timeout" = "timeout";
    const t0 = performance.now();
    while (performance.now() - t0 < timeout) {
      if (failed) throw new Error(`页面加载失败：${failed}`);
      if (rec0.navSeq !== since && navState === "timeout") navState = "committed";
      if (done) { navState = "load"; break; }
      if (!untilLoad && rec0.navSeq !== since && rec0.domSeq > domSince) { navState = "dom_ready"; break; }
      await sleep(30);
    }
    // plan-dkbw-1226：明确区分 committed / dom_ready / load / timeout，杜绝导航超时假装成功返回。
    if (navState === "timeout") {
      throw new Error(`页面导航超时（state: timeout，${timeout}ms 内未达到 ${untilLoad ? "load" : "dom_ready"}）`);
    }
    if (navState === "committed" && !untilLoad) {
      throw new Error(`页面已开始提交但 DOM 未在 ${timeout}ms 内就绪（state: committed）`);
    }
    if (!untilLoad) await quietAfterNav(rec0, netSeq, 800);
    return rec0;
  }
  requestBrowserPanel(sid);
  store.navigate(sid, url, tab.id);
  const rec = await waitFrameReady(sid, tab.id, 15000);
  if (!rec) throw new Error("浏览器标签未能就绪（页面仍在加载或面板尚未挂载）");
  await reserveForAgent(rec);
  try { healParkedFrame(rec.el as unknown as Element); } catch { /* ignore */ }
  if (!untilLoad) await quietAfterNav(rec, await netMark(rec), 800);
  return rec;
}

async function waitCondition(rec:FrameRecord,args:Record<string,any>){
  const timeout=Math.max(100,Math.min(Number(args.timeout_ms)||10000,60000));
  return evalKit(rec,"wait",{...args,timeout_ms:timeout},timeout+1200);
}

async function settleAfter(
  rec: FrameRecord,
  since: number,
  settleMs: number,
  o: { netSeq: number | null; consoleSeq: number; shot: boolean; shotOnIdle?: boolean;mid?:boolean },
) {
  if (!settleMs) return { navigated: rec.navSeq !== since };
  const t0 = performance.now();
  let r: Record<string, any> = {};
  if (rec.wcId) {
    r = (await mainExec(rec, "settle", { since: o.netSeq, budget_ms: settleMs, quiet_ms: o.mid ? 25 : 40, collect: true }).catch(() => null)) || {};
  } else {
    await sleep(Math.min(settleMs, 200));
  }
  const out: Record<string, any> = { ...(r.state || {}), navigated: !!r.navigated || rec.navSeq !== since, waited: Math.round(performance.now() - t0) };
  if (typeof r.visual_frames === "number") out.visual_frames = r.visual_frames;
  if (r.changes?.notices?.length) out.notices = r.changes.notices;
  if (r.changes?.added?.length) out.added = r.changes.added;
  if (r.changes?.text_changes?.length) out.text_changes = r.changes.text_changes;
  if (r.changes?.dialog) out.new_dialog = r.changes.dialog;
  if (r.changes?.closed_dialog) out.closed_dialog = r.changes.closed_dialog;
  if (r.changes?.focus_changed) out.focus_changed = true;
  if (r.net?.errors?.length) out.net_errors = r.net.errors;
  // plan-r0108-14：过滤 Chromium/ElementUI 表格良性 ResizeObserver 噪声，避免干扰 AI 判断点击结果。
  const cerr = rec.console
    .filter((e) => e.seq > o.consoleSeq && e.level === "error" && !/ResizeObserver loop/i.test(e.text))
    .slice(-3);
  if (cerr.length) out.console_errors = cerr.map((e) => e.text.slice(0, 300));
  const noChange = !out.navigated
    && r.visual_frames === 0
    && !(Number(out.mutations) > 0)
    && !(out.notices?.length)
    && !(out.added?.length)
    && !(out.text_changes?.length)
    && !out.new_dialog
    && !out.closed_dialog
    && !out.focus_changed;
  const hasError = !!(out.net_errors || out.new_dialog || (out.notices || []).some((n: any) => n.level === "error"));
  if (o.shot || hasError || (o.shotOnIdle && noChange)) {
    // plan-r0108-6 / plan-r0108-9 / plan-r0108-14：仅复用尺寸合法的非空白 Screencast 帧，否则补抓新鲜截图。
    if (r.sc_shot?.base64 && Number(r.sc_shot.width) >= 16 && Number(r.sc_shot.height) >= 16) out.shot = r.sc_shot;
    else {
      try { out.shot = await mainExec(rec, "capture", { max_side: 960, quality: 56 }); } catch (e) { out.shot_error = errText(e); }
    }
  }
  return out;
}

async function dispatch(sid: string, op: string, a: Record<string, any>): Promise<Record<string, unknown>> {
  const store = browserState.getState();
  const allowCrossSession = a.allow_cross_session === true;
  if (op === "tabs.list") {
    const st = store.getSessionState(sid);
    const all = collectVisibleTabs(sid, allowCrossSession);
    return {
      tabs: all.map(({ tab: t, active }) => ({
        id: t.id, url: t.url || t.src, title: t.title, loading: t.loading, active, owner: t.owner,
        logged_in_hint: !!t.loginProtected,
      })),
      active: st.activeTabId,
      agent_tab: agentTab.get(sid) ?? null,
      visible: document.visibilityState === "visible",
    };
  }
  if (op === "clipboard") return mainExec(null, "clipboard", a);
  if (op === "downloads") return mainExec(null, "downloads", { since_id: a.since_id, wait_ms: a.wait_ms, limit: a.limit });
  if (op === "microappCall") {
    const appId = String(a.appId || "");
    const version = String(a.version || "");
    const method = String(a.method || "");
    if (!appId || !version || !method) throw new Error("microapp-method-invalid: 缺少 appId/version/method");
    const uid = typeof a.uid === "string" ? a.uid : "";
    const payload = { appId, version, uid, method, args: a.args && typeof a.args === "object" ? a.args : {} };
    const deadline = Date.now() + 5000;
    let lastErr = "";
    for (let i = 0; i < 40; i++) {
      try {
        return await mainExec(null, "microappCall", payload);
      } catch (e) {
        lastErr = errText(e);
        if (!/^microapp-(?:guest-missing|guest-loading|bridge-missing)\b/.test(lastErr) || Date.now() >= deadline) throw e;
      }
      await sleep(120);
    }
    throw new Error(`microapp-guest-loading: ${lastErr || "微应用界面未就绪"}`);
  }
  if (op === "tabs.open") {
    begin(sid, "", String(a.label || "新建标签"), true);
    const tab = openAgentTab(sid, a.url ? normalizeUrl(String(a.url)) : "");
    const rec = a.url ? await waitFrameReady(sid, tab.id, 15000) : null;
    return baseOf(sid, tab.id, rec);
  }
  if (op === "tabs.select") {
    const hit = resolveTab(sid, a.tab);
    store.setActiveTab(hit.sid, hit.tab.id);
    return baseOf(hit.sid, hit.tab.id, getFrame(hit.sid, hit.tab.id) ?? null);
  }
  if (op === "tabs.close") {
    const hit = resolveTab(sid, a.tab);
    store.closeTab(hit.sid, hit.tab.id);
    if (agentTab.get(sid) === hit.tab.id) agentTab.delete(sid);
    return { closed: hit.tab.id };
  }
  let resolved = resolveTab(sid, a.tab, a.prefer_tab, op === "nav", allowCrossSession);
  if (op === "nav" && a.new_tab) resolved = { sid, tab: openAgentTab(sid, "") };
  const targetSid = resolved.sid;
  const tab = resolved.tab;
  const label = typeof a.label === "string" ? a.label : "";
  if (op === "nav") {
    begin(targetSid, tab.id, label || "打开网页", true);
    const rec = await navigateTab(targetSid, tab, a);
    const lease=browserLease(rec,targetSid,tab.id,{});
    const digest=a.include_digest?await evalKit(rec,"digest",{max_chars:1000},7000).catch(e=>({error:errText(e)})):undefined;
    lease.verify();
    return {...await baseOf(targetSid,tab.id,rec),digest};
  }
  if (op === "viz") {
    begin(targetSid, tab.id, label, false);
    showTarget(targetSid, a.rect);
    return baseOf(targetSid, tab.id, getFrame(targetSid, tab.id) ?? null);
  }
  const rec = await ensureFrame(targetSid, tab);
  const kit=(fn:string,query:Record<string,any>,timeout?:number)=>evalKit(rec,fn,query,timeout);
  const exec=(fn:string,query:Record<string,any>)=>mainExec(rec,fn,query);
  if (op === "frameSnapshot") {
    begin(targetSid, tab.id, label || "穿透框架读取元素", false);
    const value = await mainExec(rec, "frameSnapshot", a);
    return { ...(await baseOf(targetSid, tab.id, rec)), ...value };
  }
  if (op==="batch"||op==="observeAll") {
    if(allowCrossSession||targetSid!==sid)throw Error("聚合操作仅限当前会话");
    const lease=browserLease(rec,targetSid,tab.id,a);
    begin(targetSid,tab.id,label||(op==="batch"?"执行批量操作":"读取页面结构"),false);
    const result=op==="batch"?await hostBatch(a,{
      ...lease,kit,sleep,input:(name,q)=>{lease.verify();return dispatch(sid,name,{...q,tab:tab.id});},
      observe:(screenshot,snapshot_diff)=>observePage(lease,{screenshot,snapshot:{snapshot_diff}},kit,exec),
    }):await observePage(lease,a,kit,exec);
    return {...await baseOf(targetSid,tab.id,rec),...result};
  }
  if (op === "kit") {
    const fn = String(a.fn || "");
    begin(targetSid, tab.id, label, COUNTED_KIT.has(fn));
    if (a.rect || (Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y)))) {
      showTarget(targetSid, a.rect, Number.isFinite(Number(a.x)) ? Number(a.x) : undefined, Number.isFinite(Number(a.y)) ? Number(a.y) : undefined, zoomOf(rec));
    }
    const value = fn === "wait" ? await waitCondition(rec, a.args ?? {}) : await evalKit(rec, fn, a.args ?? {}, 20000);
    return { ...(await baseOf(targetSid, tab.id, rec)), value };
  }
  if (op === "eval") {
    begin(targetSid, tab.id, label || "执行页面脚本", true);
    const script = String(a.script || "");
    const value = await withTimeout(Promise.resolve(rec.el.executeJavaScript(script, false)), 20000, "脚本执行超时");
    return { ...(await baseOf(targetSid, tab.id, rec)), value };
  }
  if (op === "mouse" || op === "keys" || op === "text") {
    begin(targetSid, tab.id, label || "页面操作", true);
    const recCheckTab = typeof a.expected_tab === "string" && a.expected_tab;
    if (recCheckTab && a.expected_tab !== tab.id) {
      throw new Error(`目标标签已切换（预期 ${a.expected_tab}，实际 ${tab.id}），已拒绝盲目操作，请重新快照`);
    }
    const expNav = Number(a.expected_nav_seq || 0);
    if (expNav > 0 && rec.navSeq !== expNav) {
      throw new Error(`页面已发生导航（预期 nav_seq=${expNav}，实际 ${rec.navSeq}），旧引用已失效，请重新快照`);
    }
    const lease=browserLease(rec,targetSid,tab.id,a);
    const settleMs = Math.max(0, Math.min(Number(a.settle_ms) || 0, 8000));
    const consoleSeq = rec.console.length ? rec.console[rec.console.length - 1].seq : 0;
    const [win] = await Promise.all([
      mainExec(rec, "aiWindow", { ms: settleMs + 4000, accept: a.on_dialog !== "dismiss", prompt_text: a.prompt_text || "" }).catch(() => null),
      evalKit(rec, "watch", {}, 4000).catch(() => null),
      mainExec(rec, "ensureFrame", {}).catch(() => null),
    ]);
    const netSeq = win && typeof win.net_seq === "number" ? win.net_seq : null;
    a=await prepareInput(a,op,lease.verify,kit,exec);
    const since = rec.navSeq;
    const zoom = zoomOf(rec);
    let extraOut: Record<string, unknown> = {};
    if (op === "mouse") {
      const act = String(a.action || "click");
      let x = Number(a.x);
      let y = Number(a.y);
      if (a.ref && (act === "click" || act === "move")) {
        const aimed = await evalKit(rec, "aim", { ref: a.ref }, 4000);
        if (!aimed || !Number.isFinite(Number(aimed.x)) || !Number.isFinite(Number(aimed.y))) {
          throw new Error(`元素 ${String(a.ref)} 定位已失效，已拒绝沿用旧坐标，请重新执行 browser_snapshot`);
        }
        x = Number(aimed.x);
        y = Number(aimed.y);
      }
      lease.verify();
      if((act==="click"||act==="move")&&(!Number.isFinite(x)||!Number.isFinite(y)||x<0||y<0))throw Error("落点无效，请重新观察");
      // plan-dkbw-1226：视觉光标与高亮立即呈现，与真实动作彻底解耦，移除 75ms 固定动画阻塞
      showTarget(targetSid, act === "wheel" ? undefined : a.rect, x, y, zoom);
      if (act === "activate") await evalKit(rec, "activate", { ref: a.ref }, 8000);
      else if (act === "click") {
        // 仅在明确未派发（notDispatched=true）时允许回退 sendInputEvent；超时/结果未知严禁重复点击
        let cdpErr: unknown = null;
        const cdpClickOk = await mainExec(rec, "mouseCdp", {
          x, y, deadline:a.deadline, button: a.button, count: a.count, modifiers: Array.isArray(a.modifiers) ? a.modifiers : [],
        }).then(() => true).catch((e) => { cdpErr = e; return false; });
        if (!cdpClickOk) {
          const canFallback = cdpErr instanceof BrowserExecError && cdpErr.notDispatched;
          if (!canFallback) {
            throw new Error(`CDP 点击结果未知（${errText(cdpErr)}），为防重复点击已禁止自动回退重试，请重新快照核实`);
          }
          const checkable = await probeInstall(rec, x, y);
          lease.verify();
          await dispatchMouse(rec.el, { ...a, x, y }, zoom);
          if (checkable) await probeCheck(rec, since).catch(() => null);
        }
      } else {
        await dispatchMouse(rec.el, { ...a, x, y }, zoom);
      }
      if (act === "click" || act === "activate") {
        store.patchAgent(targetSid, { ripple: { x: x * zoom, y: y * zoom, seq: ++vizSeq } });
      }
    } else if (op === "keys") {
      const keys: string[] = Array.isArray(a.keys) ? a.keys.map(String) : [];
      const repeat = Math.max(1, Math.min(Number(a.repeat) || 1, 50));
      for (let r = 0; r < repeat; r++) {
        for (const combo of keys) {
          lease.verify();
          sendKeyCombo(rec.el, combo);
          if (keys.length > 1 || repeat > 1) await sleep(12);
        }
      }
    } else {
      // plan-dkbw-1226：即时展示高亮框与光标，移除 65ms 固定动画等待
      if (a.rect || (Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y)))) {
        showTarget(targetSid, a.rect, Number.isFinite(Number(a.x)) ? Number(a.x) : undefined, Number.isFinite(Number(a.y)) ? Number(a.y) : undefined, zoom);
      }
      let textErr: unknown = null;
      const cdpRes = await mainExec(rec, "textCdp", {
        text: String(a.text ?? ""),
        x: a.x,
        y: a.y,
        clear: !!a.clear,
        submit: !!a.submit,
        blur: !!a.blur,
        key_events: !!a.key_events,
        deadline:a.deadline, ref:a.ref, frame_id:a.frame?.frame_id, frame_url:a.frame?.frame_url,
      }).catch((e) => { textErr = e; return null; });
      if (cdpRes) {
        if (typeof cdpRes.actual === "string") extraOut.actual_value = cdpRes.actual;
        if (cdpRes.healed) extraOut.healed = true;
        if (cdpRes.value_mismatch) extraOut.value_mismatch = true;
      } else {
        const canFallback = textErr instanceof BrowserExecError && textErr.notDispatched;
        if (!canFallback) {
          throw new Error(`CDP 输入结果未知（${errText(textErr)}），为防双份文本或重复回车已禁止回退重插，请重新快照核实`);
        }
        lease.verify();
        if(a.frame||a.clear||a.blur||a.key_events||a.submit)throw Error("备用输入通道无法安全执行本次输入，请重新观察");
        await Promise.resolve(rec.el.insertText(String(a.text ?? "")));
      }
    }
    const settle = await settleAfter(rec, since, settleMs, { netSeq, consoleSeq, shot: !!a.shot, shotOnIdle: !!a.shot_on_idle,mid:a.batch_mid===true });
    return { ...(await baseOf(targetSid, tab.id, rec)), ...extraOut, resolved_label:a.resolved_label,settle };
  }
  if (op === "capture") {
    begin(targetSid, tab.id, label || "截图", true);
    let marks: Record<string, any> | null = null;
    if (a.marks) {
      try { marks = await evalKit(rec, "marks", {}, 8000); } catch { marks = null; }
    }
    let res = await mainExec(rec, "capture", a);
    if (marks?.items?.length) {
      try { res = { ...res, ...(await drawMarks(res, marks.items)) }; } catch { /* fallback raw */ }
      res.marks = marks.items.map((m: any) => ({ n: m.n, ref: m.ref, label: m.label }));
    }
    store.patchAgent(targetSid, { flash: store.getSessionState(targetSid).agent.flash + 1 });
    return { ...(await baseOf(targetSid, tab.id, rec)), ...res };
  }
  if (op === "logs") {
    if (a.kind === "network") {
      const res = await mainExec(rec, "network", a);
      return { tab: tab.id, ...res };
    }
    let entries = rec.console.slice();
    if (a.only_errors) entries = entries.filter((e) => e.level === "error");
    const pat = String(a.pattern || "").toLowerCase();
    if (pat) entries = entries.filter((e) => e.text.toLowerCase().includes(pat));
    const total = entries.length;
    const limit = Math.max(1, Math.min(Number(a.limit) || 50, 300));
    entries = entries.slice(-limit);
    if (a.clear) rec.console.length = 0;
    return { tab: tab.id, entries, total };
  }
  if (op === "net_body") {
    const res = await mainExec(rec, "netBody", a);
    return { tab: tab.id, ...res };
  }
  throw new Error(`未知的浏览器原语：${op}`);
}

export function onBrowserWelcome(payload: Record<string, unknown>) {
  kitSource = String(payload.kit_source || "");
  kitVersion = Number(payload.kit_version || 0);
}

export function browserHelloPayload() {
  return {
    host_id: HOST_ID,
    protocol: PROTOCOL,
    capabilities: ["batch","target_input","nav_digest","snapshot_diff","observe_fused","tabs", "nav", "kit", "eval", "mouse", "keys", "text", "capture", "logs", "network", "dialogs", "downloads"],
  };
}

export async function handleBrowserRequest(
  payload: Record<string, unknown>,
  fallbackSid: number | null | undefined,
  send: (event: string, data: Record<string, unknown>) => void,
) {
  const rid = String(payload.request_id || "");
  const sidRaw = typeof payload.session_id === "number" ? payload.session_id : fallbackSid;
  const sid = sessionKey(sidRaw);
  const op=String(payload.op||"");
  let receipt:{stopped:boolean;label:string}|undefined;
  try {
    const result = await dispatch(sid, op, (payload.args || {}) as Record<string, any>);
    // plan-core4-1228：批处理协议正常返回也可能只执行了部分步骤，统计以宿主核实的动作数为准。
    if(op==="batch"){
      const done=result.completed_steps,total=result.total_steps;
      const valid=typeof done==="number"&&typeof total==="number"&&Number.isInteger(done)&&Number.isInteger(total)&&done>=0&&done<=total&&total>0;
      receipt={stopped:!valid||result.success!==true||!!result.stopped_reason||done!==total,
        label:valid?"本批完成 "+done+"/"+total+" 步":"未确认完成步数"};
    }else if(result.value_mismatch||(result.value as {met?:boolean}|null)?.met===false||result.dispatched===false){
      receipt={stopped:true,label:result.value_mismatch?"输入未通过核对":"请核对页面"};
    }
    send("browser.response", { request_id: rid, ok: true, result });
  } catch (e) {
    receipt={stopped:true,label:"请核对页面"};
    send("browser.response", { request_id: rid, ok: false, error: errText(e) });
  } finally {
    const st = browserState.getState().getSessionState(sid);
    if (st.agent.phase === "working") scheduleIdle(sid,receipt);
  }
}

export function bindBrowserAgentEvents(notify?: (msg: string) => void): () => void {
  const off = getBrowserHostPort().onAgentEvent?.((ev) => {
    const rec = findFrameByWcId(Number(ev.wcId));
    if (!rec) return;
    const store = browserState.getState();
    if (ev.type === "login-protected") {
      store.updateTab(rec.sid, rec.tabId, { loginProtected: true });
      if (agentTab.get(rec.sid) === rec.tabId) agentTab.delete(rec.sid);
    } else if (ev.type === "dialog") {
      store.setDialog(rec.sid, {
        tabId: rec.tabId, wcId: Number(ev.wcId), type: String(ev.dialogType || "alert"),
        message: String(ev.message || ""), defaultPrompt: String(ev.defaultPrompt || ""),
      });
    } else if (ev.type === "dialog-closed") {
      const cur = store.getSessionState(rec.sid).dialog;
      if (cur && cur.wcId === Number(ev.wcId)) store.setDialog(rec.sid, null);
    } else if (ev.type === "download") {
      const state = String(ev.state || "");
      const name = String(ev.filename || "");
      if (state === "completed") notify?.(`已下载「${name}」，保存在 ${String(ev.path || "")}`);
      else if (state === "interrupted") notify?.(`「${name}」下载中断`);
    } else if (ev.type === "popup") {
      const url = String(ev.url || "");
      if (!url) return;
      const id = store.newTab(rec.sid, url, { owner: "ai", activate: false });
      const list = pendingEvents.get(rec.sid) ?? [];
      list.push({ type: "popup", tab: id, url });
      pendingEvents.set(rec.sid, list);
    }
  });
  return off ?? (() => {});
}
