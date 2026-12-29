//! plan-20261217-kernel：授权回调、目录及额度各自校验归属。额度修改仅能消费一次同账户的近期可操作窗口。
use crate::{App, input::Input, oauth_loopback::Callback, room_live::key, store::*};
use reqwest::Url;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[path = "ta3_store.rs"]
pub(crate) mod storage;
#[path="ta3_recovery.rs"]
mod recovery;
#[path = "ta3_wire.rs"]
mod wire;
#[path = "ta3_dispatch.rs"]
mod dispatch;
pub(crate) use dispatch::{Attempt, Binding as SendBinding, revision as send_revision, select as select_send, select_aux};
use storage::Snapshot;
pub use storage::{create, remove};

pub const ROUTES: crate::kernel::Routes = &[
    ("POST", "/api/providers/{provider_id}/ta3/login/start"),
    ("POST", "/api/providers/{provider_id}/ta3/login/cancel"),
    ("GET", "/api/providers/{provider_id}/ta3/login/status"),
    ("POST", "/api/providers/{provider_id}/ta3/logout"),
    ("POST", "/api/providers/{provider_id}/ta3/sync"),
    ("GET", "/api/providers/{provider_id}/ta3/quota"),
    ("GET", "/api/providers/{provider_id}/ta3/quota/trend"),
    ("GET", "/api/providers/{provider_id}/ta3/model-status"),
    ("POST", "/api/providers/{provider_id}/ta3/quota/overdraft"),
    ("POST", "/api/providers/{provider_id}/ta3/quota/reset"),
    ("POST", "/api/providers/{provider_id}/ta3/admin-web"),
];
fn invalid() -> Fault {
    fail(422, "请检查 Ta+3 请求参数")
}
fn changed() -> Fault {
    fail(409, "Ta+3 账号、授权或额度已变化，请刷新后核对")
}
fn bad() -> Fault {
    fail(502, "未取得可核对的 Ta+3 回执，请先刷新查看结果")
}
fn busy() -> Fault {
    fail(409, "Ta+3 请求正在处理中")
}
struct Flow {
    nonce: String,
    callback: Option<Callback>,
    snapshot: Snapshot,
    until: Instant,
    url: String,
}
impl Flow {
    fn pending(&self, link: bool) -> V {
        let mut result = json!({"status":"pending","provider":"ta3","provider_id":self.snapshot.id,
            "login_id":self.nonce,"expires_in":self.until.saturating_duration_since(Instant::now()).as_secs()});
        if link {
            result["authorize_url"] = json!(self.url)
        }
        result
    }
}
struct Grant {
    snapshot: Snapshot,
    id: String,
    windows: HashSet<String>,
    until: Instant,
}
#[derive(Default)]
struct State {
    flows: HashMap<i64, Flow>,
    grants: HashMap<i64, Grant>,
    working: HashSet<i64>,
}
#[derive(Default, Clone)]
pub struct Accounts {
    state: Arc<Mutex<State>>,
    remote: wire::Remote,
    released: Arc<tokio::sync::Notify>,
}
struct Lease(Accounts, i64);
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.state.lock() {
            state.working.remove(&self.1);
            if state
                .flows
                .get(&self.1)
                .is_some_and(|f| f.callback.is_none())
            {
                state.flows.remove(&self.1);
            }
        }
        self.0.released.notify_waiters();
    }
}

fn args(i: &Input, op: &str) -> Result<Vec<(&'static str, String)>> {
    let mut out = Vec::new();
    let mut start = None;
    let mut end = None;
    for (name, value) in &i.query {
        let v = value.as_str();
        let k = match (op, name.as_str()) {
            ("trend", "period") if matches!(v, "DAILY" | "MONTHLY") => "period",
            ("trend", "call_source") if matches!(v, "APP" | "CLI" | "PLUGIN") => "callSource",
            ("trend", "start_date" | "end_date") => {
                let d = chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").map_err(|_| invalid())?;
                if name == "start_date" {
                    start = Some(d);
                    "startDate"
                } else {
                    end = Some(d);
                    "endDate"
                }
            }
            ("model-status", "model")
                if !v.is_empty() && v.len() <= 180 && !v.chars().any(char::is_control) =>
            {
                "model"
            }
            ("model-status", "protocol") if matches!(v, "ANTHROPIC" | "OPENAI") => "protocol",
            ("quota" | "model-status", "force") => {
                i.flag("force")?;
                continue;
            }
            ("sync","alternative_org") if v=="1" => continue,
            ("status" | "cancel", "login_id") => continue,
            ("status", "inspect" | "stored") => {
                i.flag(name)?;
                continue;
            }
            _ => return Err(invalid()),
        };
        out.push((k, value.clone()));
    }
    if let (Some(a), Some(b)) = (start, end)
        && !(0..366).contains(&(b - a).num_days())
    {
        return Err(invalid());
    }
    if matches!(op, "overdraft" | "reset") {
        let fields = i.body.as_object().ok_or_else(invalid)?;
        if fields.keys().any(|k| {
            !matches!(k.as_str(), "remark" | "grant") && (op != "reset" || k != "window_type")
        }) {
            return Err(invalid());
        }
        if let Some(raw) = fields.get("remark") {
            let remark = raw
                .as_str()
                .filter(|s| s.chars().count() <= 240 && !s.chars().any(char::is_control))
                .ok_or_else(invalid)?;
            if !remark.is_empty() {
                out.push(("remark", remark.to_string()))
            }
        }
        if op == "reset" {
            let w = i.body["window_type"]
                .as_str()
                .filter(|s| matches!(*s, "WEEKLY" | "MONTHLY"))
                .ok_or_else(invalid)?;
            out.push(("windowType", w.to_string()));
        }
    } else if !i.body.is_null() && !i.body.as_object().is_some_and(|v| v.is_empty()) {
        return Err(invalid());
    }
    Ok(out)
}
impl Accounts {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, State>> {
        let mut state = self.state.lock().map_err(|_| fail(503, "授权暂时不可用"))?;
        state.flows.retain(|_, f| f.until > Instant::now());
        state.grants.retain(|_, g| g.until > Instant::now());
        Ok(state)
    }
    async fn start(&self, snapshot: Snapshot) -> Result {
        let id = snapshot.id;
        let cb = Callback::bind("/callback", 90).await?;
        let mut url =
            Url::parse(&(snapshot.base.clone() + "/api/oauth/authorize")).map_err(|_| invalid())?;
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", "ide-vscode")
            .append_pair("redirect_uri", &cb.uri)
            .append_pair("code_challenge", &cb.ta3_challenge())
            .append_pair("code_challenge_method", "SM3")
            .append_pair("state", &cb.state);
        // 对齐 Python oauth.py browser_entry：探测 302 跳转 localhost:8080 时重写为原站主机:8080
        let mut login_url = url.to_string();
        if let Ok(orig) = Url::parse(&login_url) {
            if !matches!(orig.host_str(), Some("localhost" | "127.0.0.1")) {
                if let Ok(cli) = reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(5))
                    .build()
                {
                    if let Ok(resp) = cli.get(&login_url).send().await {
                        if matches!(resp.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                            if let Some(loc_raw) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                                if let Ok(mut loc) = orig.join(loc_raw) {
                                    if matches!(loc.host_str(), Some("localhost" | "127.0.0.1")) && loc.port() == Some(8080) {
                                        if let Some(host) = orig.host_str() {
                                            let _ = loc.set_host(Some(host));
                                            login_url = loc.to_string();
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        let flow = Flow {
            snapshot,
            callback: Some(cb),
            nonce: key()?,
            url: login_url,
            until: Instant::now() + Duration::from_secs(90),
        };
        let mut all = self.lock()?;
        if all.flows.len() >= 8 || all.flows.contains_key(&id) {
            return Err(busy());
        }
        let reply = flow.pending(true);
        all.grants.remove(&id);
        all.flows.insert(id, flow);
        Ok(reply)
    }
    fn cancel(&self, id: i64, nonce: Option<&str>) -> Result {
        let mut all = self.lock()?;
        let flow = all.flows.get(&id).ok_or_else(changed)?;
        if nonce.is_some_and(|v| v != flow.nonce) {
            return Err(changed());
        }
        all.flows.remove(&id);
        Ok(json!({"ok":true,"status":"cancelled"}))
    }
    async fn status(&self, db: &Db, row: Snapshot, nonce: Option<&str>, inspect: bool) -> Result {
        let id = row.id;
        let (mut callback, stamp) = {
            let mut all = self.lock()?;
            let Some(flow) = all.flows.get_mut(&id) else {
                if nonce.is_some() || inspect {
                    return Err(changed());
                }
                drop(all);
                return row.status();
            };
            if flow.snapshot != row || nonce.is_some_and(|s| s != flow.nonce) {
                return Err(changed());
            }
            let cb = flow.callback.as_ref().ok_or_else(busy)?;
            if inspect {
                if nonce.is_none() || cb.ready() {
                    return Err(changed());
                }
                return Ok(flow.pending(true));
            }
            if !cb.ready() {
                return Ok(flow.pending(false));
            }
            (
                flow.callback.take().ok_or_else(changed)?,
                flow.nonce.clone(),
            )
        };
        let answer = self.remote.exchange(&row, &mut callback).await;
        {
            let mut all = self.lock()?;
            if !all.flows.get(&id).is_some_and(|f| f.nonce == stamp) {
                return Ok(json!({"status":"cancelled"}));
            }
            all.flows.remove(&id);
        }
        let login = answer?;
        db.run(true, move |c| row.save(c, Some(login))).await
    }
    fn issue(&self, snapshot: Snapshot, body: &mut V) -> Result<()> {
        let mut windows = HashSet::new();
        for row in body["windows"].as_array().ok_or_else(bad)? {
            let w = row["window"]
                .as_str()
                .or_else(|| row["key"].as_str())
                .ok_or_else(bad)?;
            if (w == "DAILY" && row["canOverdraft"] == true)
                || (matches!(w, "WEEKLY" | "MONTHLY")
                    && row["canReset"] == true
                    && row["resetPending"] != true)
            {
                windows.insert(w.to_string());
            }
        }
        let mut all = self.lock()?;
        all.grants.remove(&snapshot.id);
        if !windows.is_empty() && all.grants.len() < 64 {
            let id = key()?;
            body["grant"] = json!(id);
            all.grants.insert(
                snapshot.id,
                Grant {
                    id,
                    snapshot,
                    windows,
                    until: Instant::now() + Duration::from_secs(60),
                },
            );
        }
        Ok(())
    }
    async fn claim_read(&self, id: i64) -> Result<Lease> {
        // plan-fix21-1 后台续期与前台读取可能撞车，仅读请求等待，重置等写操作仍立即拒绝冲突。
        self.claim_for(id, Duration::from_secs(12)).await
    }
    async fn claim_for(&self, id: i64, timeout: Duration) -> Result<Lease> {
        let until = tokio::time::Instant::now() + timeout;
        loop {
            let wake = self.released.notified();
            if self.lock()?.working.insert(id) {
                return Ok(Lease(self.clone(), id));
            }
            tokio::time::timeout_at(until, wake).await.map_err(|_| busy())?;
        }
    }
    async fn execute(&self, db: &Db, i: Input) -> Result {
        let id = i.id("provider_id")?;
        let op = i.route.rsplit('/').next().ok_or_else(invalid)?;
        let params = args(&i, op)?;
        let nonce = i.query.get("login_id").map(String::as_str);
        // Reading the saved account must not enter the login flow or acquire a lease.
        // An explicitly false flag is invalid rather than falling through to live status.
        if i.query.contains_key("stored") {
            if nonce.is_some() || i.query.contains_key("inspect") || !i.flag("stored")? {
                return Err(invalid());
            }
            return db.run(false, move |c| storage::read(c, id)?.status()).await;
        }
        if op == "cancel" {
            return self.cancel(id, nonce);
        }
        let inspect = i.flag("inspect")?;
        let _lease = if inspect {
            None
        } else if matches!(op, "quota" | "trend" | "model-status" | "sync") {
            Some(self.claim_read(id).await?)
        } else {
            if !self.lock()?.working.insert(id) {
                return Err(busy());
            }
            Some(Lease(self.clone(), id))
        };
        let row = db.run(false, move |c| storage::read(c, id)).await?;
        match op {
            "start" => return self.start(row).await,
            "status" => return self.status(db, row, nonce, inspect).await,
            "logout" => {
                self.lock()?.flows.remove(&id);
                self.lock()?.grants.remove(&id);
                if let Ok(login) = row.open_allow_expired() {
                    if !login.refresh_token.is_empty() {
                        self.remote.revoke(&row, login.refresh_token.as_str()).await;
                    }
                }
                return db.run(true, move |c| row.save(c, None)).await;
            }
            _ => {}
        }
        if self.lock()?.flows.contains_key(&id) {
            return Err(busy());
        }
        let login = row.open()?;
        if op == "admin-web" {
            let mut url = Url::parse(&row.base)
                .map_err(|_| changed())?
                .join("/newcoder/index.html")
                .map_err(|_| changed())?;
            if url.port() == Some(8081) {
                let _ = url.set_port(Some(8080));
            }
            return Ok(json!({"ok":true,"url":url.as_str()}));
        }
        if op == "sync" {
            return self.sync_catalogue(db, row, login,i.query.contains_key("alternative_org")).await;
        }
        if matches!(op, "reset" | "overdraft") {
            let window = if op == "reset" {
                i.body["window_type"].as_str().ok_or_else(invalid)?
            } else {
                "DAILY"
            };
            let mut all = self.lock()?;
            let grant = all.grants.get(&id).ok_or_else(changed)?;
            if grant.snapshot != row
                || !grant.windows.contains(window)
                || i.body["grant"] != grant.id
            {
                return Err(changed());
            }
            all.grants.remove(&id);
        }
        // plan-auth23-2 额度写操作消费一次性授权，任何失败都不重放。
        let first = self.remote.query(&row, &login, op, params.clone()).await;
        let (row,mut reply) = match first {
            Err(Fault(code,_)) if code.as_u16()==401 && matches!(op,"quota"|"trend"|"model-status") => {
                let (row,login)=self.renew(db,row,login).await?;
                let reply=self.remote.query(&row,&login,op,params).await?;
                (row,reply)
            }
            result => (row,result?),
        };
        let check = row.clone();
        db.run(false, move |c| check.verify(c)).await?;
        if op == "quota" {
            let force = i.flag("force")?;
            if force {
                let pid = row.id;
                let _ = db.run(true, move |c| {
                    c.execute(
                        "UPDATE provider_credentials SET status='ok',cooldown_until=NULL,fail_count=0,last_error=NULL
                         WHERE provider_id=? AND status IN ('cooldown','error')",
                        [pid],
                    )?;
                    Ok(())
                }).await;
            }
            self.issue(row, &mut reply)?
        }
        Ok(reply)
    }
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.isolated || !cfg!(windows) || !app.db.writable() {
        return Err(fail(403, "需要独立桌面资料库"));
    }
    app.ta3.execute(&app.db, i).await
}
#[cfg(test)]
#[path = "ta3_tests.rs"]
mod tests;

#[cfg(all(test, windows))]
#[path = "ta3_retry_tests.rs"]
mod retry_tests;
