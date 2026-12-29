"use strict";
// plan-20261217-collab-host：协作账号主进程可信授权根、撤销代次与签名协调器。
// 绝不从桌面 HTTP 启动令牌、SQLite 默认建库行或渲染进程输入派生用户主身份或签名密钥。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const codec = require("./native-collab-codec.cjs");

const {
  MAX_GRANT_SEC,
  MAX_CONFIRM_SEC,
  MAX_RECEIPT_SEC,
  MAX_PROMPT_BYTES,
  OPERATION,
  PLATFORMS,
  AUTHORITY_PROVIDER,
  METHODS,
  STRATEGIES,
  hostError,
  assertPositiveInt,
  assertHexBytes,
  isNonZero,
  assertNonZeroBytes,
  checkedLabel,
  digestBinding,
  collabBinding,
  collabScope,
  encodePrincipal,
  encodeConsent,
  encodeRevocation,
  collabActionBody,
  encodeHostReceipt,
  accountIntentDigest,
  encodeAccountReceipt,
  resumePromptDigest,
  resumeIntentDigest,
  generateEd25519Bundle,
  restoreEd25519Bundle,
  verifyOrdinaryDir,
  verifyOrdinaryFile,
  atomicWritePrivate,
} = codec;

const NONCE_CACHE_CAP = 2048;

/**
 * 构建协作宿主信任管理器。
 * 持久化档案印记、三组独立 Ed25519 密钥与撤销代次；拒绝桌面 HTTP 令牌或默认种子行。
 */
function createCollabTrust({
  stateDir,
  sealer,
  desktopToken = "",
  now = () => Math.floor(Date.now() / 1000),
}) {
  if (!stateDir) throw hostError(503, "missing_state_dir", "缺少隔离协作状态目录");
  if (!sealer || typeof sealer.seal !== "function" || typeof sealer.unseal !== "function") {
    throw hostError(503, "missing_sealer", "缺少受保护的本机安全存储");
  }
  verifyOrdinaryDir(stateDir);
  const sealFile = path.join(stateDir, "collab-trust-seal.bin");
  const epochFile = path.join(stateDir, "collab-epoch.json");

  let desktopTokenBuf = null;
  if (typeof desktopToken === "string" && /^[0-9a-f]{64}$/i.test(desktopToken)) {
    desktopTokenBuf = Buffer.from(desktopToken, "hex");
  }

  function loadOrCreateState() {
    if (fs.existsSync(sealFile)) {
      verifyOrdinaryFile(sealFile);
      const plain = sealer.unseal(fs.readFileSync(sealFile));
      const parsed = JSON.parse(plain.toString("utf8"));
      if (parsed?.version !== 1) throw hostError(503, "bad_trust_state", "协作信任状态版本无效");
      const profile = assertHexBytes(parsed.profileHex, 32, "档案印记");
      if (desktopTokenBuf && profile.equals(desktopTokenBuf)) {
        throw hostError(503, "token_collision", "禁止借用桌面启动令牌作为档案印记");
      }
      const identity = restoreEd25519Bundle(parsed.identityPkcs8);
      const uiConfirm = restoreEd25519Bundle(parsed.uiConfirmPkcs8);
      const broker = restoreEd25519Bundle(parsed.brokerPkcs8);
      if (
        identity.rawPublic.equals(uiConfirm.rawPublic) ||
        identity.rawPublic.equals(broker.rawPublic) ||
        uiConfirm.rawPublic.equals(broker.rawPublic)
      ) {
        throw hostError(503, "key_collision", "三组宿主信任根必须相互独立");
      }
      let minEpoch = 1;
      if (fs.existsSync(epochFile)) {
        verifyOrdinaryFile(epochFile);
        const ep = JSON.parse(fs.readFileSync(epochFile, "utf8"));
        if (!Number.isSafeInteger(ep?.epoch) || ep.epoch < 1) {
          throw hostError(503, "bad_epoch_state", "撤销代次文件损坏");
        }
        minEpoch = ep.epoch;
      }
      return { profile, identity, uiConfirm, broker, minEpoch };
    }

    let profile = crypto.randomBytes(32);
    while (!isNonZero(profile) || (desktopTokenBuf && profile.equals(desktopTokenBuf))) {
      profile = crypto.randomBytes(32);
    }
    const identity = generateEd25519Bundle();
    const uiConfirm = generateEd25519Bundle();
    const broker = generateEd25519Bundle();
    const payload = Buffer.from(
      JSON.stringify({
        version: 1,
        profileHex: profile.toString("hex"),
        identityPkcs8: identity.pkcs8Hex,
        uiConfirmPkcs8: uiConfirm.pkcs8Hex,
        brokerPkcs8: broker.pkcs8Hex,
      }),
      "utf8"
    );
    atomicWritePrivate(sealFile, sealer.seal(payload));
    atomicWritePrivate(epochFile, Buffer.from(JSON.stringify({ epoch: 1 }), "utf8"));
    return { profile, identity, uiConfirm, broker, minEpoch: 1 };
  }

  const state = loadOrCreateState();
  let channel = null;
  let session = null;
  let disposed = false;
  const usedNonces = new Set();
  const revocationListeners = new Set();

  function persistEpoch(epoch) {
    atomicWritePrivate(epochFile, Buffer.from(JSON.stringify({ epoch }), "utf8"));
  }

  function bindChannel(channelHex) {
    if (disposed) throw hostError(503, "host_disposed", "协作宿主已停止");
    const next = assertHexBytes(channelHex, 32, "私有管道通道标识");
    if (!isNonZero(next) || next.equals(state.profile)) {
      throw hostError(403, "channel_invalid", "管道通道标识与档案印记冲突");
    }
    if (desktopTokenBuf && next.equals(desktopTokenBuf)) {
      throw hostError(403, "channel_token_forbidden", "管道通道标识不能复用桌面启动令牌");
    }
    channel = next;
    return {
      profile: state.profile.toString("hex"),
      channel: channel.toString("hex"),
      identityPub: state.identity.rawPublic.toString("hex"),
      uiConfirmPub: state.uiConfirm.rawPublic.toString("hex"),
      brokerPub: state.broker.rawPublic.toString("hex"),
    };
  }

  function clearChannel() {
    channel = null;
  }

  function authenticateOwner(identityGrant) {
    if (disposed) throw hostError(503, "host_disposed", "协作宿主已停止");
    if (!identityGrant || typeof identityGrant !== "object") {
      throw hostError(401, "unauthenticated", "未提供经过核验的用户身份凭据");
    }
    // 绝不接受桌面启动令牌、空凭据或未经身份方确认的默认角色自报。
    if (identityGrant.source === "desktop_token" || identityGrant.source === "db_seed") {
      throw hostError(403, "spoofed_identity", "禁止借用桌面启动令牌或建库默认行冒充个人身份");
    }
    if (identityGrant.attested !== true) {
      throw hostError(401, "unattested_identity", "个人工作台主身份尚未通过可信核验");
    }
    const actor = assertPositiveInt(identityGrant.actor, "用户标识");
    const tenant = assertPositiveInt(identityGrant.tenant, "租户标识");
    const role = typeof identityGrant.role === "string" ? identityGrant.role : "";
    const label = checkedLabel(identityGrant.label || "", 80, true) ? identityGrant.label || "" : "";
    session = {
      actor,
      tenant,
      role,
      label,
      epoch: state.minEpoch,
    };
    return statusSummary();
  }

  function signOutAndRevoke() {
    const prev = session;
    const nextEpoch = state.minEpoch + 1;
    state.minEpoch = nextEpoch;
    persistEpoch(nextEpoch);
    session = null;
    usedNonces.clear();
    let revocation = null;
    if (prev) {
      const rev = {
        profile: Buffer.from(state.profile),
        actor: prev.actor,
        tenant: prev.tenant,
        epoch: nextEpoch,
      };
      revocation = {
        revocation: rev,
        signature: crypto.sign(null, encodeRevocation(rev), state.identity.privateKey),
      };
    }
    for (const fn of revocationListeners) {
      try {
        fn({ epoch: nextEpoch, revocation });
      } catch {
        /* 清理回调异常不影响撤销完成 */
      }
    }
    return revocation;
  }

  function statusSummary() {
    if (disposed) {
      return { available: false, authenticated: false, reason: "协作宿主已关闭", code: "disposed" };
    }
    if (!session) {
      return {
        available: true,
        authenticated: false,
        reason: "当前未登录个人工作台账号，请先登录后再关联或管理协作账号",
        code: "unauthenticated",
        epoch: state.minEpoch,
      };
    }
    if (session.role !== "owner") {
      return {
        available: true,
        authenticated: true,
        authorized: false,
        actor: session.actor,
        tenant: session.tenant,
        role: session.role,
        epoch: session.epoch,
        reason: "当前账号权限不足（仅工作区所有者可管理协作账号）",
        code: "forbidden_role",
      };
    }
    return {
      available: true,
      authenticated: true,
      authorized: true,
      actor: session.actor,
      tenant: session.tenant,
      role: session.role,
      actorLabel: session.label,
      epoch: session.epoch,
      channelBound: Boolean(channel),
      binding: collabBinding(state.profile, session.actor, session.tenant),
    };
  }

  function requireOwner(expectedTenant = null) {
    if (disposed) throw hostError(503, "host_disposed", "协作宿主已关闭");
    if (!channel) throw hostError(503, "channel_unbound", "协作私有宿主通道尚未建立");
    if (!session) {
      throw hostError(401, "unauthenticated", "当前未登录个人工作台账号，请先登录后再操作");
    }
    if (session.role !== "owner") {
      throw hostError(403, "forbidden_role", "当前用户不是工作区所有者，无权操作协作账号");
    }
    if (expectedTenant != null && session.tenant !== expectedTenant) {
      throw hostError(403, "tenant_mismatch", "目标租户与当前登录用户不一致");
    }
    if (session.epoch < state.minEpoch) {
      throw hostError(403, "revoked", "当前会话授权已撤销，请重新登录");
    }
    return { ...session };
  }

  function issuePrincipal(platform, expectedTenant = null, ttlSec = MAX_GRANT_SEC) {
    const owner = requireOwner(expectedTenant);
    const providerAuthId = AUTHORITY_PROVIDER[platform];
    if (!providerAuthId) throw hostError(422, "invalid_platform", "不支持的协作账号来源");
    const ttl = Math.max(1, Math.min(MAX_GRANT_SEC, ttlSec));
    const ts = now();
    const principal = {
      profile: Buffer.from(state.profile),
      channel: Buffer.from(channel),
      actor: owner.actor,
      tenant: owner.tenant,
      provider: providerAuthId,
      epoch: owner.epoch,
      issued: ts,
      expires: ts + ttl,
    };
    const sig = crypto.sign(null, encodePrincipal(principal), state.identity.privateKey);
    return { principal, sig, scope: collabScope(principal), binding: collabBinding(principal.profile, principal.actor, principal.tenant) };
  }

  function signConsent({ principal, principalSig, record, operation, requestDigest, ttlSec = MAX_CONFIRM_SEC }) {
    const owner = requireOwner(principal.tenant);
    if (
      !principal.profile.equals(state.profile) ||
      !channel ||
      !principal.channel.equals(channel) ||
      principal.actor !== owner.actor ||
      principal.epoch !== owner.epoch
    ) {
      throw hostError(403, "scope_mismatch", "确认签名与当前会话授权范围不一致");
    }
    if (!crypto.verify(null, encodePrincipal(principal), state.identity.publicKey, principalSig)) {
      throw hostError(403, "bad_principal", "主身份签名校验失败");
    }
    assertPositiveInt(record, "确认目标记录");
    assertNonZeroBytes(requestDigest, 32, "确认摘要");
    const ts = now();
    if (ts < principal.issued || ts >= principal.expires) {
      throw hostError(403, "grant_expired", "主身份授权已过期");
    }
    let nonce = crypto.randomBytes(16);
    let nonceHex = nonce.toString("hex");
    while (!isNonZero(nonce) || usedNonces.has(nonceHex)) {
      nonce = crypto.randomBytes(16);
      nonceHex = nonce.toString("hex");
    }
    if (usedNonces.size >= NONCE_CACHE_CAP) {
      usedNonces.delete(usedNonces.values().next().value);
    }
    usedNonces.add(nonceHex);

    const maxEnd = Math.min(principal.expires, ts + Math.max(1, Math.min(MAX_CONFIRM_SEC, ttlSec)));
    if (maxEnd <= ts) {
      throw hostError(403, "grant_expired", "主身份授权剩余时间不足");
    }
    const consent = {
      principal,
      record,
      operation,
      request: Buffer.from(requestDigest),
      nonce,
      issued: ts,
      expires: maxEnd,
    };
    const sig = crypto.sign(null, encodeConsent(consent), state.uiConfirm.privateKey);
    return { consent, sig };
  }

  function signHostReceipt(principal, { id, platform, effect, ttlSec = MAX_RECEIPT_SEC }) {
    requireOwner(principal.tenant);
    if (!channel || !principal.channel.equals(channel) || !principal.profile.equals(state.profile)) {
      throw hostError(403, "channel_mismatch", "宿主回执通道与当前运行代次不一致");
    }
    const ts = now();
    const receipt = {
      id: Buffer.from(id),
      platform,
      issued: ts,
      expires: ts + Math.max(1, Math.min(MAX_RECEIPT_SEC, ttlSec)),
      effect,
    };
    const sig = crypto.sign(null, encodeHostReceipt(principal, receipt), state.broker.privateKey);
    return { receipt, sig };
  }

  function signAccountReceipt(principal, { intent, effect, ttlSec = MAX_RECEIPT_SEC }) {
    requireOwner(principal.tenant);
    if (!channel || !principal.channel.equals(channel) || !principal.profile.equals(state.profile)) {
      throw hostError(403, "channel_mismatch", "账号回执通道与当前运行代次不一致");
    }
    const ts = now();
    const receipt = {
      intent,
      effect,
      issued: ts,
      expires: ts + Math.max(1, Math.min(MAX_RECEIPT_SEC, ttlSec)),
    };
    const sig = crypto.sign(null, encodeAccountReceipt(principal, receipt), state.broker.privateKey);
    return { receipt, sig };
  }

  function dispose() {
    disposed = true;
    clearChannel();
    usedNonces.clear();
    revocationListeners.clear();
  }

  return {
    bindChannel,
    clearChannel,
    authenticateOwner,
    signOutAndRevoke,
    statusSummary,
    requireOwner,
    issuePrincipal,
    signConsent,
    signHostReceipt,
    signAccountReceipt,
    getProfileSeal: () => Buffer.from(state.profile),
    getChannelSeal: () => (channel ? Buffer.from(channel) : null),
    getPublicRoots: () => ({
      profile: state.profile.toString("hex"),
      channel: channel ? channel.toString("hex") : null,
      identity: state.identity.rawPublic.toString("hex"),
      uiConfirm: state.uiConfirm.rawPublic.toString("hex"),
      broker: state.broker.rawPublic.toString("hex"),
    }),
    onRevoked: (fn) => {
      revocationListeners.add(fn);
      return () => revocationListeners.delete(fn);
    },
    dispose,
  };
}

module.exports = {
  MAX_GRANT_SEC,
  MAX_CONFIRM_SEC,
  MAX_RECEIPT_SEC,
  MAX_PROMPT_BYTES,
  OPERATION,
  PLATFORMS,
  AUTHORITY_PROVIDER,
  METHODS,
  STRATEGIES,
  hostError,
  checkedLabel,
  digestBinding,
  collabBinding,
  collabScope,
  encodePrincipal,
  encodeConsent,
  encodeRevocation,
  collabActionBody,
  encodeHostReceipt,
  accountIntentDigest,
  encodeAccountReceipt,
  resumePromptDigest,
  resumeIntentDigest,
  createCollabTrust,
};
