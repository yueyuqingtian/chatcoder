"use strict";
// plan-20261217-collab-host：协作账号桌面宿主全链路单测与安全边界测试（全离线合成隔离）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const trustMod = require("./native-collab-trust.cjs");
const { createCollabHost, createSafeStorageSealer } = require("./native-collab-host.cjs");

function makeMemorySealer() {
  const key = crypto.randomBytes(32);
  return {
    seal(buf) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), enc]);
    },
    unseal(raw) {
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const data = raw.subarray(28);
      const dec = crypto.createDecipheriv("aes-256-gcm", key, iv);
      dec.setAuthTag(tag);
      return Buffer.concat([dec.update(data), dec.final()]);
    },
  };
}

function makeTempEnv() {
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, "cc-collab-host-test-"));
  return {
    root,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeFakeWindow(url = "chatcoder-ui://workspace/index.html", visible = true) {
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => url,
    send: () => {},
  });
  return Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    isVisible: () => visible,
  });
}

function makeFakeDialog(responses) {
  const calls = [];
  return {
    calls,
    async showMessageBox(_win, opts) {
      calls.push(opts);
      assert.equal(opts.defaultId, 0, "原生确认必须默认选中取消");
      assert.equal(opts.cancelId, 0, "原生确认 cancelId 必须为 0");
      assert.equal(opts.noLink, true);
      const next = responses.length ? responses.shift() : 0;
      return { response: next };
    },
  };
}

test("safeStorage 不可用时严格拒绝降级明文", () => {
  assert.throws(
    () => createSafeStorageSealer({ isEncryptionAvailable: () => false }),
    (err) => err.status === 503
  );
});

test("未登录、伪造桌面令牌、普通成员、跨租户与撤销代次均明确失败", async () => {
  const env = makeTempEnv();
  try {
    const desktopToken = "ab".repeat(32);
    const win = makeFakeWindow();
    let clock = 1_734_400_000;
    const host = createCollabHost({
      electron: { dialog: makeFakeDialog([]), safeStorage: { isEncryptionAvailable: () => true } },
      getWindow: () => win,
      allowedSender: (e) => e.sender === win.webContents,
      homeDir: env.root,
      desktopToken,
      sealer: makeMemorySealer(),
      now: () => clock,
    });

    const channel = crypto.randomBytes(32).toString("hex");
    const bound = host.trust.bindChannel(channel);
    assert.notEqual(bound.profile, desktopToken);
    assert.equal(bound.identityPub.length, 64);
    assert.equal(bound.uiConfirmPub.length, 64);
    assert.equal(bound.brokerPub.length, 64);
    assert.notEqual(bound.identityPub, bound.uiConfirmPub);
    assert.notEqual(bound.identityPub, bound.brokerPub);
    assert.notEqual(bound.uiConfirmPub, bound.brokerPub);

    // 1. 不能把桌面启动令牌当成 channel
    assert.throws(() => host.trust.bindChannel(desktopToken), (e) => e.status === 403);

    // 2. 未登录状态：不能返回空数组或成功，明确返回 unauthenticated
    const unauth = host.trust.statusSummary();
    assert.equal(unauth.authenticated, false);
    assert.equal(unauth.code, "unauthenticated");
    assert.throws(() => host.trust.requireOwner(), (e) => e.status === 401);

    // 3. 借用桌面令牌或默认数据库行冒充身份被拒绝
    assert.throws(
      () => host.trust.authenticateOwner({ source: "desktop_token", attested: true, actor: 1, tenant: 1, role: "owner" }),
      (e) => e.status === 403
    );
    assert.throws(
      () => host.trust.authenticateOwner({ source: "db_seed", attested: true, actor: 1, tenant: 1, role: "owner" }),
      (e) => e.status === 403
    );
    assert.throws(
      () => host.trust.authenticateOwner({ attested: false, actor: 10, tenant: 81, role: "owner" }),
      (e) => e.status === 401
    );

    // 4. 普通成员登录（非 owner）可见状态但无写权限
    const memberSummary = host.trust.authenticateOwner({ attested: true, actor: 11, tenant: 81, role: "member", label: "M" });
    assert.equal(memberSummary.authorized, false);
    assert.equal(memberSummary.code, "forbidden_role");
    assert.throws(() => host.trust.requireOwner(), (e) => e.status === 403);

    // 5. 合法 owner 登录；跨租户检查拒绝
    const ownerSummary = host.trust.authenticateOwner({ attested: true, actor: 10, tenant: 81, role: "owner", label: "Owner A" });
    assert.equal(ownerSummary.authorized, true);
    assert.throws(() => host.trust.issuePrincipal("codex", 82), (e) => e.status === 403);

    // 6. 撤销代次提升后，旧 Principal 不能再用于确认签名，且 epoch 持久化跨越重建
    const issued = host.trust.issuePrincipal("codex");
    const rev = host.trust.signOutAndRevoke();
    assert.equal(rev.revocation.epoch, 2);
    assert.equal(host.trust.statusSummary().authenticated, false);
    assert.throws(
      () => host.trust.signConsent({
        principal: issued.principal,
        principalSig: issued.sig,
        record: 1,
        operation: trustMod.OPERATION.CollabLoginStart,
        requestDigest: crypto.randomBytes(32),
      }),
      (e) => e.status === 401
    );

    await host.dispose();
  } finally {
    env.cleanup();
  }
});

test("档案密钥受 sealer 绑定保护且撤销代次跨重启保留", async () => {
  const env = makeTempEnv();
  const sealer = makeMemorySealer();
  try {
    const win = makeFakeWindow();
    const h1 = createCollabHost({
      electron: { dialog: makeFakeDialog([]), safeStorage: { isEncryptionAvailable: () => true } },
      getWindow: () => win,
      allowedSender: () => true,
      homeDir: env.root,
      sealer,
    });
    const pub1 = h1.trust.getPublicRoots();
    h1.trust.authenticateOwner({ attested: true, actor: 10, tenant: 81, role: "owner" });
    h1.trust.signOutAndRevoke();
    await h1.dispose();

    // 换错误 sealer 必拒
    assert.throws(() =>
      createCollabHost({
        electron: { dialog: makeFakeDialog([]), safeStorage: { isEncryptionAvailable: () => true } },
        getWindow: () => win,
        allowedSender: () => true,
        homeDir: env.root,
        sealer: makeMemorySealer(),
      })
    );

    // 同 sealer 恢复同一 profile 与三组公钥，且撤销代次保留为 2
    const h2 = createCollabHost({
      electron: { dialog: makeFakeDialog([]), safeStorage: { isEncryptionAvailable: () => true } },
      getWindow: () => win,
      allowedSender: () => true,
      homeDir: env.root,
      sealer,
    });
    const pub2 = h2.trust.getPublicRoots();
    assert.equal(pub2.profile, pub1.profile);
    assert.equal(pub2.identity, pub1.identity);
    assert.equal(pub2.uiConfirm, pub1.uiConfirm);
    assert.equal(pub2.broker, pub1.broker);
    assert.equal(h2.trust.statusSummary().epoch, 2);
    await h2.dispose();
  } finally {
    env.cleanup();
  }
});

test("完整 8 动作宿主生命周期：关联、取消/过期、状态/完成与回滚、刷新、激活、移除、换号续接防重", async () => {
  const env = makeTempEnv();
  const sealer = makeMemorySealer();
  let clock = 1_734_400_000;
  const dialogResponses = [];
  const win = makeFakeWindow();
  const workerEvents = [];
  let workerBehavior = "complete";

  const host = createCollabHost({
    electron: { dialog: makeFakeDialog(dialogResponses), safeStorage: { isEncryptionAvailable: () => true } },
    getWindow: () => win,
    allowedSender: (e) => e.sender === win.webContents,
    homeDir: env.root,
    sealer,
    now: () => clock,
    workerFactory: async (ctx) => {
      assert.ok(ctx.tempDir.startsWith(path.join(env.root, "collab-tmp")));
      fs.writeFileSync(path.join(ctx.tempDir, "staged.txt"), "synthetic");
      const entry = {
        ctx,
        stopped: false,
        polls: 0,
        authUrl: workerBehavior === "bad_url" ? "http://insecure.example/auth" : "https://auth.example.invalid/oauth",
        async poll() {
          this.polls++;
          if (this.stopped) return { state: "dead" };
          if (workerBehavior === "stay_running" || this.polls === 1) return { state: "running" };
          return {
            state: "completed",
            account: {
              uid: `codex:synth-${ctx.loginId.slice(0, 6)}`,
              label: "合成账号",
              email: "synth@example.invalid",
              plan_type: "plus",
              credentialMaterial: { synthetic: true },
            },
          };
        },
        async submitCode(code) {
          if (this.stopped) return { state: "failed", error: "stopped" };
          if (code === "bad-code") return { state: "failed", error: "invalid code" };
          return {
            state: "completed",
            account: {
              uid: `antigravity:synth-${ctx.loginId.slice(0, 6)}`,
              label: "AGY 合成账号",
              email: "agy@example.invalid",
              plan_type: "google_oauth",
              credentialMaterial: { synthetic: true },
            },
          };
        },
        async stop(reason) {
          this.stopped = true;
          workerEvents.push({ loginId: ctx.loginId, reason });
        },
      };
      return entry;
    },
    quotaProber: async (slot) => {
      if (slot.accountId === 999) throw new Error("timeout");
      if (slot.label === "mismatch-uid") return { used: 1, limit: 10, uid: "other-uid" };
      return { used: 25, limit: 100, uid: slot.uid, email: slot.email };
    },
  });

  try {
    host.trust.bindChannel(crypto.randomBytes(32).toString("hex"));
    host.trust.authenticateOwner({ attested: true, actor: 10, tenant: 81, role: "owner", label: "Owner A" });

    // A. 用户取消原生确认时，零 worker 启动
    dialogResponses.push(0);
    await assert.rejects(
      () => host.vault.prepareLogin({ platform: "codex", method: "chatgpt" }),
      (e) => e.status === 403 && e.hostCode === "cancelled"
    );

    // B. 不支持 api_key 直连
    await assert.rejects(
      () => host.vault.prepareLogin({ platform: "codex", method: "api_key" }),
      (e) => e.status === 422
    );

    // C. 不安全 HTTP 回调地址被拒绝且清理 tempDir
    dialogResponses.push(1);
    workerBehavior = "bad_url";
    const prepBad = await host.vault.prepareLogin({ platform: "codex", method: "chatgpt" });
    await assert.rejects(() => host.vault.launchLogin(prepBad.loginId), (e) => e.status === 502);
    assert.equal(fs.readdirSync(path.join(env.root, "collab-tmp")).length, 0);

    // D. 正常关联 -> 轮询运行中 -> 取消（立即杀 worker 并删 tempDir）
    workerBehavior = "stay_running";
    dialogResponses.push(1);
    const prepCancel = await host.vault.prepareLogin({ platform: "codex", method: "device", label: "待取消" });
    const launchedCancel = await host.vault.launchLogin(prepCancel.loginId);
    assert.equal(launchedCancel.publicState.status, "pending");
    const runningObs = await host.vault.observeLogin(prepCancel.loginId, async () => 1);
    assert.equal(runningObs.outcome, "running");
    const cancelled = await host.vault.cancelLogin(prepCancel.loginId);
    assert.equal(cancelled.receipt.effect.kind, "Stopped");
    assert.equal(fs.readdirSync(path.join(env.root, "collab-tmp")).length, 0);
    // 已取消后再观察不返回 running/completed
    const postCancelObs = await host.vault.observeLogin(prepCancel.loginId, async () => 1);
    assert.equal(postCancelObs.outcome, "cancelled");

    // E. 过期测试：超过 300s 自动清理 tempDir 与 worker
    dialogResponses.push(1);
    const prepExp = await host.vault.prepareLogin({ platform: "codex", method: "chatgpt" });
    await host.vault.launchLogin(prepExp.loginId);
    clock += 301;
    const expObs = await host.vault.observeLogin(prepExp.loginId, async () => 2);
    assert.equal(expObs.outcome, "expired");
    assert.equal(fs.readdirSync(path.join(env.root, "collab-tmp")).length, 0);

    // F. 正常完成 + 回滚：若后端事务失败，宿主立即删除暂存槽位
    workerBehavior = "complete";
    dialogResponses.push(1);
    const prepRb = await host.vault.prepareLogin({ platform: "codex", method: "chatgpt", label: "回滚测试" });
    await host.vault.launchLogin(prepRb.loginId);
    await host.vault.observeLogin(prepRb.loginId, async () => 10); // running
    const savedRb = await host.vault.observeLogin(prepRb.loginId, async () => 10); // completed
    assert.equal(savedRb.outcome, "saved");
    assert.equal(host.vault.hasVaultSlot(savedRb.vaultHandleHex), true);
    host.vault.rollbackStagedAccount(savedRb.vaultHandleHex);
    assert.equal(host.vault.hasVaultSlot(savedRb.vaultHandleHex), false);

    // G. 两次成功关联账号 #1 与 #2（分别为 codex 账号 1 和账号 2）
    let nextId = 1;
    const addCodexAccount = async (label) => {
      dialogResponses.push(1);
      const p = await host.vault.prepareLogin({ platform: "codex", method: "chatgpt", label });
      await host.vault.launchLogin(p.loginId);
      await host.vault.observeLogin(p.loginId, async () => nextId);
      const s = await host.vault.observeLogin(p.loginId, async () => nextId);
      assert.equal(s.outcome, "saved");
      nextId++;
      return s;
    };
    const acct1 = await addCodexAccount("账号一");
    const acct2 = await addCodexAccount("账号二");

    // H. 手动授权码（no_browser）完成测试 + 错误码拒绝 + 浏览器流拒走手动码
    dialogResponses.push(1);
    const prepManual = await host.vault.prepareLogin({ platform: "antigravity", method: "no_browser", label: "AGY手动" });
    const launchManual = await host.vault.launchLogin(prepManual.loginId);
    assert.equal(launchManual.publicState.needs_code, true);
    await assert.rejects(() => host.vault.completeLogin(prepManual.loginId, "bad-code", async () => 3), (e) => e.status === 422);
    const okManual = await host.vault.completeLogin(prepManual.loginId, "valid-auth-code", async () => 3);
    assert.equal(okManual.outcome, "saved");
    assert.equal(okManual.account.id, 3);

    // I. claim-before-effect：未经 claim 提交不得执行刷新/激活/移除
    const unClaimed = await host.vault.prepareAccountAction({ verb: "refresh", platform: "codex", accountId: acct1.account.id });
    await assert.rejects(() => host.vault.executeClaimedAction(unClaimed.requestId), (e) => e.status === 409);
    host.vault.markClaimCommitted(unClaimed.requestId);
    const refreshed = await host.vault.executeClaimedAction(unClaimed.requestId);
    assert.equal(refreshed.applied, true);
    assert.deepEqual(refreshed.receipt.effect, { kind: "Quota", used: 25, limit: 100 });

    // J. 激活（取消拒、运行中拒、确认后切换）
    dialogResponses.push(0);
    await assert.rejects(
      () => host.vault.prepareAccountAction({ verb: "activate", platform: "codex", accountId: acct1.account.id }),
      (e) => e.status === 403
    );
    await assert.rejects(
      () => host.vault.prepareAccountAction({ verb: "activate", platform: "codex", accountId: acct1.account.id, isRoomBusy: true }),
      (e) => e.status === 409
    );
    dialogResponses.push(1);
    const actClaim = await host.vault.prepareAccountAction({ verb: "activate", platform: "codex", accountId: acct1.account.id });
    host.vault.markClaimCommitted(actClaim.requestId);
    const actRes = await host.vault.executeClaimedAction(actClaim.requestId);
    assert.equal(actRes.applied, true);
    assert.equal(host.vault.getActiveAccountId("codex"), acct1.account.id);

    // K. 移除：活跃账号拒删；非活跃账号取消不删；明确确认后经 claim 擦除
    await assert.rejects(
      () => host.vault.prepareAccountAction({ verb: "delete", platform: "codex", accountId: acct1.account.id }),
      (e) => e.status === 409
    );
    dialogResponses.push(0);
    await assert.rejects(
      () => host.vault.prepareAccountAction({ verb: "delete", platform: "codex", accountId: acct2.account.id }),
      (e) => e.status === 403
    );
    assert.equal(host.vault.hasVaultSlot(acct2.vaultHandleHex), true);

    dialogResponses.push(1);
    const delClaim = await host.vault.prepareAccountAction({ verb: "delete", platform: "codex", accountId: acct2.account.id });
    host.vault.markClaimCommitted(delClaim.requestId);
    const delRes = await host.vault.executeClaimedAction(delClaim.requestId);
    assert.equal(delRes.applied, true);
    assert.equal(delRes.receipt.effect.kind, "ClosedAndErased");
    assert.equal(host.vault.hasVaultSlot(acct2.vaultHandleHex), false);

    // L. 换号续接：未激活账号拒；用户取消不准备；确认后产出防重 claim，绝不自动续发
    await assert.rejects(
      () => host.vault.prepareSwitchResume({
        project: 5, room: 12, round: 34, account: 99, platform: "codex", strategy: "new_session_summary", prompt: "续接",
      }),
      (e) => e.status === 404
    );
    dialogResponses.push(0);
    await assert.rejects(
      () => host.vault.prepareSwitchResume({
        project: 5, room: 12, round: 34, account: acct1.account.id, platform: "codex", strategy: "resume_original", prompt: "继续任务",
      }),
      (e) => e.status === 403
    );
    dialogResponses.push(1);
    const resume = await host.vault.prepareSwitchResume({
      project: 5, room: 12, round: 34, account: acct1.account.id, platform: "codex", strategy: "new_session_summary", prompt: "请从第 34 轮继续",
    });
    assert.equal(resume.intent.room, 12);
    assert.equal(resume.consent.operation, trustMod.OPERATION.CollabResume);
    assert.equal(resume.consent.record, 12);
  } finally {
    await host.dispose();
    env.cleanup();
  }
});

test("CDCOL1 私有管道与 IPC 发送方校验：bind、撤销广播、坏帧封停与防冒充", async () => {
  const env = makeTempEnv();
  const win = makeFakeWindow();
  const ipcHandlers = new Map();
  const ipcMain = { handle: (k, fn) => ipcHandlers.set(k, fn) };

  const host = createCollabHost({
    electron: { dialog: makeFakeDialog([1]), safeStorage: { isEncryptionAvailable: () => true } },
    getWindow: () => win,
    allowedSender: (e) => e.sender === win.webContents && e.isMainFrame === true,
    homeDir: env.root,
    sealer: makeMemorySealer(),
  });

  try {
    host.registerIpc(ipcMain);
    // 非可信 frame 调 IPC 拒绝
    assert.throws(
      () => ipcHandlers.get(host.CHANNELS.status)({ sender: win.webContents, isMainFrame: false }),
      (e) => e.status === 403
    );
    const initialStatus = ipcHandlers.get(host.CHANNELS.status)({ sender: win.webContents, isMainFrame: true });
    assert.equal(initialStatus.authenticated, false);
    assert.equal(initialStatus.pipeConnected, false);

    // 建立 CDCOL1 管道
    const toHost = new PassThrough();
    const fromHost = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), { stdout: toHost, stdin: fromHost });
    const pipe = host.connectPipe(fakeChild);

    const frames = [];
    fromHost.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        frames.push(JSON.parse(line.replace(/^CDCOL1 /, "")));
      }
    });

    const channel = crypto.randomBytes(32).toString("hex");
    toHost.write(`CDCOL1 ${JSON.stringify({ event: "bind", channel })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pipe.available(), true);
    assert.equal(frames[0].event, "bound");
    assert.equal(frames[0].channel, channel);
    assert.equal(typeof frames[0].identity_pub, "string");
    assert.equal(typeof frames[0].ui_confirm_pub, "string");
    assert.equal(typeof frames[0].broker_pub, "string");

    // 管道查询 status（未登录时应诚实返回 authenticated:false）
    toHost.write(`CDCOL1 ${JSON.stringify({ id: 1, channel, op: "status", args: {} })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(frames[1].ok, true);
    assert.equal(frames[1].summary.authenticated, false);

    // 登录后可通过 IPC signOut 触发撤销并沿 CDCOL1 发 invalidate
    host.trust.authenticateOwner({ attested: true, actor: 10, tenant: 81, role: "owner" });
    const out = await ipcHandlers.get(host.CHANNELS.signOut)({ sender: win.webContents, isMainFrame: true });
    assert.equal(out.ok, true);
    assert.equal(out.epoch, 2);
    await new Promise((r) => setTimeout(r, 20));
    const inv = frames.find((f) => f.event === "invalidate");
    assert.ok(inv);
    assert.equal(inv.epoch, 2);
    assert.equal(inv.revocation.actor, 10);

    // 收到非法 JSON 帧立即永久关闭管道
    toHost.write("CDCOL1 {broken-json\n");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pipe.available(), false);
  } finally {
    await host.dispose();
    env.cleanup();
  }
});
