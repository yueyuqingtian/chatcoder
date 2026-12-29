"use strict";
// plan-20261217-collab-host：协作账号登录生命周期协调器，并聚合隔离槽位存储与账号作用模块。
// 严格隔离于 ~/.codex、~/.gemini、Windows 凭据库与旧数据库；严格执行 claim-before-effect，不自动续发旧消息。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  OPERATION,
  PLATFORMS,
  hostError,
  checkedLabel,
  collabActionBody,
  verifyOrdinaryDir,
} = require("./native-collab-codec.cjs");
const { createCollabSlotStore } = require("./native-collab-slots.cjs");
const { createCollabActions } = require("./native-collab-actions.cjs");

const LOGIN_PREPARED_TTL_SEC = 30;
const LOGIN_PENDING_TTL_SEC = 300;

const UI_LOGIN_METHODS = Object.freeze({
  codex: Object.freeze({
    chatgpt: Object.freeze({ protocolMethod: "browser", needsCode: false }),
    browser: Object.freeze({ protocolMethod: "browser", needsCode: false }),
    device: Object.freeze({ protocolMethod: "device", needsCode: false }),
  }),
  antigravity: Object.freeze({
    browser: Object.freeze({ protocolMethod: "browser", needsCode: false }),
    no_browser: Object.freeze({ protocolMethod: "browser", needsCode: true }),
  }),
});

function verifySafeHttpsUrl(rawUrl) {
  if (!rawUrl) return "";
  try {
    const u = new URL(String(rawUrl));
    if (u.protocol !== "https:" || u.username || u.password) return "";
    return u.href;
  } catch {
    return "";
  }
}

function defaultConfirmDenied() {
  return false;
}

/**
 * 构建协作账号隔离保管库与生命周期管理器。
 * @param {object} opts
 * @param {ReturnType<import('./native-collab-trust.cjs').createCollabTrust>} opts.trust
 * @param {string} opts.vaultRoot 隔离档案下的专用目录（绝不指向用户 ~/.codex 或 ~/.gemini）
 * @param {string} opts.tmpRoot 隔离档案下的临时工作目录
 * @param {{ seal(buf: Buffer): Buffer, unseal(buf: Buffer): Buffer }} opts.sealer
 * @param {(prompt: object) => Promise<boolean>} [opts.confirmAction] 主窗口原生确认回调（默认拒绝）
 * @param {(ctx: object) => Promise<object>} [opts.workerFactory] 受管隔离 worker 工厂
 * @param {(slot: object) => Promise<{used: number, limit: number, uid?: string, email?: string}>} [opts.quotaProber] 受管隔离额度探针
 * @param {() => number} [opts.now] 秒级时钟
 */
function createCollabVault({
  trust,
  vaultRoot,
  tmpRoot,
  sealer,
  confirmAction = async () => defaultConfirmDenied(),
  workerFactory = null,
  quotaProber = null,
  now = () => Math.floor(Date.now() / 1000),
}) {
  if (!trust) throw hostError(503, "missing_trust", "缺少协作信任管理器");
  if (!sealer || typeof sealer.seal !== "function" || typeof sealer.unseal !== "function") {
    throw hostError(503, "missing_sealer", "缺少保管库安全存储");
  }
  verifyOrdinaryDir(tmpRoot);
  const slots = createCollabSlotStore({ trust, vaultRoot, sealer, now });
  const actions = createCollabActions({
    trust,
    slots,
    confirmAction,
    quotaProber,
  });

  // 在途登录尝试（按 loginIdHex 索引），仅存活于当前进程代次。
  const attempts = new Map();

  function cleanupTempDir(attempt) {
    if (attempt?.tempDir && fs.existsSync(attempt.tempDir)) {
      try {
        fs.rmSync(attempt.tempDir, { recursive: true, force: true });
      } catch {
        /* 尽力清理隔离临时目录 */
      }
    }
  }

  async function terminateWorker(attempt, reason) {
    if (!attempt || attempt.terminal) return;
    attempt.terminal = true;
    if (attempt.timer) {
      clearTimeout(attempt.timer);
      attempt.timer = null;
    }
    try {
      if (attempt.worker && typeof attempt.worker.stop === "function") {
        await attempt.worker.stop(reason);
      }
    } catch {
      /* 子进程关闭错误不阻止状态封口 */
    } finally {
      cleanupTempDir(attempt);
    }
  }

  async function expireOrCancelAll(reason = "revoked") {
    const list = [...attempts.values()];
    for (const attempt of list) {
      if (!attempt.terminal) {
        attempt.status = reason === "expired" ? "expired" : "cancelled";
        await terminateWorker(attempt, reason);
      }
    }
    attempts.clear();
    actions.clearPendingClaims();
  }

  const offRevoked = trust.onRevoked(() => {
    void expireOrCancelAll("revoked");
  });

  // ── 1. 主动发起账号关联（准备 + 实启动） ─────────────────────────────────

  async function prepareLogin({ platform, method = "browser", label = "", activate = false }) {
    if (!PLATFORMS.has(platform)) {
      throw hostError(422, "invalid_platform", "仅支持 codex 或 antigravity 协作账号");
    }
    const spec = UI_LOGIN_METHODS[platform]?.[method];
    if (!spec) {
      if (method === "api_key") {
        throw hostError(422, "unsupported_method", "协作账号宿主不支持直接使用 API Key，请使用浏览器或设备码授权");
      }
      throw hostError(422, "invalid_method", "不支持的协作账号授权方式");
    }
    const cleanLabel = typeof label === "string" ? label.trim() : "";
    if (!checkedLabel(cleanLabel, 120, true)) {
      throw hostError(422, "invalid_label", "账号备注包含不允许的字符或长度超出限制");
    }

    const issued = trust.issuePrincipal(platform);
    const { principal, sig: principalSig, scope, binding } = issued;

    const approved = await confirmAction({
      kind: "login_start",
      platform,
      method,
      protocolMethod: spec.protocolMethod,
      label: cleanLabel,
      actor: principal.actor,
      tenant: principal.tenant,
    });
    if (approved !== true) {
      throw hostError(403, "cancelled", "用户未确认协作账号关联，未启动任何登录流程");
    }

    // 确认对话框等待期间，当前会话/通道/代次可能已经变更或被撤销。
    const current = trust.requireOwner(principal.tenant);
    if (current.actor !== principal.actor || current.epoch !== principal.epoch) {
      throw hostError(403, "scope_changed", "当前登录状态或授权代次已变化，请重新操作");
    }

    const loginId = crypto.randomBytes(16);
    const loginIdHex = loginId.toString("hex");
    const effect = { kind: "Prepared", method: spec.protocolMethod };
    const { receipt: preparedReceipt, sig: preparedSig } = trust.signHostReceipt(principal, {
      id: loginId,
      platform,
      effect,
    });
    const bodyDigest = collabActionBody(OPERATION.CollabLoginStart, preparedReceipt);
    const { consent, sig: consentSig } = trust.signConsent({
      principal,
      principalSig,
      record: principal.provider,
      operation: OPERATION.CollabLoginStart,
      requestDigest: bodyDigest,
    });

    const attempt = {
      id: loginId,
      idHex: loginIdHex,
      platform,
      uiMethod: method,
      protocolMethod: spec.protocolMethod,
      needsCode: spec.needsCode,
      customLabel: cleanLabel,
      activate: Boolean(activate),
      scope,
      binding,
      actor: principal.actor,
      tenant: principal.tenant,
      epoch: principal.epoch,
      profileHex: principal.profile.toString("hex"),
      channelHex: principal.channel.toString("hex"),
      status: "approved_not_started",
      preparedUntil: now() + LOGIN_PREPARED_TTL_SEC,
      pendingUntil: 0,
      authUrl: "",
      verificationUrl: "",
      userCode: "",
      error: "",
      tempDir: null,
      worker: null,
      stagedHandleHex: null,
      settledAccount: null,
      terminal: false,
      timer: null,
    };
    attempts.set(loginIdHex, attempt);

    return {
      loginId: loginIdHex,
      principal,
      principalSig,
      consent,
      consentSig,
      receipt: preparedReceipt,
      receiptSig: preparedSig,
    };
  }

  function abortPreparedLogin(loginIdHex) {
    const attempt = attempts.get(loginIdHex);
    if (!attempt) return;
    attempt.status = "cancelled";
    attempt.terminal = true;
    attempts.delete(loginIdHex);
  }

  async function launchLogin(loginIdHex) {
    const attempt = attempts.get(loginIdHex);
    if (!attempt) throw hostError(404, "login_not_found", "找不到已批准的协作登录尝试");
    const owner = trust.requireOwner(attempt.tenant);
    const channelHex = trust.getChannelSeal()?.toString("hex");
    if (
      attempt.actor !== owner.actor ||
      attempt.epoch !== owner.epoch ||
      attempt.channelHex !== channelHex
    ) {
      await terminateWorker(attempt, "scope_changed");
      throw hostError(403, "scope_changed", "当前会话与原发起登录不一致，已阻止启动");
    }
    if (attempt.terminal || attempt.status !== "approved_not_started" || now() >= attempt.preparedUntil) {
      await terminateWorker(attempt, "expired");
      throw hostError(409, "approval_expired", "协作登录批准已过期或已取消");
    }
    if (typeof workerFactory !== "function") {
      attempt.status = "failed";
      attempt.terminal = true;
      attempt.error = "协作账号运行宿主未配置可用登录执行器";
      throw hostError(503, "worker_unavailable", attempt.error);
    }

    const tempDir = fs.mkdtempSync(path.join(tmpRoot, `cc-collab-${attempt.platform}-`));
    attempt.tempDir = tempDir;

    try {
      const worker = await workerFactory({
        loginId: attempt.idHex,
        platform: attempt.platform,
        method: attempt.uiMethod,
        protocolMethod: attempt.protocolMethod,
        needsCode: attempt.needsCode,
        tempDir,
      });
      if (attempt.terminal || now() >= attempt.preparedUntil) {
        if (worker && typeof worker.stop === "function") await worker.stop("late_start");
        cleanupTempDir(attempt);
        throw hostError(409, "cancelled_during_start", "登录在启动完成前已取消或过期");
      }
      const authUrl = verifySafeHttpsUrl(worker.authUrl || "");
      const verificationUrl = verifySafeHttpsUrl(worker.verificationUrl || "");
      if ((worker.authUrl && !authUrl) || (worker.verificationUrl && !verificationUrl)) {
        if (typeof worker.stop === "function") await worker.stop("unsafe_url");
        cleanupTempDir(attempt);
        throw hostError(502, "unsafe_auth_url", "提供方返回的授权地址不符合安全要求");
      }
      attempt.worker = worker;
      attempt.authUrl = authUrl;
      attempt.verificationUrl = verificationUrl;
      attempt.userCode = typeof worker.userCode === "string" ? worker.userCode.slice(0, 64) : "";
      attempt.status = "pending";
      attempt.pendingUntil = now() + LOGIN_PENDING_TTL_SEC;

      const ttlMs = LOGIN_PENDING_TTL_SEC * 1000;
      attempt.timer = setTimeout(() => {
        if (!attempt.terminal && attempt.status === "pending") {
          attempt.status = "expired";
          attempt.error = "协作登录超时已过期";
          void terminateWorker(attempt, "expired");
        }
      }, ttlMs);
      if (typeof attempt.timer.unref === "function") attempt.timer.unref();

      const { principal, sig: principalSig } = trust.issuePrincipal(attempt.platform, attempt.tenant);
      const { receipt, sig: receiptSig } = trust.signHostReceipt(principal, {
        id: attempt.id,
        platform: attempt.platform,
        effect: { kind: "Listening", method: attempt.protocolMethod },
      });
      return {
        principal,
        principalSig,
        receipt,
        receiptSig,
        publicState: {
          login_id: attempt.idHex,
          provider: attempt.platform,
          method: attempt.uiMethod,
          status: "pending",
          auth_url: attempt.authUrl,
          verification_url: attempt.verificationUrl,
          user_code: attempt.userCode,
          needs_code: attempt.needsCode,
          error: "",
          account: null,
        },
      };
    } catch (err) {
      cleanupTempDir(attempt);
      if (err && err.hostCode) throw err;
      throw hostError(502, "worker_start_failed", "未能启动隔离的协作登录进程");
    }
  }

  // ── 2. 取消与过期 ────────────────────────────────────────────────────────

  async function cancelLogin(loginIdHex) {
    const attempt = attempts.get(loginIdHex);
    if (!attempt) {
      throw hostError(404, "login_not_found", "此授权范围内没有该登录尝试");
    }
    const owner = trust.requireOwner(attempt.tenant);
    const channelHex = trust.getChannelSeal()?.toString("hex");
    if (attempt.actor !== owner.actor || attempt.epoch !== owner.epoch || attempt.channelHex !== channelHex) {
      throw hostError(403, "scope_mismatch", "无法取消其他会话或已失效代次的登录");
    }
    if (attempt.terminal && !["approved_not_started", "pending"].includes(attempt.status)) {
      throw hostError(409, "already_settled", "协作登录已结算，无法取消");
    }
    attempt.status = "cancelled";
    await terminateWorker(attempt, "cancelled");

    const { principal, sig: principalSig } = trust.issuePrincipal(attempt.platform, attempt.tenant);
    const { receipt, sig: receiptSig } = trust.signHostReceipt(principal, {
      id: attempt.id,
      platform: attempt.platform,
      effect: { kind: "Stopped" },
    });
    const bodyDigest = collabActionBody(OPERATION.CollabLoginCancel, receipt);
    const { consent, sig: consentSig } = trust.signConsent({
      principal,
      principalSig,
      record: principal.provider,
      operation: OPERATION.CollabLoginCancel,
      requestDigest: bodyDigest,
    });
    return {
      loginId: attempt.idHex,
      principal,
      principalSig,
      consent,
      consentSig,
      receipt,
      receiptSig,
    };
  }

  // ── 3. 状态核查与同会话结果匹配（含回滚） ───────────────────────────────

  function stageCompletedAccount(attempt, workerOutcome, allocatedAccountId) {
    if (!Number.isSafeInteger(allocatedAccountId) || allocatedAccountId <= 0) {
      throw hostError(422, "missing_account_id", "缺少后端分配的协作账号编号");
    }
    const uid = String(workerOutcome?.uid || "").trim();
    const email = String(workerOutcome?.email || "").trim();
    const planType = String(workerOutcome?.plan_type || "").trim();
    const rawLabel = attempt.customLabel || String(workerOutcome?.label || email || "").trim();
    const label = rawLabel || `${attempt.platform} #${allocatedAccountId}`;
    if (
      !checkedLabel(uid, 180, false) ||
      !checkedLabel(label, 120, false) ||
      !checkedLabel(email, 200, true) ||
      !checkedLabel(planType, 60, true)
    ) {
      throw hostError(422, "invalid_account_identity", "登录返回的用户信息不符合安全格式");
    }
    const vaultHandle = crypto.randomBytes(16);
    const handleHex = slots.sealSlot({
      binding: attempt.binding,
      actor: attempt.actor,
      tenant: attempt.tenant,
      profileHex: attempt.profileHex,
      accountId: allocatedAccountId,
      platform: attempt.platform,
      uid,
      label,
      email,
      planType,
      vaultHandle,
      credentialMaterial: workerOutcome?.credentialMaterial || { kind: "oauth", bound: true },
    });
    attempt.stagedHandleHex = handleHex;
    const publicAccount = {
      id: allocatedAccountId,
      uid,
      label,
      email,
      plan_type: planType,
      vault_handle: vaultHandle,
    };
    const { principal, sig: principalSig } = trust.issuePrincipal(attempt.platform, attempt.tenant);
    const { receipt, sig: receiptSig } = trust.signHostReceipt(principal, {
      id: attempt.id,
      platform: attempt.platform,
      effect: { kind: "Saved", account: publicAccount },
    });
    const bodyDigest = collabActionBody(OPERATION.CollabLoginFinish, receipt);
    const { consent, sig: consentSig } = trust.signConsent({
      principal,
      principalSig,
      record: principal.provider,
      operation: OPERATION.CollabLoginFinish,
      requestDigest: bodyDigest,
    });
    return {
      outcome: "saved",
      vaultHandleHex: handleHex,
      account: publicAccount,
      principal,
      principalSig,
      consent,
      consentSig,
      receipt,
      receiptSig,
    };
  }

  function signFailedFinish(attempt, message) {
    const { principal, sig: principalSig } = trust.issuePrincipal(attempt.platform, attempt.tenant);
    const { receipt, sig: receiptSig } = trust.signHostReceipt(principal, {
      id: attempt.id,
      platform: attempt.platform,
      effect: { kind: "Failed" },
    });
    const bodyDigest = collabActionBody(OPERATION.CollabLoginFinish, receipt);
    const { consent, sig: consentSig } = trust.signConsent({
      principal,
      principalSig,
      record: principal.provider,
      operation: OPERATION.CollabLoginFinish,
      requestDigest: bodyDigest,
    });
    return {
      outcome: "failed",
      error: message || "协作账号授权失败",
      principal,
      principalSig,
      consent,
      consentSig,
      receipt,
      receiptSig,
    };
  }

  async function observeLogin(loginIdHex, allocateAccountId) {
    const attempt = attempts.get(loginIdHex);
    if (!attempt) {
      throw hostError(404, "login_not_found", "此范围内没有该协作登录");
    }
    const owner = trust.requireOwner(attempt.tenant);
    const channelHex = trust.getChannelSeal()?.toString("hex");
    if (
      attempt.actor !== owner.actor ||
      attempt.epoch !== owner.epoch ||
      attempt.channelHex !== channelHex
    ) {
      throw hostError(403, "scope_mismatch", "授权结果与原发起会话不匹配，已拒绝回填");
    }

    const ts = now();
    if (attempt.status === "pending" && ts >= attempt.pendingUntil) {
      attempt.status = "expired";
      attempt.error = "协作登录已过期";
      await terminateWorker(attempt, "expired");
    }
    if (attempt.status === "approved_not_started" && ts >= attempt.preparedUntil) {
      attempt.status = "expired";
      attempt.error = "协作登录批准已过期";
      await terminateWorker(attempt, "expired");
    }
    if (["cancelled", "expired", "completed", "failed"].includes(attempt.status)) {
      return {
        outcome: attempt.status,
        liveReceipt: null,
        error: attempt.error || "",
      };
    }
    if (attempt.status === "approved_not_started") {
      return { outcome: "approved_not_started", liveReceipt: null };
    }

    // 仍在 pending：检查隔离 worker 的实时状态（决不凭空返回 pending）。
    const workerState = attempt.worker && typeof attempt.worker.poll === "function"
      ? await attempt.worker.poll()
      : { state: "dead" };

    // 异步 poll 返回后再次核对尝试未在途中被取消/过期/撤销。
    const postOwner = trust.requireOwner(attempt.tenant);
    if (
      attempt.terminal ||
      attempt.status !== "pending" ||
      now() >= attempt.pendingUntil ||
      postOwner.epoch !== attempt.epoch ||
      trust.getChannelSeal()?.toString("hex") !== attempt.channelHex
    ) {
      throw hostError(409, "late_callback_rejected", "原登录已取消、过期或切换会话，迟到回执已丢弃");
    }

    if (workerState.state === "running") {
      const { principal, sig: principalSig } = trust.issuePrincipal(attempt.platform, attempt.tenant);
      const { receipt, sig: receiptSig } = trust.signHostReceipt(principal, {
        id: attempt.id,
        platform: attempt.platform,
        effect: { kind: "Running" },
      });
      return {
        outcome: "running",
        liveReceipt: { principal, principalSig, receipt, receiptSig },
      };
    }

    if (workerState.state === "completed") {
      const accountId = await allocateAccountId();
      // 再次确认未被并发取消或超时。
      if (attempt.terminal || attempt.status !== "pending" || now() >= attempt.pendingUntil) {
        throw hostError(409, "late_callback_rejected", "登录在入库前已过期或被取消");
      }
      const staged = stageCompletedAccount(attempt, workerState.account, accountId);
      attempt.status = "completed";
      await terminateWorker(attempt, "completed");
      return staged;
    }

    const reason = workerState.error || "协作登录进程已退出，未获得授权";
    attempt.status = "failed";
    attempt.error = reason;
    await terminateWorker(attempt, "failed");
    return signFailedFinish(attempt, reason);
  }

  async function completeLogin(loginIdHex, code, allocateAccountId) {
    const attempt = attempts.get(loginIdHex);
    if (!attempt) {
      throw hostError(404, "login_not_found", "登录会话不存在或已过期");
    }
    const owner = trust.requireOwner(attempt.tenant);
    const channelHex = trust.getChannelSeal()?.toString("hex");
    if (
      attempt.actor !== owner.actor ||
      attempt.epoch !== owner.epoch ||
      attempt.channelHex !== channelHex
    ) {
      throw hostError(403, "scope_mismatch", "授权提交与原发起会话不匹配");
    }
    if (attempt.terminal || attempt.status !== "pending" || now() >= attempt.pendingUntil) {
      throw hostError(409, "login_not_pending", "协作登录已结束或已过期");
    }
    if (!attempt.needsCode) {
      throw hostError(409, "manual_code_not_supported", "当前授权方式不接受手动输入授权码");
    }
    const trimmed = typeof code === "string" ? code.trim() : "";
    if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw hostError(422, "invalid_auth_code", "请提供有效的授权码或回调链接");
    }
    if (!attempt.worker || typeof attempt.worker.submitCode !== "function") {
      throw hostError(503, "worker_unavailable", "当前登录进程不支持提交授权码");
    }

    const result = await attempt.worker.submitCode(trimmed);
    const postOwner = trust.requireOwner(attempt.tenant);
    if (
      attempt.terminal ||
      attempt.status !== "pending" ||
      now() >= attempt.pendingUntil ||
      postOwner.epoch !== attempt.epoch ||
      trust.getChannelSeal()?.toString("hex") !== attempt.channelHex
    ) {
      throw hostError(409, "late_callback_rejected", "提交期间登录已取消或过期，结果已丢弃");
    }

    if (result?.state === "completed") {
      const accountId = await allocateAccountId();
      if (attempt.terminal || attempt.status !== "pending" || now() >= attempt.pendingUntil) {
        throw hostError(409, "late_callback_rejected", "登录在入库前已过期或被取消");
      }
      const staged = stageCompletedAccount(attempt, result.account, accountId);
      attempt.status = "completed";
      await terminateWorker(attempt, "completed");
      return staged;
    }

    throw hostError(422, "auth_code_rejected", result?.error || "授权码未确认，请检查后重试");
  }

  function rollbackStagedAccount(vaultHandleHex) {
    slots.eraseSlot(vaultHandleHex);
  }

  function dispose() {
    offRevoked();
    return expireOrCancelAll("disposed");
  }

  return {
    prepareLogin,
    abortPreparedLogin,
    launchLogin,
    cancelLogin,
    observeLogin,
    completeLogin,
    rollbackStagedAccount,
    prepareAccountAction: actions.prepareAccountAction,
    markClaimCommitted: actions.markClaimCommitted,
    executeClaimedAction: actions.executeClaimedAction,
    prepareSwitchResume: actions.prepareSwitchResume,
    getActiveAccountId: (platform) => {
      trust.requireOwner();
      const binding = trust.statusSummary().binding;
      return slots.readActiveAccountId(binding, platform);
    },
    hasVaultSlot: slots.hasVaultSlot,
    dispose,
  };
}

module.exports = {
  LOGIN_PREPARED_TTL_SEC,
  LOGIN_PENDING_TTL_SEC,
  UI_LOGIN_METHODS,
  verifySafeHttpsUrl,
  createCollabVault,
};
