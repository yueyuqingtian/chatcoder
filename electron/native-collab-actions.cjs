"use strict";
// plan-20261217-collab-host：协作账号刷新、激活、移除与换号续接防重协调器。
// 严格遵循 claim-before-effect，拒绝在 Rust 认领前变更激活槽位，绝不自动续发旧消息。
const crypto = require("node:crypto");
const {
  OPERATION,
  PLATFORMS,
  STRATEGIES,
  hostError,
  accountIntentDigest,
  resumePromptDigest,
  resumeIntentDigest,
} = require("./native-collab-codec.cjs");

/**
 * 构建账号作用与换号续接协调器（对应第 5–8 项真实动作）。
 */
function createCollabActions({ trust, slots, confirmAction, quotaProber = null }) {
  // 已签发待认领/待执行的账号操作记录。
  const pendingClaims = new Map();

  function assertClaimOwner(rec, errorMessage) {
    const owner = trust.requireOwner(rec.tenant);
    if (
      owner.actor !== rec.actor ||
      owner.epoch !== rec.epoch ||
      trust.getChannelSeal()?.toString("hex") !== rec.channelHex
    ) {
      throw hostError(403, "channel_mismatch", errorMessage);
    }
  }

  function settleNotApplied(requestHex, principal, principalSig, intent, reason) {
    const { receipt, sig: receiptSig } = trust.signAccountReceipt(principal, {
      intent,
      effect: { kind: "NotApplied" },
    });
    pendingClaims.delete(requestHex);
    return {
      applied: false,
      reason,
      principal,
      principalSig,
      receipt,
      receiptSig,
    };
  }

  async function prepareAccountAction({ verb, platform, accountId, isRoomBusy = false }) {
    if (!["refresh", "activate", "delete"].includes(verb)) {
      throw hostError(422, "invalid_verb", "未知协作账号操作");
    }
    if (!PLATFORMS.has(platform)) {
      throw hostError(422, "invalid_platform", "不支持的协作账号来源");
    }
    const { principal, sig: principalSig, binding } = trust.issuePrincipal(platform);
    const slot = slots.findSlotForAccount(binding, platform, accountId);
    if (!slot) {
      throw hostError(404, "account_not_owned", "当前授权范围内没有此协作账号");
    }

    const activeId = slots.readActiveAccountId(binding, platform);
    if (verb === "delete" && activeId === accountId) {
      throw hostError(409, "cannot_delete_active", "无法删除当前使用中的协作账号，请先切换至其他账号");
    }
    if (verb === "activate" && isRoomBusy) {
      throw hostError(409, "room_running", "请先等待当前协作轮次结束后再切换账号");
    }

    if (verb === "activate" || verb === "delete") {
      const approved = await confirmAction({
        kind: verb === "activate" ? "account_activate" : "account_delete",
        platform,
        accountId,
        label: slot.label,
        actor: principal.actor,
        tenant: principal.tenant,
      });
      if (approved !== true) {
        throw hostError(403, "cancelled", verb === "delete" ? "已取消移除账号" : "已取消切换账号");
      }
      const postOwner = trust.requireOwner(principal.tenant);
      if (postOwner.actor !== principal.actor || postOwner.epoch !== principal.epoch) {
        throw hostError(403, "scope_changed", "授权代次已变更，请重新操作");
      }
    }

    const request = crypto.randomBytes(16);
    const requestHex = request.toString("hex");
    const intent = { request, account: accountId, platform, verb };
    const digest = accountIntentDigest(intent);
    const opCode =
      verb === "refresh"
        ? OPERATION.CollabAccountRefresh
        : verb === "activate"
          ? OPERATION.CollabAccountActivate
          : OPERATION.CollabAccountDelete;

    const { consent, sig: consentSig } = trust.signConsent({
      principal,
      principalSig,
      record: accountId,
      operation: opCode,
      requestDigest: digest,
    });

    pendingClaims.set(requestHex, {
      intent,
      binding,
      actor: principal.actor,
      tenant: principal.tenant,
      epoch: principal.epoch,
      channelHex: principal.channel.toString("hex"),
      vaultHandleHex: slot.vaultHandle,
      expectedUid: slot.uid,
      expectedEmail: slot.email,
      claimed: false,
    });

    return {
      requestId: requestHex,
      intent,
      principal,
      principalSig,
      consent,
      consentSig,
    };
  }

  function markClaimCommitted(requestHex) {
    const rec = pendingClaims.get(requestHex);
    if (!rec) throw hostError(404, "claim_not_found", "找不到对应的账号操作认领记录");
    assertClaimOwner(rec, "账号操作不属于当前运行代次");
    rec.claimed = true;
  }

  async function executeRefresh(requestHex, rec, principal, principalSig) {
    const { intent } = rec;
    if (typeof quotaProber !== "function") {
      return settleNotApplied(requestHex, principal, principalSig, intent, "协作额度实时探测宿主尚未接通");
    }
    const slot = slots.findSlotForAccount(rec.binding, intent.platform, intent.account);
    if (!slot) {
      return settleNotApplied(requestHex, principal, principalSig, intent, "目标账号保管库已不存在");
    }

    let probeResult;
    try {
      probeResult = await quotaProber(slot);
    } catch (err) {
      // 明确未施加外部变更的失败，以 NotApplied 结算，不自动重试。
      return settleNotApplied(
        requestHex,
        principal,
        principalSig,
        intent,
        err?.message || "读取协作账号额度失败，已保留原快照"
      );
    }

    const returnedUid = typeof probeResult?.uid === "string" ? probeResult.uid.trim() : "";
    const returnedEmail = typeof probeResult?.email === "string" ? probeResult.email.trim() : "";
    if (
      (returnedUid && returnedUid !== rec.expectedUid) ||
      (returnedEmail && rec.expectedEmail && returnedEmail.toLowerCase() !== rec.expectedEmail.toLowerCase())
    ) {
      return settleNotApplied(
        requestHex,
        principal,
        principalSig,
        intent,
        "上游返回的账号身份与目标账号不一致，已拒绝写入"
      );
    }

    const used = Number(probeResult?.used);
    const limit = Number(probeResult?.limit);
    if (
      !Number.isSafeInteger(used) ||
      !Number.isSafeInteger(limit) ||
      used < 0 ||
      limit < 0 ||
      used > limit ||
      limit > 9_000_000_000_000_000
    ) {
      return settleNotApplied(
        requestHex,
        principal,
        principalSig,
        intent,
        "上游未返回有效额度数值，已保留原快照"
      );
    }

    const { receipt, sig: receiptSig } = trust.signAccountReceipt(principal, {
      intent,
      effect: { kind: "Quota", used, limit },
    });
    pendingClaims.delete(requestHex);
    return { applied: true, principal, principalSig, receipt, receiptSig };
  }

  async function executeClaimedAction(requestHex) {
    const rec = pendingClaims.get(requestHex);
    if (!rec) throw hostError(404, "claim_not_found", "找不到对应的账号操作认领记录");
    if (!rec.claimed) {
      throw hostError(409, "claim_required", "后端尚未确认认领，拒绝执行宿主变更");
    }
    assertClaimOwner(rec, "运行代次已改变，未执行宿主变更");

    const { intent } = rec;
    const { principal, sig: principalSig } = trust.issuePrincipal(intent.platform, rec.tenant);

    if (intent.verb === "refresh") {
      return executeRefresh(requestHex, rec, principal, principalSig);
    }

    if (intent.verb === "activate") {
      // 仅切换独立协作保管库内的活跃槽位；绝不写入用户真实 ~/.codex 或 ~/.gemini，也不自动续发旧消息。
      slots.writeActiveSlot(rec.binding, intent.platform, intent.account, rec.vaultHandleHex);
      const { receipt, sig: receiptSig } = trust.signAccountReceipt(principal, {
        intent,
        effect: { kind: "Active" },
      });
      pendingClaims.delete(requestHex);
      return { applied: true, principal, principalSig, receipt, receiptSig };
    }

    // delete：再次校验非当前活跃，再擦除隔离保管库目录。
    if (slots.readActiveAccountId(rec.binding, intent.platform) === intent.account) {
      return settleNotApplied(
        requestHex,
        principal,
        principalSig,
        intent,
        "账号在擦除前变为当前使用状态，未移除"
      );
    }
    slots.eraseSlot(rec.vaultHandleHex);
    const { receipt, sig: receiptSig } = trust.signAccountReceipt(principal, {
      intent,
      effect: { kind: "ClosedAndErased" },
    });
    pendingClaims.delete(requestHex);
    return { applied: true, principal, principalSig, receipt, receiptSig };
  }

  async function prepareSwitchResume({ project, room, round, account, platform, strategy, prompt }) {
    if (!PLATFORMS.has(platform)) {
      throw hostError(422, "invalid_platform", "不支持的协作账号来源");
    }
    if (!STRATEGIES[strategy]) {
      throw hostError(422, "invalid_strategy", "不支持的续接策略");
    }
    const { principal, sig: principalSig, binding } = trust.issuePrincipal(platform);
    const slot = slots.findSlotForAccount(binding, platform, account);
    if (!slot) {
      throw hostError(404, "account_not_owned", "当前授权范围没有此目标协作账号");
    }
    if (slots.readActiveAccountId(binding, platform) !== account) {
      throw hostError(409, "account_not_active", "目标账号尚未激活，请先明确激活该账号");
    }

    const exactPromptDigest = resumePromptDigest(prompt);
    const approved = await confirmAction({
      kind: "collab_resume",
      project,
      room,
      round,
      account,
      accountLabel: slot.label,
      platform,
      strategy,
      promptLength: Buffer.byteLength(prompt, "utf8"),
      actor: principal.actor,
      tenant: principal.tenant,
    });
    if (approved !== true) {
      throw hostError(403, "cancelled", "用户未确认换号续接，保留原会话与草稿未改动");
    }

    const postOwner = trust.requireOwner(principal.tenant);
    if (postOwner.actor !== principal.actor || postOwner.epoch !== principal.epoch) {
      throw hostError(403, "scope_changed", "授权代次已变更，未提交续接");
    }

    const resumeId = crypto.randomBytes(16);
    const intent = {
      id: resumeId,
      project,
      room,
      round,
      account,
      platform,
      strategy,
      exact_prompt: exactPromptDigest,
    };
    const digest = resumeIntentDigest(intent);
    const { consent, sig: consentSig } = trust.signConsent({
      principal,
      principalSig,
      record: room,
      operation: OPERATION.CollabResume,
      requestDigest: digest,
    });

    return {
      claimId: resumeId.toString("hex"),
      intent,
      verifiedPrompt: prompt,
      principal,
      principalSig,
      consent,
      consentSig,
    };
  }

  return {
    prepareAccountAction,
    markClaimCommitted,
    executeClaimedAction,
    prepareSwitchResume,
    clearPendingClaims: () => pendingClaims.clear(),
  };
}

module.exports = {
  createCollabActions,
};
