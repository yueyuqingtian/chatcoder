"use strict";
// plan-20261217-collab-host：协作账号宿主二进制规范编码器、摘要工具、密钥格式与安全文件操作。
// 所有字节编码与域分隔前缀均与后端 server-rs-09-44-integrate/src/account_access*.rs 一一对应。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_GRANT_SEC = 120;
const MAX_CONFIRM_SEC = 15;
const MAX_RECEIPT_SEC = 30;
const MAX_PROMPT_BYTES = 40_000;

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const OPERATION = Object.freeze({
  CollabLoginStart: 60,
  CollabLoginCancel: 61,
  CollabLoginFinish: 62,
  CollabAccountRefresh: 63,
  CollabAccountActivate: 64,
  CollabAccountDelete: 65,
  CollabResume: 66,
});

const PLATFORMS = new Set(["codex", "antigravity"]);
const AUTHORITY_PROVIDER = Object.freeze({ codex: 1, antigravity: 2 });
const METHODS = new Set(["browser", "device"]);
const STRATEGIES = Object.freeze({
  new_session_summary: "new_session_summary",
  resume_original: "resume_original",
});

const SECRET_PREFIXES = ["sk-", "Bearer ", "-----BEGIN", "eyJ", "ghp_", "xox"];

function hostError(status, code, message) {
  return Object.assign(new Error(message), { status, hostCode: code });
}

function assertPositiveInt(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw hostError(422, "invalid_id", `${label}无效`);
  }
  return value;
}

function assertHexBytes(hexStr, expectedBytes, label) {
  if (
    typeof hexStr !== "string" ||
    hexStr.length !== expectedBytes * 2 ||
    !/^[0-9a-f]+$/.test(hexStr)
  ) {
    throw hostError(422, "invalid_hex", `${label}格式无效`);
  }
  return Buffer.from(hexStr, "hex");
}

function isNonZero(buf) {
  return Buffer.isBuffer(buf) && buf.some((b) => b !== 0);
}

function assertNonZeroBytes(buf, expectedBytes, label) {
  if (!Buffer.isBuffer(buf) || buf.length !== expectedBytes || !isNonZero(buf)) {
    throw hostError(503, "uninitialized_seal", `${label}未就绪`);
  }
  return buf;
}

function checkedLabel(value, maxLen, allowEmpty) {
  if (typeof value !== "string") return false;
  if (!allowEmpty && value.length === 0) return false;
  if (value.length > maxLen) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return !SECRET_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function i64BE(value) {
  const n = BigInt(value);
  if (n < -(1n << 63n) || n > (1n << 63n) - 1n) {
    throw hostError(422, "int_overflow", "整数超出有符号 64 位范围");
  }
  const b = Buffer.allocUnsafe(8);
  b.writeBigInt64BE(n, 0);
  return b;
}

function u64BE(value) {
  const n = BigInt(value);
  if (n < 0n || n > (1n << 64n) - 1n) {
    throw hostError(422, "uint_overflow", "整数超出无符号 64 位范围");
  }
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64BE(n, 0);
  return b;
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest();
}

function digestBinding(canonicalRequestBytes) {
  return sha256(
    Buffer.concat([
      Buffer.from("ChatCoder:native-owner:operation-body:v1\0", "utf8"),
      Buffer.from(canonicalRequestBytes),
    ])
  );
}

function collabBinding(profileSeal, actor, tenant) {
  assertNonZeroBytes(profileSeal, 32, "档案印记");
  assertPositiveInt(actor, "用户标识");
  assertPositiveInt(tenant, "租户标识");
  return digestBinding(
    Buffer.from(`collab:${profileSeal.toString("hex")}:${actor}:${tenant}`, "utf8")
  ).toString("hex");
}

function collabScope(principal) {
  return digestBinding(
    Buffer.from(
      `collab-profile=${principal.profile.toString("hex")}\n` +
        `channel=${principal.channel.toString("hex")}\n` +
        `actor=${principal.actor}\n` +
        `tenant=${principal.tenant}\n` +
        `provider=${principal.provider}\n` +
        `epoch=${principal.epoch}`,
      "utf8"
    )
  ).toString("hex");
}

function encodePrincipal(p) {
  assertNonZeroBytes(p.profile, 32, "档案印记");
  assertNonZeroBytes(p.channel, 32, "通道印记");
  assertPositiveInt(p.actor, "用户标识");
  assertPositiveInt(p.tenant, "租户标识");
  assertPositiveInt(p.provider, "协作权限域");
  return Buffer.concat([
    Buffer.from("ChatCoder:native-owner:principal:v1\0", "utf8"),
    p.profile,
    p.channel,
    i64BE(p.actor),
    i64BE(p.tenant),
    i64BE(p.provider),
    u64BE(p.epoch),
    u64BE(p.issued),
    u64BE(p.expires),
  ]);
}

function encodeConsent(c) {
  assertPositiveInt(c.record, "确认目标");
  assertNonZeroBytes(c.request, 32, "操作摘要");
  assertNonZeroBytes(c.nonce, 16, "一次性随机数");
  const principalHash = sha256(encodePrincipal(c.principal));
  const opByte = Buffer.from([c.operation & 0xff]);
  return Buffer.concat([
    Buffer.from("ChatCoder:native-owner:action:v1\0", "utf8"),
    principalHash,
    opByte,
    i64BE(c.record),
    c.request,
    c.nonce,
    u64BE(c.issued),
    u64BE(c.expires),
  ]);
}

function encodeRevocation(r) {
  assertNonZeroBytes(r.profile, 32, "档案印记");
  assertPositiveInt(r.actor, "用户标识");
  assertPositiveInt(r.tenant, "租户标识");
  return Buffer.concat([
    Buffer.from("ChatCoder:native-owner:revoke:v1\0", "utf8"),
    r.profile,
    i64BE(r.actor),
    i64BE(r.tenant),
    u64BE(r.epoch),
  ]);
}

function serializeEffectPayload(effect) {
  if (!effect || typeof effect !== "object") {
    throw hostError(422, "invalid_effect", "宿主回执状态无效");
  }
  switch (effect.kind) {
    case "Prepared":
      if (!METHODS.has(effect.method)) throw hostError(422, "invalid_method", "不支持的登录方式");
      return JSON.stringify({ status: "prepared", method: effect.method });
    case "Listening":
      if (!METHODS.has(effect.method)) throw hostError(422, "invalid_method", "不支持的登录方式");
      return JSON.stringify({ status: "pending", method: effect.method });
    case "Running":
      return JSON.stringify({ status: "pending" });
    case "Saved": {
      const a = effect.account;
      if (
        !a ||
        !Number.isSafeInteger(a.id) ||
        a.id <= 0 ||
        !isNonZero(a.vault_handle) ||
        a.vault_handle.length !== 16 ||
        !checkedLabel(a.uid, 180, false) ||
        !checkedLabel(a.label, 120, false) ||
        !checkedLabel(a.email, 200, true) ||
        !checkedLabel(a.plan_type, 60, true)
      ) {
        throw hostError(422, "invalid_account", "协作账号收据不符合安全格式");
      }
      return JSON.stringify({
        status: "saved",
        account: {
          id: a.id,
          uid: a.uid,
          label: a.label,
          email: a.email,
          plan_type: a.plan_type,
          vault_handle: a.vault_handle.toString("hex"),
        },
      });
    }
    case "Stopped":
      return JSON.stringify({ status: "cancelled" });
    case "Failed":
      return JSON.stringify({ status: "failed" });
    default:
      throw hostError(422, "invalid_effect", "未知协作登录回执");
  }
}

function collabActionBody(op, receipt) {
  if (!PLATFORMS.has(receipt.platform)) {
    throw hostError(422, "invalid_platform", "不支持的协作账号来源");
  }
  assertNonZeroBytes(receipt.id, 16, "登录尝试标识");
  const intent =
    receipt.effect && receipt.effect.kind === "Prepared"
      ? { method: receipt.effect.method }
      : null;
  if (intent && !METHODS.has(intent.method)) {
    throw hostError(422, "invalid_method", "不支持的登录方式");
  }
  return digestBinding(
    Buffer.from(
      JSON.stringify({
        action: op,
        login_id: receipt.id.toString("hex"),
        provider: receipt.platform,
        intent,
      }),
      "utf8"
    )
  );
}

function encodeHostReceipt(principal, receipt) {
  if (!PLATFORMS.has(receipt.platform)) {
    throw hostError(422, "invalid_platform", "不支持的协作账号来源");
  }
  assertNonZeroBytes(receipt.id, 16, "登录尝试标识");
  const payloadJson = serializeEffectPayload(receipt.effect);
  return Buffer.concat([
    Buffer.from("ChatCoder:native-collaboration-broker:receipt:v1\0", "utf8"),
    principal.profile,
    principal.channel,
    i64BE(principal.actor),
    i64BE(principal.tenant),
    i64BE(principal.provider),
    u64BE(principal.epoch),
    receipt.id,
    u64BE(receipt.issued),
    u64BE(receipt.expires),
    Buffer.from(receipt.platform, "utf8"),
    Buffer.from([0]),
    Buffer.from(payloadJson, "utf8"),
  ]);
}

function accountVerbCode(verb) {
  switch (verb) {
    case "refresh":
      return OPERATION.CollabAccountRefresh;
    case "activate":
      return OPERATION.CollabAccountActivate;
    case "delete":
      return OPERATION.CollabAccountDelete;
    default:
      throw hostError(422, "invalid_verb", "未知协作账号操作");
  }
}

function accountIntentDigest(intent) {
  assertNonZeroBytes(intent.request, 16, "账号操作请求标识");
  assertPositiveInt(intent.account, "协作账号标识");
  if (!PLATFORMS.has(intent.platform)) {
    throw hostError(422, "invalid_platform", "不支持的协作账号来源");
  }
  return digestBinding(
    Buffer.from(
      JSON.stringify({
        action: accountVerbCode(intent.verb),
        id: intent.request.toString("hex"),
        account_id: intent.account,
        provider: intent.platform,
      }),
      "utf8"
    )
  );
}

function serializeAccountEffectPayload(effect) {
  if (!effect || typeof effect !== "object") {
    throw hostError(422, "invalid_effect", "账号结果无效");
  }
  switch (effect.kind) {
    case "Quota":
      if (
        !Number.isSafeInteger(effect.used) ||
        !Number.isSafeInteger(effect.limit) ||
        effect.used < 0 ||
        effect.limit < 0 ||
        effect.used > effect.limit ||
        effect.limit > 9_000_000_000_000_000
      ) {
        throw hostError(422, "invalid_quota", "额度回执数值无效");
      }
      return JSON.stringify({ result: "quota", used: effect.used, limit: effect.limit });
    case "Active":
      return JSON.stringify({ result: "active" });
    case "ClosedAndErased":
      return JSON.stringify({ result: "deleted" });
    case "NotApplied":
      return JSON.stringify({ result: "not_applied" });
    default:
      throw hostError(422, "invalid_effect", "未知账号效果回执");
  }
}

function encodeAccountReceipt(principal, receipt) {
  const intentDigest = accountIntentDigest(receipt.intent);
  const effectJson = serializeAccountEffectPayload(receipt.effect);
  return Buffer.concat([
    Buffer.from("ChatCoder:native-collaboration-broker:account-effect:v1\0", "utf8"),
    principal.profile,
    principal.channel,
    i64BE(principal.actor),
    i64BE(principal.tenant),
    i64BE(principal.provider),
    u64BE(principal.epoch),
    intentDigest,
    u64BE(receipt.issued),
    u64BE(receipt.expires),
    Buffer.from(effectJson, "utf8"),
  ]);
}

function resumePromptDigest(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw hostError(422, "empty_prompt", "续接消息为空");
  }
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > MAX_PROMPT_BYTES) {
    throw hostError(422, "prompt_too_large", "续接消息超出长度限制");
  }
  return digestBinding(bytes);
}

function resumeIntentDigest(intent) {
  assertNonZeroBytes(intent.id, 16, "续接申请标识");
  assertPositiveInt(intent.project, "项目标识");
  assertPositiveInt(intent.room, "协作房间标识");
  assertPositiveInt(intent.round, "历史轮次标识");
  assertPositiveInt(intent.account, "目标账号标识");
  if (!PLATFORMS.has(intent.platform)) {
    throw hostError(422, "invalid_platform", "不支持的协作账号来源");
  }
  const strategyName = STRATEGIES[intent.strategy];
  if (!strategyName) {
    throw hostError(422, "invalid_strategy", "不支持的续接策略");
  }
  assertNonZeroBytes(intent.exact_prompt, 32, "续接消息摘要");
  return digestBinding(
    Buffer.from(
      JSON.stringify({
        id: intent.id.toString("hex"),
        project: intent.project,
        room: intent.room,
        round: intent.round,
        account: intent.account,
        provider: intent.platform,
        strategy: strategyName,
        exact_prompt: intent.exact_prompt.toString("hex"),
      }),
      "utf8"
    )
  );
}

function exportRawEd25519Public(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  if (der.length !== 44 || !der.subarray(0, 12).equals(SPKI_ED25519_PREFIX)) {
    throw hostError(500, "bad_key_format", "Ed25519 公钥格式异常");
  }
  return der.subarray(12);
}

function generateEd25519Bundle() {
  const pair = crypto.generateKeyPairSync("ed25519");
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    rawPublic: exportRawEd25519Public(pair.publicKey),
    pkcs8Hex: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex"),
  };
}

function restoreEd25519Bundle(pkcs8Hex) {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(pkcs8Hex, "hex"),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = crypto.createPublicKey(privateKey);
  return {
    publicKey,
    privateKey,
    rawPublic: exportRawEd25519Public(publicKey),
    pkcs8Hex,
  };
}

function verifyOrdinaryDir(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || path.resolve(dir) !== dir) {
    throw hostError(503, "unsafe_dir", "协作信任目录必须为绝对路径");
  }
  fs.mkdirSync(dir, { recursive: true });
  const stat = fs.lstatSync(dir);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    fs.realpathSync.native(dir).toLowerCase() !== dir.toLowerCase()
  ) {
    throw hostError(503, "unsafe_dir", "协作信任目录不可使用符号链接");
  }
  return dir;
}

function verifyOrdinaryFile(file) {
  const stat = fs.lstatSync(file);
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()
  ) {
    throw hostError(503, "unsafe_file", "协作信任文件不可使用链接或硬链接");
  }
}

function atomicWritePrivate(file, bytes) {
  const tmp = path.join(path.dirname(file), `.tmp-${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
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
  assertPositiveInt,
  assertHexBytes,
  isNonZero,
  assertNonZeroBytes,
  checkedLabel,
  sha256,
  digestBinding,
  collabBinding,
  collabScope,
  encodePrincipal,
  encodeConsent,
  encodeRevocation,
  collabActionBody,
  encodeHostReceipt,
  accountVerbCode,
  accountIntentDigest,
  encodeAccountReceipt,
  resumePromptDigest,
  resumeIntentDigest,
  generateEd25519Bundle,
  restoreEd25519Bundle,
  verifyOrdinaryDir,
  verifyOrdinaryFile,
  atomicWritePrivate,
};
