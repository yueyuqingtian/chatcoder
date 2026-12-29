"use strict";

// 桌宠只能停止自己显示的那一轮。绝不按会话重新寻找“最新”轮次；过期目标交给服务端事务拒绝。
function petCancellation({ getWindow, getPort, request }) {
  const pending = new Set();
  return async (event, target) => {
    try {
      const win = getWindow();
      if (!win || win.isDestroyed() || !event?.sender || event.sender !== win.webContents ||
          !event.senderFrame || event.senderFrame !== win.webContents.mainFrame) {
        return { ok: false, error: "invalid_sender" };
      }
      const { turnId: tid, sessionId: sid } = target || {};
      if (!Number.isSafeInteger(tid) || tid < 1 || !Number.isSafeInteger(sid) || sid < 1) {
        return { ok: false, error: "invalid_target" };
      }
      const port = getPort();
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: "not_ready" };
      const key = sid + ":" + tid;
      if (pending.has(key)) return { ok: false, error: "pending" };
      pending.add(key);
      try {
        const res = await request("http://127.0.0.1:" + port + "/api/turns/" + tid + "/cancel?source=pet&session_id=" + sid,
          { method: "POST", signal: AbortSignal.timeout(8000), redirect: "error" });
        if (!res.ok) return { ok: false, error: res.status === 409 ? "expired" : "not_confirmed" };
        const data = await res.json();
        if (data?.ok !== true || data.session_id !== sid || data.turn_id !== tid) {
          return { ok: false, error: "not_confirmed" };
        }
        return { ok: true, sessionId: sid, turnId: tid };
      } finally {
        pending.delete(key);
      }
    } catch {
      // 网络错误不等于未提交。不自动重发，也不把主进程的原始错误和地址泄露到桌宠窗口。
      return { ok: false, error: "not_confirmed" };
    }
  };
}
module.exports = { petCancellation };
