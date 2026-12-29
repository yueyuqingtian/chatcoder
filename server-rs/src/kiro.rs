//! plan-20261217-kernel：独立桌面只接受用户明确选择的一份短期登录资料，不查找系统登录缓存。
use crate::{App, input::Input, key_vault, room_live::key, store::*};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
#[path = "kiro_wire.rs"]
mod wire;
use wire::{Login, Remote};

pub const ROUTES: crate::kernel::Routes = &[
    ("POST", "/api/providers/{provider_id}/kiro/login/start"),
    ("POST", "/api/providers/{provider_id}/kiro/login/cancel"),
    ("GET", "/api/providers/{provider_id}/kiro/login/status"),
    ("POST", "/api/providers/{provider_id}/kiro/logout"),
    ("POST", "/api/providers/{provider_id}/kiro/sync"),
    ("GET", "/api/providers/{provider_id}/kiro/quota"),
];
const MODELS: [(&str, i64); 8] = [
    ("claude-opus-5.5", 1_000_000),
    ("claude-sonnet-5.5", 1_000_000),
    ("claude-opus-4.7", 1_000_000),
    ("claude-opus-4.6", 1_000_000),
    ("claude-opus-4.5", 1_000_000),
    ("claude-sonnet-4.6", 200_000),
    ("claude-sonnet-4.5", 200_000),
    ("claude-haiku-4.5", 200_000),
];

fn changed() -> Fault {
    fail(409, "供应商或登录资料已变化，请刷新后再试")
}
fn unauth() -> Fault {
    fail(401, "请先导入有效的 Kiro 登录资料")
}
fn unavailable() -> Fault {
    fail(503, "Kiro 登录服务暂时不可用")
}
fn legacy() -> Fault {
    fail(
        409,
        "原有账号或代理设置无法安全复用，请另建独立的 Kiro 供应商",
    )
}

#[derive(Clone, PartialEq)]
struct Snapshot {
    id: i64,
    region: String,
    binding: String,
    cipher: Option<String>,
}
impl Snapshot {
    fn context(&self) -> String {
        format!(
            "chatcoder:kiro:v1:{}:{}:{}",
            self.id, self.binding, self.region
        )
    }
    fn open(&self) -> Result<Login> {
        let s = self.cipher.as_ref().ok_or_else(unauth)?;
        let enc = STANDARD
            .decode(
                s.strip_prefix("cckiro1:")
                    .filter(|s| s.len() < 65536)
                    .ok_or_else(changed)?,
            )
            .map_err(|_| changed())?;
        let login = Login::decode(&key_vault::unwrap_profile(&self.context(), &enc)?)?;
        if login.region != self.region {
            return Err(changed());
        }
        Ok(login)
    }
    fn verify(&self, c: &Connection) -> Result<()> {
        if read(c, self.id)? != *self {
            return Err(changed());
        }
        Ok(())
    }
}
fn read(c: &Connection, id: i64) -> Result<Snapshot> {
    let (fmt,base,compatible,status):(String,String,bool,Option<String>)=c.query_row(
        "SELECT api_format,coalesce(base_url,''),coalesce(api_key,'')='' AND coalesce(proxy_url,'')='' AND proxy_mode='direct'
         AND NOT EXISTS(SELECT 1 FROM provider_credentials WHERE provider_id=?1),auth_status FROM providers WHERE id=?1",
         [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?.ok_or_else(||fail(404,"供应商不存在"))?;
    if fmt != "kiro" {
        return Err(fail(400, "该供应商不是 Kiro 类型"));
    }
    if !compatible {
        return Err(legacy());
    }
    let region = wire::region(&base)?.to_owned();
    let (count, binding, cipher, ok): (i64, Option<String>, Option<String>, Option<bool>) = c
        .query_row(
        "SELECT count(*),catalog,access_token,auth_method='cc-import-v1' AND credential_id IS NULL
        AND refresh_token IS NULL AND region=?2 FROM kiro_auth WHERE provider_id=?1",
        params![id, &region],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    if count != 1
        || ok != Some(true)
        || status.as_deref() != cipher.as_ref().map(|_| "logged_in")
        || cipher.as_ref().is_some_and(|s| !s.starts_with("cckiro1:"))
    {
        return Err(legacy());
    }
    let binding = binding
        .and_then(|s| serde_json::from_str::<String>(&s).ok())
        .filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(legacy)?;
    Ok(Snapshot {
        id,
        region,
        binding,
        cipher,
    })
}
pub fn create(c: &Connection, id: i64, url: &str) -> Result<()> {
    let region = wire::region(url)?;
    c.execute("INSERT INTO kiro_auth(provider_id,auth_method,catalog,region) VALUES(?,'cc-import-v1',?,?)",
        params![id,json!(key()?),region])?;
    read(c, id)?;
    Ok(())
}
pub fn remove(c: &Connection, id: i64) -> Result<()> {
    if read(c, id)?.cipher.is_some() {
        return Err(fail(409, "请先退出 Kiro 登录"));
    }
    c.execute("DELETE FROM kiro_auth WHERE provider_id=?", [id])?;
    Ok(())
}

pub fn resolve_send(c: &Connection, provider_id: i64) -> Result<crate::external_dispatch::ExternalAuth> {
    let snap = read(c, provider_id)?;
    let login = snap.open()?;
    login.valid()?;
    Ok(crate::external_dispatch::ExternalAuth::Kiro {
        region: login.region,
        token: login.token,
        profile_arn: login.profile,
    })
}
fn status(login: &Login) -> V {
    json!({"status":"logged_in","region":login.region,"expires_at":login.expires,
           "account":{"label":format!("Kiro · {}",login.region)}})
}
fn write(c: &Connection, old: &Snapshot, login: Option<&Login>) -> Result {
    old.verify(c)?;
    let mut next = old.clone();
    next.binding = key()?;
    let (cipher, expires, label, result) = if let Some(s) = login {
        s.valid()?;
        let data = key_vault::wrap_profile(&next.context(), &s.encode())?;
        (
            Some(format!("cckiro1:{}", STANDARD.encode(&*data))),
            Some(&s.expires),
            Some(format!("Kiro · {}", s.region)),
            status(s),
        )
    } else {
        if old.cipher.is_none() {
            return Err(unauth());
        }
        (None, None, None, json!({"ok":true}))
    };
    c.execute("UPDATE kiro_auth SET catalog=?,access_token=?,expires_at=?,updated_at=CURRENT_TIMESTAMP WHERE provider_id=?",
       params![json!(next.binding),cipher,expires,old.id])?;
    c.execute(
        "UPDATE providers SET auth_status=?,account_label=? WHERE id=?",
        params![login.map(|_| "logged_in"), label, old.id],
    )?;
    Ok(result)
}
fn sync(c: &Connection, id: i64) -> Result {
    let account = read(c, id)?;
    account.open()?;
    let mut entries = Vec::new();
    for (name, context) in MODELS {
        let meta = json!({"model_id":name,"vendor":"anthropic"});
        let n = c.execute(
            "UPDATE models SET provider='kiro',kiro_meta=json_patch(coalesce(kiro_meta,'{}'),?),
            context_window=CASE WHEN context_window>0 THEN context_window ELSE ? END
            WHERE provider_id=? AND name=? AND api_format='kiro' AND coalesce(api_key,'')=''",
            params![meta, context, id, name],
        )?;
        let count: i64 = c.query_row(
            "SELECT count(*) FROM models WHERE name=? AND provider_id=?",
            params![name, id],
            |r| r.get(0),
        )?;
        if count != n as i64 || n > 1 {
            return Err(fail(409, "模型存在重名或独立配置，未调整原清单"));
        }
        if n == 0 {
            c.execute("INSERT INTO models(tenant_id,provider_id,name,provider,intelligence_level,context_window,source_type,is_active,
            is_multimodal,api_format,reasoning_efforts,kiro_meta) VALUES(1,?,?,'kiro',2,?,'byok',1,1,'kiro',?,?)",
            params![id,name,context,json!(["low","medium","high","max"]),meta])?;
        }
        entries.push(json!({"name":name,"model_id":name}));
    }
    Ok(json!({"synced":entries.len(),"models":entries}))
}

#[derive(Default)]
struct InFlight {
    logins: HashMap<i64, Option<oneshot::Sender<()>>>,
    cache: HashMap<i64, (String, Instant, V)>,
}
#[derive(Default, Clone)]
pub struct Accounts {
    inner: Arc<Mutex<InFlight>>,
    remote: Remote,
}
struct Guard(Accounts, i64);
impl Drop for Guard {
    fn drop(&mut self) {
        if let Ok(mut all) = self.0.inner.lock() {
            all.logins.remove(&self.1);
        }
    }
}
impl Accounts {
    fn begin(&self, id: i64) -> Result<(Guard, oneshot::Receiver<()>)> {
        let mut all = self.inner.lock().map_err(|_| unavailable())?;
        if all.logins.contains_key(&id) {
            return Err(fail(409, "该供应商正在验证登录资料"));
        }
        if all.logins.len() >= 4 {
            return Err(fail(429, "请稍后再导入登录资料"));
        }
        let (tx, rx) = oneshot::channel();
        all.logins.insert(id, Some(tx));
        Ok((Guard(self.clone(), id), rx))
    }
    fn cancel(&self, id: i64) -> Result {
        let mut all = self.inner.lock().map_err(|_| unavailable())?;
        let tx = all
            .logins
            .get_mut(&id)
            .and_then(Option::take)
            .ok_or_else(changed)?;
        tx.send(()).map_err(|_| changed())?;
        Ok(json!({"ok":true,"status":"cancelled"}))
    }
    async fn import(&self, db: &Db, row: Snapshot, body: V) -> Result {
        let id = row.id;
        let login = Login::parse(body)?;
        if row.region != login.region {
            return Err(fail(422, "登录资料与供应商区域不一致"));
        }
        let (guard, stop) = self.begin(id)?;
        tokio::select! {
            biased;
            _=stop=>return Ok(json!({"status":"cancelled"})),
            response=self.remote.quota(&login)=>{response?;}
        }
        // 校验和提交之间的取消也必须有效。进入事务后不再声称可以中断。
        if self
            .inner
            .lock()
            .map_err(|_| unavailable())?
            .logins
            .get_mut(&id)
            .and_then(Option::take)
            .is_none()
        {
            return Ok(json!({"status":"cancelled"}));
        }
        db.run(true, move |c| {
            let _guard = guard;
            write(c, &row, Some(&login))
        })
        .await
    }
    async fn quota(&self, db: &Db, row: Snapshot, force: bool) -> Result {
        let login = row.open()?;
        if !force {
            let all = self.inner.lock().map_err(|_| unavailable())?;
            if let Some((key, time, result)) = all.cache.get(&row.id)
                && key == &row.binding
                && time.elapsed() < Duration::from_secs(10)
            {
                return Ok(result.clone());
            }
        }
        let result = self.remote.quota(&login).await?;
        login.valid()?;
        let check = row.clone();
        db.run(false, move |c| check.verify(c)).await?;
        let mut all = self.inner.lock().map_err(|_| unavailable())?;
        all.cache
            .retain(|_, (_, at, _)| at.elapsed() < Duration::from_secs(10));
        if all.cache.len() < 64 {
            all.cache
                .insert(row.id, (row.binding, Instant::now(), result.clone()));
        }
        Ok(result)
    }
    async fn execute(&self, db: &Db, i: Input) -> Result {
        let id = i.id("provider_id")?;
        if !i.route.ends_with("/start")
            && !i.body.is_null()
            && !i.body.as_object().is_some_and(|o| o.is_empty())
        {
            return Err(fail(422, "此操作不接受额外参数"));
        }
        if i.route.ends_with("/sync") {
            return db.run(true, move |c| sync(c, id)).await;
        }
        let row = db.run(false, move |c| read(c, id)).await?;
        match i.route.rsplit('/').next() {
            Some("start") => self.import(db, row, i.body).await,
            Some("cancel") => self.cancel(id),
            Some("status") => {
                if self
                    .inner
                    .lock()
                    .map_err(|_| unavailable())?
                    .logins
                    .contains_key(&id)
                {
                    return Ok(json!({"status":"pending"}));
                }
                if row.cipher.is_none() {
                    return Ok(json!({"status":"pending"}));
                }
                match row.open() {
                    Ok(login) => Ok(status(&login)),
                    Err(Fault(s, _)) if s.as_u16() == 401 => Ok(json!({"status":"expired"})),
                    Err(e) => Err(e),
                }
            }
            Some("logout") => {
                let result = db.run(true, move |c| write(c, &row, None)).await?;
                self.inner
                    .lock()
                    .map_err(|_| unavailable())?
                    .cache
                    .remove(&id);
                Ok(result)
            }
            Some("quota") => self.quota(db, row, i.flag("force")?).await,
            _ => Err(fail(404, "该操作不可用")),
        }
    }
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.isolated || !cfg!(windows) || !app.db.writable() {
        return Err(fail(403, "需要独立桌面资料库"));
    }
    app.kiro.execute(&app.db, i).await
}
#[cfg(test)]
#[path = "kiro_tests.rs"]
mod tests;
