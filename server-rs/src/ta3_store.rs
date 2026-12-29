//! plan-20261217-kernel：组织与登录凭据一同加密。目录重新选组织会作废旧额度回执。
use super::{changed,dispatch,wire::Catalog};
use crate::{key_vault, room_live::key, store::*};
use base64::{Engine, engine::general_purpose::STANDARD};
use zeroize::Zeroizing;

pub const BASES: [&str; 2] = [
    "https://newcoder-inner.yinhaiyun.com/ta3api",
    "https://newcoder.yinhaiyun.com/ta3api",
];

pub fn normalize_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.contains('\\') || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let u = reqwest::Url::parse(trimmed).ok()?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none()
        || !u.username().is_empty() || u.password().is_some()
        || u.query().is_some() || u.fragment().is_some()
    {
        return None;
    }
    Some(trimmed.to_owned())
}

#[derive(Clone, PartialEq)]
pub struct Snapshot {
    pub id: i64,
    pub base: String,
    pub alts: Vec<String>,
    pub proxy_mode: String,
    pub proxy_url: String,
    pub client_id: String,
    binding: String,
    cipher: Option<String>,
    generation: i64,
}
#[derive(Clone)]
pub struct Login {
    pub token: Zeroizing<String>,
    pub refresh_token: Zeroizing<String>,
    pub label: String,
    pub org: String,
    pub expires: i64,
}
impl Login {
    pub fn valid(&self) -> Result<()> {
        // plan-auth23-2 过期时间不代表远端拒绝，封存字段仍须能无歧义地读回。
        if self.token.is_empty() || self.label.is_empty() || self.org.is_empty()
            || [&*self.token,&*self.refresh_token,&self.org,&self.label].iter().any(|v|v.chars().any(char::is_control)) {
            return Err(changed());
        }
        Ok(())
    }
}
pub fn read(c: &Connection, id: i64) -> Result<Snapshot> {
    let (raw_base, alts_raw, proxy_mode, proxy_url, ok): (String, Option<String>, String, String, bool) = c.query_row(
        "SELECT coalesce(base_url,''),ta3_alt_base_urls,coalesce(proxy_mode,'direct'),coalesce(proxy_url,''),
          api_format='ta3' AND coalesce(api_key,'')='' AND NOT EXISTS(SELECT 1 FROM provider_credentials WHERE provider_id=?1
            AND (coalesce(api_key,'')<>'' OR coalesce(token_ref,'')<>'' OR status<>'needs_reauth'))
          FROM providers WHERE id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    ).optional()?.ok_or_else(|| fail(404, "供应商不存在"))?;
    let base = normalize_base(if raw_base.trim().is_empty() { BASES[0] } else { &raw_base })
        .ok_or_else(changed)?;
    if !ok || !matches!(proxy_mode.as_str(), "direct" | "inherit" | "global" | "custom") {
        return Err(changed());
    }
    let alts = alts_raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|s| normalize_base(&s))
        .filter(|s| s != &base)
        .collect::<Vec<_>>();
    let (n, marker, cipher, generation, valid): (i64, Option<String>, Option<String>, Option<i64>, Option<bool>) = c.query_row(
        "SELECT count(*),catalog,access_token,session_generation,account IS NULL AND credential_id IS NULL
          AND auth_version=2 AND oauth_client_id IN ('ide-vscode','ta3-desktop') FROM ta3_auth WHERE provider_id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    if n != 1
        || valid != Some(true)
        || cipher
            .as_ref()
            .is_some_and(|v| !v.starts_with("ccta3:") || v.len() > 65536)
    {
        return Err(fail(409,"Ta+3 账号格式不匹配，请通过数据迁移补齐旧版授权"));
    }
    let binding = marker
        .and_then(|m| serde_json::from_str::<V>(&m).ok())
        .and_then(|m| m["cc_ta3_v1"].as_str().map(str::to_owned))
        .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(changed)?;
    Ok(Snapshot {
        id,
        base,
        alts,
        proxy_mode,
        proxy_url,
        client_id:c.query_row("SELECT oauth_client_id FROM ta3_auth WHERE provider_id=?",[id],|r|r.get(0))?,
        binding,
        cipher,
        generation: generation.ok_or_else(changed)?,
    })
}
pub fn create(c: &Connection, id: i64) -> Result<()> {
    c.execute("INSERT INTO ta3_auth(provider_id,catalog,auth_version,oauth_client_id) VALUES(?,?,2,'ide-vscode')",
        params![id,json!({"cc_ta3_v1":key()?})])?;
    read(c, id)?;
    Ok(())
}
pub fn remove(c: &Connection, id: i64) -> Result<()> {
    if read(c, id)?.cipher.is_some() {
        return Err(fail(409, "请先退出 Ta+3 登录"));
    }
    c.execute("DELETE FROM ta3_auth WHERE provider_id=?", [id])?;
    Ok(())
}
fn is_prior_catalogue(meta: &V, selected_org: &str) -> bool {
    meta["orgId"].as_str().is_some_and(|org| !org.is_empty() && org == selected_org)
        && meta["profileId"].as_str().is_some_and(|s| !s.is_empty())
        && meta.get("cc_ta3_model_birth_v1").is_none()
        && ["requestHeaders","identity","completionOptions","chatOptions"]
            .into_iter().all(|key|meta[key].is_object())
}

impl Snapshot {
    pub fn verify(&self, c: &Connection) -> Result<()> {
        if read(c, self.id)? != *self {
            return Err(changed());
        }
        Ok(())
    }
    fn context(&self, generation: i64) -> String {
        format!(
            "chatcoder:ta3:v1:{}:{}:{}:{generation}",
            self.id, self.base, self.binding
        )
    }
    pub(super) fn dispatch_context(&self, model: i64, name: &str, birth: &str) -> String {
        json!(["chatcoder:ta3-dispatch:v1",self.id,self.base,self.binding,self.generation,model,name,birth]).to_string()
    }

    pub(super) fn dispatch_record(&self, c: &Connection, model: i64) -> Result<Option<String>> {
        let field=format!("$.cc_ta3_dispatch_v1.\"{model}\"");
        c.query_row(
            "SELECT CASE WHEN json_valid(catalog) THEN CASE WHEN json_type(catalog,?3)='text'
                THEN json_extract(catalog,?3) END END
             FROM ta3_auth WHERE provider_id=?1 AND session_generation=?2 AND access_token=?4",
            params![self.id,self.generation,field,self.cipher],|r|r.get::<_,Option<String>>(0),
        ).optional().map(|r|r.flatten()).map_err(Into::into)
    }

    pub fn open_allow_expired(&self) -> Result<Login> {
        let cipher = self
            .cipher
            .as_ref()
            .ok_or_else(|| fail(401, "请先登录 Ta+3"))?;
        let raw = STANDARD
            .decode(cipher.strip_prefix("ccta3:").ok_or_else(changed)?)
            .map_err(|_| changed())?;
        let bytes = key_vault::unwrap_profile(&self.context(self.generation), &raw)?;
        let mut parts = std::str::from_utf8(&bytes)
            .map_err(|_| changed())?
            .split('\n');
        let mut take = || parts.next().map(str::to_owned).ok_or_else(changed);
        let token = Zeroizing::new(take()?);
        let label = take()?;
        let org = take()?;
        let expires = take()?.parse().map_err(|_| changed())?;
        let refresh_token = Zeroizing::new(parts.next().unwrap_or_default().to_owned());
        if parts.next().is_some() {
            return Err(changed());
        }
        Ok(Login {
            token,
            refresh_token,
            label,
            org,
            expires,
        })
    }
    pub fn open(&self) -> Result<Login> {
        let login = self.open_allow_expired()?;
        login.valid()?;
        Ok(login)
    }
    pub fn status(&self) -> Result {
        if self.cipher.is_none() {
            return Ok(json!({"status":"idle"}));
        }
        match self.open() {
            Ok(v) => Ok(json!({"status":"logged_in","account":{"label":v.label,"orgId":v.org}})),
            Err(Fault(s, _)) if s.as_u16() == 401 => Ok(json!({"status":"expired"})),
            Err(e) => Err(e),
        }
    }
    pub fn save(&self, c: &Connection, login: Option<Login>) -> Result {
        self.persist(c, login, false)
    }
    pub(super) fn persist(&self, c: &Connection, login: Option<Login>, renew: bool) -> Result {
        self.verify(c)?;
        // plan-fix21-1 同一账号续期保持模型密钥绑定，重新登录及退出仍撤销旧授权。
        let generation = if renew { self.generation } else { self.generation.checked_add(1).ok_or_else(changed)? };
        let (label, cipher) = if let Some(v) = login {
            v.valid()?;
            let data = if v.refresh_token.is_empty() {
                Zeroizing::new(format!(
                    "{}\n{}\n{}\n{}",
                    v.token.as_str(),
                    v.label,
                    v.org,
                    v.expires
                ))
            } else {
                Zeroizing::new(format!(
                    "{}\n{}\n{}\n{}\n{}",
                    v.token.as_str(),
                    v.label,
                    v.org,
                    v.expires,
                    v.refresh_token.as_str()
                ))
            };
            let sealed = key_vault::wrap_profile(&self.context(generation), data.as_bytes())?;
            (
                Some(v.label),
                Some(format!("ccta3:{}", STANDARD.encode(&*sealed))),
            )
        } else {
            if self.cipher.is_none() {
                return Err(fail(401, "当前没有 Ta+3 登录"));
            }
            (None, None)
        };
        if c.execute("UPDATE ta3_auth SET access_token=?,session_generation=?,updated_at=CURRENT_TIMESTAMP,
            oauth_client_id=CASE WHEN ?5 THEN oauth_client_id ELSE 'ide-vscode' END,
            catalog=CASE WHEN ?5 THEN catalog WHEN ?1 IS NULL THEN json_set(json_remove(catalog,'$.cc_ta3_dispatch_v1'),'$.cc_signed_out',1) ELSE json_remove(catalog,'$.cc_ta3_dispatch_v1','$.cc_signed_out') END WHERE provider_id=?4 AND session_generation=?3",
            params![cipher,generation,self.generation,self.id,renew])?!=1 {
            return Err(changed());
        }
        c.execute(
            "UPDATE providers SET account_label=?,auth_status=? WHERE id=?",
            params![label, label.as_ref().map(|_| "logged_in"), self.id],
        )?;
        if label.is_none() {
            Ok(json!({"ok":true}))
        } else {
            read(c, self.id)?.status()
        }
    }
    pub(super) fn sync(&self, c: &Connection, mut login: Login, org: String, catalogue: Catalog) -> Result {
        let selected_org = org.clone();
        let same_org = login.org == org;
        login.org = org;
        // 同步目录沿用当前代次：不递增 generation、不清空已封存的发送回执。
        self.persist(c, Some(login), true)?;
        if !same_org {
            c.execute("UPDATE ta3_auth SET catalog=json_remove(catalog,'$.cc_ta3_dispatch_v1') WHERE provider_id=?",[self.id])?;
        }
        let current=read(c,self.id)?;
        if self.generation!=current.generation||current.cipher.is_none() {
            return Err(changed());
        }
        let Catalog {models,mut private}=catalogue;
        let mut protected=serde_json::Map::new();
        for item in &models {
            let Some(name) = item["name"].as_str().filter(|s| !s.is_empty()) else {
                return Err(changed());
            };
            let context_window = item["context_window"].as_i64();
            let existing: i64 = c.query_row(
                "SELECT count(*) FROM models WHERE provider_id=? AND name=?",
                params![self.id, name],
                |r| r.get(0),
            )?;
            if existing == 0 {
                let media = item["is_multimodal"].as_bool().unwrap_or(true);
                c.execute(
                    "INSERT INTO models(tenant_id,provider_id,name,provider,intelligence_level,context_window,source_type,is_active,
                     is_multimodal,api_format,reasoning_efforts,ta3_meta) VALUES(1,?,?,'ta3',2,?,'byok',1,?,'ta3','[]',?)",
                    params![self.id, name, context_window, media, item],
                )?;
            } else {
                if existing != 1 { return Err(fail(409, "Ta+3 目录与本机重名模型冲突，原模型未修改")); }
                let (mid, old_base, metadata, is_legacy): (i64,String,String,bool) = c.query_row(
                    "SELECT id,coalesce(base_url,''),coalesce(ta3_meta,'{}'),
                      source_type='byok' FROM models
                     WHERE provider_id=? AND name=? AND api_format='ta3' AND coalesce(api_key,'')=''",
                    params![self.id,name], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
                ).optional()?.ok_or_else(|| fail(409,"Ta+3 目录与本机独立模型配置冲突，原模型未修改"))?;
                // Never use a legacy URL as a dispatch source. If the current
                // authenticated catalogue proves the same official route and
                // the row has the legacy catalogue signature, retire only
                // that compatibility override, preserving the model ID.
                let retiring = !old_base.is_empty();
                let mut next_meta = serde_json::from_str::<V>(&metadata).map_err(|_|changed())?;
                if !next_meta.is_object() { return Err(changed()); }
                if retiring {
                    let permitted = is_legacy && is_prior_catalogue(&next_meta,&selected_org) &&
                        private.get(name).is_some_and(|cap| cap.matches_legacy_base(&current,&old_base));
                    if !permitted { return Err(fail(409, "Ta+3 目录与本机模型端点不一致，独立配置未修改")); }
                    if let Some(o) = next_meta.as_object_mut() {
                        for k in ["requestHeaders","endpoints"] { o.remove(k); }
                    }
                }
                if c.execute(
                    "UPDATE models SET ta3_meta=json_patch(?1,?2),
                     base_url=CASE WHEN ?3 THEN NULL ELSE base_url END,
                     context_window=CASE WHEN context_window>0 THEN context_window ELSE ?4 END
                     WHERE id=?5 AND provider_id=?6 AND name=?7 AND api_format='ta3'
                       AND coalesce(api_key,'')='' AND coalesce(base_url,'')=?8",
                    params![next_meta,item,retiring,context_window,mid,self.id,name,old_base],
                )? != 1 { return Err(changed()); }
            }
            if let Some(cap)=private.remove(name) {
                let mid: i64=c.query_row(
                    "SELECT id FROM models WHERE provider_id=? AND name=? AND api_format='ta3'
                      AND coalesce(api_key,'')='' AND coalesce(base_url,'')=''",
                    params![self.id,name],|r|r.get(0),
                )?;
                // plan-auth23-2 同一模型同步无需更换身份，已有请求仍需核对真实密钥、地址与组织。
                let birth = c.query_row("SELECT json_extract(ta3_meta,'$.cc_ta3_model_birth_v1') FROM models WHERE id=?",
                    [mid], |r|r.get::<_,Option<String>>(0))?
                    .filter(|s|same_org && s.len()==32 && s.bytes().all(|v|v.is_ascii_hexdigit()))
                    .unwrap_or(key()?);
                if c.execute(
                    "UPDATE models SET ta3_meta=json_set(ta3_meta,'$.cc_ta3_model_birth_v1',?1)
                     WHERE id=?2 AND provider_id=?3 AND name=?4 AND api_format='ta3'
                       AND coalesce(api_key,'')='' AND coalesce(base_url,'')=''",
                    params![birth,mid,self.id,name],
                )?!=1 || !c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM models WHERE id=?1 AND provider_id=?2 AND name=?3
                       AND json_extract(ta3_meta,'$.cc_ta3_model_birth_v1')=?4)",
                    params![mid,self.id,name,birth], |r|r.get::<_,bool>(0),
                )?{return Err(changed());}
                protected.insert(mid.to_string(),json!(dispatch::seal(&current,mid,name,&birth,&cap)?));
            }
        }
        if !private.is_empty(){return Err(changed());}
        // 合并写入：本次成功封存的回执覆盖同模型旧项；本次目录未产出候选的模型保留原回执，
        // 不再整段清空既有授权（修复目录同步后发送报 409「没有可核对的发送授权」）。
        if c.execute(
            "UPDATE ta3_auth SET catalog=json_set(catalog,'$.cc_ta3_dispatch_v1',
               json_patch(coalesce(CASE WHEN json_valid(catalog) AND json_type(catalog,'$.cc_ta3_dispatch_v1')='object'
                 THEN json_extract(catalog,'$.cc_ta3_dispatch_v1') END,'{}'), json(?1)))
             WHERE provider_id=?2 AND session_generation=?3 AND access_token=?4",
            params![V::Object(protected),self.id,current.generation,current.cipher],
        )?!=1 {
            return Err(changed());
        }
        Ok(json!({"synced":models.len(),"models":models}))
    }
}
