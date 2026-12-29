import { collaborationHttp as http } from "../../../client/src/api/client";

export interface VoiceModelTier {
  id: string;
  name?: string;
  label?: string;
  tagline?: string;
  desc?: string;
  size_mb: number;
  recommended: boolean;
  kind: "sensevoice" | "whisper";
  installed: boolean;
  active: boolean;
}

export interface VoiceDownloadProgress {
  active: boolean;
  paused?: boolean;
  tier?: string | null;
  stage?: string;
  downloaded_bytes?: number;
  downloaded?: number;
  total_bytes?: number;
  total?: number;
  percent?: number;
  pct?: number;
  speed_bps?: number;
  error?: string | null;
}

export interface VoiceSttStatus {
  active: string | null;
  ready: boolean;
  models_dir: string;
  refine_model_id?: number;
  runtime_installed: boolean;
  system_available: boolean;
  cloud_configured: boolean;
  cloud_url: string;
  cloud_model: string;
  tiers: VoiceModelTier[];
  download: VoiceDownloadProgress;
}

export interface VoiceTranscribeResult {
  ok: boolean;
  text: string;
  engine: string;
  elapsed_ms: number;
}

const OPEN_MODELS_EVENT = "chatcoder:open-voice-models";

export interface VoiceRefineResult {
  ok: boolean;
  text: string;
  original: string;
  refined: boolean;
  model_name?: string;
  ms?: number;
}

export const voiceApi = {
  status: () => http.get<VoiceSttStatus>("/audio/stt-status"),
  transcribe: (body: { audio_base64: string; language?: string; engine?: string }) =>
    http.post<VoiceTranscribeResult>("/audio/transcribe", body),
  refine: (body: { text: string; session_id?: number | null; model_id?: number | null; timeout_ms?: number }) =>
    http.post<VoiceRefineResult>("/audio/refine", body),
  startDownload: (tier: string) =>
    http.post<VoiceSttStatus>("/audio/models/download", { tier }),
  cancelDownload: (mode: "pause" | "cancel" = "cancel") =>
    http.post<VoiceSttStatus>("/audio/models/cancel", { mode }),
  selectEngine: (body: {
    active: string;
    tier?: string;
    cloud_url?: string;
    cloud_key?: string;
    cloud_model?: string;
    refine_model_id?: number;
  }) => http.post<VoiceSttStatus>("/audio/models/select", { ...body, tier: body.tier ?? body.active }),
  removeModel: (tier: string) =>
    http.del<{ ok: boolean; removed: string }>(`/audio/models/${encodeURIComponent(tier)}`),
};

/** 触发全局语音模型选择/下载弹窗（供常规输入框、协作输入框、设置页与屏幕蓝光 HUD 共享）。 */
export function requestOpenVoiceModels(opts?: { autoStart?: () => void }) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_MODELS_EVENT, { detail: opts ?? {} }));
}

export function onOpenVoiceModels(handler: (opts?: { autoStart?: () => void }) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    handler((ev as CustomEvent<{ autoStart?: () => void }>).detail);
  };
  window.addEventListener(OPEN_MODELS_EVENT, listener);
  return () => window.removeEventListener(OPEN_MODELS_EVENT, listener);
}
