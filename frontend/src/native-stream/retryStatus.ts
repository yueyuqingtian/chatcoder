/** plan-tr23-1 / plan-retry-ui-23：只展示安全的错误类别、状态码、重试次数和等待秒数，绝不带入上游响应原文。 */
const KIND_LABEL: Record<string, string> = {
  http_404: "遇到 HTTP 404",
  rate_limit: "请求过于频繁（HTTP 429）",
  timeout: "请求超时",
  network: "连接异常",
  empty_response: "响应不完整",
};

export function retryStatus(event: string, data: Record<string, unknown>): string | undefined {
  if (event === "retry.refreshing") return "正在更新 Ta+3 模型授权…";
  if (event === "retry.sending") return "正在重新请求模型…";
  if (event !== "retry.waiting") return;
  const count = Number(data.attempt), total = Number(data.max_retries), delay = Number(data.wait_secs);
  if (!Number.isInteger(count) || !Number.isInteger(total) || count < 1 || count > total || total > 20 ||
      !Number.isFinite(delay) || delay < 0 || delay > 3600) return;
  const kind = typeof data.error_kind === "string" ? data.error_kind : "";
  const status = Number(data.http_status);
  let head = KIND_LABEL[kind];
  if (!head && kind === "server_error" && Number.isInteger(status) && status >= 500 && status <= 599) {
    head = `服务暂时异常（HTTP ${status}）`;
  }
  if (!head) head = "请求暂时失败";
  return `${head}，${delay} 秒后重试（${count}/${total}）`;
}
