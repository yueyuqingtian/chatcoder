"use strict";
// 可信桌面宿主主身份、一次性动作确认与撤销契约（CDOID1）。
// 绝不接受桌面启动令牌、社区令牌、SQLite 种子行或渲染层自报身份；无正式身份源时明确拒绝。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_GRANT_SEC = 120;
const MAX_CONFIRM_SEC = 15;
const NONCE_CACHE_CAP = 2048;
const FRAME_LIMIT = 16384;
const OPERATIONS = Object.freeze({
  RESET: 1,
  DISPLAY_METADATA: 2,
  LOGIN_START: 3,
  LOGIN_CANCEL: 4,
  KIRO_LOGOUT: 20,
  ANTIGRAVITY_LOGOUT: 21,
  WORKBUDDY_LOGOUT_ONE: 22,
  WORKBUDDY_LOGOUT_ALL: 23,
  KEY_CREATE: 30,
  KEY_ROTATE: 31,
  KEY_DELETE: 32,
  COLLAB_LOGIN_START: 60,
  COLLAB_LOGIN_CANCEL: 61,
  COLLAB_LOGIN_FINISH: 62,
  COLLAB_ACCOUNT_REFRESH: 63,
  COLLAB_ACCOUNT_ACTIVATE: 64,
  COLLAB_ACCOUNT_DELETE: 65,
  COLLAB_RESUME: 66,
});
const FORBIDDEN_SOURCES = new Set([
  "desktop_token",
  "desktop_process_token",
  "community_token",
  "db_seed",
  "self_reported",
  "renderer",
]);
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function hostError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function positiveInt(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw hostError(422, "invalid_integer", `${label}无效`);
  }
  return value;
}
function safeLabel(value, maxLength) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) return "";
  return text;
}
function hex(value) {
  return Buffer.from(value).toString("hex");
}
function bytes(value, length, label) {
  let out;
  if (typeof value === "string") {
    if (value.length !== length * 2 || !/^[0-9a-f]+$/.test(value)) {
      throw hostError(422, "invalid_hex", `${label}格式无效`);
    }
    out = Buffer.from(value, "hex");
  } else if (value instanceof Uint8Array) {
    out = Buffer.from(value);
  } else {
    throw hostError(422, "invalid_bytes", `${label}格式无效`);
  }
  if (out.length !== length) throw hostError(422, "invalid_bytes", `${label}长度无效`);
  return out;
}
function nonzeroBytes(value, length, label) {
  const out = bytes(value, length, label);
  if (out.every((byte) => byte === 0)) {
    throw hostError(422, "zero_value", `${label}不能全零`);
  }
  return out;
}
function i64BE(value, label) {
  if (!Number.isSafeInteger(value)) throw hostError(422, "invalid_integer", `${label}无效`);
  const out = Buffer.alloc(8);
  out.writeBigInt64BE(BigInt(value));
  return out;
}
function u64BE(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw hostError(422, "invalid_integer", `${label}无效`);
  }
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}
function sha256(data) {
  return crypto.createHash("sha256").update(data).digest();
}
function canonicalPrincipal(principal) {
  if (!isPlainObject(principal)) throw hostError(422, "invalid_principal", "主身份对象无效");
  const profile = bytes(principal.profile, 32, "档案印记");
  const channel = bytes(principal.channel, 32, "通道标识");
  const actor = positiveInt(principal.actor, "用户标识");
  const tenant = positiveInt(principal.tenant, "租户标识");
  const provider = positiveInt(principal.provider, "供应商标识");
  const epoch = positiveInt(principal.epoch, "授权代次");
  const issued = positiveInt(principal.issued, "签发时间");
  const expires = positiveInt(principal.expires, "过期时间");
  return Buffer.concat([
    Buffer.from("ChatCoder:native-owner:principal:v1\0", "utf8"),
    profile,
    channel,
    i64BE(actor, "用户标识"),
    i64BE(tenant, "租户标识"),
    i64BE(provider, "供应商标识"),
    u64BE(epoch, "授权代次"),
    u64BE(issued, "签发时间"),
    u64BE(expires, "过期时间"),
  ]);
}
function canonicalConsent(consent) {
  if (!isPlainObject(consent)) throw hostError(422, "invalid_consent", "确认对象无效");
  const record = positiveInt(consent.record, "确认目标");
  const operation = Number(consent.operation);
  if (!Number.isSafeInteger(operation) || operation < 1 || operation > 255) {
    throw hostError(422, "invalid_operation", "操作类型无效");
  }
  const issued = positiveInt(consent.issued, "确认签发时间");
  const expires = positiveInt(consent.expires, "确认过期时间");
  return Buffer.concat([
    Buffer.from("ChatCoder:native-owner:action:v1\0", "utf8"),
    sha256(canonicalPrincipal(consent.principal)),
    Buffer.from([operation]),
    i64BE(record, "确认目标"),
    bytes(consent.request, 32, "请求摘要"),
    bytes(consent.nonce, 16, "确认随机数"),
    u64BE(issued, "确认签发时间"),
    u64BE(expires, "确认过期时间"),
  ]);
}
function canonicalRevocation(revocation) {
  if (!isPlainObject(revocation)) throw hostError(422, "invalid_revocation", "撤销对象无效");
  return Buffer.concat([
    Buffer.from("ChatCoder:native-owner:revoke:v1\0", "utf8"),
    bytes(revocation.profile, 32, "档案印记"),
    i64BE(positiveInt(revocation.actor, "用户标识"), "用户标识"),
    i64BE(positiveInt(revocation.tenant, "租户标识"), "租户标识"),
    u64BE(positiveInt(revocation.epoch, "撤销代次"), "撤销代次"),
  ]);
}
function digestBinding(raw) {
  const data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
  return sha256(Buffer.concat([Buffer.from("ChatCoder:native-owner:operation-body:v1\0", "utf8"), data]));
}
function jsonDigest(value) {
  return digestBinding(Buffer.from(JSON.stringify(value), "utf8"));
}
function displayMetadataDigest({ label = null, priority = null } = {}) {
  return jsonDigest({ label: label ?? null, priority: priority ?? null });
}
function keyDisplayEditDigest({ provider_id, credential_id, display_version, label = null, priority = null }) {
  return jsonDigest({
    contract: "native-key-display-edit-v1",
    provider_id,
    credential_id,
    display_version,
    label: label ?? null,
    priority: priority ?? null,
  });
}
function keyDisplaySnapshotVersion({
  id, provider_id, tenant, actor, profile, label = null, priority, generation, key_epoch, last_edit,
}) {
  return hex(jsonDigest({
    contract: "native-key-display-snapshot-v1",
    id,
    provider_id,
    tenant,
    actor,
    profile: hex(bytes(profile, 32, "档案印记")),
    label: label ?? null,
    priority,
    generation,
    key_epoch,
    last_edit,
  }));
}
function secretBytes(secret) {
  if (!(secret instanceof Uint8Array)) throw hostError(422, "invalid_secret", "新凭据格式无效");
  const material = Buffer.from(secret);
  if (
    material.length < 8 ||
    material.length > 4096 ||
    material.some((byte) => byte < 0x21 || byte > 0x7e)
  ) {
    throw hostError(422, "invalid_secret", "新凭据格式无效");
  }
  return material;
}
function createCredentialDigest({ provider_id, label, priority, secret }) {
  const material = secretBytes(secret);
  return jsonDigest({
    provider_id,
    label,
    priority,
    new_native_secret_digest: hex(sha256(material)),
  });
}
function rotateCredentialDigest({ provider_id, credential_id, generation, secret }) {
  const material = secretBytes(secret);
  return jsonDigest({
    provider_id,
    credential_id,
    generation,
    new_native_secret_digest: hex(sha256(material)),
  });
}
function deleteCredentialDigest({ provider_id, credential_id, generation }) {
  return jsonDigest({
    provider_id,
    credential_id,
    generation,
    delete_native_key: true,
  });
}
function providerLogoutDigest({ operation, provider_id, credential_id = null }) {
  return jsonDigest({ action: operation, provider_id, credential_id: credential_id ?? null });
}
function rawPublicFromPrivate(privateKey) {
  const der = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  if (!der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX) || der.length !== SPKI_PREFIX.length + 32) {
    throw hostError(503, "bad_key", "Ed25519 公钥格式无效");
  }
  return der.subarray(SPKI_PREFIX.length);
}
function restoreKey(pkcs8Hex) {
  const der = bytes(pkcs8Hex, 48, "宿主密钥");
  if (!der.subarray(0, PKCS8_PREFIX.length).equals(PKCS8_PREFIX)) {
    throw hostError(503, "bad_key", "Ed25519 私钥格式无效");
  }
  const privateKey = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const rawPublic = rawPublicFromPrivate(privateKey);
  return { privateKey, rawPublic, pkcs8Hex: der.toString("hex") };
}
function generateKey() {
  const pair = crypto.generateKeyPairSync("ed25519");
  const der = pair.privateKey.export({ format: "der", type: "pkcs8" });
  return restoreKey(der.toString("hex"));
}
function sign(privateKey, message) {
  return crypto.sign(null, message, privateKey);
}
function verify(rawPublic, message, signature) {
  const key = crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, bytes(rawPublic, 32, "身份公钥")]),
    format: "der",
    type: "spki",
  });
  const sig = bytes(signature, 64, "签名");
  return crypto.verify(null, message, key, sig);
}
function ensureOrdinaryDir(dir, create = true) {
  if (!dir || !path.isAbsolute(dir) || path.resolve(dir) !== dir) {
    throw hostError(503, "bad_state_dir", "隔离身份目录必须为绝对规范路径");
  }
  if (create) fs.mkdirSync(dir, { recursive: true });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw hostError(503, "bad_state_dir", "身份目录不可为链接");
  }
  if (fs.realpathSync.native(dir).toLowerCase() !== dir.toLowerCase()) {
    throw hostError(503, "bad_state_dir", "身份目录实际路径不一致");
  }
  return dir;
}
function verifyOrdinaryFile(file) {
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()
  ) {
    throw hostError(503, "bad_state_file", "身份文件不可为链接或硬链接");
  }
}
function atomicWritePrivate(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件已不存在 */ }
    throw error;
  }
}
function bindFrame({ profile, channel, identity, uiConfirm }) {
  return JSON.stringify({
    v: 1,
    type: "bind",
    profile: hex(profile),
    channel: hex(channel),
    identity_pub: hex(identity.rawPublic),
    ui_confirm_pub: hex(uiConfirm.rawPublic),
  });
}
function revokeFrame(revocation, signature) {
  return JSON.stringify({
    v: 1,
    type: "revoke",
    profile: hex(bytes(revocation.profile, 32, "档案印记")),
    actor: revocation.actor,
    tenant: revocation.tenant,
    epoch: revocation.epoch,
    signature: hex(signature),
  });
}

function createOwnerIdentity({
  stateDir,
  sealer,
  verifyProductIdentity = null,
  desktopToken = "",
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  if (!stateDir) throw hostError(503, "missing_state_dir", "缺少隔离身份状态目录");
  if (!sealer || typeof sealer.seal !== "function" || typeof sealer.unseal !== "function") {
    throw hostError(503, "missing_sealer", "缺少受保护的本机安全存储");
  }
  ensureOrdinaryDir(stateDir);
  let desktopTokenBytes = null;
  if (typeof desktopToken === "string" && /^[0-9a-f]{64}$/.test(desktopToken)) {
    desktopTokenBytes = Buffer.from(desktopToken, "hex");
  }
  const sealFile = path.join(stateDir, "owner-identity-seal.bin");
  const epochFile = path.join(stateDir, "owner-epoch.json");

  function loadOrCreateState() {
    if (fs.existsSync(sealFile)) {
      verifyOrdinaryFile(sealFile);
      const plain = sealer.unseal(fs.readFileSync(sealFile));
      if (!Buffer.isBuffer(plain) && !(plain instanceof Uint8Array)) {
        throw hostError(503, "bad_sealer", "安全存储解密结果无效");
      }
      const parsed = JSON.parse(Buffer.from(plain).toString("utf8"));
      if (parsed?.version !== 1) throw hostError(503, "bad_trust_state", "宿主身份状态版本无效");
      const profile = nonzeroBytes(parsed.profileHex, 32, "档案印记");
      if (desktopTokenBytes && profile.equals(desktopTokenBytes)) {
        throw hostError(503, "token_collision", "禁止借用桌面启动令牌作为档案印记");
      }
      const identity = restoreKey(parsed.identityPkcs8);
      const uiConfirm = restoreKey(parsed.uiConfirmPkcs8);
      if (identity.rawPublic.equals(uiConfirm.rawPublic)) {
        throw hostError(503, "key_collision", "身份签发根与原生确认根必须相互独立");
      }
      let minEpoch = 1;
      if (fs.existsSync(epochFile)) {
        verifyOrdinaryFile(epochFile);
        const epochState = JSON.parse(fs.readFileSync(epochFile, "utf8"));
        if (!Number.isSafeInteger(epochState?.epoch) || epochState.epoch < 1) {
          throw hostError(503, "bad_epoch_state", "撤销代次状态损坏");
        }
        minEpoch = epochState.epoch;
      }
      return { profile, identity, uiConfirm, minEpoch };
    }
    if (fs.existsSync(epochFile)) {
      throw hostError(503, "bad_trust_state", "缺少宿主身份封存状态");
    }
    let profile = crypto.randomBytes(32);
    while (profile.every((byte) => byte === 0) || (desktopTokenBytes && profile.equals(desktopTokenBytes))) {
      profile = crypto.randomBytes(32);
    }
    const identity = generateKey();
    const uiConfirm = generateKey();
    while (uiConfirm.rawPublic.equals(identity.rawPublic)) {
      throw hostError(503, "key_collision", "身份签发根与原生确认根必须相互独立");
    }
    const payload = Buffer.from(JSON.stringify({
      version: 1,
      profileHex: profile.toString("hex"),
      identityPkcs8: identity.pkcs8Hex,
      uiConfirmPkcs8: uiConfirm.pkcs8Hex,
    }), "utf8");
    const sealed = sealer.seal(payload);
    if (!Buffer.isBuffer(sealed) && !(sealed instanceof Uint8Array)) {
      throw hostError(503, "bad_sealer", "安全存储加密结果无效");
    }
    atomicWritePrivate(sealFile, Buffer.from(sealed));
    atomicWritePrivate(epochFile, Buffer.from(JSON.stringify({ epoch: 1 }), "utf8"));
    return { profile, identity, uiConfirm, minEpoch: 1 };
  }

  const state = loadOrCreateState();
  let channel = null;
  let session = null;
  let disposed = false;
  const usedNonces = new Map();
  const revocationListeners = new Set();

  function persistEpoch(epoch) {
    atomicWritePrivate(epochFile, Buffer.from(JSON.stringify({ epoch }), "utf8"));
  }
  function checkedNow() {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw hostError(503, "clock_invalid", "本机授权时钟不可用");
    }
    return value;
  }
  function bindChannel(channelHex) {
    if (disposed) throw hostError(503, "disposed", "宿主身份模块已关闭");
    const next = nonzeroBytes(channelHex, 32, "通道标识");
    if (next.equals(state.profile)) {
      throw hostError(403, "channel_invalid", "通道标识不能复用档案印记");
    }
    if (desktopTokenBytes && next.equals(desktopTokenBytes)) {
      throw hostError(403, "channel_token_forbidden", "通道标识不能复用桌面启动令牌");
    }
    channel = next;
    return {
      profile: state.profile.toString("hex"),
      channel: channel.toString("hex"),
      identity_pub: state.identity.rawPublic.toString("hex"),
      ui_confirm_pub: state.uiConfirm.rawPublic.toString("hex"),
    };
  }
  function clearChannel() {
    channel = null;
  }
  function status() {
    if (disposed) {
      return { available: false, authenticated: false, authorized: false, code: "disposed", reason: "宿主身份模块已关闭" };
    }
    if (!verifyProductIdentity) {
      return {
        available: true,
        authenticated: false,
        authorized: false,
        code: "identity_source_unavailable",
        reason: "尚未接入经批准的产品工作台身份源",
        epoch: state.minEpoch,
      };
    }
    if (!session) {
      return {
        available: true,
        authenticated: false,
        authorized: false,
        code: "unauthenticated",
        reason: "当前未登录个人工作台账号",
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
        code: "forbidden_role",
        reason: "当前账号不是工作区所有者，无权管理凭据",
      };
    }
    return {
      available: true,
      authenticated: true,
      authorized: true,
      actor: session.actor,
      tenant: session.tenant,
      role: "owner",
      actorLabel: session.label,
      epoch: session.epoch,
      channelBound: Boolean(channel),
    };
  }
  async function verifyEvidence(evidence) {
    if (!verifyProductIdentity) {
      throw hostError(503, "identity_source_unavailable", "尚未配置经批准的产品身份登录源，拒绝自报身份");
    }
    if (isPlainObject(evidence) && FORBIDDEN_SOURCES.has(String(evidence.source || ""))) {
      throw hostError(403, "spoofed_identity", "禁止借用桌面令牌、社区令牌或自报来源冒充个人身份");
    }
    let verified;
    try {
      verified = await verifyProductIdentity(evidence);
    } catch (error) {
      if (error && error.status) throw error;
      throw hostError(503, "identity_verification_unavailable", "产品身份源校验暂不可用");
    }
    if (!isPlainObject(verified)) {
      throw hostError(401, "unattested_identity", "个人工作台主身份尚未通过可信核验");
    }
    if (FORBIDDEN_SOURCES.has(String(verified.source || ""))) {
      throw hostError(403, "spoofed_identity", "身份核验来源不可用");
    }
    if (verified.verified !== true) {
      throw hostError(401, "unattested_identity", "个人工作台主身份尚未通过可信核验");
    }
    if (typeof verified.issuer !== "string" || !verified.issuer.trim()) {
      throw hostError(403, "identity_issuer_missing", "身份核验缺少签发方");
    }
    const actor = positiveInt(verified.actor, "用户标识");
    const tenant = positiveInt(verified.tenant, "租户标识");
    const role = typeof verified.role === "string" ? verified.role.trim() : "";
    const label = safeLabel(verified.label || "", 80);
    return { actor, tenant, role, label };
  }
  async function signIn(evidence) {
    if (disposed) throw hostError(503, "disposed", "宿主身份模块已关闭");
    const verified = await verifyEvidence(evidence);
    session = { ...verified, epoch: state.minEpoch };
    return status();
  }
  function signOutAndRevoke() {
    if (disposed) throw hostError(503, "disposed", "宿主身份模块已关闭");
    const previous = session;
    const nextEpoch = state.minEpoch + 1;
    persistEpoch(nextEpoch);
    state.minEpoch = nextEpoch;
    session = null;
    usedNonces.clear();
    let result = { epoch: nextEpoch, revocation: null, signature: null, frame: null };
    if (previous) {
      const revocation = {
        profile: Buffer.from(state.profile),
        actor: previous.actor,
        tenant: previous.tenant,
        epoch: nextEpoch,
      };
      const signature = sign(state.identity.privateKey, canonicalRevocation(revocation));
      result = {
        epoch: nextEpoch,
        revocation,
        signature,
        frame: revokeFrame(revocation, signature),
      };
    }
    for (const listener of revocationListeners) {
      try { listener(result); } catch { /* 清理回调异常不影响撤销完成 */ }
    }
    return result;
  }
  function requireOwner(expectedTenant = null) {
    if (disposed) throw hostError(503, "disposed", "宿主身份模块已关闭");
    if (!channel) throw hostError(503, "channel_unbound", "宿主私有通道尚未绑定");
    if (!session) throw hostError(401, "unauthenticated", "当前未登录个人工作台账号，请先登录");
    if (session.role !== "owner") throw hostError(403, "forbidden_role", "当前账号不是工作区所有者");
    if (expectedTenant != null && session.tenant !== expectedTenant) {
      throw hostError(403, "tenant_mismatch", "目标租户与当前登录用户不一致");
    }
    if (session.epoch < state.minEpoch) throw hostError(403, "revoked", "当前授权已撤销，请重新登录");
    return { ...session };
  }
  function issuePrincipal({ provider, ttlSec = MAX_GRANT_SEC } = {}) {
    const owner = requireOwner();
    const providerId = positiveInt(provider, "供应商标识");
    const ttl = Math.max(1, Math.min(MAX_GRANT_SEC, Number(ttlSec) || MAX_GRANT_SEC));
    const issued = checkedNow();
    const principal = {
      profile: Buffer.from(state.profile),
      channel: Buffer.from(channel),
      actor: owner.actor,
      tenant: owner.tenant,
      provider: providerId,
      epoch: owner.epoch,
      issued,
      expires: issued + ttl,
    };
    return {
      principal,
      sig: sign(state.identity.privateKey, canonicalPrincipal(principal)),
    };
  }
  function signConsent({
    principal,
    principalSig,
    record,
    operation,
    requestDigest,
    ttlSec = MAX_CONFIRM_SEC,
  } = {}) {
    if (!isPlainObject(principal)) throw hostError(403, "bad_principal", "主身份授权无效");
    const owner = requireOwner(principal.tenant);
    const profile = bytes(principal.profile, 32, "档案印记");
    const channelBytes = bytes(principal.channel, 32, "通道标识");
    if (
      !profile.equals(state.profile) ||
      !channel ||
      !channelBytes.equals(channel) ||
      principal.actor !== owner.actor ||
      principal.tenant !== owner.tenant ||
      principal.epoch !== owner.epoch
    ) {
      throw hostError(403, "scope_mismatch", "确认签名与当前会话授权范围不一致");
    }
    if (!verify(state.identity.rawPublic, canonicalPrincipal(principal), principalSig)) {
      throw hostError(403, "bad_principal", "主身份签名校验失败");
    }
    const target = positiveInt(record, "确认目标");
    const digest = bytes(requestDigest, 32, "确认摘要");
    const op = Number(operation);
    if (!Number.isSafeInteger(op) || op < 1 || op > 255) {
      throw hostError(422, "invalid_operation", "操作类型无效");
    }
    const issued = checkedNow();
    if (issued < principal.issued || issued >= principal.expires) {
      throw hostError(403, "grant_expired", "主身份授权已过期");
    }
    const ttl = Math.max(1, Math.min(MAX_CONFIRM_SEC, Number(ttlSec) || MAX_CONFIRM_SEC));
    const expires = Math.min(principal.expires, issued + ttl);
    if (expires <= issued) throw hostError(403, "grant_expired", "主身份授权剩余时间不足");
    let nonce = crypto.randomBytes(16);
    let nonceHex = nonce.toString("hex");
    while (nonce.every((byte) => byte === 0) || usedNonces.has(nonceHex)) {
      nonce = crypto.randomBytes(16);
      nonceHex = nonce.toString("hex");
    }
    if (usedNonces.size >= NONCE_CACHE_CAP) {
      usedNonces.delete(usedNonces.keys().next().value);
    }
    usedNonces.set(nonceHex, issued);
    const consent = {
      principal,
      record: target,
      operation: op,
      request: digest,
      nonce,
      issued,
      expires,
    };
    return {
      consent,
      sig: sign(state.uiConfirm.privateKey, canonicalConsent(consent)),
    };
  }
  function makeBindFrame() {
    if (disposed) throw hostError(503, "disposed", "宿主身份模块已关闭");
    if (!channel) throw hostError(503, "channel_unbound", "宿主私有通道尚未绑定");
    const frame = bindFrame({
      profile: state.profile,
      channel,
      identity: state.identity,
      uiConfirm: state.uiConfirm,
    });
    if (Buffer.byteLength(frame, "utf8") > FRAME_LIMIT) {
      throw hostError(413, "frame_too_large", "宿主绑定帧超出上限");
    }
    return frame;
  }
  function dispose() {
    disposed = true;
    channel = null;
    session = null;
    usedNonces.clear();
    revocationListeners.clear();
  }
  return {
    bindChannel,
    clearChannel,
    status,
    signIn,
    signOutAndRevoke,
    issuePrincipal,
    signConsent,
    makeBindFrame,
    onRevoked(fn) {
      revocationListeners.add(fn);
      return () => revocationListeners.delete(fn);
    },
    dispose,
  };
}

module.exports = {
  MAX_GRANT_SEC,
  MAX_CONFIRM_SEC,
  FRAME_LIMIT,
  OPERATIONS,
  FORBIDDEN_SOURCES,
  canonicalPrincipal,
  canonicalConsent,
  canonicalRevocation,
  digestBinding,
  jsonDigest,
  displayMetadataDigest,
  keyDisplayEditDigest,
  keyDisplaySnapshotVersion,
  createCredentialDigest,
  rotateCredentialDigest,
  deleteCredentialDigest,
  providerLogoutDigest,
  rawPublicFromPrivate,
  restoreKey,
  generateKey,
  sign,
  verify,
  createOwnerIdentity,
};
