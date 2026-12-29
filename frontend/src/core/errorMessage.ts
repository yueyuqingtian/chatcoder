/** 统一提取可定位的脱敏错误原因：优先保留后端返回的具体说明与 HTTP 状态，仅在空消息或裸网络异常时给出清晰中文指引。 */

const OPAQUE_MESSAGES = new Set(["操作未完成", "请求失败", "Failed to fetch", "Load failed"]);

function extractStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

function normalizeText(raw: string): string {
  const text = raw.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (!text) return "";
  if (/^(?:typeerror:\s*)?(?:failed to fetch|load failed|networkerror when attempting to fetch resource\.?)$/i.test(text)) {
    return "网络连接失败或本机服务未响应";
  }
  if (/^(?:aborterror:\s*)?(?:the operation was aborted|signal is aborted|请求已取消)/i.test(text)) {
    return "请求超时或已取消";
  }
  return text.length > 220 ? text.slice(0, 220) + "…" : text;
}

export function readableError(err: unknown, fallback: string): string {
  const status = extractStatus(err);
  const raw = err instanceof Error
    ? err.message
    : typeof err === "string"
      ? err
      : (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : "");
  const detail = normalizeText(raw);
  const meaningful = detail && !OPAQUE_MESSAGES.has(detail);
  if (meaningful) {
    if (status && !new RegExp(`HTTP\\s*${status}\\b`, "i").test(detail) && !detail.includes(String(status))) {
      return `${detail}（HTTP ${status}）`;
    }
    return detail;
  }
  if (status) {
    return `${fallback}（HTTP ${status}）`;
  }
  return fallback;
}
