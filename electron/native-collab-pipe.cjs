"use strict";
// plan-20261217-collab-host：协作账号私有 stdio 管道协议（CDCOL1）。
// 仅连接经主进程核验隔离启动的 Rust 子进程；有界帧（16KiB）、单次 bind、单调请求号、失效即停。
const { StringDecoder } = require("node:string_decoder");
const { PLATFORMS, STRATEGIES, hostError } = require("./native-collab-trust.cjs");

const PREFIX = "CDCOL1 ";
const LIMIT = 16_384;
const MAX_PENDING = 8;

const OPERATIONS = Object.freeze([
  "status",
  "loginPrepare",
  "loginLaunch",
  "loginAbort",
  "loginObserve",
  "loginComplete",
  "loginCancel",
  "loginRollback",
  "accountClaim",
  "accountCommit",
  "resumePrepare",
]);
const OP_SET = new Set(OPERATIONS);

const hexToken = (x, len = 64) =>
  typeof x === "string" && x.length === len && /^[a-f0-9]+$/.test(x);

const positiveInt = (x) => Number.isSafeInteger(x) && x > 0;

function exactShape(x, allowed) {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  return Object.keys(x).every((k) => allowed.includes(k));
}

function serializePrincipal(principal, sig) {
  return {
    profile: principal.profile.toString("hex"),
    channel: principal.channel.toString("hex"),
    actor: principal.actor,
    tenant: principal.tenant,
    provider: principal.provider,
    epoch: principal.epoch,
    issued: principal.issued,
    expires: principal.expires,
    sig: sig.toString("hex"),
  };
}

function serializeConsent(consent, sig) {
  return {
    record: consent.record,
    operation: consent.operation,
    request: consent.request.toString("hex"),
    nonce: consent.nonce.toString("hex"),
    issued: consent.issued,
    expires: consent.expires,
    sig: sig.toString("hex"),
  };
}

function serializeHostEffect(effect) {
  if (effect.kind === "Saved") {
    const a = effect.account;
    return {
      kind: "Saved",
      account: {
        id: a.id,
        uid: a.uid,
        label: a.label,
        email: a.email,
        plan_type: a.plan_type,
        vault_handle: a.vault_handle.toString("hex"),
      },
    };
  }
  return { ...effect };
}

function serializeHostReceipt(receipt, sig) {
  return {
    id: receipt.id.toString("hex"),
    platform: receipt.platform,
    issued: receipt.issued,
    expires: receipt.expires,
    effect: serializeHostEffect(receipt.effect),
    sig: sig.toString("hex"),
  };
}

function serializeAccountIntent(intent) {
  return {
    request: intent.request.toString("hex"),
    account: intent.account,
    platform: intent.platform,
    verb: intent.verb,
  };
}

function serializeAccountReceipt(receipt, sig) {
  return {
    intent: serializeAccountIntent(receipt.intent),
    effect: { ...receipt.effect },
    issued: receipt.issued,
    expires: receipt.expires,
    sig: sig.toString("hex"),
  };
}

function serializeResumeIntent(intent) {
  return {
    id: intent.id.toString("hex"),
    project: intent.project,
    room: intent.room,
    round: intent.round,
    account: intent.account,
    platform: intent.platform,
    strategy: intent.strategy,
    exact_prompt: intent.exact_prompt.toString("hex"),
  };
}

function createCollabPipeDispatcher({ trust, vault, isWindowAllowed = () => true }) {
  async function invoke(req) {
    if (!isWindowAllowed()) {
      throw hostError(403, "window_unavailable", "当前工作台主窗口不可用");
    }
    const op = req.op;
    const args = req.args && typeof req.args === "object" && !Array.isArray(req.args) ? req.args : {};

    switch (op) {
      case "status": {
        return { summary: trust.statusSummary() };
      }
      case "loginPrepare": {
        if (!exactShape(args, ["platform", "method", "label", "activate"])) {
          throw hostError(422, "bad_args", "登录准备参数无效");
        }
        const res = await vault.prepareLogin({
          platform: args.platform,
          method: args.method || "browser",
          label: args.label || "",
          activate: Boolean(args.activate),
        });
        return {
          login_id: res.loginId,
          principal: serializePrincipal(res.principal, res.principalSig),
          consent: serializeConsent(res.consent, res.consentSig),
          receipt: serializeHostReceipt(res.receipt, res.receiptSig),
        };
      }
      case "loginLaunch": {
        if (!exactShape(args, ["login_id"]) || !hexToken(args.login_id, 32)) {
          throw hostError(422, "bad_args", "登录启动参数无效");
        }
        const res = await vault.launchLogin(args.login_id);
        return {
          principal: serializePrincipal(res.principal, res.principalSig),
          receipt: serializeHostReceipt(res.receipt, res.receiptSig),
          state: res.publicState,
        };
      }
      case "loginAbort": {
        if (!exactShape(args, ["login_id"]) || !hexToken(args.login_id, 32)) {
          throw hostError(422, "bad_args", "登录回退参数无效");
        }
        vault.abortPreparedLogin(args.login_id);
        return { aborted: true };
      }
      case "loginCancel": {
        if (!exactShape(args, ["login_id"]) || !hexToken(args.login_id, 32)) {
          throw hostError(422, "bad_args", "登录取消参数无效");
        }
        const res = await vault.cancelLogin(args.login_id);
        return {
          login_id: res.loginId,
          principal: serializePrincipal(res.principal, res.principalSig),
          consent: serializeConsent(res.consent, res.consentSig),
          receipt: serializeHostReceipt(res.receipt, res.receiptSig),
        };
      }
      case "loginObserve": {
        if (
          !exactShape(args, ["login_id", "next_account_id"]) ||
          !hexToken(args.login_id, 32) ||
          (args.next_account_id != null && !positiveInt(args.next_account_id))
        ) {
          throw hostError(422, "bad_args", "登录状态查询参数无效");
        }
        const obs = await vault.observeLogin(args.login_id, async () => {
          if (!positiveInt(args.next_account_id)) {
            throw hostError(422, "missing_account_id", "缺少后端分配的协作账号编号");
          }
          return args.next_account_id;
        });
        if (obs.outcome === "running" && obs.liveReceipt) {
          return {
            outcome: "running",
            principal: serializePrincipal(obs.liveReceipt.principal, obs.liveReceipt.principalSig),
            receipt: serializeHostReceipt(obs.liveReceipt.receipt, obs.liveReceipt.receiptSig),
          };
        }
        if (obs.outcome === "saved" || obs.outcome === "failed") {
          return {
            outcome: obs.outcome,
            ...(obs.vaultHandleHex ? { vault_handle: obs.vaultHandleHex } : {}),
            ...(obs.error ? { error: obs.error } : {}),
            principal: serializePrincipal(obs.principal, obs.principalSig),
            consent: serializeConsent(obs.consent, obs.consentSig),
            receipt: serializeHostReceipt(obs.receipt, obs.receiptSig),
          };
        }
        return { outcome: obs.outcome, ...(obs.error ? { error: obs.error } : {}) };
      }
      case "loginComplete": {
        if (
          !exactShape(args, ["login_id", "code", "next_account_id"]) ||
          !hexToken(args.login_id, 32) ||
          typeof args.code !== "string" ||
          !positiveInt(args.next_account_id)
        ) {
          throw hostError(422, "bad_args", "授权码提交参数无效");
        }
        const res = await vault.completeLogin(args.login_id, args.code, async () => args.next_account_id);
        return {
          outcome: "saved",
          vault_handle: res.vaultHandleHex,
          principal: serializePrincipal(res.principal, res.principalSig),
          consent: serializeConsent(res.consent, res.consentSig),
          receipt: serializeHostReceipt(res.receipt, res.receiptSig),
        };
      }
      case "loginRollback": {
        if (!exactShape(args, ["vault_handle"]) || !hexToken(args.vault_handle, 32)) {
          throw hostError(422, "bad_args", "回滚保管库句柄无效");
        }
        vault.rollbackStagedAccount(args.vault_handle);
        return { rolled_back: true };
      }
      case "accountClaim": {
        if (
          !exactShape(args, ["verb", "platform", "account_id", "is_room_busy"]) ||
          !PLATFORMS.has(args.platform) ||
          !positiveInt(args.account_id)
        ) {
          throw hostError(422, "bad_args", "账号操作认领参数无效");
        }
        const res = await vault.prepareAccountAction({
          verb: args.verb,
          platform: args.platform,
          accountId: args.account_id,
          isRoomBusy: Boolean(args.is_room_busy),
        });
        return {
          request_id: res.requestId,
          intent: serializeAccountIntent(res.intent),
          principal: serializePrincipal(res.principal, res.principalSig),
          consent: serializeConsent(res.consent, res.consentSig),
        };
      }
      case "accountCommit": {
        if (!exactShape(args, ["request_id"]) || !hexToken(args.request_id, 32)) {
          throw hostError(422, "bad_args", "账号操作结算参数无效");
        }
        vault.markClaimCommitted(args.request_id);
        const res = await vault.executeClaimedAction(args.request_id);
        return {
          applied: res.applied,
          ...(res.reason ? { reason: res.reason } : {}),
          principal: serializePrincipal(res.principal, res.principalSig),
          receipt: serializeAccountReceipt(res.receipt, res.receiptSig),
        };
      }
      case "resumePrepare": {
        if (
          !exactShape(args, ["project", "room", "round", "account", "platform", "strategy", "prompt"]) ||
          !positiveInt(args.project) ||
          !positiveInt(args.room) ||
          !positiveInt(args.round) ||
          !positiveInt(args.account) ||
          !PLATFORMS.has(args.platform) ||
          !STRATEGIES[args.strategy] ||
          typeof args.prompt !== "string"
        ) {
          throw hostError(422, "bad_args", "换号续接准备参数无效");
        }
        const res = await vault.prepareSwitchResume(args);
        return {
          claim_id: res.claimId,
          intent: serializeResumeIntent(res.intent),
          verified_prompt: res.verifiedPrompt,
          principal: serializePrincipal(res.principal, res.principalSig),
          consent: serializeConsent(res.consent, res.consentSig),
        };
      }
      default:
        throw hostError(404, "unknown_op", "不支持的协作宿主管道动作");
    }
  }

  return { invoke };
}

/**
 * 将已校验的 Rust 子进程 stdio 连接到 CDCOL1 私有协议帧处理器。
 */
function connectCollabPipe(child, { trust, vault, isWindowAllowed = () => true, logFailure = () => {} }) {
  let closed = false;
  let buf = "";
  let pending = 0;
  let lastId = 0;
  let boundChannel = null;
  let epoch = 0;
  let queue = Promise.resolve();
  const utf8 = new StringDecoder("utf8");
  const dispatcher = createCollabPipeDispatcher({ trust, vault, isWindowAllowed });

  function stop() {
    if (closed) return;
    closed = true;
    buf = "";
    boundChannel = null;
    child.stdout?.off("data", onData);
    trust.clearChannel();
    void vault.dispose();
    if (child.stdin?.writable) child.stdin.end();
  }

  function emit(frame) {
    if (closed || !child.stdin?.writable) return;
    const wire = PREFIX + JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(wire) > LIMIT || !child.stdin.write(wire)) {
      stop();
    }
  }

  const offRevoked = trust.onRevoked(({ epoch: nextEpoch, revocation }) => {
    if (closed || !boundChannel) return;
    epoch++;
    emit({
      event: "invalidate",
      channel: boundChannel,
      epoch: nextEpoch,
      revocation: revocation
        ? {
            profile: revocation.revocation.profile.toString("hex"),
            actor: revocation.revocation.actor,
            tenant: revocation.revocation.tenant,
            epoch: revocation.revocation.epoch,
            sig: revocation.signature.toString("hex"),
          }
        : null,
    });
  });

  function onData(chunk) {
    if (closed) return;
    buf += utf8.write(chunk);
    if (Buffer.byteLength(buf) > LIMIT * 2) {
      logFailure("collab frame limit");
      return stop();
    }
    let at;
    while (!closed && (at = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, at).replace(/\r$/, "");
      buf = buf.slice(at + 1);
      if (!line.startsWith(PREFIX)) continue;
      if (Buffer.byteLength(line) > LIMIT || pending >= MAX_PENDING) {
        logFailure("collab frame queue");
        return stop();
      }
      let req;
      try {
        req = JSON.parse(line.slice(PREFIX.length));
      } catch {
        return stop();
      }
      if (
        !boundChannel &&
        req &&
        typeof req === "object" &&
        !Array.isArray(req) &&
        req.event === "bind" &&
        hexToken(req.channel, 64) &&
        Object.keys(req).length === 2
      ) {
        try {
          const bound = trust.bindChannel(req.channel);
          boundChannel = bound.channel;
          emit({
            event: "bound",
            channel: bound.channel,
            profile: bound.profile,
            identity_pub: bound.identityPub,
            ui_confirm_pub: bound.uiConfirmPub,
            broker_pub: bound.brokerPub,
            ops: OPERATIONS,
          });
          continue;
        } catch {
          return stop();
        }
      }
      if (!boundChannel) return stop();
      if (
        req &&
        typeof req === "object" &&
        !Array.isArray(req) &&
        req.event === "revokeAll" &&
        req.channel === boundChannel
      ) {
        return stop();
      }
      if (
        !req ||
        typeof req !== "object" ||
        Array.isArray(req) ||
        !positiveInt(req.id) ||
        req.id <= lastId ||
        req.channel !== boundChannel ||
        !OP_SET.has(req.op)
      ) {
        return stop();
      }
      lastId = req.id;
      pending++;
      const reqEpoch = epoch;
      queue = queue
        .then(async () => {
          if (closed) return;
          try {
            if (reqEpoch !== epoch) {
              emit({ id: req.id, channel: boundChannel, ok: false, status: 403, error: "授权已失效" });
              return;
            }
            const reply = await dispatcher.invoke(req);
            if (reqEpoch !== epoch) {
              emit({ id: req.id, channel: boundChannel, ok: false, status: 403, error: "授权已失效" });
              return;
            }
            emit({ id: req.id, channel: boundChannel, ok: true, ...reply });
          } catch (err) {
            emit({
              id: req.id,
              channel: boundChannel,
              ok: false,
              status: Number.isSafeInteger(err?.status) ? err.status : 503,
              code: err?.hostCode || "unavailable",
              error: typeof err?.message === "string" ? err.message.slice(0, 180) : "协作账号宿主不可用",
            });
          }
        })
        .finally(() => {
          pending--;
        });
    }
  }

  child.stdin?.once("error", stop);
  child.once("exit", stop);
  child.stdout?.once("end", stop);
  child.stdout?.on("data", onData);

  return {
    stop() {
      offRevoked();
      stop();
    },
    available: () => !closed && Boolean(boundChannel),
    dispatcher,
  };
}

module.exports = {
  PREFIX,
  LIMIT,
  OPERATIONS,
  createCollabPipeDispatcher,
  connectCollabPipe,
  serializePrincipal,
  serializeConsent,
  serializeHostReceipt,
  serializeAccountIntent,
  serializeAccountReceipt,
  serializeResumeIntent,
};
