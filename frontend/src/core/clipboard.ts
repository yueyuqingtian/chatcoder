/** plan-fix19-24：统一剪贴板写入通路——桌面版优先主进程 clipboard.writeText，
 *  其次 Clipboard API，最后隐藏 textarea + execCommand 兜底，避免 Chromium 权限/焦点导致「复制失败」。 */
export async function writeClipboardText(text: string): Promise<boolean> {
  const desktop = (
    typeof window !== "undefined"
      ? (window as unknown as {
          chatcoderAPI?: { copyText?: (value: string) => Promise<{ ok?: boolean } | undefined> };
        }).chatcoderAPI
      : undefined
  );
  if (desktop?.copyText) {
    try {
      const res = await desktop.copyText(text);
      if (res && res.ok !== false) return true;
    } catch { /* 继续回退 */ }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* 继续回退 */ }
  }
  if (typeof document !== "undefined") {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "fixed";
      el.style.top = "-9999px";
      el.style.opacity = "0";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      el.remove();
      return ok;
    } catch { /* ignore */ }
  }
  return false;
}
