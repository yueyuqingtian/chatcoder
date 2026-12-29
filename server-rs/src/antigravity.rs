//! plan-20261217-kernel：协作手动授权和供应商登录各自持有挑战，禁止互相提交授权码。
use crate::{App, input::Input, oauth_loopback::Callback, room_live::key, store::*};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;
#[path = "antigravity_store.rs"]
mod storage;
#[path = "antigravity_wire.rs"]
mod wire;
use storage::Source;
pub use storage::{create, remove};

pub fn resolve_send(c: &Connection, provider_id: i64) -> Result<crate::external_dispatch::ExternalAuth> {
    let src = storage::read(c, provider_id)?;
    let login = src.open()?;
    login.valid()?;
    Ok(crate::external_dispatch::ExternalAuth::Antigravity {
        base_url: wire::GATEWAY.to_owned(),
        token: zeroize::Zeroizing::new(login.bearer().to_owned()),
        project: login.project,
    })
}
pub const ROUTES: crate::kernel::Routes = &[
    (
        "POST",
        "/api/providers/{provider_id}/antigravity/login/start",
    ),
    (
        "POST",
        "/api/providers/{provider_id}/antigravity/login/cancel",
    ),
    (
        "GET",
        "/api/providers/{provider_id}/antigravity/login/status",
    ),
    ("POST", "/api/providers/{provider_id}/antigravity/logout"),
    ("POST", "/api/providers/{provider_id}/antigravity/sync"),
    ("GET", "/api/providers/{provider_id}/antigravity/quota"),
    (
        "POST",
        "/api/providers/{provider_id}/antigravity/login/import",
    ),
    (
        "POST",
        "/api/collaboration/accounts/login/{login_id}/complete",
    ),
];
fn invalid() -> Fault {
    fail(422, "授权资料格式不正确，请检查有效期与登录方式")
}
fn changed() -> Fault {
    fail(409, "登录请求或账号已变化，请重新核对")
}
fn bad() -> Fault {
    fail(502, "未取得可核对的 Antigravity 回执")
}
fn missing() -> Fault {
    fail(404, "登录请求不存在或已结束")
}

#[derive(Clone)]
enum Target {
    Supplier(Source),
    Collaboration {
        manual: bool,
        label: String,
        active: bool,
    },
}
impl Target {
    fn id(&self) -> Option<i64> {
        match self {
            Self::Supplier(s) => Some(s.id),
            _ => None,
        }
    }
    fn manual(&self) -> bool {
        matches!(self, Self::Collaboration { manual: true, .. })
    }
}
struct Flow {
    target: Target,
    callback: Option<Callback>,
    url: String,
    end: Instant,
}
impl Flow {
    fn pending(&self, id: &str) -> V {
        json!({"ok":true,"login_id":id,"provider":"antigravity","provider_id":self.target.id(),"status":"pending",
            "method":if self.target.manual(){"no_browser"}else{"browser"},"needs_code":self.target.manual(),"auth_url":self.url,
            "expires_in":self.end.saturating_duration_since(Instant::now()).as_secs()})
    }
}
#[derive(Default, Clone)]
pub struct Accounts {
    flows: Arc<Mutex<HashMap<String, Flow>>>,
    remote: wire::Remote,
}
struct Exchange(Accounts, String);
impl Drop for Exchange {
    fn drop(&mut self) {
        if let Ok(mut map) = self.0.flows.lock() {
            map.remove(&self.1);
        }
    }
}
impl Accounts {
    pub fn available(&self) -> bool {
        cfg!(windows) && self.remote.config().is_ok()
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, HashMap<String, Flow>>> {
        let mut map = self
            .flows
            .lock()
            .map_err(|_| fail(503, "授权服务暂时不可用"))?;
        map.retain(|_, flow| flow.end > Instant::now());
        Ok(map)
    }
    async fn start(&self, target: Target) -> Result {
        let cfg = self.remote.config()?;
        let cb = Callback::ipv4("/callback", 300).await?;
        let url = cfg.url(&cb)?;
        let mut map = self.lock()?;
        if map.len() >= 6 {
            return Err(fail(429, "同时登录请求过多"));
        }
        if map.values().any(|f| f.target.id() == target.id()) {
            return Err(fail(409, "此入口已经在等待授权"));
        }
        let id = key()?;
        let flow = Flow {
            target,
            callback: Some(cb),
            url,
            end: Instant::now() + Duration::from_secs(300),
        };
        let result = flow.pending(&id);
        map.insert(id, flow);
        Ok(result)
    }
    fn cancel(&self, id: &str, pid: Option<i64>) -> Result {
        let mut map = self.lock()?;
        if !map.get(id).is_some_and(|f| f.target.id() == pid) {
            return Err(missing());
        }
        map.remove(id);
        Ok(if pid.is_some() {
            json!({"ok":true,"status":"cancelled"})
        } else {
            json!(true)
        })
    }
    async fn poll(
        &self,
        db: &Db,
        id: &str,
        pid: Option<i64>,
        manual: Option<Zeroizing<String>>,
        inspect: bool,
    ) -> Result {
        let (target, mut cb) = {
            let mut map = self.lock()?;
            let flow = map
                .get_mut(id)
                .filter(|f| f.target.id() == pid)
                .ok_or_else(missing)?;
            if manual.is_some() && !flow.target.manual() {
                return Err(invalid());
            }
            if inspect && manual.is_some() {
                return Err(invalid());
            }
            let Some(cb) = flow.callback.as_ref() else {
                if inspect || manual.is_some() {
                    return Err(changed());
                }
                return Ok(flow.pending(id));
            };
            if inspect || manual.is_none() && !cb.ready() {
                return Ok(flow.pending(id));
            }
            (
                flow.target.clone(),
                flow.callback.take().ok_or_else(changed)?,
            )
        };
        let _guard = Exchange(self.clone(), id.into());
        let code = match manual {
            Some(s) if s.starts_with("http://") => {
                let uri = reqwest::Url::parse(&s).map_err(|_| invalid())?;
                if !s.starts_with(&(cb.uri.clone() + "?")) || uri.fragment().is_some() {
                    return Err(invalid());
                }
                let select = |name: &str| {
                    let mut items = uri.query_pairs().filter(|(k, _)| k == name);
                    let item = items.next().ok_or_else(invalid)?.1.into_owned();
                    if items.next().is_some() {
                        return Err(invalid());
                    }
                    Ok(item)
                };
                if select("state")? != cb.state {
                    return Err(invalid());
                }
                Zeroizing::new(select("code")?)
            }
            Some(s) => s,
            None => cb.code().await?,
        };
        if code.is_empty()
            || code.len() > 4096
            || !code.bytes().all(|b| b.is_ascii_graphic())
            || code.contains("://")
        {
            return Err(invalid());
        }
        let login = self.remote.exchange(&cb, &code).await?;
        if self.lock()?.remove(id).is_none() {
            return Err(changed());
        }
        match target {
            Target::Supplier(row) => db.run(true, move |c| row.save(c, Some(login))).await,
            Target::Collaboration {
                label,
                active,
                manual,
            } => {
                let account = db
                    .run(true, move |c| storage::register(c, login, label, active))
                    .await?;
                Ok(
                    json!({"provider":"antigravity","login_id":id,"status":"completed","account":account,
                    "method":if manual{"no_browser"}else{"browser"}}),
                )
            }
        }
    }
    async fn execute(&self, db: &Db, mut i: Input) -> Result {
        if i.route.ends_with("/complete") {
            if !i.body.as_object().is_some_and(|o| o.len() == 1) || !i.query.is_empty() {
                return Err(invalid());
            }
            let V::String(code) = i.body["code"].take() else {
                return Err(invalid());
            };
            return self
                .poll(
                    db,
                    i.ids.get("login_id").ok_or_else(missing)?,
                    None,
                    Some(Zeroizing::new(code)),
                    false,
                )
                .await;
        }
        let pid = i.id("provider_id")?;
        let op = i.route.rsplit('/').next().ok_or_else(invalid)?;
        if op != "import" && !i.body.is_null() && !i.body.as_object().is_some_and(|o| o.is_empty())
        {
            return Err(invalid());
        }
        if i.query.keys().any(|k| {
            !matches!(
                (op, k.as_str()),
                ("quota", "force") | ("status", "login_id" | "inspect") | ("cancel", "login_id")
            )
        }) {
            return Err(invalid());
        }
        let nonce = i.query.get("login_id");
        let row = db.run(false, move |c| storage::read(c, pid)).await?;
        let current = self
            .lock()?
            .iter()
            .find(|(_, f)| f.target.id() == Some(pid))
            .map(|(k, _)| k.clone());
        if nonce.is_some() && nonce != current.as_ref() {
            return Err(changed());
        }
        if op == "cancel" {
            return self.cancel(&current.ok_or_else(missing)?, Some(pid));
        }
        if op == "status" {
            let inspect = i.flag("inspect")?;
            if inspect && nonce.is_none() {
                return Err(invalid());
            }
            if let Some(id) = current {
                if !self
                    .lock()?
                    .get(&id)
                    .is_some_and(|f| matches!(&f.target,Target::Supplier(s) if *s==row))
                {
                    return Err(changed());
                }
                return self.poll(db, &id, Some(pid), None, inspect).await;
            }
            return row.status();
        }
        if current.is_some() {
            return Err(changed());
        }
        match op {
            "start" => self.start(Target::Supplier(row)).await,
            "import" => {
                let login = self.remote.import(i.body).await?;
                db.run(true, move |c| row.save(c, Some(login))).await
            }
            "logout" => db.run(true, move |c| row.save(c, None)).await,
            "sync" => {
                let (models, renewed) = self.remote.models_with_refresh(&row.open()?).await?;
                db.run(true, move |c| {
                    if let Some(login) = renewed {
                        row.save(c, Some(login))?;
                        return storage::read(c, row.id)?.sync(c, models);
                    }
                    row.sync(c, models)
                })
                .await
            }
            "quota" => {
                i.flag("force")?;
                let (result, renewed) = self.remote.quota_with_refresh(&row.open()?).await?;
                db.run(renewed.is_some(), move |c| {
                    if let Some(login) = renewed {
                        row.save(c, Some(login))?;
                        return Ok(());
                    }
                    row.verify(c)
                })
                .await?;
                Ok(result)
            }
            _ => Err(missing()),
        }
    }
    pub async fn collaboration(&self, db: &Db, i: &Input) -> Result<Option<V>> {
        if i.route.ends_with("/start") {
            if i.body["provider"] != "antigravity" {
                return Ok(None);
            }
            if !i.body.as_object().is_some_and(|o| {
                o.keys()
                    .all(|k| matches!(k.as_str(), "method" | "label" | "activate" | "provider"))
            }) {
                return Err(invalid());
            }
            let label = i
                .text("label")
                .map_err(|_| invalid())?
                .unwrap_or_default()
                .trim();
            let active = i
                .boolean("activate")
                .map_err(|_| invalid())?
                .unwrap_or(false);
            if label.chars().count() > 120 || label.chars().any(char::is_control) {
                return Err(invalid());
            }
            let manual = match i.text("method").map_err(|_| invalid())? {
                Some("browser") | None => false,
                Some("no_browser") => true,
                _ => return Err(invalid()),
            };
            return self
                .start(Target::Collaboration {
                    manual,
                    label: label.into(),
                    active,
                })
                .await
                .map(Some);
        }
        if let Some(id) = i.ids.get("login_id") {
            if !self
                .lock()?
                .get(id)
                .is_some_and(|f| f.target.id().is_none())
            {
                return Ok(None);
            }
            if !i.body.is_null() && !i.body.as_object().is_some_and(|o| o.is_empty()) {
                return Err(invalid());
            }
            if i.route.ends_with("/cancel") {
                return self.cancel(id, None).map(Some);
            }
            return self
                .poll(db, id, None, None, i.flag("inspect")?)
                .await
                .map(Some);
        }
        let id = i.id("account_id")?;
        let managed = db.run(false, move |c| storage::account(c, id)).await?;
        if managed.is_none() {
            let any = db.run(false, move |c| storage::any_row(c, id)).await?;
            let Some((uid, email, tag, _)) = any else {
                return Ok(None);
            };
            if !i.body.is_null() && !i.body.as_object().is_some_and(|o| o.is_empty()) {
                return Err(invalid());
            }
            if i.method == "DELETE" {
                return db.run(true, move |c| storage::remove_cli_row(c, id)).await.map(Some);
            }
            if tag!="agy-cli-v1"{return Err(fail(409,"此账号未由当前桌面托管，请重新登录"));}
            if i.route.ends_with("/activate"){
                return Err(fail(409,"本机 agy 账号跟随 CLI 登录，请在终端切换账号"));
            }
            if i.route.ends_with("/refresh") {
                let expected = (!email.trim().is_empty()).then_some(email.as_str());
                match crate::agy_cli::usage::fetch(expected).await {
                    Ok(cli) => {
                        return db
                            .run(true, move |c| {
                                if !storage::any_row(c,id)?.is_some_and(|v|v.0==uid&&v.1==email&&v.2=="agy-cli-v1"){return Err(changed());}
                                storage::save_cli_quota_for_id(c, id, &cli)
                            })
                            .await
                            .map(Some);
                    }
                    Err(e) => {
                        let msg = e.1["message"].as_str().unwrap_or("Antigravity 额度刷新失败").to_owned();
                        db.run(true, move |c| {
                            if !storage::any_row(c,id)?.is_some_and(|v|v.0==uid&&v.1==email&&v.2=="agy-cli-v1"){return Err(changed());}
                            storage::record_error_by_id(c, id, &msg)
                        }).await?;
                        return Err(e);
                    }
                }
            }
            return Ok(None);
        }
        let row = managed.unwrap();
        if !i.body.is_null() && !i.body.as_object().is_some_and(|o| o.is_empty()) {
            return Err(invalid());
        }
        if i.method == "DELETE" {
            return db.run(true, move |c| row.remove(c)).await.map(Some);
        }
        let activate = i.route.ends_with("/activate");
        let _permit = if activate {Some(crate::desktop_accounts::reserve()?)}else{None};
        let login = row.open()?;
        let fetched = match self.remote.quota_with_refresh(&login).await {
            Ok((q, renewed)) => Ok((q, renewed)),
            Err(primary_err) => {
                if crate::agy_cli::available() && !login.email.is_empty() {
                    match crate::agy_cli::usage::fetch(Some(&login.email)).await {
                        Ok(cli) => Ok((cli.quota, None)),
                        Err(_) => Err(primary_err),
                    }
                } else {
                    Err(primary_err)
                }
            }
        };
        match fetched {
            Ok((quota, renewed)) => db
                .run(true, move |c| {
                    row.verify(c)?;
                    if let Some(updated_login) = renewed {
                        row.update_login(c, &updated_login)?;
                    }
                    let latest = storage::account(c, id)?.ok_or_else(changed)?;
                    latest.update(c, quota, activate)
                })
                .await
                .map(Some),
            Err(err) => {
                let msg = err.1["message"].as_str().unwrap_or("Antigravity 额度刷新失败").to_owned();
                if activate {
                    // plan-r0108-1：切号不应被远端额度暂不可达卡死；先记录旧额度失效并完成切换。
                    return db
                        .run(true, move |c| {
                            let _ = storage::record_error_by_id(c, id, &msg);
                            row.activate_only(c)
                        })
                        .await
                        .map(Some);
                }
                db.run(true, move |c| {row.verify(c)?;storage::record_error_by_id(c,id,&msg)}).await?;
                Err(err)
            }
        }
    }
    pub(crate) async fn discover_cli(&self,db:&Db)->Result{
        let cli=crate::agy_cli::usage::fetch(None).await?;
        db.run(true,move|c|storage::upsert_local_cli_quota(c,&cli)).await
    }
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.isolated || !cfg!(windows) || !app.db.writable() {
        return Err(fail(403, "需要独立桌面资料库"));
    }
    app.antigravity.execute(&app.db, i).await
}
#[cfg(test)]
#[path = "antigravity_tests.rs"]
mod tests;
