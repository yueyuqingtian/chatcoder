/** 自动更新全局状态（electron-updater 主进程状态机的渲染侧镜像）。
 * 主进程推送 app:updateStatus；本模块负责订阅 + 动作转发，供侧栏更新按钮
 * 与设置「关于」页共享同一份状态。
 *
 * plan-230-1144 M4.2: 扩展发布内容可见能力——
 * - available/downloaded 状态携带 releaseNotes/releaseDate（主进程透传）；
 * - releaseHistory：按需拉取 GitHub Releases 全量历史（失败回落本地 CHANGELOG）；
 * - pendingWhatsNew：升级后首启"本次更新"弹窗数据（consumeWhatsNew 判定）。 */
import { createStore } from "zustand/vanilla";

import { htmlReleaseNotesToMarkdown } from "../utils/releaseNotes";

/** 下载阶段（plan-20261021-usage-update）：点击后先「连接中」，有数据后「下载中」；
 *  断网 / 抖动时「等待网络 / 重试中」（已下载的部分保留，恢复后接着下）；下完后「校验中」 */
export type DownloadPhase = "connecting" | "downloading" | "waiting" | "retrying" | "verifying";

export type UpdateTier = "primary" | "mirror" | "github";

export type UpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available"; version: string; notes?: string; releaseDate?: string }
  | { state: "none" }
  | {
      state: "downloading"; version?: string; notes?: string; percent: number;
      transferred?: number; total?: number; bytesPerSecond?: number;
      phase?: DownloadPhase; source?: string; attempt?: number;
      /** 当前线路层级（plan-20261022-update-route）：自建源 / 镜像 / GitHub（慢速兜底） */
      tier?: UpdateTier;
      /** 换源退避：多少毫秒后尝试 nextLabel 这条线路 */
      retryInMs?: number; nextLabel?: string;
      /** true = 发现新版本后的静默自动下载（非用户点击触发） */
      auto?: boolean;
    }
  | { state: "downloaded"; version: string; notes?: string; releaseDate?: string }
  | { state: "error"; message: string }
  | { state: "unsupported" };

export interface ReleaseNote {
  version: string;
  name: string;
  date: string;
  notes: string;
  prerelease?: boolean;
}

/** plan-20261024-update-channel：下载通道 id —— 镜像1 / 镜像2 / GitHub 直连 */
export type UpdateChannelId = "mirror1" | "mirror2" | "github";

/** 通道候选顺序（界面按此顺序渲染卡片，与主进程 CHANNEL_IDS 一致） */
export const UPDATE_CHANNEL_IDS: UpdateChannelId[] = ["mirror1", "mirror2", "github"];

/** 单条通道的测速结果（主进程 update-channels.cjs 的 publicReport 逐字段对应） */
export interface ChannelProbe {
  ok: boolean;
  /** 首字节耗时（毫秒），不含传数据的耗时 */
  ms: number;
  bytesPerSecond: number;
  /** 失败原因（成功时为空串），界面上归并为「不可用」 */
  reason: string;
}

export interface ChannelReport {
  channels: Record<UpdateChannelId, ChannelProbe>;
  /** 测速最快的一条；全部失败时为 null */
  best: UpdateChannelId | null;
  /** 测速时间戳（毫秒）；0 = 还没测过 */
  testedAt: number;
}

/** 通道快照 —— 主进程 getUpdateChannels / measureUpdateChannels / setUpdateChannel 的返回值 */
export interface ChannelSnapshot {
  report: ChannelReport | null;
  /** 测速得出的最快通道 */
  preferred: UpdateChannelId | null;
  /** 当前实际生效通道（手动指定优先，否则测速最优，最后回落镜像1） */
  effective: UpdateChannelId;
  /** "auto" = 按测速自动选；否则为手动指定 */
  mode: UpdateChannelId | "auto";
  /** 正在测速 */
  measuring: boolean;
  labels: Record<UpdateChannelId, string>;
}

interface UpdaterStore {
  status: UpdateStatus;
  appVersion: string;
  listening: boolean;
  /** 更新历史（自建源 → GitHub Releases；离线时回落本地 changelog） */
  releaseHistory: ReleaseNote[];
  releaseSource: "mirror" | "github" | "local" | "none" | "";
  /** 升级后首启"本次更新"数据；null=无需展示 */
  pendingWhatsNew: ReleaseNote[] | null;
  /** 发现新版本时自动静默下载（设置「关于」里的开关；默认开，与主进程默认一致） */
  autoDownload: boolean;
  setAutoDownload: (on: boolean) => Promise<void>;
  /** plan-20261024-update-channel：下载通道快照（测速结果 / 优选 / 生效通道）；null = 未就绪或非桌面端 */
  channels: ChannelSnapshot | null;
  /** 重新测速（点击即进入「测速中」，不等主进程推送） */
  measureChannels: () => Promise<void>;
  /** 手动指定通道；"auto" 恢复按测速自动选 */
  setChannel: (id: UpdateChannelId | "auto") => Promise<void>;
  /** 订阅主进程状态推送（幂等，App 挂载时调用一次） */
  init: () => void;
  checkForUpdates: () => Promise<void>;
  downloadUpdate: () => Promise<void>;
  /** 取消下载：回到「发现新版本」，已下载的部分保留，再次下载从镜像线路开始 */
  cancelDownload: () => Promise<void>;
  /** 切回第一优先级（镜像）：重置线路优先级后接着下 */
  switchToPrimary: () => Promise<void>;
  installUpdate: () => Promise<void>;
  /** 拉取更新历史（AboutPanel 打开时调用，缓存于 store） */
  loadReleaseHistory: (force?: boolean) => Promise<void>;
  /** 升级后首启判定：返回需要展示的"本次更新"列表并置 pendingWhatsNew */
  checkWhatsNew: () => Promise<void>;
  dismissWhatsNew: () => void;
}

// IPC 来自多个异步读口：推送、用户动作和初始化快照的顺序可能不同。
// 以事件实况优先，更新、渠道、自动下载和历史互不使对方失效。
let statusCall = 0, statusEvent = 0, channelStamp = 0, autoStamp = 0, historyStamp = 0;
let confirmedAuto = true;
let readingHistory: { force: boolean; task: Promise<void> } | null = null;

export const updaterState = createStore<UpdaterStore>((set, get) => ({
  status: { state: "idle" },
  appVersion: "",
  listening: false,
  autoDownload: true,
  releaseHistory: [],
  releaseSource: "",
  pendingWhatsNew: null,
  channels: null,
  init: () => {
    if (get().listening) return;
    set({ listening: true });
    const api = window.chatcoderAPI;
    if (!api) return;
    const initial = { status: statusEvent, call: statusCall, channel: channelStamp, auto: autoStamp };
    api.onUpdateStatus?.((s) => {
      if (!isUpdateStatus(s)) return;
      statusEvent++;
      set({ status: normalizeStatus(s) });
    });
    // 推送或用户操作优先；启动时异步读取的旧快照不能回退新版本或复原手动选择。
    void api.getUpdateState?.().then((s) => {
      if (initial.status === statusEvent && initial.call === statusCall && isUpdateStatus(s)) set({ status: normalizeStatus(s) });
    }).catch(() => {});
    void api.getAppVersion?.().then((v) => set({ appVersion: v || "" })).catch(() => {});
    void api.getUpdateSettings?.().then((s) => {
      if (s && typeof s.autoDownload === "boolean" && initial.auto === autoStamp) {
        confirmedAuto = s.autoDownload;
        set({ autoDownload: confirmedAuto });
      }
    }).catch(() => {});
    api.onUpdateChannels?.((snap) => {
      const next = normalizeChannels(snap);
      if (next) {
        channelStamp++;
        set({ channels: next });
      }
    });
    void api.getUpdateChannels?.().then((snap) => {
      if (initial.channel !== channelStamp) return;
      const next = normalizeChannels(snap);
      if (next) set({ channels: next });
    }).catch(() => {});
    // plan-230-1144 M4.2: 升级后首启判定（异步，不阻塞初始化）
    void get().checkWhatsNew();
  },
  checkForUpdates: async () => {
    const api = window.chatcoderAPI;
    const before = get().status;
    if (!api?.checkForUpdates || ["checking", "downloading", "downloaded", "unsupported"].includes(before.state)) return;
    const request = ++statusCall;
    set({ status: { state: "checking" } });
    let value: unknown;
    try { value = await api.checkForUpdates(); } catch { /* 若主进程已有更新，保留它 */ }
    if (request !== statusCall || get().status.state !== "checking") return;
    set({ status: isUpdateStatus(value) && value.state !== "checking" ? normalizeStatus(value) :
      { state: "error", message: "未收到有效检查结果。请稍后重试。" } });
  },
  downloadUpdate: async () => {
    const api = window.chatcoderAPI;
    const before = get().status;
    if (!api?.downloadUpdate || before.state !== "available") return;
    const request = ++statusCall;
    const pushed = statusEvent;
    set({ status: { state: "downloading", version: before.version, notes: before.notes, percent: 0, phase: "connecting" } });
    let value: unknown;
    try { value = await api.downloadUpdate(); } catch { /* 没有新事件时恢复上一个可用状态 */ }
    if (request !== statusCall || pushed !== statusEvent) return;
    set({ status: isUpdateStatus(value) ? normalizeStatus(value) : before });
  },
  cancelDownload: async () => {
    const api = window.chatcoderAPI;
    const before = get().status;
    if (!api?.cancelUpdateDownload || before.state !== "downloading" || before.phase === "verifying") return;
    const request = ++statusCall;
    const pushed = statusEvent;
    try {
      const value = await api.cancelUpdateDownload();
      if (request === statusCall && pushed === statusEvent && isUpdateStatus(value)) set({ status: normalizeStatus(value) });
    } catch { /* 取消尚未确认，不能显示已取消 */ }
  },
  switchToPrimary: async () => {
    const api = window.chatcoderAPI;
    const before = get().status;
    if (!api?.switchUpdateSourceToPrimary || before.state !== "downloading" || before.phase === "verifying") return;
    const request = ++statusCall;
    const pushed = statusEvent;
    set({ status: { ...before, phase: "connecting", tier: "mirror", source: "镜像", retryInMs: undefined, nextLabel: undefined } });
    let value: unknown;
    try { value = await api.switchUpdateSourceToPrimary(); } catch { /* 保持原线路 */ }
    if (request !== statusCall || pushed !== statusEvent) return;
    set({ status: isUpdateStatus(value) ? normalizeStatus(value) : before });
  },
  measureChannels: async () => {
    const api = window.chatcoderAPI;
    const prev = get().channels;
    if (!api?.measureUpdateChannels || prev?.measuring) return;
    const request = ++channelStamp;
    if (prev) set({ channels: { ...prev, measuring: true } });
    let next: ChannelSnapshot | null = null;
    try { next = normalizeChannels(await api.measureUpdateChannels()); } catch { /* 恢复已确认结果 */ }
    if (request === channelStamp) set({ channels: next ?? prev });
  },
  setChannel: async (id) => {
    const api = window.chatcoderAPI;
    if (!api?.setUpdateChannel || !(id === "auto" || isChannelId(id))) return;
    const request = ++channelStamp;
    const prev = get().channels;
    if (prev) set({ channels: { ...prev, mode: id, effective: id === "auto" ? prev.preferred || prev.effective : id } });
    let next: ChannelSnapshot | null = null;
    try { next = normalizeChannels(await api.setUpdateChannel(id)); } catch { /* 未确认时回退 */ }
    if (request === channelStamp) set({ channels: next ?? prev });
  },
  setAutoDownload: async (on) => {
    const api = window.chatcoderAPI;
    if (!api?.setUpdateSettings || typeof on !== "boolean") return;
    const request = ++autoStamp;
    set({ autoDownload: on });
    try {
      const reply = await api.setUpdateSettings({ autoDownload: on });
      if (request !== autoStamp) return;
      if (reply && typeof reply.autoDownload === "boolean") confirmedAuto = reply.autoDownload;
    } catch { /* 保留最后已确认的设置 */ }
    if (request === autoStamp) set({ autoDownload: confirmedAuto });
  },
  installUpdate: async () => {
    if (get().status.state === "downloaded") await window.chatcoderAPI?.installUpdate?.();
  },
  loadReleaseHistory: async (force = false) => {
    const api = window.chatcoderAPI;
    if (!api?.getReleaseNotes || (!force && get().releaseHistory.length)) return;
    if (readingHistory && (!force || readingHistory.force)) return readingHistory.task;
    const ticket = ++historyStamp;
    const run = async () => {
      try {
        const reply = await api.getReleaseNotes!({ limit: 20 });
        if (ticket !== historyStamp) return;
        if (reply?.ok && Array.isArray(reply.releases)) {
          set({ releaseHistory: normalizeReleases(reply.releases), releaseSource: reply.source });
        } else {
          set({ releaseSource: "none" });
        }
      } catch {
        if (ticket === historyStamp) set({ releaseSource: "none" });
      }
    };
    const task = run();
    readingHistory = { force, task };
    try { await task; } finally { if (ticket === historyStamp) readingHistory = null; }
  },
  checkWhatsNew: async () => {
    const api = window.chatcoderAPI;
    if (!api?.consumeWhatsNew) return;
    try {
      const verdict = await api.consumeWhatsNew();
      if (!verdict?.show) return;
      const r = await api.getWhatsNew?.({ from: verdict.from, to: verdict.version });
      const releases = normalizeReleases(r?.releases || []);
      if (r?.ok && releases.length > 0) {
        set({ pendingWhatsNew: releases });
      } else if (get().status.state === "downloaded" || get().status.state === "available") {
        // 离线回落：至少展示当前版本的状态机携带的 notes
        const st = get().status as { version?: string; notes?: string; releaseDate?: string };
        if (st.notes) {
          set({ pendingWhatsNew: [{
            version: st.version || verdict.version,
            name: "", date: st.releaseDate || "",
            notes: htmlReleaseNotesToMarkdown(st.notes),
          }] });
        }
      }
    } catch { /* ignore */ }
  },
  dismissWhatsNew: () => set({ pendingWhatsNew: null }),
}));

function isUpdateStatus(v: unknown): v is UpdateStatus {
  if (!v || typeof v !== "object") return false;
  const row = v as Record<string, unknown>;
  if (row.notes != null && typeof row.notes !== "string") return false;
  switch (row.state) {
    case "available": case "downloaded": return typeof row.version === "string" && !!row.version.trim();
    case "downloading": return typeof row.percent === "number" && Number.isFinite(row.percent);
    case "error": return typeof row.message === "string";
    case "idle": case "checking": case "none": case "unsupported": return true;
    default: return false;
  }
}

/** 状态机里的 notes 可能是 HTML（electron-builder 写入 latest.yml 的 releaseNotes），
 * 统一转成 Markdown 后再入库，保证侧栏浮窗 / 设置页 / 首启弹窗排版一致。 */
function normalizeStatus(s: UpdateStatus): UpdateStatus {
  if ((s.state === "available" || s.state === "downloading" || s.state === "downloaded") && s.notes) {
    return { ...s, notes: htmlReleaseNotesToMarkdown(s.notes) };
  }
  return s;
}

function normalizeReleases(list: ReleaseNote[]): ReleaseNote[] {
  return list.map((r) => ({ ...r, notes: htmlReleaseNotesToMarkdown(r.notes || "") }));
}

function isChannelId(v: unknown): v is UpdateChannelId {
  return v === "mirror1" || v === "mirror2" || v === "github";
}

/** plan-20261024-update-channel：主进程快照收窄。
 *  preload 缺失（dev / 非桌面端）或结构不认识时返回 null，关于页据此不渲染通道区，
 *  而不是拿半截数据画出「未测速」的假卡片。 */
function normalizeChannels(v: unknown): ChannelSnapshot | null {
  if (!v || typeof v !== "object") return null;
  const raw = v as Record<string, unknown>;
  if (!("effective" in raw) && !("report" in raw)) return null;
  const labels = (raw.labels && typeof raw.labels === "object" ? raw.labels : {}) as Record<string, unknown>;
  const report = raw.report && typeof raw.report === "object" ? (raw.report as ChannelReport) : null;
  return {
    report,
    preferred: isChannelId(raw.preferred) ? raw.preferred : null,
    effective: isChannelId(raw.effective) ? raw.effective : "mirror1",
    mode: raw.mode === "auto" ? "auto" : isChannelId(raw.mode) ? raw.mode : "auto",
    measuring: raw.measuring === true,
    labels: {
      mirror1: typeof labels.mirror1 === "string" ? labels.mirror1 : "镜像1",
      mirror2: typeof labels.mirror2 === "string" ? labels.mirror2 : "镜像2",
      github: typeof labels.github === "string" ? labels.github : "github",
    },
  };
}
