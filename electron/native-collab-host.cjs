"use strict";
// plan-20261217-collab-host：协作账号主进程宿主总成（独立适配模块）。
// 仅向通过主进程隔离检验的 Rust CDCOL1 管道与可信工作台顶帧提供受限能力，不暴露密钥、路径或桌面启动令牌。
const path = require("node:path");
const { createCollabTrust, hostError } = require("./native-collab-trust.cjs");
const { createCollabVault } = require("./native-collab-vault.cjs");
const { connectCollabPipe } = require("./native-collab-pipe.cjs");

const CHANNELS = Object.freeze({
  status: "nativeCollab:status",
  signOut: "nativeCollab:signOut",
  changed: "nativeCollab:statusChanged",
});

const METHOD_LABELS = Object.freeze({
  chatgpt: "浏览器登录",
  browser: "浏览器登录",
  device: "设备码登录",
  no_browser: "手动授权码登录",
});

const STRATEGY_LABELS = Object.freeze({
  new_session_summary: "新对话注入摘要续接",
  resume_original: "在原有会话继续",
});

function createSafeStorageSealer(safeStorage) {
  if (
    !safeStorage ||
    typeof safeStorage.isEncryptionAvailable !== "function" ||
    !safeStorage.isEncryptionAvailable()
  ) {
    throw hostError(503, "safe_storage_unavailable", "本机安全加密存储不可用");
  }
  return {
    seal(buf) {
      if (!safeStorage.isEncryptionAvailable()) {
        throw hostError(503, "safe_storage_unavailable", "本机安全加密存储不可用");
      }
      return safeStorage.encryptString(Buffer.from(buf).toString("base64"));
    },
    unseal(cipher) {
      if (!safeStorage.isEncryptionAvailable()) {
        throw hostError(503, "safe_storage_unavailable", "本机安全加密存储不可用");
      }
      const b64 = safeStorage.decryptString(Buffer.from(cipher));
      return Buffer.from(b64, "base64");
    },
  };
}

function createNativeConfirmDialog({ dialog, getWindow, isWindowAllowed }) {
  return async function confirmAction(req) {
    const win = getWindow?.();
    if (!win || win.isDestroyed() || !isWindowAllowed()) return false;

    const providerName = req.platform === "codex" ? "Codex" : "Antigravity";
    let title = "确认协作账号操作";
    let message = "";
    let detail = "";
    let confirmButton = "确认";

    if (req.kind === "login_start") {
      title = "授权关联协作账号";
      confirmButton = "开始关联";
      const methodLabel = METHOD_LABELS[req.method] || "安全授权";
      const labelPart = req.label ? `（备注：${req.label}）` : "";
      message = `为当前工作台关联 ${providerName} 协作账号${labelPart}`;
      detail =
        `授权方式：${methodLabel}。\n` +
        "仅在当前隔离桌面档案中保存并绑定到当前用户与租户，不读取外部客户端或旧版账号库。取消或关闭窗口将停止本次关联。";
    } else if (req.kind === "account_activate") {
      title = "切换当前协作账号";
      confirmButton = "确认切换";
      message = `将 ${providerName} 协作账号切换为「${req.label || `#${req.accountId}`}」`;
      detail =
        "仅切换当前用户在隔离档案中使用的协作账号槽位。\n" +
        "不会自动续发旧消息，所有房间草稿与原会话上下文均保留不变。";
    } else if (req.kind === "account_delete") {
      title = "移除已保存协作账号";
      confirmButton = "确认移除";
      message = `从当前隔离档案永久移除 ${providerName} 账号「${req.label || `#${req.accountId}`}」`;
      detail = "移除后仅删除本机隔离保管库中的该账号记录，不影响正在使用的账号或外部服务远端状态。";
    } else if (req.kind === "collab_resume") {
      title = "确认换号续接准备";
      confirmButton = "确认准备";
      const strat = STRATEGY_LABELS[req.strategy] || req.strategy;
      message = `为房间 #${req.room}（第 ${req.round} 轮）准备切换至「${req.accountLabel || `#${req.account}`}」`;
      detail =
        `策略：${strat}（消息 ${req.promptLength} 字节）。\n` +
        "本次仅执行防重准备（prepared_not_sent），绝不会自动续发旧消息，原会话与草稿保持不变。";
    } else {
      return false;
    }

    const answer = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["取消", confirmButton],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title,
      message,
      detail,
    });
    if (answer?.response !== 1) return false;
    return isWindowAllowed() && getWindow?.() === win && !win.isDestroyed();
  };
}

/**
 * 创建协作账号宿主实例。
 * @param {object} opts
 * @param {object} opts.electron Electron 模块对象（含 dialog / safeStorage）
 * @param {() => import('electron').BrowserWindow | null} opts.getWindow
 * @param {(event: Electron.IpcMainInvokeEvent) => boolean} opts.allowedSender
 * @param {string} opts.homeDir 当前隔离后端数据根（如 backendHome）
 * @param {string} [opts.desktopToken] 仅用于防碰撞检测，绝不用作用户身份
 * @param {object} [opts.sealer] 可选自定义加密器（未传时强制使用 Electron safeStorage）
 * @param {Function} [opts.confirmAction] 可选确认回调（未传时使用原生 dialog.showMessageBox）
 * @param {Function} [opts.workerFactory] 受管隔离登录执行器
 * @param {Function} [opts.quotaProber] 受管隔离额度探针
 * @param {() => number} [opts.now] 秒级时钟
 */
function createCollabHost({
  electron,
  getWindow,
  allowedSender,
  homeDir,
  desktopToken = "",
  sealer = null,
  confirmAction = null,
  workerFactory = null,
  quotaProber = null,
  now = () => Math.floor(Date.now() / 1000),
}) {
  if (!homeDir || typeof homeDir !== "string") {
    throw hostError(503, "missing_home", "缺少独立协作宿主目录");
  }
  const activeSealer = sealer || createSafeStorageSealer(electron?.safeStorage);
  const trust = createCollabTrust({
    stateDir: path.join(homeDir, "collab-trust"),
    sealer: activeSealer,
    desktopToken,
    now,
  });

  let disposed = false;
  let activePipe = null;

  function isWindowAllowed() {
    if (disposed) return false;
    const win = getWindow?.();
    if (!win || win.isDestroyed()) return false;
    if (typeof win.isVisible === "function" && !win.isVisible()) return false;
    const url = typeof win.webContents?.getURL === "function" ? win.webContents.getURL() : "";
    return url.startsWith("chatcoder-ui://workspace/");
  }

  const confirmer =
    confirmAction ||
    createNativeConfirmDialog({
      dialog: electron?.dialog,
      getWindow,
      isWindowAllowed,
    });

  const vault = createCollabVault({
    trust,
    vaultRoot: path.join(homeDir, "collab-vault"),
    tmpRoot: path.join(homeDir, "collab-tmp"),
    sealer: activeSealer,
    confirmAction: confirmer,
    workerFactory,
    quotaProber,
    now,
  });

  function notifyRenderer() {
    const win = getWindow?.();
    if (!disposed && win && !win.isDestroyed()) {
      win.webContents.send(CHANNELS.changed, trust.statusSummary());
    }
  }

  function attachWindowLifecycle(win) {
    if (!win || typeof win.once !== "function") return;
    const onNav = (_event, _url, inPlace, main) => {
      if ((_event?.isMainFrame ?? main) !== false && !(_event?.isInPlace ?? inPlace)) {
        void vault.dispose();
        notifyRenderer();
      }
    };
    const onGone = () => {
      void dispose();
    };
    win.webContents?.on("did-start-navigation", onNav);
    win.webContents?.once("destroyed", onGone);
    win.once("closed", onGone);
  }

  function assertTrustedIpcSender(event) {
    const win = getWindow?.();
    if (
      disposed ||
      !win ||
      win.isDestroyed() ||
      event?.sender !== win.webContents ||
      !allowedSender?.(event)
    ) {
      throw hostError(403, "untrusted_sender", "仅允许当前可信工作台主窗调用协作宿主");
    }
    return win;
  }

  function registerIpc(ipcMain) {
    ipcMain.handle(CHANNELS.status, (event, ...extra) => {
      assertTrustedIpcSender(event);
      if (extra.length > 0) throw hostError(422, "invalid_args", "无效状态查询参数");
      return {
        ...trust.statusSummary(),
        pipeConnected: Boolean(activePipe?.available()),
      };
    });

    ipcMain.handle(CHANNELS.signOut, async (event, ...extra) => {
      assertTrustedIpcSender(event);
      if (extra.length > 0) throw hostError(422, "invalid_args", "无效退出参数");
      const rev = trust.signOutAndRevoke();
      notifyRenderer();
      return {
        ok: true,
        revoked: Boolean(rev),
        epoch: trust.statusSummary().epoch,
      };
    });
  }

  function connectPipe(child, logFailure = () => {}) {
    if (disposed) throw hostError(503, "host_disposed", "协作宿主已停止");
    if (activePipe?.available()) {
      throw hostError(409, "pipe_already_bound", "协作宿主管道不能重复绑定");
    }
    activePipe = connectCollabPipe(child, {
      trust,
      vault,
      isWindowAllowed,
      logFailure,
    });
    return activePipe;
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    activePipe?.stop();
    activePipe = null;
    await vault.dispose();
    trust.dispose();
  }

  return {
    CHANNELS,
    trust,
    vault,
    registerIpc,
    attachWindowLifecycle,
    connectPipe,
    notifyRenderer,
    isWindowAllowed,
    dispose,
  };
}

module.exports = {
  CHANNELS,
  createSafeStorageSealer,
  createNativeConfirmDialog,
  createCollabHost,
};
