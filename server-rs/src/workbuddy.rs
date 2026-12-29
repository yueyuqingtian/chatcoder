//! plan-20261217-kernel：由登录页驱动状态更新，取消、过期或离开后不留下后台轮询。
use crate::{App, input::Input, room_live::key, store::*};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[path = "workbuddy_vault.rs"]
pub(crate) mod vault;
#[path="workbuddy_refresh.rs"]
mod refresh;
pub(crate) use refresh::recover_send;
#[path = "workbuddy_wire.rs"]
mod wire;
use vault::{ReceiptProof, Snapshot};

pub(crate) const BASE: &str = "https://copilot.tencent.com";
pub const ROUTES: crate::kernel::Routes = &[
    ("POST", "/api/providers/{provider_id}/workbuddy/login/start"),
    (
        "POST",
        "/api/providers/{provider_id}/workbuddy/login/cancel",
    ),
    ("GET", "/api/providers/{provider_id}/workbuddy/login/status"),
    ("POST", "/api/providers/{provider_id}/workbuddy/logout"),
    ("POST", "/api/providers/{provider_id}/workbuddy/sync"),
    ("GET", "/api/providers/{provider_id}/workbuddy/credits"),
    ("POST", "/api/providers/{provider_id}/workbuddy/checkin"),
];
pub use vault::{create, remove};

pub fn resolve_send(c: &Connection, provider_id: i64, cred_id: Option<i64>) -> Result<crate::external_dispatch::ExternalAuth> {
    let snap = vault::read(c, provider_id)?;
    let chosen = snap.select(cred_id)?;
    let row = chosen.last().ok_or_else(|| fail(401, "需要有效的 WorkBuddy 账号"))?;
    let acc = snap.open(row)?;
    Ok(crate::external_dispatch::ExternalAuth::WorkBuddy {
        base_url: BASE.to_owned(),
        credential:row.id,
        token: acc.token,
        uid: acc.uid,
        enterprise: acc.enterprise,
    })
}
fn changed() -> Fault {
    fail(409, "WorkBuddy 账号或登录请求已变化，请刷新后核对")
}
fn bad() -> Fault {
    fail(502, "未取得可核对的 WorkBuddy 回执")
}
fn busy() -> Fault {
    fail(409, "该供应商正在处理请求，请稍后再试")
}

struct Attempt {
    nonce: String,
    snapshot: Snapshot,
    until: Instant,
    state: String,
    url: String,
    next: Instant,
}
impl Attempt {
    fn pending(&self, link: bool) -> V {
        let mut v = json!({"provider":"workbuddy","provider_id":self.snapshot.id,"status":"pending","login_id":self.nonce,
            "expires_in":self.until.saturating_duration_since(Instant::now()).as_secs()});
        if link {
            v["auth_url"] = json!(self.url)
        }
        v
    }
}
const RECEIPT_TTL: Duration = Duration::from_secs(120);
const MAX_RECEIPTS: usize = 32;

struct Receipt {
    nonce: String,
    proof: ReceiptProof,
    until: Instant,
}
#[derive(Default)]
struct State {
    active: HashMap<i64, Attempt>,
    working: HashSet<i64>,
    completed: HashMap<i64, Receipt>,
}
impl State {
    fn proof(&self, id: i64, nonce: &str) -> Option<ReceiptProof> {
        self.completed.get(&id)
            .filter(|r| r.nonce == nonce && r.until > Instant::now())
            .map(|r| r.proof)
    }
    // Only the true SQLite post-commit callback can publish this bounded receipt.
    fn remember(&mut self, id: i64, nonce: String, proof: ReceiptProof) {
        let now = Instant::now();
        self.completed.retain(|_, r| r.until > now);
        if self.completed.len() >= MAX_RECEIPTS && !self.completed.contains_key(&id)
            && let Some(oldest) = self.completed.iter().min_by_key(|(_, r)| r.until).map(|(&id, _)| id)
        {
            self.completed.remove(&oldest);
        }
        self.completed.insert(id, Receipt { nonce, proof, until: now + RECEIPT_TTL });
    }
}

fn committed_response(mut value: V, id: i64, nonce: &str) -> V {
    value["provider"] = json!("workbuddy");
    value["provider_id"] = json!(id);
    value["login_id"] = json!(nonce);
    value["completion"] = json!("committed");
    value
}
fn receipt_response(snapshot: Snapshot, nonce: &str, proof: Option<ReceiptProof>) -> Result {
    if !proof.is_some_and(|w| snapshot.confirms_receipt(w)) {
        return Err(changed());
    }
    let mut status=snapshot.status();
    if let Some(proof)=proof {status["credential_id"]=json!(proof.credential_id);}
    Ok(committed_response(status, snapshot.id, nonce))
}
#[derive(Clone, Default)]
pub struct Accounts {
    state: Arc<Mutex<State>>,
    remote: wire::Remote,
}
struct Lease(Accounts, i64);
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.state.lock() {
            state.working.remove(&self.1);
        }
    }
}
// A dropped or ambiguous token/account exchange must not leave this nonce
// reusable. Only a definitive vendor "not ready" keeps the existing attempt.
struct PollTicket<'a> {
    owner: &'a Accounts,
    id: i64,
    nonce: String,
    armed: bool,
}
impl Drop for PollTicket<'_> {
    fn drop(&mut self) {
        if self.armed && let Ok(mut state) = self.owner.state.lock()
            && state.active.get(&self.id).is_some_and(|a| a.nonce == self.nonce)
        {
            state.active.remove(&self.id);
        }
    }
}

impl Accounts {
    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, State>> {
        self.state.lock().map_err(|_| fail(503, "账号服务暂时不可用"))
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, State>> {
        let mut state = self.lock_state()?;
        state.active.retain(|_, a| a.until > Instant::now());
        Ok(state)
    }
    fn lease(&self, id: i64) -> Result<Lease> {
        if !self.lock()?.working.insert(id) {
            return Err(busy());
        }
        Ok(Lease(self.clone(), id))
    }
    async fn start(&self, db: &Db, snapshot: Snapshot) -> Result {
        let id = snapshot.id;
        {
            let state = self.lock()?;
            if state.active.contains_key(&id) || state.active.len() >= 8 {
                return Err(busy());
            }
        }
        let (state, url) = self.remote.start().await?;
        let check = snapshot.clone();
        db.run(false, move |c| check.verify(c)).await?;
        let attempt = Attempt {
            nonce: key()?,
            snapshot,
            state,
            url,
            until: Instant::now() + Duration::from_secs(300),
            next: Instant::now(),
        };
        let result = attempt.pending(true);
        let mut state = self.lock()?;
        if state.active.len() >= 8 {
            return Err(busy());
        }
        state.completed.remove(&id);
        state.active.insert(id, attempt);
        Ok(result)
    }
    fn cancel(&self, id: i64, nonce: Option<&str>) -> Result {
        let mut state = self.lock()?;
        let attempt = state.active.get(&id).ok_or_else(changed)?;
        if nonce.is_some_and(|n| attempt.nonce != n) {
            return Err(changed());
        }
        state.active.remove(&id);
        Ok(json!({"ok":true,"status":"cancelled"}))
    }
    fn reconcile(&self, snapshot: Snapshot, nonce: &str) -> Result {
        let all = self.lock_state()?;
        if let Some(a) = all.active.get(&snapshot.id).filter(|a| a.until > Instant::now()) {
            if a.nonce != nonce || a.snapshot != snapshot {
                return Err(changed());
            }
            return Ok(a.pending(false));
        }
        let proof = all.proof(snapshot.id, nonce);
        drop(all);
        receipt_response(snapshot, nonce, proof)
    }

    async fn status(
        &self,
        db: &Db,
        snapshot: Snapshot,
        nonce: Option<&str>,
        inspect: bool,
        lease: Option<Lease>,
    ) -> Result {
        let id = snapshot.id;
        let (state, stamp, deadline) = {
            let mut all = self.lock()?;
            let Some(attempt) = all.active.get_mut(&id) else {
                if inspect {
                    return Err(changed());
                }
                if let Some(n) = nonce {
                    let proof = all.proof(id, n);
                    drop(all);
                    return receipt_response(snapshot, n, proof);
                }
                return Ok(snapshot.status());
            };
            if attempt.snapshot != snapshot || nonce.is_some_and(|n| attempt.nonce != n) {
                return Err(changed());
            }
            if inspect {
                if nonce.is_none() {
                    return Err(changed());
                }
                return Ok(attempt.pending(true));
            }
            if Instant::now() < attempt.next {
                return Ok(attempt.pending(false));
            }
            attempt.next = Instant::now() + Duration::from_secs(2);
            (attempt.state.clone(), attempt.nonce.clone(), attempt.until)
        };
        let lease = lease.ok_or_else(changed)?;
        let mut poll = PollTicket { owner: self, id, nonce: stamp, armed: true };
        let remote = self.remote.poll(&state).await;
        // A real cancel may win before this short transition; after removal no
        // cancel can claim to stop the already-submitted local transaction.
        let account = {
            let mut all = self.lock()?;
            let Some(attempt) = all.active.get(&id).filter(|a| a.nonce == poll.nonce) else {
                return if Instant::now() >= deadline { Err(changed()) }
                    else { Ok(json!({"status":"cancelled"})) };
            };
            match remote {
                Ok(None) => {
                    poll.armed = false;
                    return Ok(attempt.pending(false));
                }
                Ok(Some(value)) => {
                    all.active.remove(&id);
                    poll.armed = false;
                    value
                }
                Err(err) => {
                    // plan-wbagy23：对齐老版 oauth.py：瞬时网络/上游错误保留登录尝试，仅明确 401/403 拒收时终止本次登录编号。
                    if !matches!(err.0.as_u16(), 401 | 403) {
                        poll.armed = false;
                    }
                    return Err(err);
                }
            }
        };
        let stamp = std::mem::take(&mut poll.nonce);
        let scoped = nonce.is_some();
        db.run_owned_write_then(
            move |c, _, _| {
                if Instant::now() >= deadline {
                    return Err(changed());
                }
                let (value, proof) = snapshot.save_for_receipt(c, account)?;
                Ok((lease, stamp, value, proof))
            },
            |(lease, stamp, _, proof)| {
                if let Ok(mut all) = lease.0.lock_state() {
                    all.remember(lease.1, stamp.clone(), *proof);
                }
            },
            move |(lease, stamp, value, _)| {
                let id = lease.1;
                drop(lease);
                if scoped { committed_response(value, id, &stamp) } else { value }
            },
        ).await
    }
    async fn meter(
        &self,
        db: &Db,
        mut snapshot: Snapshot,
        credential: Option<i64>,
        claim: bool,
        refresh: bool,
    ) -> Result {
        let mut replies = Vec::new();
        for row in snapshot.select(credential)? {
            let mut reply = json!({"credential_id":row.id,"label":row.label});
            if refresh {
                let check = snapshot.clone();
                db.run(false, move |c| check.verify(c)).await?;
                let session = snapshot.open(&row)?;
                let result = if claim {
                    // plan-auth23-2 签到不是只读操作，禁止自动重放。
                    self.remote.checkin(&session).await
                } else {
                    let mut result=self.remote.balance(&session).await;
                    if matches!(&result,Err(Fault(code,_)) if code.as_u16()==401) {
                        snapshot=refresh::recover(db,&self.remote,snapshot.id,row.id,&session.token,&session.uid,&session.enterprise).await?;
                        let updated=snapshot.open(&snapshot.select(Some(row.id))?[0])?;
                        result=self.remote.balance(&updated).await;
                    }
                    result.map(|n|json!({"credits":n}))
                };
                match result {
                    Ok(v) => {
                        if claim {
                            reply["status"] = v["status"].clone();
                            reply["credit"] = v["credit"].clone();
                            if !v["message"].is_null() {
                                reply["message"] = v["message"].clone();
                            }
                            if !v["error"].is_null() {
                                reply["error"] = v["error"].clone();
                            }
                            // 签到后顺手刷新余额（失败不覆盖签到状态），对齐老版 claim_for_credential。
                            if let Ok(fresh) = self.remote.balance(&session).await {
                                reply["credits"] = json!(fresh);
                            }
                        } else {
                            reply["credits"] = v["credits"].clone();
                        }
                        if let Some(balance) = reply["credits"].as_f64() {
                            let check = snapshot.clone();
                            db.run(true,move|c|{
                                check.verify(c)?;
                                c.execute("UPDATE provider_credentials SET credits=? WHERE id=? AND provider_id=?",params![balance,row.id,check.id])?;
                                Ok(())
                            }).await?;
                        }
                    }
                    Err(e) if credential.is_some() && !claim => return Err(e),
                    Err(e) => {
                        let detail = e.1["message"].as_str().map(str::trim).unwrap_or("");
                        reply["status"] = json!("failed");
                        reply["error"] = json!(if e.0.as_u16() == 401 {
                            "登录已失效，请重新授权"
                        } else if !detail.is_empty() {
                            detail
                        } else {
                            "未确认结果，请先核对账号"
                        });
                    }
                }
            } else {
                let check = snapshot.clone();
                let balance = db
                    .run(false, move |c| {
                        check.verify(c)?;
                        Ok(c.query_row(
                            "SELECT credits FROM provider_credentials WHERE id=? AND provider_id=?",
                            params![row.id, check.id],
                            |r| r.get::<_, Option<f64>>(0),
                        )?)
                    })
                    .await?;
                reply["credits"] = json!(balance);
            }
            if !claim {
                reply["logged_in"] = json!(reply["status"] != "failed");
                reply["account"] = json!({"label":row.label});
            }
            replies.push(reply);
        }
        db.run(false, move |c| snapshot.verify(c)).await?;
        if claim {
            Ok(json!({"results":replies}))
        } else {
            Ok(json!({"credentials":replies}))
        }
    }
    /// plan-align23-2：D03 每日自动签到（按本地自然日去重，失败账号不阻塞其他账号，不自动重放未确认请求）。
    pub(crate) async fn auto_checkin_due(&self, db: &Db) {
        let today = chrono::Local::now().format("%Y-%m-%d").to_string();
        let day_check = today.clone();
        let Ok(targets) = db
            .run(false, move |c| {
                let mut stmt = c.prepare(
                    "SELECT p.id, pc.id FROM providers p
                     JOIN provider_credentials pc ON pc.provider_id=p.id
                     WHERE p.api_format='workbuddy' AND p.is_active=1 AND pc.is_active=1
                       AND coalesce(pc.status,'ok') NOT IN ('logged_out','disabled','needs_reauth')
                       AND NOT EXISTS(
                         SELECT 1 FROM audit_logs a
                         WHERE a.action='workbuddy.auto_checkin' AND json_valid(a.detail)
                           AND json_extract(a.detail,'$.provider_id')=p.id
                           AND json_extract(a.detail,'$.credential_id')=pc.id
                           AND json_extract(a.detail,'$.day')=?1
                       )",
                )?;
                Ok(stmt
                    .query_map([&day_check], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?)
            })
            .await
        else {
            return;
        };
        for (provider_id, cred_id) in targets {
            let Ok(_lease) = self.lease(provider_id) else {
                continue;
            };
            let Ok(snapshot) = db.run(false, move |c| vault::read(c, provider_id)).await else {
                continue;
            };
            let day = today.clone();
            let outcome = self.meter(db, snapshot, Some(cred_id), true, true).await;
            let status = match &outcome {
                Ok(v) => v["results"]
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(|item| item["status"].as_str())
                    .unwrap_or("ok")
                    .to_owned(),
                Err(Fault(code, _)) if code.as_u16() == 401 => "auth_expired".to_owned(),
                Err(_) => "failed".to_owned(),
            };
            let _ = db
                .run(true, move |c| {
                    c.execute(
                        "INSERT INTO audit_logs(session_id,action,detail) VALUES(NULL,'workbuddy.auto_checkin',?1)",
                        params![json!({"provider_id":provider_id,"credential_id":cred_id,"day":day,"status":status})],
                    )?;
                    Ok(())
                })
                .await;
        }
    }
    async fn execute(&self, db: &Db, i: Input) -> Result {
        let id = i.id("provider_id")?;
        let op = i.route.rsplit('/').next().ok_or_else(changed)?;
        let allowed: &[&str] = match op {
            "status" => &["login_id", "inspect", "reconcile"],
            "cancel" => &["login_id"],
            "credits" => &["credential_id", "refresh"],
            "sync" | "logout" | "checkin" => &["credential_id"],
            _ => &[],
        };
        if (!i.body.is_null() && !i.body.as_object().is_some_and(|o| o.is_empty()))
            || i.query.keys().any(|k| !allowed.contains(&k.as_str()))
        {
            return Err(fail(422, "此操作不接受额外参数"));
        }
        let nonce = i.query.get("login_id").map(String::as_str);
        let credential = i.int("credential_id")?;
        if op == "cancel" {
            return self.cancel(id, nonce);
        }
        let inspect = i.flag("inspect")?;
        let reconcile = match i.query.get("reconcile").map(String::as_str) {
            None => None,
            Some("1") if !i.query.contains_key("inspect") => Some(
                nonce.filter(|n| n.len() == 32 && n.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
                    .ok_or_else(|| fail(422, "核对授权结果需要本次登录编号"))?,
            ),
            Some(_) => return Err(fail(422, "授权结果只支持独立的 reconcile=1 核对")),
        };
        let lease = if inspect || reconcile.is_some() { None } else { Some(self.lease(id)?) };
        let snapshot = db.run(false, move |c| vault::read(c, id)).await?;
        if let Some(n) = reconcile {
            return self.reconcile(snapshot, n);
        }
        match op {
            "start" => self.start(db, snapshot).await,
            "status" => self.status(db, snapshot, nonce, inspect, lease).await,
            "logout" => {
                let result = db
                    .run(true, move |c| snapshot.logout(c, credential))
                    .await?;
                let mut all = self.lock()?;
                all.active.remove(&id);
                all.completed.remove(&id);
                Ok(result)
            }
            "sync" => {
                let row = snapshot.select(credential)?.pop().ok_or_else(changed)?;
                let session=snapshot.open(&row)?;
                let (snapshot,models)=match self.remote.models(&session).await {
                    Err(Fault(code,_)) if code.as_u16()==401 => {
                        let next=refresh::recover(db,&self.remote,id,row.id,&session.token,&session.uid,&session.enterprise).await?;
                        let updated=next.open(&next.select(Some(row.id))?[0])?;
                        let models=self.remote.models(&updated).await?;
                        (next,models)
                    }
                    result=>(snapshot,result?),
                };
                db.run(true, move |c| vault::sync(c, &snapshot, models))
                    .await
            }
            "credits" => {
                self.meter(db, snapshot, credential, false, i.flag("refresh")?)
                    .await
            }
            "checkin" => self.meter(db, snapshot, credential, true, true).await,
            _ => Err(fail(404, "未知操作")),
        }
    }
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.isolated || !cfg!(windows) || !app.db.writable() {
        return Err(fail(403, "需要独立桌面资料库"));
    }
    app.workbuddy.execute(&app.db, i).await
}
#[cfg(test)]
#[path = "workbuddy_tests.rs"]
mod tests;
