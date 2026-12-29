"use strict";
// plan-20261217-collab-host：协作账号隔离保管库槽位与激活指针存储。
// 严格隔离于 ~/.codex、~/.gemini、Windows 凭据库与旧数据库；严格防御软/硬链接篡改。
const fs = require("node:fs");
const path = require("node:path");
const {
  PLATFORMS,
  hostError,
  verifyOrdinaryDir,
  verifyOrdinaryFile,
  atomicWritePrivate,
} = require("./native-collab-codec.cjs");

const MAX_VAULT_SLOTS = 256;

function assertSafeHandleHex(handleHex) {
  if (typeof handleHex !== "string" || !/^[0-9a-f]{32}$/.test(handleHex) || /^0+$/.test(handleHex)) {
    throw hostError(422, "invalid_vault_handle", "账号保管库句柄无效");
  }
  return handleHex;
}

/**
 * 构建协作账号隔离槽位存储器。
 */
function createCollabSlotStore({ trust, vaultRoot, sealer, now }) {
  verifyOrdinaryDir(vaultRoot);
  const slotsDir = verifyOrdinaryDir(path.join(vaultRoot, "slots"));
  const activeDir = verifyOrdinaryDir(path.join(vaultRoot, "active"));

  function slotFile(handleHex) {
    const clean = assertSafeHandleHex(handleHex);
    return path.join(slotsDir, clean, "account.seal");
  }

  function activeFile(binding, platform) {
    if (!/^[0-9a-f]{64}$/.test(binding) || !PLATFORMS.has(platform)) {
      throw hostError(422, "invalid_active_scope", "激活状态范围无效");
    }
    return path.join(activeDir, `${binding}-${platform}.seal`);
  }

  function readSlotByHandle(handleHex, expectedScope) {
    const file = slotFile(handleHex);
    if (!fs.existsSync(file)) return null;
    verifyOrdinaryFile(file);
    const raw = sealer.unseal(fs.readFileSync(file));
    const data = JSON.parse(raw.toString("utf8"));
    if (
      data?.version !== 1 ||
      data.binding !== expectedScope.binding ||
      data.actor !== expectedScope.actor ||
      data.tenant !== expectedScope.tenant ||
      data.profile !== expectedScope.profile ||
      data.vaultHandle !== handleHex
    ) {
      throw hostError(403, "vault_scope_mismatch", "账号保管库槽位不属于当前用户或租户");
    }
    return data;
  }

  function findSlotForAccount(binding, platform, accountId) {
    const owner = trust.requireOwner();
    const profileHex = trust.getProfileSeal().toString("hex");
    if (owner.tenant == null || !PLATFORMS.has(platform) || !Number.isSafeInteger(accountId) || accountId <= 0) {
      throw hostError(422, "invalid_account_query", "查询协作账号参数无效");
    }
    const expected = {
      binding,
      actor: owner.actor,
      tenant: owner.tenant,
      profile: profileHex,
    };
    const entries = fs.readdirSync(slotsDir, { withFileTypes: true }).slice(0, MAX_VAULT_SLOTS);
    for (const ent of entries) {
      if (!ent.isDirectory() || !/^[0-9a-f]{32}$/.test(ent.name)) continue;
      try {
        const slot = readSlotByHandle(ent.name, expected);
        if (slot && slot.accountId === accountId && slot.platform === platform) {
          return slot;
        }
      } catch {
        // 其他租户/用户/档案的槽位对当前主体不可见，不泄露其详情。
      }
    }
    return null;
  }

  function readActiveAccountId(binding, platform) {
    const file = activeFile(binding, platform);
    if (!fs.existsSync(file)) return null;
    verifyOrdinaryFile(file);
    const raw = sealer.unseal(fs.readFileSync(file));
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed?.binding !== binding || parsed?.platform !== platform) return null;
    return Number.isSafeInteger(parsed.accountId) && parsed.accountId > 0 ? parsed.accountId : null;
  }

  function writeActiveSlot(binding, platform, accountId, vaultHandleHex) {
    const file = activeFile(binding, platform);
    const payload = Buffer.from(
      JSON.stringify({ binding, platform, accountId, vaultHandle: vaultHandleHex, updatedAt: now() }),
      "utf8"
    );
    atomicWritePrivate(file, sealer.seal(payload));
  }

  function sealSlot({
    binding,
    actor,
    tenant,
    profileHex,
    accountId,
    platform,
    uid,
    label,
    email,
    planType,
    vaultHandle,
    credentialMaterial,
  }) {
    const handleHex = assertSafeHandleHex(vaultHandle.toString("hex"));
    const dir = verifyOrdinaryDir(path.join(slotsDir, handleHex));
    const file = path.join(dir, "account.seal");
    const payload = Buffer.from(
      JSON.stringify({
        version: 1,
        binding,
        actor,
        tenant,
        profile: profileHex,
        accountId,
        platform,
        uid,
        label,
        email,
        planType,
        vaultHandle: handleHex,
        credentialMaterial,
      }),
      "utf8"
    );
    atomicWritePrivate(file, sealer.seal(payload));
    return handleHex;
  }

  function eraseSlot(handleHex) {
    const clean = assertSafeHandleHex(handleHex);
    const dir = path.join(slotsDir, clean);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    findSlotForAccount,
    readActiveAccountId,
    writeActiveSlot,
    sealSlot,
    eraseSlot,
    hasVaultSlot: (handleHex) => fs.existsSync(slotFile(handleHex)),
  };
}

module.exports = {
  MAX_VAULT_SLOTS,
  assertSafeHandleHex,
  createCollabSlotStore,
};
