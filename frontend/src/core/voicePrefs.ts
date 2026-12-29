import { ref } from "vue";
import { getDesktopOverlayPort } from "../ports/hostPort";

/**
 * plan-r0108-4：统一语音偏好配置（修改即持久化并同步到屏幕覆盖层 HUD）。
 * 包含：电脑操控电话式实时对话、开口打断播报（Barge-in）、VAD 停顿自动发送阈值与灵敏度、
 * AI 语音播报（TTS）、常规对话自动朗读、音色名称、语速以及简体中文优先选项。
 */
export interface VoicePrefs {
  /** 电脑操控时自动开启免点击电话式实时语音对话 */
  desktopVoiceCall: boolean;
  /** 说话瞬间自动打断 AI 语音播报与后续排队动作 */
  bargeIn: boolean;
  /** 静音停顿多久自动发送当前说话内容（毫秒） */
  silenceEndpointMs: number;
  /** 人声检测灵敏度（1=低灵敏防噪，5=高灵敏轻声可触发） */
  vadSensitivity: number;
  /** 电脑操控期间开启 AI 语音播报 */
  desktopTts: boolean;
  /** 常规对话回复自动朗读 */
  ttsEnabled: boolean;
  /** 首选播报音色名称（空串为自动选择自然中文女声/男声） */
  voiceName: string;
  /** 播报语速（0.75 ~ 1.50） */
  ttsRate: number;
  /** 自动发送语音转写结果（输入框麦克风） */
  composerAutoSend: boolean;
  /** 识别文本优先转为简体中文 */
  preferSimplified: boolean;
  /** 语音识别后调用大模型极速校对错别字（禁用思考、不改语义） */
  voiceRefineEnabled: boolean;
  /** 校对专用模型 ID（0=跟随当前会话模型） */
  voiceRefineModelId: number;
  /** 屏幕顶部 AI 汇报文字最多显示行数（1 或 2） */
  overlayTextLines: number;
  /** 屏幕顶部 AI 汇报文字停留时长（秒，0=一直显示） */
  overlayTextDurationSec: number;
  /** 智能防外放/视频串音过滤（耳机场景不受影响） */
  mediaBleedGuard: boolean;
  /** 检测到外部软件播放音视频时暂停自动收音（严格模式） */
  pauseVoiceOnMedia: boolean;
}

const PREFS_KEY = "cc.voice.prefs";
const LEGACY_TTS_KEY = "cc.voice.tts";

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  desktopVoiceCall: true,
  bargeIn: true,
  // plan-r0108-13：常驻推理后停顿切分收敛至 450ms，且默认关闭同步阻塞校对（开启后亦改为后台非阻塞替换）。
  silenceEndpointMs: 450,
  vadSensitivity: 3,
  desktopTts: true,
  ttsEnabled: false,
  voiceName: "",
  ttsRate: 1.08,
  composerAutoSend: false,
  preferSimplified: true,
  voiceRefineEnabled: false,
  voiceRefineModelId: 0,
  overlayTextLines: 2,
  overlayTextDurationSec: 5,
  mediaBleedGuard: true,
  pauseVoiceOnMedia: false,
};

function clamp(n: number, lo: number, hi: number): number {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

function loadPrefs(): VoicePrefs {
  let base = { ...DEFAULT_VOICE_PREFS };
  try {
    if (typeof localStorage !== "undefined") {
      if (localStorage.getItem(LEGACY_TTS_KEY) === "1") base.ttsEnabled = true;
      const raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<VoicePrefs>;
        base = {
          desktopVoiceCall: parsed.desktopVoiceCall ?? base.desktopVoiceCall,
          bargeIn: parsed.bargeIn ?? base.bargeIn,
          silenceEndpointMs: clamp(Number(parsed.silenceEndpointMs ?? base.silenceEndpointMs), 400, 1800),
          vadSensitivity: Math.round(clamp(Number(parsed.vadSensitivity ?? base.vadSensitivity), 1, 5)),
          desktopTts: parsed.desktopTts ?? base.desktopTts,
          ttsEnabled: parsed.ttsEnabled ?? base.ttsEnabled,
          voiceName: typeof parsed.voiceName === "string" ? parsed.voiceName : "",
          ttsRate: Number(clamp(Number(parsed.ttsRate ?? base.ttsRate), 0.75, 1.5).toFixed(2)),
          composerAutoSend: parsed.composerAutoSend ?? base.composerAutoSend,
          preferSimplified: parsed.preferSimplified ?? base.preferSimplified,
          voiceRefineEnabled: parsed.voiceRefineEnabled ?? base.voiceRefineEnabled,
          voiceRefineModelId: Math.max(0, Math.round(Number(parsed.voiceRefineModelId ?? base.voiceRefineModelId) || 0)),
          overlayTextLines: Number(parsed.overlayTextLines) === 1 ? 1 : 2,
          overlayTextDurationSec: normalizeOverlayDuration(parsed.overlayTextDurationSec ?? base.overlayTextDurationSec),
          mediaBleedGuard: parsed.mediaBleedGuard ?? base.mediaBleedGuard,
          pauseVoiceOnMedia: parsed.pauseVoiceOnMedia ?? base.pauseVoiceOnMedia,
        };
      }
    }
  } catch { /* ignore */ }
  return base;
}

export const voicePrefs = ref<VoicePrefs>(loadPrefs());

export function syncVoicePrefsToOverlay() {
  try {
    getDesktopOverlayPort().syncVoicePrefs?.({ ...voicePrefs.value });
  } catch { /* ignore */ }
}

function normalizeOverlayDuration(raw: unknown): number {
  const n = Math.round(Number(raw));
  return [0, 3, 5, 8, 15].includes(n) ? n : 5;
}

export function updateVoicePrefs(patch: Partial<VoicePrefs>) {
  const cur = voicePrefs.value;
  const next: VoicePrefs = {
    desktopVoiceCall: patch.desktopVoiceCall ?? cur.desktopVoiceCall,
    bargeIn: patch.bargeIn ?? cur.bargeIn,
    silenceEndpointMs: clamp(Number(patch.silenceEndpointMs ?? cur.silenceEndpointMs), 400, 1800),
    vadSensitivity: Math.round(clamp(Number(patch.vadSensitivity ?? cur.vadSensitivity), 1, 5)),
    desktopTts: patch.desktopTts ?? cur.desktopTts,
    ttsEnabled: patch.ttsEnabled ?? cur.ttsEnabled,
    voiceName: typeof patch.voiceName === "string" ? patch.voiceName : cur.voiceName,
    ttsRate: Number(clamp(Number(patch.ttsRate ?? cur.ttsRate), 0.75, 1.5).toFixed(2)),
    composerAutoSend: patch.composerAutoSend ?? cur.composerAutoSend,
    preferSimplified: patch.preferSimplified ?? cur.preferSimplified,
    voiceRefineEnabled: patch.voiceRefineEnabled ?? cur.voiceRefineEnabled,
    voiceRefineModelId: Math.max(0, Math.round(Number(patch.voiceRefineModelId ?? cur.voiceRefineModelId) || 0)),
    overlayTextLines: Number(patch.overlayTextLines ?? cur.overlayTextLines) === 1 ? 1 : 2,
    overlayTextDurationSec: normalizeOverlayDuration(patch.overlayTextDurationSec ?? cur.overlayTextDurationSec),
    mediaBleedGuard: patch.mediaBleedGuard ?? cur.mediaBleedGuard,
    pauseVoiceOnMedia: patch.pauseVoiceOnMedia ?? cur.pauseVoiceOnMedia,
  };
  voicePrefs.value = next;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      localStorage.setItem(LEGACY_TTS_KEY, next.ttsEnabled ? "1" : "0");
    }
  } catch { /* ignore */ }
  syncVoicePrefsToOverlay();
}
