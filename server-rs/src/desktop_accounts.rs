//! plan-20261217-kernel：协作账号只在当前桌面库内切换。CLI 登录不会写入日用工作区或共享凭据。
use crate::{
    App,
    codex_account::{self, Profile},
    input::Input,
    key_vault,
    roles::stamp,
    room_live::key,
    store::*,
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, oneshot};
use zeroize::Zeroizing;
pub const ROUTES: crate::kernel::Routes = &[
    ("POST", "/api/collaboration/accounts/login/start"),
    ("GET", "/api/collaboration/accounts/login/{login_id}"),
    (
        "POST",
        "/api/collaboration/accounts/login/{login_id}/cancel",
    ),
    ("POST", "/api/collaboration/accounts/{account_id}/activate"),
    ("POST", "/api/collaboration/accounts/{account_id}/refresh"),
    ("DELETE", "/api/collaboration/accounts/{account_id}"),
];
#[path="desktop_accounts_quota.rs"]
mod quota;
static SLOTS: Semaphore = Semaphore::const_new(3);
struct Entry {
    created: Instant,
    public: V,
    cancel: Option<oneshot::Sender<()>>,
}
#[derive(Clone, Default)]
pub struct Sessions(Arc<Mutex<HashMap<String, Entry>>>);
fn missing() -> Fault {
    fail(404, "登录请求不存在或已过期")
}
fn changed() -> Fault {
    fail(409, "账号或授权已变化，请重新读取")
}
pub(crate) fn reserve() -> Result<tokio::sync::SemaphorePermit<'static>> {
    SLOTS
        .try_acquire()
        .map_err(|_| fail(429, "协作授权服务繁忙，请稍后再试"))
}
impl Sessions {
    fn access<T>(&self, f: impl FnOnce(&mut HashMap<String, Entry>) -> Result<T>) -> Result<T> {
        let mut sessions = self.0.lock().map_err(|_| fail(503, "登录会话不可用"))?;
        sessions.retain(|_, v| v.created.elapsed() < Duration::from_secs(600));
        f(&mut sessions)
    }
    fn cancel(&self, id: &str) -> Result {
        self.access(|all|{
            let entry=all.get_mut(id).ok_or_else(missing)?;
            let tx=entry.cancel.take().ok_or_else(||fail(409,"登录已结束或正在保存，请重新核对"))?;
            entry.public=json!({"provider":entry.public["provider"],"login_id":id,"method":entry.public["method"],"status":"cancelled"});
            let _=tx.send(());
            Ok(json!(true))
        })
    }
}
async fn login(app: &App, mut input: Input) -> Result {
    let permit = reserve()?;
    // 通用校验错误会附上输入，授权请求只返回固定文案，避免缺字段时连带回显密钥。
    if !input.body.as_object().is_some_and(|o| {
        o.keys().all(|k| {
            matches!(
                k.as_str(),
                "provider" | "method" | "label" | "activate" | "api_key"
            )
        })
    }) {
        return Err(fail(422, "登录参数无效"));
    }
    let provider = input.body["provider"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    if provider != "codex" {
        return Err(fail(422, "此授权入口需要 Codex CLI"));
    }
    let invalid = |_: Fault| fail(422, "授权参数格式错误");
    let method = input
        .text("method")
        .map_err(invalid)?
        .unwrap_or("browser")
        .to_owned();
    let label = input
        .text("label")
        .map_err(invalid)?
        .unwrap_or("")
        .trim()
        .to_owned();
    if label.chars().any(char::is_control) || label.chars().count() > 120 {
        return Err(fail(422, "账号备注无效"));
    }
    let activate = input.boolean("activate").map_err(invalid)?.unwrap_or(false);
    let api_key = match input
        .body
        .as_object_mut()
        .and_then(|m| m.remove("api_key"))
        .unwrap_or(V::Null)
    {
        V::Null => None,
        V::String(s) if method == "api_key" => Some(Zeroizing::new(s)),
        _ => return Err(fail(422, "密钥格式不正确")),
    };
    let id = key()?;
    let db = app.db.clone();
    let parent = db.path.parent().ok_or_else(changed)?;
    let flow = codex_account::start(parent, &method, api_key.as_ref().map(|v| v.as_str())).await?;
    drop(api_key);
    let mut public = json!({"login_id":id,"method":method,"provider":provider,"status":"pending","needs_code":false});
    for (k, v) in flow.public.as_object().ok_or_else(changed)? {
        public[k] = v.clone();
    }
    let sessions = app.accounts.clone();
    let (tx, rx) = oneshot::channel();
    sessions.access(|all| {
        if all.len() >= 64 {
            return Err(fail(429, "短时间内登录请求过多"));
        }
        all.insert(
            id.clone(),
            Entry {
                created: Instant::now(),
                public: public.clone(),
                cancel: Some(tx),
            },
        );
        Ok(())
    })?;
    let mut closing = app.supervisor.subscribe();
    tokio::spawn(async move {
        let _permit = permit;
        let result = tokio::select! {
            _=rx=>return,
            _=closing.wait_for(|v|*v)=>return,
            result=tokio::time::timeout(Duration::from_secs(300),flow.complete())=>result,
        };
        // 取消和开始提交互斥。已确认取消后，不得接收迟到的成功登录。
        let claimed = sessions.access(|all| {
            all.get_mut(&id)
                .and_then(|e| e.cancel.take())
                .ok_or_else(missing)
        });
        if claimed.is_err() {
            return;
        }
        let account = match result {
            Ok(Ok(profile)) => db
                .run(true, move |c| store(c, &profile, &label, activate, None))
                .await
                .ok(),
            _ => None,
        };
        let _ = sessions.access(|all| {
            let e = all.get_mut(&id).ok_or_else(missing)?;
            e.public = json!({"login_id":id,"method":method,"provider":provider,"account":account,
                "status":if account.is_some(){"completed"}else{"failed"}});
            Ok(())
        });
    });
    Ok(public)
}

const TAG: &str = "desktop-v1";
fn context(id: i64, uid: &str) -> String {
    format!("chatcoder/collaboration/v1/{id}/{uid}")
}
pub(crate) fn store(
    c: &Connection,
    profile: &Profile,
    label: &str,
    activate: bool,
    expected: Option<&Stored>,
) -> Result {
    let now = stamp();
    let known=c.query_row("SELECT id,profile_dir FROM collaboration_accounts WHERE provider='codex' AND account_uid=?",
        [&profile.uid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?;
    if let Some(before) = expected {
        if before.uid != profile.uid
            || load(c, before.id).map_err(|e| if e.0.as_u16() == 404 { changed() } else { e })?
                != *before
        {
            return Err(changed());
        }
    }
    let id = if let Some((id, tag)) = known {
        if tag != TAG {
            return Err(fail(409, "旧账号快照未接管，请使用独立资料库"));
        }
        c.execute("UPDATE collaboration_accounts SET label=coalesce(nullif(?,''),label),email=?,plan_type=?,updated_at=? WHERE id=?",
           params![label,profile.email,profile.plan,now,id])?;
        id
    } else {
        c.execute("INSERT INTO collaboration_accounts(provider,account_uid,label,email,plan_type,profile_dir,is_active,created_at,updated_at)
            VALUES('codex',?,?,?,?,?,0,?,?)",params![profile.uid,label,profile.email,profile.plan,TAG,now,now])?;
        c.last_insert_rowid()
    };
    if activate {
        activate_account(c, id, now)?;
    }
    if profile.quota.is_object() {
        c.execute(
            "UPDATE collaboration_accounts SET quota=?,quota_updated_at=? WHERE id=?",
            params![profile.quota, now, id],
        )?;
    }
    let cipher = key_vault::wrap_profile(&context(id, &profile.uid), &profile.secret)?;
    c.execute("INSERT INTO collaboration_account_secrets(account_id,ciphertext) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET ciphertext=excluded.ciphertext",
        params![id,cipher.as_slice()])?;
    crate::collab::account_snapshot::one(c, id)
}
pub(crate) fn activate_account(c: &Connection, id: i64, now: i64) -> Result<()> {
    activate_account_before_write(c, id, now, || Ok(()))
}

pub(crate) fn activate_account_before_write(
    c: &Connection, id: i64, now: i64, admit: impl FnOnce() -> Result<()>,
) -> Result<()> {
    if c.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_accounts WHERE provider='codex' AND is_active AND profile_dir!=?)",[TAG],|r|r.get::<_,bool>(0))?{
            return Err(fail(409,"不能替换未托管的旧账号"));
        }
    admit()?;
    c.execute("UPDATE collaboration_accounts SET is_active=(id=?),updated_at=? WHERE provider='codex' AND profile_dir=? AND (is_active OR id=?)",params![id,now,TAG,id])?;
    Ok(())
}
#[derive(PartialEq, Clone)]
pub(crate) struct Stored {
    pub id: i64,
    pub uid: String,
    cipher: Vec<u8>,
    active: bool,
}
impl Stored {
    pub fn open(&self) -> Result<Zeroizing<Vec<u8>>> {
        key_vault::unwrap_profile(&context(self.id, &self.uid), &self.cipher)
    }
    pub fn verify(&self, c: &Connection) -> Result<()> {
        if load(c, self.id)? != *self {
            return Err(changed());
        }
        Ok(())
    }
}
pub(crate) fn active(c: &Connection) -> Result<Stored> {
    let mut q = c.prepare(
        "SELECT id FROM collaboration_accounts WHERE provider='codex' AND is_active LIMIT 2",
    )?;
    let ids = q
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if ids.len() != 1 {
        return Err(fail(409, "请在协作设置中选择一个已登录的 Codex 账号"));
    }
    load(c, ids[0])
}
pub(crate) fn load(c: &Connection, id: i64) -> Result<Stored> {
    c.query_row("SELECT a.account_uid,s.ciphertext,a.is_active FROM collaboration_accounts a JOIN collaboration_account_secrets s ON s.account_id=a.id
      WHERE a.id=? AND a.provider='codex' AND a.profile_dir=?",params![id,TAG],
      |r|Ok(Stored{id,uid:r.get(0)?,cipher:r.get(1)?,active:r.get(2)?})).optional()?.ok_or_else(||fail(404,"未找到此工作区托管的协作账号"))
}
fn remove(c: &Connection, id: i64) -> Result {
    let row = load(c, id)?;
    if row.active {
        return Err(fail(409, "请先切换到其他账号"));
    }
    c.execute(
        "DELETE FROM collaboration_account_secrets WHERE account_id=?",
        [id],
    )?;
    if c.execute(
        "DELETE FROM collaboration_accounts WHERE id=? AND NOT is_active",
        [id],
    )? != 1
    {
        return Err(changed());
    }
    Ok(json!(true))
}
fn record_codex_error(c: &Connection, id: i64, message: &str) -> Result<()> {
    let raw: Option<String> = c
        .query_row("SELECT quota FROM collaboration_accounts WHERE id=? AND provider='codex'", [id], |r| r.get(0))
        .optional()?
        .flatten();
    let mut data = raw
        .and_then(|s| serde_json::from_str::<V>(&s).ok())
        .filter(V::is_object)
        .unwrap_or_else(|| json!({}));
    data["quota_stale"] = json!(true);
    data["error"] = json!(crate::collab::account_snapshot::quota_error(message));
    if data.get("status").and_then(V::as_str).unwrap_or("").is_empty() {
        data["status"] = json!("error");
    }
    c.execute("UPDATE collaboration_accounts SET quota=?,updated_at=? WHERE id=?", params![data, stamp(), id])?;
    Ok(())
}
async fn inspect(db: &Db, id: i64, activate: bool) -> Result {
    let _slot = if activate{Some(reserve()?)}else{None};
    let (before, secret) = db
        .run_then(
            false,
            move |c| load(c, id),
            |row| {
                let secret = row.open()?;
                Ok::<_, Fault>((row, secret))
            },
        )
        .await??;
    let parent = db.path.parent().ok_or_else(changed)?;
    match codex_account::inspect(parent, &secret, !activate).await {
        Ok(profile) => db
            .run(true, move |c| store(c, &profile, "", activate, Some(&before)))
            .await,
        Err(err) => {
            let msg = err.1["message"].as_str().unwrap_or("Codex 额度刷新失败").to_owned();
            if activate {
                return db
                    .run(true, move |c| {
                        let _ = record_codex_error(c, id, &msg);
                        before.verify(c)?;
                        activate_account(c, id, stamp())?;
                        crate::collab::account_snapshot::one(c, id)
                    })
                    .await;
            }
            db.run(true, move |c| {before.verify(c)?;record_codex_error(c,id,&msg)}).await?;
            Err(err)
        }
    }
}
pub async fn refresh_all(app: &App, input: Input) -> Result {
    if !app.isolated || !cfg!(windows) || !app.db.writable() {
        return Err(fail(403, "需要可写的独立桌面资料库"));
    }
    quota::all(app,input).await
}
pub async fn handle(app: &App, input: Input) -> Result {
    if !app.isolated || !cfg!(windows) || !app.db.writable() {
        return Err(fail(403, "需要可写的独立桌面资料库"));
    }
    if input.route.ends_with("/refresh"){
        if !input.body.is_null()&&!input.body.as_object().is_some_and(|v|v.is_empty()){return Err(fail(422,"刷新额度不接受额外参数"));}
        let id=input.id("account_id")?;
        let row=app.db.run(false,move|c|crate::collab::account_snapshot::one(c,id)).await?;
        if row["refreshable"]!=true{return Err(fail(409,"该账号不支持额度刷新"));}
        return quota::one(app,id,row["provider"].as_str().unwrap_or("")).await;
    }
    if let Some(value)=app.antigravity.collaboration(&app.db,&input).await?{return Ok(value)}
    if input.route.ends_with("/start") {
        return login(app, input).await;
    }
    if !input.body.is_null() && !input.body.as_object().is_some_and(|o| o.is_empty()) {
        return Err(fail(422, "此操作不接受额外参数"));
    }
    if let Some(id) = input.ids.get("login_id") {
        if input.route.ends_with("/cancel") {
            return app.accounts.cancel(id);
        }
        return app
            .accounts
            .access(|all| all.get(id).map(|e| e.public.clone()).ok_or_else(missing));
    }
    let id = input.id("account_id")?;
    if input.method == "DELETE" {
        return app.db.run(true, move |c| remove(c, id)).await;
    }
    inspect(&app.db, id, input.route.ends_with("/activate")).await
}


#[cfg(test)]
mod account_activation_room_admission_tests {
    use super::*;

    #[test]
    fn activation_checks_existing_ownership_then_calls_room_gate_before_update() {
        use std::cell::Cell;
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE collaboration_accounts(id INTEGER PRIMARY KEY,provider TEXT,is_active INTEGER,profile_dir TEXT,updated_at INTEGER);").unwrap();
        c.execute("INSERT INTO collaboration_accounts VALUES(1,'codex',1,'unmanaged‑fixture',0),(2,'codex',0,?1,0)", [TAG]).unwrap();
        let entered = Cell::new(false);
        let result = activate_account_before_write(&c, 2, 1, || { entered.set(true); Err(fail(503, "fixture")) });
        assert_eq!(result.unwrap_err().0.as_u16(), 409);
        assert!(!entered.get());

        c.execute("UPDATE collaboration_accounts SET profile_dir=? WHERE id=1", [TAG]).unwrap();
        let result = activate_account_before_write(&c, 2, 1, || { entered.set(true); Err(fail(503, "fixture")) });
        assert_eq!(result.unwrap_err().0.as_u16(), 503);
        assert!(entered.get());
        let before: i64 = c.query_row("SELECT id FROM collaboration_accounts WHERE is_active", [], |r| r.get(0)).unwrap();
        assert_eq!(before, 1);
        activate_account(&c, 2, 1).unwrap();
        let after: i64 = c.query_row("SELECT id FROM collaboration_accounts WHERE is_active", [], |r| r.get(0)).unwrap();
        assert_eq!(after, 2);
    }
}

#[cfg(test)]
#[test]
fn quota_private_errors_are_scrubbed_before_persistence() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE collaboration_accounts(id INTEGER PRIMARY KEY,provider TEXT,account_uid TEXT,quota TEXT,updated_at INTEGER);").unwrap();
    c.execute("INSERT INTO collaboration_accounts VALUES(1,?,'mock-local',?,0)",
        params!["codex", json!({"credits":{"balance":0},"quota_last_success_at":900,"status":"low"})]).unwrap();
    record_codex_error(&c,1,r#"HTTP 429：{"error":{"message":"稍后重试"},"sensitive":"mock-private-old"}"#).unwrap();
    let raw: String = c.query_row("SELECT quota FROM collaboration_accounts WHERE id=1",[],|r| r.get(0)).unwrap();
    assert!(!raw.contains("mock-private"));
    let item: V = serde_json::from_str(&raw).unwrap();
    assert_eq!(item["error"],"HTTP 429：稍后重试");
    assert_eq!(item["quota_stale"],true);
    assert_eq!(item["credits"]["balance"],0);
    assert_eq!(item["quota_last_success_at"],900);
    assert_eq!(item["status"],"low");
}
