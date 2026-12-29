//! plan-20261217-kernel：供应商和协作即使为相同 Google 身份也不共享授权，密文绑定用途、账号及记录。
use super::{
    changed,
    wire::{GATEWAY, Login},
};
use crate::{collab::account_snapshot, roles::stamp, room_live::key, store::*};
use base64::{Engine, engine::general_purpose::STANDARD};
const TAG: &str = "desktop-ag-v1";

#[derive(Clone, PartialEq)]
pub struct Source {
    pub id: i64,
    binding: String,
    cipher: Option<String>,
}
pub fn create(c: &Connection, id: i64) -> Result<()> {
    c.execute(
        "INSERT INTO antigravity_auth(provider_id,auth_kind,catalog) VALUES(?,'ccag1',?)",
        params![id, json!(key()?)],
    )?;
    read(c, id)?;
    Ok(())
}
pub fn read(c: &Connection, id: i64) -> Result<Source> {
    // plan-r0108-1：允许配置了全局/自定义代理的 Antigravity 供应商查询与同步（不再因 proxy_mode!='direct' 报 409）。
    let (ok,auth):(bool,Option<String>)=c.query_row("SELECT api_format='antigravity' AND coalesce(base_url,'')=?2 AND proxy_mode IN ('direct','global','custom')
        AND coalesce(api_key,'')='' AND NOT EXISTS(SELECT 1 FROM provider_credentials WHERE provider_id=?1),auth_status FROM providers WHERE id=?1",
        params![id,GATEWAY],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or_else(||fail(404,"供应商不存在"))?;
    if !ok {
        return Err(changed());
    }
    let (n,marker,cipher,valid):(i64,Option<String>,Option<String>,Option<bool>)=c.query_row("SELECT count(*),catalog,access_token,
        credential_id IS NULL AND auth_kind='ccag1' AND refresh_token IS NULL AND id_token IS NULL AND account IS NULL FROM antigravity_auth WHERE provider_id=?",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
    if n != 1
        || valid != Some(true)
        || auth.as_deref() != cipher.as_ref().map(|_| "logged_in")
        || cipher
            .as_ref()
            .is_some_and(|s| !s.starts_with("ccag1:") || s.len() > 65536)
    {
        return Err(changed());
    }
    let binding = marker
        .and_then(|s| serde_json::from_str::<String>(&s).ok())
        .filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(changed)?;
    Ok(Source {
        id,
        binding,
        cipher,
    })
}
pub fn remove(c: &Connection, id: i64) -> Result<()> {
    if read(c, id)?.cipher.is_some() {
        return Err(fail(409, "请先退出 Antigravity 登录"));
    }
    c.execute("DELETE FROM antigravity_auth WHERE provider_id=?", [id])?;
    Ok(())
}
fn context(id: i64, binding: &str) -> String {
    format!("chatcoder:ag:provider:v1:{id}:{binding}")
}
impl Source {
    pub fn verify(&self, c: &Connection) -> Result<()> {
        if read(c, self.id)? != *self {
            return Err(changed());
        }
        Ok(())
    }
    pub fn open(&self) -> Result<Login> {
        let raw = self
            .cipher
            .as_ref()
            .ok_or_else(|| fail(401, "请先登录 Antigravity"))?;
        let bytes = STANDARD
            .decode(raw.strip_prefix("ccag1:").ok_or_else(changed)?)
            .map_err(|_| changed())?;
        Login::open(&context(self.id, &self.binding), &bytes)
    }
    pub fn status(&self) -> Result {
        if self.cipher.is_none() {
            return Ok(json!({"status":"idle"}));
        }
        match self.open() {
            Ok(v) => Ok(
                json!({"status":"success","ok":true,"account":if v.email.is_empty(){"导入的登录资料"}else{&v.email},
                "project":v.project,"tier":v.tier,"expires":v.expires}),
            ),
            Err(Fault(s, _)) if s.as_u16() == 401 => Ok(json!({"status":"expired"})),
            Err(e) => Err(e),
        }
    }
    pub fn save(&self, c: &Connection, login: Option<Login>) -> Result {
        self.verify(c)?;
        let marker = key()?;
        let (cipher, label, project, tier) = if let Some(v) = login {
            let secret = v.seal(&context(self.id, &marker))?;
            (
                Some(format!("ccag1:{}", STANDARD.encode(&*secret))),
                Some(if v.email.is_empty() {
                    "Antigravity".into()
                } else {
                    v.email
                }),
                Some(v.project),
                Some(v.tier),
            )
        } else {
            if self.cipher.is_none() {
                return Err(fail(401, "当前没有授权"));
            }
            (None, None, None, None)
        };
        c.execute("UPDATE antigravity_auth SET catalog=?,access_token=?,project=?,tier=?,updated_at=CURRENT_TIMESTAMP WHERE provider_id=?",
            params![json!(marker),cipher,project,tier,self.id])?;
        c.execute(
            "UPDATE providers SET account_label=?,auth_status=? WHERE id=?",
            params![label, label.as_ref().map(|_| "logged_in"), self.id],
        )?;
        if cipher.is_none() {
            Ok(json!({"ok":true}))
        } else {
            read(c, self.id)?.status()
        }
    }
    pub fn sync(&self, c: &Connection, models: Vec<String>) -> Result {
        self.verify(c)?;
        self.open()?;
        let mut added = 0;
        for name in &models {
            let count: i64 = c.query_row(
                "SELECT count(*) FROM models WHERE provider_id=? AND name=?",
                params![self.id, name],
                |r| r.get(0),
            )?;
            if count==0{
                c.execute("INSERT INTO models(tenant_id,provider_id,name,provider,intelligence_level,source_type,is_active,is_multimodal,api_format,reasoning_efforts)
                    VALUES(1,?,?,'antigravity',2,'byok',1,0,'antigravity','[]')",params![self.id,name])?;
                added+=1;
            }else if count!=1||!c.query_row("SELECT api_format='antigravity' AND coalesce(api_key,'')='' AND coalesce(base_url,'')='' FROM models WHERE provider_id=? AND name=?",
                params![self.id,name],|r|r.get::<_,bool>(0))?{return Err(fail(409,"存在重名或独立配置，未更改清单"))}
        }
        Ok(json!({"ok":true,"added":added,"total":models.len()}))
    }
}

fn scoped(id: i64, uid: &str) -> String {
    format!("chatcoder:ag:collab:v1:{id}:{uid}")
}
#[derive(PartialEq)]
pub struct Account {
    pub id: i64,
    uid: String,
    cipher: Vec<u8>,
    active: bool,
}
pub fn account(c: &Connection, id: i64) -> Result<Option<Account>> {
    Ok(c.query_row("SELECT a.account_uid,s.ciphertext,a.is_active FROM collaboration_accounts a JOIN collaboration_account_secrets s ON a.id=s.account_id
        WHERE a.id=? AND a.provider='antigravity' AND a.profile_dir=?",params![id,TAG],
        |r|Ok(Account{id,uid:r.get(0)?,cipher:r.get(1)?,active:r.get(2)?})).optional()?)
}
pub fn any_row(c: &Connection, id: i64) -> Result<Option<(String, String, String, bool)>> {
    Ok(c.query_row(
        "SELECT account_uid, coalesce(email,''), coalesce(profile_dir,''), is_active FROM collaboration_accounts WHERE id=? AND provider='antigravity'",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional()?)
}
pub fn remove_cli_row(c: &Connection, id: i64) -> Result {
    let Some((_, _, dir, active)) = any_row(c, id)? else {
        return Err(fail(404, "账号不存在"));
    };
    if dir != "agy-cli-v1" {
        return Err(fail(409, "此账号不是当前桌面托管账号"));
    }
    if active {
        return Err(fail(409, "请先切换到其他账号"));
    }
    c.execute("DELETE FROM collaboration_accounts WHERE id=? AND NOT is_active", [id])?;
    Ok(json!(true))
}
pub fn save_cli_quota_for_id(c: &Connection, id: i64, cli: &crate::agy_cli::usage::CliQuota) -> Result {
    let Some((uid, email, tag, _)) = any_row(c, id)? else {
        return Err(fail(404, "账号不存在"));
    };
    if tag!="agy-cli-v1" || (!email.is_empty()&&!email.eq_ignore_ascii_case(cli.email.trim())){return Err(changed());}
    let now = stamp();
    let mut data = cli.quota.clone();
    data["account_uid"] = json!(uid);
    data["quota_last_success_at"] = json!(now);
    c.execute(
        "UPDATE collaboration_accounts SET email=coalesce(nullif(?,''),email),plan_type=coalesce(nullif(?,''),plan_type),quota=?,quota_updated_at=?,updated_at=? WHERE id=?",
        params![cli.email, cli.plan_type, data, now, now, id],
    )?;
    account_snapshot::one(c, id)
}
// plan-core4-1228：本机登录跟随 agy；不写入同邮箱的 OAuth 记录，也不占用桌面账号的激活位。
pub fn upsert_local_cli_quota(c:&Connection,cli:&crate::agy_cli::usage::CliQuota)->Result{
    let email=cli.email.trim();
    let uid=if email.is_empty(){"antigravity:local:agy-cli".to_owned()}else{format!("antigravity:local:agy-cli:{}",email.to_ascii_lowercase())};
    let now=stamp();
    let existing=c.query_row("SELECT id FROM collaboration_accounts WHERE provider='antigravity' AND profile_dir='agy-cli-v1'
        AND lower(coalesce(email,''))=lower(?) ORDER BY id DESC LIMIT 1",[email],|r|r.get::<_,i64>(0)).optional()?;
    let id=if let Some(id)=existing{id}else{
        c.execute("INSERT INTO collaboration_accounts(provider,account_uid,label,email,plan_type,profile_dir,is_active,created_at,updated_at)
            VALUES('antigravity',?,?,?,?, 'agy-cli-v1',0,?,?)",params![uid,if email.is_empty(){"Antigravity CLI"}else{email},email,cli.plan_type,now,now])?;
        c.last_insert_rowid()
    };
    save_cli_quota_for_id(c,id,cli)
}
pub fn record_error_by_id(c: &Connection, id: i64, message: &str) -> Result<()> {
    let row: Option<(String, Option<V>)> = c.query_row(
        "SELECT account_uid, quota AS \"quota#json\" FROM collaboration_accounts WHERE id=? AND provider='antigravity'",
        [id],
        |r| {
            let uid: String = r.get(0)?;
            let raw: Option<String> = r.get(1)?;
            let parsed = raw.and_then(|s| serde_json::from_str::<V>(&s).ok());
            Ok((uid, parsed))
        },
    ).optional()?;
    let Some((uid, existing)) = row else { return Ok(()); };
    let mut data = existing.filter(V::is_object).unwrap_or_else(|| json!({}));
    data["account_uid"] = json!(uid);
    data["quota_stale"] = json!(true);
    data["error"] = json!(crate::collab::account_snapshot::quota_error(message));
    if data.get("status").and_then(V::as_str).unwrap_or("").is_empty() {
        data["status"] = json!("error");
    }
    c.execute(
        "UPDATE collaboration_accounts SET quota=?,updated_at=? WHERE id=?",
        params![data, stamp(), id],
    )?;
    Ok(())
}
fn activate(c: &Connection, id: i64) -> Result<()> {
    if c.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_accounts WHERE provider='antigravity' AND is_active AND profile_dir NOT IN (?,'agy-cli-v1'))",[TAG],|r|r.get::<_,bool>(0))?{return Err(changed())}
    c.execute("UPDATE collaboration_accounts SET is_active=(id=?),updated_at=? WHERE provider='antigravity' AND profile_dir IN (?,'agy-cli-v1') AND (is_active OR id=?)",params![id,stamp(),TAG,id])?;
    Ok(())
}
pub fn register(c: &Connection, v: Login, label: String, active: bool) -> Result {
    if v.uid.is_empty() || v.email.is_empty() {
        return Err(changed());
    }
    let now = stamp();
    let prior = c
        .query_row(
            "SELECT id FROM collaboration_accounts WHERE provider='antigravity' AND account_uid=?",
            [&v.uid],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    let id = if let Some(id) = prior {
        account(c, id)?.ok_or_else(changed)?;
        c.execute("UPDATE collaboration_accounts SET label=coalesce(nullif(?,''),label),email=?,plan_type=?,quota=NULL,quota_updated_at=NULL,updated_at=? WHERE id=?",
            params![label,v.email,v.tier,now,id])?;
        id
    } else {
        c.execute("INSERT INTO collaboration_accounts(provider,account_uid,label,email,plan_type,profile_dir,is_active,created_at,updated_at)
            VALUES('antigravity',?,?,?,?,?,0,?,?)",params![v.uid,if label.is_empty(){&v.email}else{&label},v.email,v.tier,TAG,now,now])?;
        c.last_insert_rowid()
    };
    let secret = v.seal(&scoped(id, &v.uid))?;
    c.execute("INSERT INTO collaboration_account_secrets(account_id,ciphertext) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET ciphertext=excluded.ciphertext",
        params![id,secret.as_slice()])?;
    if active {
        activate(c, id)?
    }
    account_snapshot::one(c, id)
}
impl Account {
    pub fn open(&self) -> Result<Login> {
        let v = Login::open(&scoped(self.id, &self.uid), &self.cipher)?;
        if v.uid != self.uid {
            return Err(changed());
        }
        Ok(v)
    }
    pub(super) fn verify(&self, c: &Connection) -> Result<()> {
        if account(c, self.id)?.as_ref() != Some(self) {
            return Err(changed());
        }
        Ok(())
    }
    pub fn remove(&self, c: &Connection) -> Result {
        self.verify(c)?;
        if self.active {
            return Err(fail(409, "请先切换到其他账号"));
        }
        c.execute(
            "DELETE FROM collaboration_account_secrets WHERE account_id=?",
            [self.id],
        )?;
        c.execute(
            "DELETE FROM collaboration_accounts WHERE id=? AND NOT is_active",
            [self.id],
        )?;
        Ok(json!(true))
    }
    pub fn update_login(&self, c: &Connection, v: &Login) -> Result<()> {
        self.verify(c)?;
        let secret = v.seal(&scoped(self.id, &self.uid))?;
        c.execute(
            "INSERT INTO collaboration_account_secrets(account_id,ciphertext) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET ciphertext=excluded.ciphertext",
            params![self.id, secret.as_slice()],
        )?;
        Ok(())
    }
    pub fn activate_only(&self, c: &Connection) -> Result {
        self.verify(c)?;
        activate(c, self.id)?;
        account_snapshot::one(c, self.id)
    }
    pub fn update(&self, c: &Connection, quota: V, switch: bool) -> Result {
        self.verify(c)?;
        let now = stamp();
        let mut buckets = Vec::new();
        let mut min_pct: Option<f64> = None;
        if let Some(pre) = quota.get("buckets").and_then(V::as_array) {
            for b in pre {
                if let Some(rem) = b.get("remaining_pct").and_then(V::as_f64).filter(|v| v.is_finite()) {
                    min_pct = Some(min_pct.map_or(rem, |cur| cur.min(rem)));
                    buckets.push(b.clone());
                }
            }
        } else {
            for (i, p) in quota["pools"].as_array().into_iter().flatten().enumerate() {
                if let Some(raw_rem) = p["remaining_percent"].as_f64().filter(|v| v.is_finite()) {
                    let rem = raw_rem.round().clamp(0.0, 100.0);
                    let used = (100.0 - rem).clamp(0.0, 100.0);
                    min_pct = Some(min_pct.map_or(rem, |cur| cur.min(rem)));
                    let pool = p["pool"].as_str().unwrap_or("").trim();
                    let win = p["window"].as_str().unwrap_or("").trim();
                    let name = p["name"].as_str().unwrap_or(win).trim();
                    let period = match win {
                        "5h" => "5 小时窗口",
                        "weekly" => "7 天周限额",
                        _ if !name.is_empty() => name,
                        _ => win,
                    };
                    let label = if !pool.is_empty() && !period.is_empty() && !period.contains(pool) {
                        format!("{pool} · {period}")
                    } else if !period.is_empty() {
                        period.to_owned()
                    } else {
                        pool.to_owned()
                    };
                    let reset_at = p["reset_time"].as_str().unwrap_or("");
                    let reset_epoch = chrono::DateTime::parse_from_rfc3339(reset_at).ok().map(|dt| dt.timestamp());
                    buckets.push(json!({"id":format!("ag-{i}"),"group":pool,"label":label,"window":if win.is_empty(){"pool"}else{win},
                        "remaining_pct":rem,"used_pct":used,"reset_at":reset_at,"reset_epoch":reset_epoch}));
                }
            }
            for m in quota["model_windows"].as_array().into_iter().flatten() {
                if let Some(raw_rem) = m["remaining_percent"].as_f64().filter(|v| v.is_finite()) {
                    let rem = raw_rem.round().clamp(0.0, 100.0);
                    let used = (100.0 - rem).clamp(0.0, 100.0);
                    if min_pct.is_none() || buckets.iter().all(|b| b["window"] == "model") {
                        min_pct = Some(min_pct.map_or(rem, |cur| cur.min(rem)));
                    }
                    let reset_at = m["reset_time"].as_str().unwrap_or("");
                    let reset_epoch = chrono::DateTime::parse_from_rfc3339(reset_at).ok().map(|dt| dt.timestamp());
                    buckets.push(json!({"id":m["model_id"],"group":"逐模型额度","label":m["name"],"window":"model","remaining_pct":rem,
                        "used_pct":used,"reset_at":reset_at,"reset_epoch":reset_epoch}));
                }
            }
        }
        if buckets.is_empty() {
            return Err(super::bad());
        }
        let ordinary_allowed = min_pct.is_none_or(|m| m > 0.0);
        let status = if !ordinary_allowed {
            "exhausted"
        } else if min_pct.is_some_and(|m| m <= 15.0) {
            "low"
        } else {
            "ok"
        };
        let data = json!({
            "buckets": buckets,
            "account_uid": self.uid,
            "min_remaining_pct": min_pct,
            "ordinary_allowed": quota["ordinary_allowed"].as_bool().unwrap_or(ordinary_allowed),
            "credits":quota["credits"],
            "quota_last_success_at": now,
            "quota_stale": false,
            "error": "",
            "status": status
        });
        c.execute(
            "UPDATE collaboration_accounts SET quota=?,quota_updated_at=?,updated_at=? WHERE id=?",
            params![data, now, now, self.id],
        )?;
        if switch {
            activate(c, self.id)?
        }
        account_snapshot::one(c, self.id)
    }
}

#[cfg(test)]
#[test]
fn quota_private_errors_are_scrubbed_before_persistence() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE collaboration_accounts(id INTEGER PRIMARY KEY,provider TEXT,account_uid TEXT,quota TEXT,updated_at INTEGER);").unwrap();
    c.execute("INSERT INTO collaboration_accounts VALUES(1,?,'mock-local',?,0)",
        params!["antigravity", json!({"credits":{"balance":0},"quota_last_success_at":900,"status":"low"})]).unwrap();
    record_error_by_id(&c,1,r#"HTTP 429：{"error":{"message":"稍后重试"},"sensitive":"mock-private-old"}"#).unwrap();
    let raw: String = c.query_row("SELECT quota FROM collaboration_accounts WHERE id=1",[],|r| r.get(0)).unwrap();
    assert!(!raw.contains("mock-private"));
    let item: V = serde_json::from_str(&raw).unwrap();
    assert_eq!(item["error"],"HTTP 429：稍后重试");
    assert_eq!(item["quota_stale"],true);
    assert_eq!(item["credits"]["balance"],0);
    assert_eq!(item["quota_last_success_at"],900);
    assert_eq!(item["status"],"low");
}
