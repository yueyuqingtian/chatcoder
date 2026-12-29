"use strict";
// plan-20261217-collab-host：跨语言实证脚本（Node CDCOL1 宿主 -> 未改动的 175 Rust account_access 真实 SQLite 验证）。
// 仅只读读取 D:\myProject\chatcoder-qa-1217\backend-host-next\server-rs-09-44-integrate，全部编译与 SQLite 运行均在临时隔离目录进行。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { execFileSync } = require("node:child_process");

const { createCollabHost } = require("../electron/native-collab-host.cjs");

const RUST_INTEGRATE_ROOT = "D:\\myProject\\chatcoder-qa-1217\\backend-host-next\\server-rs-09-44-integrate";
const SHA_MANIFEST = "D:\\myProject\\chatcoder\\docs\\refactor-handoffs\\backend\\175-integrated-source.sha256";
const EXPECTED_MANIFEST_SHA = "8bcb8519d0ea59e8df1aa46aaa0649604611caae754446961e9810c33a07ee5f";

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function verifyBaselineIntegrity() {
  assert.equal(sha256File(SHA_MANIFEST), EXPECTED_MANIFEST_SHA, "175 源清单 SHA 不匹配");
  const lines = fs.readFileSync(SHA_MANIFEST, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 194, "175 清单条目数必须为 194");
  for (const line of lines) {
    const [expected, rel] = line.split("  ");
    const abs = path.join(RUST_INTEGRATE_ROOT, rel);
    assert.equal(sha256File(abs), expected, "基线文件被改动: " + rel);
  }
}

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

async function generateWireVectors(homeDir) {
  let clock = Math.floor(Date.now() / 1000);
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      getURL: () => "chatcoder-ui://workspace/index.html",
      send: () => {},
    }),
    isDestroyed: () => false,
    isVisible: () => true,
  });

  let workerOutcomeMode = "ok";
  const host = createCollabHost({
    electron: { dialog: {}, safeStorage: { isEncryptionAvailable: () => true } },
    getWindow: () => win,
    allowedSender: (e) => e.sender === win.webContents,
    homeDir,
    sealer: makeMemorySealer(),
    confirmAction: async () => true,
    now: () => clock,
    workerFactory: async (ctx) => ({
      authUrl: "https://auth.example.invalid/oauth",
      async poll() {
        if (workerOutcomeMode === "running") return { state: "running" };
        return {
          state: "completed",
          account: {
            uid: `codex:cross-${ctx.loginId.slice(0, 8)}`,
            label: "跨端校验账号",
            email: "cross@example.invalid",
            plan_type: "plus",
            credentialMaterial: { synthetic: true },
          },
        };
      },
      async submitCode() {
        return {
          state: "completed",
          account: {
            uid: `antigravity:cross-${ctx.loginId.slice(0, 8)}`,
            label: "AGY 跨端账号",
            email: "agy-cross@example.invalid",
            plan_type: "google_oauth",
            credentialMaterial: { synthetic: true },
          },
        };
      },
      async stop() {},
    }),
    quotaProber: async (slot) => {
      if (slot.accountId === 2) throw new Error("upstream timeout");
      return { used: 30, limit: 120, uid: slot.uid, email: slot.email };
    },
  });

  const toHost = new PassThrough();
  const fromHost = new PassThrough();
  const fakeChild = Object.assign(new EventEmitter(), { stdout: toHost, stdin: fromHost });
  host.connectPipe(fakeChild);

  const pendingResponses = [];
  let rxBuf = "";
  fromHost.on("data", (chunk) => {
    rxBuf += chunk.toString("utf8");
    let at;
    while ((at = rxBuf.indexOf("\n")) >= 0) {
      const line = rxBuf.slice(0, at).trim();
      rxBuf = rxBuf.slice(at + 1);
      if (line.startsWith("CDCOL1 ")) {
        pendingResponses.push(JSON.parse(line.slice(7)));
      }
    }
  });

  async function nextFrame() {
    for (let i = 0; i < 200; i++) {
      if (pendingResponses.length) return pendingResponses.shift();
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("CDCOL1 response timeout");
  }

  let seq = 1;
  const channel = crypto.randomBytes(32).toString("hex");
  toHost.write(`CDCOL1 ${JSON.stringify({ event: "bind", channel })}\n`);
  const bound = await nextFrame();
  assert.equal(bound.event, "bound");

  host.trust.authenticateOwner({ attested: true, actor: 10, tenant: 81, role: "owner", label: "Owner A" });

  async function callPipe(op, args) {
    const id = seq++;
    toHost.write(`CDCOL1 ${JSON.stringify({ id, channel, op, args })}\n`);
    const reply = await nextFrame();
    assert.equal(reply.id, id);
    assert.equal(reply.ok, true, `CDCOL1 ${op} failed: ${reply.error}`);
    return reply;
  }

  // 1. 发起登录 + 启动监听 -> 观察 Running -> 取消
  const cancelPrep = await callPipe("loginPrepare", { platform: "codex", method: "device", label: "取消样例", activate: false });
  const cancelLaunch = await callPipe("loginLaunch", { login_id: cancelPrep.login_id });
  workerOutcomeMode = "running";
  const cancelRun = await callPipe("loginObserve", { login_id: cancelPrep.login_id });
  const cancelStop = await callPipe("loginCancel", { login_id: cancelPrep.login_id });

  // 2. 发起登录 + 启动监听 -> 观察 Completed 保存账号 #1 (codex)
  const add1Prep = await callPipe("loginPrepare", { platform: "codex", method: "chatgpt", label: "账号一", activate: false });
  const add1Launch = await callPipe("loginLaunch", { login_id: add1Prep.login_id });
  workerOutcomeMode = "ok";
  const add1Saved = await callPipe("loginObserve", { login_id: add1Prep.login_id, next_account_id: 1 });

  // 3. 发起手动授权码完成保存账号 #2 (antigravity no_browser)
  const add2Prep = await callPipe("loginPrepare", { platform: "antigravity", method: "no_browser", label: "账号二", activate: false });
  const add2Launch = await callPipe("loginLaunch", { login_id: add2Prep.login_id });
  const add2Saved = await callPipe("loginComplete", { login_id: add2Prep.login_id, code: "manual-code-ok", next_account_id: 2 });

  // 4. 刷新账号 #1（成功 Quota）
  const ref1Claim = await callPipe("accountClaim", { verb: "refresh", platform: "codex", account_id: 1, is_room_busy: false });
  const ref1Commit = await callPipe("accountCommit", { request_id: ref1Claim.request_id });

  // 5. 刷新账号 #2（失败转 NotApplied，不写假额度）
  const ref2Claim = await callPipe("accountClaim", { verb: "refresh", platform: "antigravity", account_id: 2, is_room_busy: false });
  const ref2Commit = await callPipe("accountCommit", { request_id: ref2Claim.request_id });

  // 6. 激活账号 #1
  const act1Claim = await callPipe("accountClaim", { verb: "activate", platform: "codex", account_id: 1, is_room_busy: false });
  const act1Commit = await callPipe("accountCommit", { request_id: act1Claim.request_id });

  // 7. 移除非活跃账号 #2
  const del2Claim = await callPipe("accountClaim", { verb: "delete", platform: "antigravity", account_id: 2, is_room_busy: false });
  const del2Commit = await callPipe("accountCommit", { request_id: del2Claim.request_id });

  // 8. 换号续接准备（room=12, project=5, round=34, account=1）
  const resumePrep = await callPipe("resumePrepare", {
    project: 5,
    room: 12,
    round: 34,
    account: 1,
    platform: "codex",
    strategy: "new_session_summary",
    prompt: "请基于第 34 轮核对状态后继续执行",
  });

  // 9. 撤销代次签名
  const rev = host.trust.signOutAndRevoke();
  const revocation = {
    profile: rev.revocation.profile.toString("hex"),
    actor: rev.revocation.actor,
    tenant: rev.revocation.tenant,
    epoch: rev.revocation.epoch,
    sig: rev.signature.toString("hex"),
  };

  await host.dispose();

  return {
    now: clock,
    bound,
    cancelFlow: { prep: cancelPrep, launch: cancelLaunch, run: cancelRun, stop: cancelStop },
    add1Flow: { prep: add1Prep, launch: add1Launch, saved: add1Saved },
    add2Flow: { prep: add2Prep, launch: add2Launch, saved: add2Saved },
    ref1Flow: { claim: ref1Claim, commit: ref1Commit },
    ref2Flow: { claim: ref2Claim, commit: ref2Commit },
    act1Flow: { claim: act1Claim, commit: act1Commit },
    del2Flow: { claim: del2Claim, commit: del2Commit },
    resumePrep,
    revocation,
  };
}

const RUST_CROSS_TEST = `
use super::collaboration_runtime::{CollaborationBroker, Effect, HostReceipt, Method, Platform, PublicAccount};
use super::collaboration_effects::{AccountEffect, AccountIntent, AccountReceipt, AccountRuntime, AccountVerb};
use super::collaboration_resume::{Strategy, ResumeIntent, claim_exact_resume, prompt_digest};
use crate::store::Connection;

fn h32(s: &str) -> [u8; 32] {
    let v: Vec<u8> = (0..32).map(|i| u8::from_str_radix(&s[i*2..i*2+2], 16).unwrap()).collect();
    v.try_into().unwrap()
}
fn h16(s: &str) -> [u8; 16] {
    let v: Vec<u8> = (0..16).map(|i| u8::from_str_radix(&s[i*2..i*2+2], 16).unwrap()).collect();
    v.try_into().unwrap()
}
fn h64(s: &str) -> [u8; 64] {
    let v: Vec<u8> = (0..64).map(|i| u8::from_str_radix(&s[i*2..i*2+2], 16).unwrap()).collect();
    v.try_into().unwrap()
}
fn parse_principal(v: &V) -> (Principal, Sig) {
    (Principal {
        profile: h32(v["profile"].as_str().unwrap()),
        channel: h32(v["channel"].as_str().unwrap()),
        actor: v["actor"].as_i64().unwrap(),
        tenant: v["tenant"].as_i64().unwrap(),
        provider: v["provider"].as_i64().unwrap(),
        epoch: v["epoch"].as_u64().unwrap(),
        issued: v["issued"].as_u64().unwrap(),
        expires: v["expires"].as_u64().unwrap(),
    }, h64(v["sig"].as_str().unwrap()))
}
fn parse_consent(p: Principal, v: &V) -> (Consent, Sig) {
    let op = match v["operation"].as_u64().unwrap() {
        60 => Operation::CollabLoginStart,
        61 => Operation::CollabLoginCancel,
        62 => Operation::CollabLoginFinish,
        63 => Operation::CollabAccountRefresh,
        64 => Operation::CollabAccountActivate,
        65 => Operation::CollabAccountDelete,
        66 => Operation::CollabResume,
        x => panic!("unexpected op {x}"),
    };
    (Consent {
        principal: p,
        record: v["record"].as_i64().unwrap(),
        operation: op,
        request: h32(v["request"].as_str().unwrap()),
        nonce: h16(v["nonce"].as_str().unwrap()),
        issued: v["issued"].as_u64().unwrap(),
        expires: v["expires"].as_u64().unwrap(),
    }, h64(v["sig"].as_str().unwrap()))
}
fn parse_platform(s: &str) -> Platform {
    match s { "codex" => Platform::Codex, "antigravity" => Platform::Antigravity, x => panic!("platform {x}") }
}
fn parse_method(s: &str) -> Method {
    match s { "browser" => Method::Browser, "device" => Method::Device, x => panic!("method {x}") }
}
fn parse_host_receipt(v: &V) -> (HostReceipt, Sig) {
    let eff = &v["effect"];
    let effect = match eff["kind"].as_str().unwrap() {
        "Prepared" => Effect::Prepared(parse_method(eff["method"].as_str().unwrap())),
        "Listening" => Effect::Listening(parse_method(eff["method"].as_str().unwrap())),
        "Running" => Effect::Running,
        "Stopped" => Effect::Stopped,
        "Failed" => Effect::Failed,
        "Saved" => {
            let a = &eff["account"];
            Effect::Saved(PublicAccount {
                id: a["id"].as_i64().unwrap(),
                uid: a["uid"].as_str().unwrap().to_owned(),
                label: a["label"].as_str().unwrap().to_owned(),
                email: a["email"].as_str().unwrap().to_owned(),
                plan_type: a["plan_type"].as_str().unwrap().to_owned(),
                vault_handle: h16(a["vault_handle"].as_str().unwrap()),
            })
        }
        k => panic!("effect {k}"),
    };
    (HostReceipt {
        id: h16(v["id"].as_str().unwrap()),
        platform: parse_platform(v["platform"].as_str().unwrap()),
        issued: v["issued"].as_u64().unwrap(),
        expires: v["expires"].as_u64().unwrap(),
        effect,
    }, h64(v["sig"].as_str().unwrap()))
}
fn parse_account_intent(v: &V) -> AccountIntent {
    AccountIntent {
        request: h16(v["request"].as_str().unwrap()),
        account: v["account"].as_i64().unwrap(),
        platform: parse_platform(v["platform"].as_str().unwrap()),
        verb: match v["verb"].as_str().unwrap() {
            "refresh" => AccountVerb::Refresh,
            "activate" => AccountVerb::Activate,
            "delete" => AccountVerb::Delete,
            x => panic!("verb {x}"),
        },
    }
}
fn parse_account_receipt(v: &V) -> (AccountReceipt, Sig) {
    let eff = &v["effect"];
    let effect = match eff["kind"].as_str().unwrap() {
        "Quota" => AccountEffect::Quota { used: eff["used"].as_u64().unwrap(), limit: eff["limit"].as_u64().unwrap() },
        "Active" => AccountEffect::Active,
        "ClosedAndErased" => AccountEffect::ClosedAndErased,
        "NotApplied" => AccountEffect::NotApplied,
        k => panic!("acc effect {k}"),
    };
    (AccountReceipt {
        intent: parse_account_intent(&v["intent"]),
        effect,
        issued: v["issued"].as_u64().unwrap(),
        expires: v["expires"].as_u64().unwrap(),
    }, h64(v["sig"].as_str().unwrap()))
}

#[test]
fn verify_node_cdcol1_host_vectors_against_rust_collab_services() {
    let path = std::env::var("CHATCODER_COLLAB_VECTORS").unwrap();
    let vecs: V = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let now = vecs["now"].as_u64().unwrap();
    let bound = &vecs["bound"];
    let trust = BoundTrust::bind_verified_host(
        h32(bound["profile"].as_str().unwrap()),
        h32(bound["channel"].as_str().unwrap()),
        h32(bound["identity_pub"].as_str().unwrap()),
        h32(bound["ui_confirm_pub"].as_str().unwrap()),
    ).unwrap();
    let broker_key = h32(bound["broker_pub"].as_str().unwrap());
    let collab = CollaborationBroker::pinned(&trust, broker_key).unwrap();
    let acct_rt = AccountRuntime::pinned(&trust, broker_key).unwrap();

    let mut c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON;").unwrap();
    for ddl in [BASE, INDEXES, HOT] { c.execute_batch(ddl).unwrap(); }
    c.execute_batch(r#"
      INSERT INTO tenants(id,name,"plan") VALUES(81,'A','free'),(82,'B','free');
      INSERT INTO users(id,tenant_id,email,role) VALUES(10,81,'owner@example.invalid','owner'),(11,81,'member@example.invalid','member');
      INSERT INTO projects(id,name,path,rules_docs,auto_scan_rules,pinned,archived,is_worktree) VALUES(5,'P','D:/qa/p','[]',0,0,0,0);
      INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config)
        VALUES(12,5,'R','[{"agent":"codex","model":"gpt-5","effort":"medium"}]','{"codex":"ctx-1"}',100,0,0,'relay','{}');
      INSERT INTO collaboration_rounds(id,room_id,prompt,jobs,started,running,mode)
        VALUES(34,12,'原任务','[]',100,0,'relay');
    "#).unwrap();

    fn tx_run(c: &mut Connection, f: &mut dyn FnMut(&Connection) -> Result) -> Result {
        let t = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let r = f(&t)?;
        t.commit()?;
        Ok(r)
    }

    // 1. 取消流：Prepared -> approved_not_started -> publish_listening -> pending -> status(Running) -> status(None=unconfirmed) -> Stopped
    let cf = &vecs["cancelFlow"];
    let (cp, cps) = parse_principal(&cf["prep"]["principal"]);
    let (cc, ccs) = parse_consent(cp, &cf["prep"]["consent"]);
    let (cr, crs) = parse_host_receipt(&cf["prep"]["receipt"]);
    let prep_out = tx_run(&mut c, &mut |t| collab.apply(t, cp, cps, cc, ccs, &cr, crs, now)).unwrap();
    assert_eq!(prep_out["status"], "approved_not_started");
    let (lp, lps) = parse_principal(&cf["launch"]["principal"]);
    let (lr, lrs) = parse_host_receipt(&cf["launch"]["receipt"]);
    let listen_out = tx_run(&mut c, &mut |t| collab.publish_listening(t, lp, lps, &lr, lrs, now)).unwrap();
    assert_eq!(listen_out["status"], "pending");
    let (rp, rps) = parse_principal(&cf["run"]["principal"]);
    let (rr, rrs) = parse_host_receipt(&cf["run"]["receipt"]);
    let lid = cf["prep"]["login_id"].as_str().unwrap();
    let live_st = tx_run(&mut c, &mut |t| collab.status(t, rp, rps, lid, Some((&rr, rrs)), now)).unwrap();
    assert_eq!(live_st["status"], "pending");
    let unconf_st = tx_run(&mut c, &mut |t| collab.status(t, rp, rps, lid, None, now)).unwrap();
    assert_eq!(unconf_st["status"], "unconfirmed");
    let (sp, sps) = parse_principal(&cf["stop"]["principal"]);
    let (sc, scs) = parse_consent(sp, &cf["stop"]["consent"]);
    let (sr, srs) = parse_host_receipt(&cf["stop"]["receipt"]);
    let stop_out = tx_run(&mut c, &mut |t| collab.apply(t, sp, sps, sc, scs, &sr, srs, now)).unwrap();
    assert_eq!(stop_out["status"], "cancelled");

    // 2. 添加账号 #1 (codex)
    let a1 = &vecs["add1Flow"];
    let (p, ps) = parse_principal(&a1["prep"]["principal"]);
    let (con, cs) = parse_consent(p, &a1["prep"]["consent"]);
    let (rec, rs) = parse_host_receipt(&a1["prep"]["receipt"]);
    tx_run(&mut c, &mut |t| collab.apply(t, p, ps, con, cs, &rec, rs, now)).unwrap();
    let (p, ps) = parse_principal(&a1["launch"]["principal"]);
    let (rec, rs) = parse_host_receipt(&a1["launch"]["receipt"]);
    tx_run(&mut c, &mut |t| collab.publish_listening(t, p, ps, &rec, rs, now)).unwrap();
    let (p, ps) = parse_principal(&a1["saved"]["principal"]);
    let (con, cs) = parse_consent(p, &a1["saved"]["consent"]);
    let (rec, rs) = parse_host_receipt(&a1["saved"]["receipt"]);
    let saved1 = tx_run(&mut c, &mut |t| collab.apply(t, p, ps, con, cs, &rec, rs, now)).unwrap();
    assert_eq!(saved1["status"], "completed");
    assert_eq!(saved1["account_id"], 1);

    // 3. 手动授权完成账号 #2 (antigravity)
    let a2 = &vecs["add2Flow"];
    let (p, ps) = parse_principal(&a2["prep"]["principal"]);
    let (con, cs) = parse_consent(p, &a2["prep"]["consent"]);
    let (rec, rs) = parse_host_receipt(&a2["prep"]["receipt"]);
    tx_run(&mut c, &mut |t| collab.apply(t, p, ps, con, cs, &rec, rs, now)).unwrap();
    let (p, ps) = parse_principal(&a2["launch"]["principal"]);
    let (rec, rs) = parse_host_receipt(&a2["launch"]["receipt"]);
    tx_run(&mut c, &mut |t| collab.publish_listening(t, p, ps, &rec, rs, now)).unwrap();
    let (p, ps) = parse_principal(&a2["saved"]["principal"]);
    let (con, cs) = parse_consent(p, &a2["saved"]["consent"]);
    let (rec, rs) = parse_host_receipt(&a2["saved"]["receipt"]);
    let saved2 = tx_run(&mut c, &mut |t| collab.apply(t, p, ps, con, cs, &rec, rs, now)).unwrap();
    assert_eq!(saved2["status"], "completed");
    assert_eq!(saved2["account_id"], 2);

    // 4. 刷新账号 #1 (Quota)
    let r1 = &vecs["ref1Flow"];
    let (p, ps) = parse_principal(&r1["claim"]["principal"]);
    let (con, cs) = parse_consent(p, &r1["claim"]["consent"]);
    let intent = parse_account_intent(&r1["claim"]["intent"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.claim(t, p, ps, con, cs, intent, now)).unwrap()["state"], "claimed");
    let (p, ps) = parse_principal(&r1["commit"]["principal"]);
    let (rec, rs) = parse_account_receipt(&r1["commit"]["receipt"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.commit(t, p, ps, rec, rs, now)).unwrap()["state"], "done");

    // 5. 刷新账号 #2 (NotApplied)
    let r2 = &vecs["ref2Flow"];
    let (p, ps) = parse_principal(&r2["claim"]["principal"]);
    let (con, cs) = parse_consent(p, &r2["claim"]["consent"]);
    let intent = parse_account_intent(&r2["claim"]["intent"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.claim(t, p, ps, con, cs, intent, now)).unwrap()["state"], "claimed");
    let (p, ps) = parse_principal(&r2["commit"]["principal"]);
    let (rec, rs) = parse_account_receipt(&r2["commit"]["receipt"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.commit(t, p, ps, rec, rs, now)).unwrap()["state"], "not_applied");

    // 6. 激活账号 #1
    let ac1 = &vecs["act1Flow"];
    let (p, ps) = parse_principal(&ac1["claim"]["principal"]);
    let (con, cs) = parse_consent(p, &ac1["claim"]["consent"]);
    let intent = parse_account_intent(&ac1["claim"]["intent"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.claim(t, p, ps, con, cs, intent, now)).unwrap()["state"], "claimed");
    let (p, ps) = parse_principal(&ac1["commit"]["principal"]);
    let (rec, rs) = parse_account_receipt(&ac1["commit"]["receipt"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.commit(t, p, ps, rec, rs, now)).unwrap()["state"], "done");

    // 7. 删除非活跃账号 #2
    let d2 = &vecs["del2Flow"];
    let (p, ps) = parse_principal(&d2["claim"]["principal"]);
    let (con, cs) = parse_consent(p, &d2["claim"]["consent"]);
    let intent = parse_account_intent(&d2["claim"]["intent"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.claim(t, p, ps, con, cs, intent, now)).unwrap()["state"], "claimed");
    let (p, ps) = parse_principal(&d2["commit"]["principal"]);
    let (rec, rs) = parse_account_receipt(&d2["commit"]["receipt"]);
    assert_eq!(tx_run(&mut c, &mut |t| acct_rt.commit(t, p, ps, rec, rs, now)).unwrap()["state"], "done");

    // 8. 换号续接：先验无 native.collab.room.bind 必拒 404；绑定后再核 running=1 必拒 409；停止后通过为 prepared_not_sent；重复提交拒 409
    let rp_v = &vecs["resumePrep"];
    let (p, ps) = parse_principal(&rp_v["principal"]);
    let (con, cs) = parse_consent(p, &rp_v["consent"]);
    let iv = &rp_v["intent"];
    let verified_prompt = rp_v["verified_prompt"].as_str().unwrap();
    let r_intent = ResumeIntent {
        id: h16(iv["id"].as_str().unwrap()),
        project: iv["project"].as_i64().unwrap(),
        room: iv["room"].as_i64().unwrap(),
        round: iv["round"].as_i64().unwrap(),
        account: iv["account"].as_i64().unwrap(),
        platform: parse_platform(iv["platform"].as_str().unwrap()),
        strategy: match iv["strategy"].as_str().unwrap() {
            "new_session_summary" => Strategy::NewSummary,
            "resume_original" => Strategy::ResumeOriginal,
            x => panic!("strategy {x}"),
        },
        exact_prompt: prompt_digest(verified_prompt).unwrap(),
    };
    assert_eq!(tx_run(&mut c, &mut |t| claim_exact_resume(t, &trust, p, ps, con, cs, r_intent, verified_prompt, now)).unwrap_err().0.as_u16(), 404);
    let binding = hex(&digest_binding(format!("collab:{}:{}:{}", hex(&p.profile), p.actor, p.tenant).as_bytes()));
    c.execute("INSERT INTO audit_logs(action,detail) VALUES('native.collab.room.bind',?1)",
        [json!({"room":12,"project":5,"binding":binding}).to_string()]).unwrap();
    c.execute("UPDATE collaboration_rounds SET running=1 WHERE id=34", []).unwrap();
    assert_eq!(tx_run(&mut c, &mut |t| claim_exact_resume(t, &trust, p, ps, con, cs, r_intent, verified_prompt, now)).unwrap_err().0.as_u16(), 409);
    c.execute("UPDATE collaboration_rounds SET running=0 WHERE id=34", []).unwrap();
    let resumed = tx_run(&mut c, &mut |t| claim_exact_resume(t, &trust, p, ps, con, cs, r_intent, verified_prompt, now)).unwrap();
    assert_eq!(resumed["state"], "prepared_not_sent");
    assert_eq!(tx_run(&mut c, &mut |t| claim_exact_resume(t, &trust, p, ps, con, cs, r_intent, verified_prompt, now)).unwrap_err().0.as_u16(), 409);
    // 确认未改动原会话上下文
    let ctx: String = c.query_row("SELECT json_extract(contexts,'$.codex') FROM collaboration_rooms WHERE id=12", [], |r| r.get(0)).unwrap();
    assert_eq!(ctx, "ctx-1");

    // 9. 撤销签名后旧 Principal 必拒 403
    let rv = &vecs["revocation"];
    let rev = Revocation {
        profile: h32(rv["profile"].as_str().unwrap()),
        actor: rv["actor"].as_i64().unwrap(),
        tenant: rv["tenant"].as_i64().unwrap(),
        epoch: rv["epoch"].as_u64().unwrap(),
    };
    tx_run(&mut c, &mut |t| { trust.revoke_verified(t, rev, h64(rv["sig"].as_str().unwrap()))?; Ok(V::Null) }).unwrap();
    assert_eq!(tx_run(&mut c, &mut |t| collab.status(t, rp, rps, lid, None, now)).unwrap_err().0.as_u16(), 403);
    assert_eq!(c.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0)).unwrap(), "ok");
}
`;

async function main() {
  verifyBaselineIntegrity();
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const work = fs.mkdtempSync(path.join(realTmp, "cc-collab-cross-"));
  const hostHome = path.join(work, "host");
  const rustCopy = path.join(work, "server-rs");
  const vectorFile = path.join(work, "vectors.json");

  try {
    fs.mkdirSync(hostHome, { recursive: true });
    const vectors = await generateWireVectors(hostHome);
    fs.writeFileSync(vectorFile, JSON.stringify(vectors, null, 2));

    // 只读复制到临时目录，不触碰原 175 源树。
    fs.cpSync(RUST_INTEGRATE_ROOT, rustCopy, { recursive: true });
    const testFile = path.join(rustCopy, "src", "account_access", "tests.rs");
    fs.appendFileSync(testFile, "\n" + RUST_CROSS_TEST, "utf8");

    const rustRoot = path.join(realTmp, "chatcoder_rust_1216");
    const cargoExe = path.join(rustRoot, "cargo", "bin", "cargo.exe");
    const targetDir = path.join(realTmp, "collab-cross-target");
    assert.ok(fs.existsSync(cargoExe), "离线 cargo 工具链缺失: " + cargoExe);

    const env = {
      ...process.env,
      CARGO_HOME: path.join(rustRoot, "cargo"),
      RUSTUP_HOME: path.join(rustRoot, "rustup"),
      CARGO_TARGET_DIR: targetDir,
      PATH: `${path.join(rustRoot, "cargo", "bin")};${process.env.PATH || ""}`,
      CHATCODER_COLLAB_VECTORS: vectorFile,
      TEMP: work,
      TMP: work,
    };

    const output = execFileSync(
      cargoExe,
      ["test", "--locked", "--offline", "-j", "2", "verify_node_cdcol1_host_vectors_against_rust_collab_services", "--", "--nocapture"],
      { cwd: rustCopy, env, encoding: "utf8" }
    );
    console.log(output);
    console.log("CROSS_VERIFY_PASS", JSON.stringify({
      baselineManifestSha: EXPECTED_MANIFEST_SHA,
      verifiedActions: 8,
      vectorsBytes: fs.statSync(vectorFile).size,
    }));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("CROSS_VERIFY_FAIL", err?.stdout || "", err?.stderr || "", err?.message || err);
  process.exit(1);
});
