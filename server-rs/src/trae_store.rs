//! plan-20261217-kernel：供应用独立随机标识，避免将日用设备身份带入隔离库。授权用每次变化的绑定防止旧回执覆盖。
use super::{changed, wire::Login};
use crate::{key_vault, room_live::key, store::*};
use base64::{Engine, engine::general_purpose::STANDARD};
use zeroize::Zeroizing;
pub const BASE: &str = "https://trae-api-cn.mchost.guru";
#[derive(PartialEq, Clone)]
pub struct Snapshot {
    pub id: i64,
    pub device: String,
    pub machine: String,
    binding: String,
    cipher: Option<String>,
}
pub fn create(c: &Connection, id: i64) -> Result<()> {
    c.execute(
        "INSERT INTO trae_auth(provider_id,device_id,machine_id,catalog) VALUES(?,?,?,?)",
        params![id, key()?, key()? + &key()?, json!({"desktop":key()?})],
    )?;
    read(c, id)?;
    Ok(())
}
pub fn read(c: &Connection, id: i64) -> Result<Snapshot> {
    let (legal,status):(bool,Option<String>)=c.query_row("SELECT api_format='trae' AND coalesce(base_url,'')=?2 AND proxy_mode='direct' AND coalesce(proxy_url,'')='' AND coalesce(api_key,'')='' AND NOT EXISTS(SELECT 1 FROM provider_credentials WHERE provider_id=?1),auth_status FROM providers WHERE id=?1",
 params![id,BASE],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or_else(||fail(404,"供应商不存在"))?;
    if !legal {
        return Err(changed());
    }
    if c.query_row(
        "SELECT count(*) FROM trae_auth WHERE provider_id=?",
        [id],
        |r| r.get::<_, i64>(0),
    )? != 1
    {
        return Err(changed());
    }
    let row=c.query_row("SELECT device_id,machine_id,json_extract(catalog,'$.desktop'),access_token FROM trae_auth
 WHERE provider_id=? AND credential_id IS NULL AND refresh_token IS NULL AND device_private_key IS NULL AND device_public_key IS NULL AND account IS NULL AND json_valid(catalog)",
 [id],|r|Ok(Snapshot{id,device:r.get(0)?,machine:r.get(1)?,binding:r.get(2)?,cipher:r.get(3)?})).map_err(|_|changed())?;
    if [(&row.device, 32), (&row.machine, 64), (&row.binding, 32)]
        .iter()
        .any(|(s, n)| s.len() != *n || !s.bytes().all(|b| b.is_ascii_hexdigit()))
        || status.as_deref() != row.cipher.as_ref().map(|_| "logged_in")
        || row
            .cipher
            .as_ref()
            .is_some_and(|s| !s.starts_with("cctr1:") || s.len() > 65536)
    {
        return Err(changed());
    }
    Ok(row)
}
pub fn remove(c: &Connection, id: i64) -> Result<()> {
    if read(c, id)?.cipher.is_some() {
        return Err(fail(409, "请先退出 TRAE 登录"));
    }
    c.execute("DELETE FROM trae_auth WHERE provider_id=?", [id])?;
    Ok(())
}
impl Snapshot {
    fn context(&self, binding: &str) -> String {
        format!(
            "chatcoder:trae:v1:{}:{}:{}:{binding}",
            self.id, self.device, self.machine
        )
    }
    fn verify(&self, c: &Connection) -> Result<()> {
        if read(c, self.id)? != *self {
            return Err(changed());
        }
        Ok(())
    }
    pub fn open(&self) -> Result<Login> {
        let cipher = self
            .cipher
            .as_ref()
            .ok_or_else(|| fail(401, "请先登录 TRAE"))?;
        let buf = STANDARD
            .decode(cipher.strip_prefix("cctr1:").ok_or_else(changed)?)
            .map_err(|_| changed())?;
        let data = key_vault::unwrap_profile(&self.context(&self.binding), &buf)?;
        let mut it = std::str::from_utf8(&data)
            .map_err(|_| changed())?
            .split('\n');
        let mut take = || it.next().map(str::to_string).ok_or_else(changed);
        let login = Login {
            token: Zeroizing::new(take()?),
            label: take()?,
            region: take()?,
            client: take()?,
            app: take()?,
            expires: take()?.parse().map_err(|_| changed())?,
        };
        if it.next().is_some() {
            return Err(changed());
        }
        Ok(login)
    }
    pub fn status(&self) -> Result {
        if self.cipher.is_none() {
            return Ok(json!({"status":"idle"}));
        }
        let v = self.open()?;
        if v.expired() {
            return Ok(json!({"status":"expired"}));
        }
        Ok(
            json!({"status":"logged_in","account":{"label":v.label,"region":v.region},"expires":v.expires}),
        )
    }
    pub fn save(&self, c: &Connection, login: Option<Login>) -> Result {
        self.verify(c)?;
        let marker = key()?;
        let (label, cipher) = if let Some(v) = login {
            if v.expired() {
                return Err(changed());
            }
            let raw = Zeroizing::new(format!(
                "{}\n{}\n{}\n{}\n{}\n{}",
                v.token.as_str(),
                v.label,
                v.region,
                v.client,
                v.app,
                v.expires
            ));
            let blob = key_vault::wrap_profile(&self.context(&marker), raw.as_bytes())?;
            (
                Some(v.label),
                Some(format!("cctr1:{}", STANDARD.encode(&*blob))),
            )
        } else {
            (None, None)
        };
        c.execute("UPDATE trae_auth SET access_token=?,catalog=?,updated_at=CURRENT_TIMESTAMP WHERE provider_id=?",params![cipher,json!({"desktop":marker}),self.id])?;
        c.execute(
            "UPDATE providers SET auth_status=?,account_label=? WHERE id=?",
            params![label.as_ref().map(|_| "logged_in"), label, self.id],
        )?;
        read(c, self.id)?.status()
    }
    pub fn sync(&self, c: &Connection, list: Vec<V>) -> Result {
        self.verify(c)?;
        if self.open()?.expired() {
            return Err(fail(401, "TRAE 授权已过期"));
        }
        for v in &list {
            let Some(n) = v["name"].as_str().filter(|s| !s.is_empty()) else {
                return Err(changed());
            };
            let count: i64 = c.query_row(
                "SELECT count(*) FROM models WHERE provider_id=? AND name=?",
                params![self.id, n],
                |r| r.get(0),
            )?;
            if count==0{
    c.execute("INSERT INTO models(tenant_id,provider_id,name,provider,intelligence_level,source_type,is_active,is_multimodal,api_format,context_window,reasoning_efforts,trae_meta)
     VALUES(1,?,?,'trae',2,'byok',1,?,'trae',?,?,?)",params![self.id,n,v["multimodal"]==true,v["context"].as_i64(),v["efforts"],v["meta"]])?;
   }else if count!=1||c.execute("UPDATE models SET trae_meta=? WHERE provider_id=? AND name=? AND api_format='trae' AND coalesce(api_key,'')='' AND coalesce(base_url,'')=''",params![v["meta"],self.id,n])?!=1{
    return Err(fail(409,"存在重名或独立配置，清单未保存"))
   }
        }
        Ok(
            json!({"synced":list.len(),"models":list.iter().map(|v|json!({"name":v["name"]})).collect::<Vec<_>>()}),
        )
    }
}
