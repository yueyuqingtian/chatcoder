// 由主进程在原初始化阶段安装；所有窗口与端口引用均在调用时解析。
const { ipcMain } = require("electron");


module.exports = function registerCommunity(host) {
  const guardSender = (event) => {
    if (host.allowedSender && !host.allowedSender(event)) throw new Error("未知请求来源");
  };
  // ── plan-693-2868 §3.4 / §6.4 / D20 / D32 / D34 / D36 / D37：微应用社区发布与撤回 ──
  // 为什么放在主进程而不是后端：PAT 只在主进程内存与 safeStorage 档里（D20），
  // 后端（Python）一条 PAT 也碰不到，「PAT 不出现在 Python 日志」这条验收才成立。
  // 这里只做「用户侧」的动作：中转上传 + 提 issue + 轮询 issue 关闭；
  // 真正写共享仓库 apps.json 的是社区仓库里的 accept.yml（D32/D38），桌面端没有那份权限（D37）。
  const communityGithub = require("./community-github.cjs");

  /** 发布进度统一走一个事件名，渲染层订阅一次即可（stage/percent/attempt 等）。 */
  function sendCommunityProgress(payload) {
    try {
      if (host.mainWindow && !host.mainWindow.isDestroyed()) host.mainWindow.webContents.send("community:publish-progress", payload);
    } catch { /* 窗口未就绪时丢弃进度，不影响发布本身 */ }
  }

  /**
   * 把模块抛出的结构化错误转成可序列化结果。
   * 只透出 code 与 message：token 原文既不在 message 里（模块侧已保证），也不单独回传。
   */
  function communityFail(e) {
    return {
      ok: false,
      code: (e && e.code) || "UNKNOWN",
      message: String((e && e.message) || e || "未知错误"),
    };
  }

  ipcMain.handle("community:token-status", (e) => {
    guardSender(e);
    try {
      const st = communityGithub.getTokenStatus();
      return { ok: true, saved: st.saved === true, encrypted: st.encrypted === true };
    } catch (e) { return communityFail(e); }
  });
  // 收 token 后立即加密落盘，返回值只有 {saved, encrypted}——不把 token 回传渲染层
  ipcMain.handle("community:set-token", (e, token) => {
    guardSender(e);
    try {
      const st = communityGithub.setToken(token);
      return { ok: true, saved: st.saved === true, encrypted: st.encrypted === true };
    } catch (e) { return communityFail(e); }
  });
  ipcMain.handle("community:clear-token", (e) => {
    guardSender(e);
    try {
      communityGithub.clearToken();
      return { ok: true, saved: false, encrypted: false };
    } catch (e) { return communityFail(e); }
  });
  ipcMain.handle("community:get-repo", (e) => {
    guardSender(e);
    try { return { ok: true, repo: communityGithub.getRepo() }; } catch (e) { return communityFail(e); }
  });
  // 空串 = 关闭社区入口（§7 P5-8）；这里保存规范化后的 owner/repo
  ipcMain.handle("community:set-repo", (e, repo) => {
    guardSender(e);
    try { return { ok: true, repo: communityGithub.setRepo(repo) }; } catch (e) { return communityFail(e); }
  });

  // 发布：先算哈希再上传中转包，最后提 [upload] issue 并等 Actions 关闭它（D40）
  ipcMain.handle("community:publish", async (e, opts) => {
    guardSender(e);
    const input = opts && typeof opts === "object" ? opts : {};
    try {
      const result = await communityGithub.publish({
        ...input,
        onProgress: (p) => sendCommunityProgress({ ...p, appId: input.appId, version: input.version }),
      });
      // 超时（TIMEOUT）不是失败：issue 已提交，只是 Actions 还没跑完，界面按「稍后查看」提示
      return { ok: true, ...result };
    } catch (e) {
      return communityFail(e);
    }
  });

  // 撤回：提 [withdraw] issue；Actions 只移除 apps.json 条目，包保留（D35）
  ipcMain.handle("community:withdraw", async (e, opts) => {
    guardSender(e);
    const input = opts && typeof opts === "object" ? opts : {};
    try {
      const result = await communityGithub.withdraw({
        ...input,
        onProgress: (p) => sendCommunityProgress({ ...p, appId: input.appId, version: input.version, action: "withdraw" }),
      });
      return { ok: true, ...result };
    } catch (e) {
      return communityFail(e);
    }
  });

  // 单独轮询某个 issue（渲染层重开对话框 / 用户点「刷新状态」时用）
  ipcMain.handle("community:poll-issue", async (e, issueNumber, opts) => {
    guardSender(e);
    try {
      const snapshot = await communityGithub.pollIssue(issueNumber, opts && typeof opts === "object" ? opts : {});
      return { ok: true, ...snapshot };
    } catch (e) {
      return communityFail(e);
    }
  });
};
