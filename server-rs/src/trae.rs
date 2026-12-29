//! plan-20261217-kernel：一次性授权按供应商串行，取消后拒绝迟到回执。远端撤销与本机清除分开报告。
use crate::{App, input::Input, oauth_loopback::Callback, room_live::key, store::*};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[path = "trae_store.rs"]
mod storage;
#[path = "trae_wire.rs"]
mod wire;
use storage::Snapshot;
pub use storage::{create, remove};

pub fn resolve_send(c: &Connection, provider_id: i64, trae_meta: Option<&V>) -> Result<crate::external_dispatch::ExternalAuth> {
    let snap = storage::read(c, provider_id)?;
    let login = snap.open()?;
    if login.expired() {
        return Err(fail(401, "TRAE 授权已过期，请重新登录"));
    }
    let provider_model_name = trae_meta
        .and_then(|m| m["provider_model_name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let config_name = trae_meta
        .and_then(|m| m["config_name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Ok(crate::external_dispatch::ExternalAuth::Trae {
        base_url: storage::BASE.to_owned(),
        token: login.token,
        device_id: snap.device,
        machine_id: snap.machine,
        app_id: login.app,
        provider_model_name,
        config_name,
    })
}

pub const ROUTES: crate::kernel::Routes = &[
    ("POST", "/api/providers/{provider_id}/trae/login/start"),
    ("POST", "/api/providers/{provider_id}/trae/login/cancel"),
    ("GET", "/api/providers/{provider_id}/trae/login/status"),
    ("POST", "/api/providers/{provider_id}/trae/logout"),
    ("POST", "/api/providers/{provider_id}/trae/sync"),
];
fn invalid() -> Fault {
    fail(422, "请检查 TRAE 请求参数")
}
fn changed() -> Fault {
    fail(409, "TRAE 账号或登录请求已变化")
}
fn bad() -> Fault {
    fail(502, "未收到可核对的 TRAE 回执")
}
fn busy() -> Fault {
    fail(409, "TRAE 请求正在处理中")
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
        let mut result = json!({"status":"pending","provider":"trae","provider_id":self.snapshot.id,
            "login_id":self.nonce,"expires_in":self.until.saturating_duration_since(Instant::now()).as_secs()});
        if link {
            result["authorize_url"] = json!(self.url);
            result["state"] = json!(self.callback.as_ref().map(|cb| &cb.state))
        }
        result
    }
}

#[derive(Default)]
struct State {
    flows: HashMap<i64, Flow>,
    working: HashSet<i64>,
}
#[derive(Default, Clone)]
pub struct Accounts {
    state: Arc<Mutex<State>>,
    remote: wire::Remote,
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
    }
}

impl Accounts {
    pub fn available(&self) -> bool {
        cfg!(windows) && self.remote.config().is_ok()
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, State>> {
        let mut state = self.state.lock().map_err(|_| fail(503, "授权暂时不可用"))?;
        state.flows.retain(|_, f| f.until > Instant::now());
        Ok(state)
    }
    async fn start(&self, snapshot: Snapshot) -> Result {
        let id = snapshot.id;

        let cb = Callback::ipv4("/authorize", 180).await?;
        let url = self.remote.authorize(&snapshot, &cb)?;
        let flow = Flow {
            snapshot,
            callback: Some(cb),
            nonce: key()?,
            url: url.to_string(),
            until: Instant::now() + Duration::from_secs(180),
        };
        let mut all = self.lock()?;
        if all.flows.len() >= 8 || all.flows.contains_key(&id) {
            return Err(busy());
        }
        let reply = flow.pending(true);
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

    async fn execute(&self, db: &Db, i: Input) -> Result {
        let id = i.id("provider_id")?;
        let op = i.route.rsplit('/').next().ok_or_else(invalid)?;
        if !i.body.is_null() && !i.body.as_object().is_some_and(|o| o.is_empty())
            || i.query.keys().any(|k| {
                !matches!(
                    (op, k.as_str()),
                    ("status", "inspect" | "login_id") | ("cancel", "login_id")
                )
            })
        {
            return Err(invalid());
        }
        let nonce = i.query.get("login_id").map(String::as_str);
        if op == "cancel" {
            return self.cancel(id, nonce);
        }
        let inspect = i.flag("inspect")?;
        let _lease = if inspect {
            None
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

            _ => {}
        }
        if self.lock()?.flows.contains_key(&id) {
            return Err(busy());
        }
        let login = row.open()?;

        if op == "logout" {
            let revoked = self.remote.revoke(&row, &login).await.is_ok();
            db.run(true, move |c| row.save(c, None)).await?;
            return Ok(json!({"ok":true,"local_cleared":true,"remote_revoked":revoked}));
        }
        if op != "sync" {
            return Err(invalid());
        }
        let models = self.remote.models(&row, &login).await?;
        db.run(true, move |c| row.sync(c, models)).await
    }
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.isolated || !cfg!(windows) || !app.db.writable() {
        return Err(fail(403, "需要独立桌面资料库"));
    }
    app.trae.execute(&app.db, i).await
}
#[cfg(test)]
#[path = "trae_tests.rs"]
mod tests;
