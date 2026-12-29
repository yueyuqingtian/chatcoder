/** plan-r0108-10：电脑操控本地推荐快模型（Qwen3-VL 2B/4B/8B 官方 GGUF + llama.cpp）前端接口。 */
import { collaborationHttp as http } from "../../../client/src/api/client";

export interface DesktopModelTier {
  id: string;
  label: string;
  badge: string;
  size_mb: number;
  hw_hint: string;
  desc: string;
  recommended: boolean;
  installed: boolean;
  active: boolean;
  running: boolean;
}

export interface DesktopModelDownload {
  active: boolean;
  paused: boolean;
  tier: string;
  stage: string;
  downloaded_bytes: number;
  total_bytes: number;
  percent: number;
  speed_bps: number;
  error: string | null;
}

export interface DesktopModelServer {
  running: boolean;
  starting: boolean;
  tier: string | null;
  port: number | null;
  cpu_fallback: boolean;
  error: string | null;
}

export interface DesktopModelsStatus {
  ok: boolean;
  active: string | null;
  models_dir: string;
  runtime_installed: boolean;
  platform_supported: boolean;
  server: DesktopModelServer;
  tiers: DesktopModelTier[];
  download: DesktopModelDownload;
}

export const desktopModelsApi = {
  status: () => http.get<DesktopModelsStatus>("/desktop/models/status"),
  download: (tier: string) => http.post<DesktopModelsStatus>("/desktop/models/download", { tier }),
  cancel: (mode: "pause" | "cancel" = "cancel") => http.post<DesktopModelsStatus>("/desktop/models/cancel", { mode }),
  select: (active: string) => http.post<DesktopModelsStatus>("/desktop/models/select", { active }),
  stop: () => http.post<DesktopModelsStatus>("/desktop/models/stop", {}),
  remove: (tier: string) => http.del<DesktopModelsStatus>(`/desktop/models/${encodeURIComponent(tier)}`),
};
