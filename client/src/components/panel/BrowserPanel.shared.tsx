import { type ElementInfo } from "../../store/browser";
import { usePanelStore } from "../../store/panel";
import { isBrowserHttpUrl } from "./browserLibrary";

/** 从未显示过的面板：按「面板宽度 × 窗口高度」估算视口，用户展开时页面尺寸基本不跳变 */
function estimateViewport(): { width: number; height: number } {
  const w = Math.max(320, Math.round(usePanelStore.getState().width) - 2);
  const h = Math.max(360, Math.round(window.innerHeight) - 150);
  return { width: w, height: h };
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return ""; }
}

function safeContextUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "file:") return url.pathname;
    return isBrowserHttpUrl(value) ? url.origin + url.pathname : "about:blank";
  } catch { return "about:blank"; }
}

function redactDiagnostic(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => safeContextUrl(url))
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|api[_-]?key|access[_-]?token)\s*["']?\s*[:=][^\n\r]*/gi, "[敏感字段已隐藏]")
    .replace(/\b(?:bearer|basic)\s+[^\s"'<>]+/gi, "[凭据已隐藏]");
}

type LoginOffer = { id: string; origin: string; username: string; update: boolean; tabId: string };

type ElementAnnotation = { x: number; y: number; source: string; info: ElementInfo | null; clickX: number; clickY: number };

type CaptureRegion = { x: number; y: number; width: number; height: number };

type BrowserPanelInput = {
  /** plan-41-233：标签所属会话（undefined=跟随当前会话；null=无会话的 home 桶）。 */
  sessionId?: number | null;
  /** 面板内容是否为当前可见标签（RightPanel 传入；不含面板是否折叠） */
  visible?: boolean;
};

export { estimateViewport, hostOf, redactDiagnostic, safeContextUrl };
export type { BrowserPanelInput, CaptureRegion, ElementAnnotation, LoginOffer };
