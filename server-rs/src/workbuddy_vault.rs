//! plan-20261217-kernel：同一供应商可添加多个账号。每次等待网络后都核对发起时的账号快照。
use super::{BASE, bad, changed};
use crate::{key_vault, room_live::key, store::*};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::digest::{Context, SHA256};
use zeroize::Zeroizing;

pub struct Account {
    pub refresh: Zeroizing<String>,
    pub token: Zeroizing<String>,
    pub uid: String,
    pub enterprise: String,
    pub label: String,
}
#[derive(Clone, PartialEq)]
pub struct Row {
    pub id: i64,
    pub label: String,
    cipher: String,
    pub state: &'static str,
    /// 兼容从老版数据库拷贝过来的明文 WorkBuddy 账号行（不含 ccwb1: 前缀）。
    legacy: Option<LegacyRow>,
}
#[derive(Clone, PartialEq)]
struct LegacyRow {
    auth_row_id: i64,
    refresh: Zeroizing<String>,
    uid: String,
    enterprise: String,
}
#[derive(Clone, PartialEq)]
pub struct Snapshot {
    pub id: i64,
    generation: String,
    pub entries: Vec<Row>,
}

// This is a process-local readback witness, never a credential or reusable grant.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct ReceiptProof {
    digest: [u8; 32],
    pub(super) credential_id: i64,
}

#[cfg(test)]
mod receipt_tests {
    use super::{Row, Snapshot};
    #[test]
    fn receipt_requires_exact_current_provider_generation_and_saved_rows() {
        let snapshot = Snapshot {
            id: 8,
            generation: "generation-one".into(),
            entries: vec![Row { id: 42, label: "label".into(), cipher: "not-a-secret".into(), state:"ok", legacy: None }],
        };
        let proof = snapshot.receipt_proof(42).unwrap();
        assert!(snapshot.confirms_receipt(proof));
        for bad in [
            Snapshot { id: 9, ..snapshot.clone() },
            Snapshot { generation: "replacement".into(), ..snapshot.clone() },
            Snapshot { entries: vec![], ..snapshot.clone() },
            Snapshot { entries: vec![Row { id: 42, label: "label".into(), cipher: "other".into(), state:"ok", legacy: None }], ..snapshot.clone() },
            Snapshot { entries: vec![Row { id: 43, ..snapshot.entries[0].clone() }], ..snapshot.clone() },
        ] {
            assert!(!bad.confirms_receipt(proof));
        }
    }
}

pub fn create(c: &Connection, id: i64) -> Result<()> {
    // 绑定随机值单独保留到删除供应商，防止删除后重用同一编号接收旧授权。
    c.execute(
        "INSERT INTO workbuddy_auth(provider_id,catalog) VALUES(?,?)",
        params![id, json!({"cc_wb_v1":key()?})],
    )?;
    read(c, id)?;
    Ok(())
}
pub fn remove(c: &Connection, id: i64) -> Result<()> {
    if !read(c, id)?.entries.is_empty() {
        return Err(fail(409, "请先退出 WorkBuddy 账号"));
    }
    c.execute("DELETE FROM workbuddy_auth WHERE provider_id=?", [id])?;
    Ok(())
}

fn state(s:&str)->&'static str{
    match s {
        "ok"=>"ok", "cooldown"=>"cooldown", "disabled"=>"disabled",
        "needs_reauth"|"invalid"=>"needs_reauth", "unlinked"=>"unlinked",
        _=>"unavailable",
    }
}

pub(crate) fn parse_legacy_account(raw_account: Option<&str>, fallback_label: Option<&str>) -> (String, String, String) {
    let parsed = raw_account
        .and_then(|s| serde_json::from_str::<V>(s).ok())
        .unwrap_or(V::Null);
    let pick = |keys: &[&str]| {
        keys.iter()
            .find_map(|k| parsed.get(*k).and_then(V::as_str).map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or("")
            .to_owned()
    };
    let uid = pick(&["uid", "userId", "user_id", "id"]);
    let enterprise = pick(&["enterprise", "enterpriseId", "enterprise_id"]);
    let label = fallback_label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let from_json = pick(&["nickname", "label", "name", "email", "uid"]);
            if from_json.is_empty() { "WorkBuddy".to_owned() } else { from_json }
        });
    (uid, enterprise, label)
}

pub fn read(c: &Connection, id: i64) -> Result<Snapshot> {
    let (ok, _status): (bool, Option<String>) = c
        .query_row(
            "SELECT api_format='workbuddy' AND (trim(coalesce(base_url,''))='' OR rtrim(trim(coalesce(base_url,'')),'/')=?2), auth_status FROM providers WHERE id=?1",
            params![id, BASE],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| fail(404, "供应商不存在"))?;
    if !ok {
        return Err(changed());
    }
    let marker: Option<String> = c.query_row(
        "SELECT max(CASE WHEN credential_id IS NULL AND access_token IS NULL AND refresh_token IS NULL AND account IS NULL THEN catalog END)
         FROM workbuddy_auth WHERE provider_id=?1",
        [id],
        |r| r.get(0),
    )?;
    let generation = marker
        .and_then(|v| serde_json::from_str::<V>(&v).ok())
        .and_then(|v| v["cc_wb_v1"].as_str().map(str::to_owned))
        .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .unwrap_or_else(|| format!("legacy-wb-{id:022x}"));

    // plan-auth23-2 状态控制可用性，不能让冷却、停用或缺少关联的账号从列表消失。
    let mut stmt=c.prepare(
        "SELECT a.credential_id, coalesce(nullif(trim(c.label),''),'WorkBuddy'),a.access_token,
            CASE WHEN c.id IS NULL OR coalesce(c.api_key,'')<>'' OR coalesce(c.token_ref,'ccwb1') NOT IN ('','ccwb1')
                  OR coalesce(a.refresh_token,'')<>'' THEN 'unlinked'
                 WHEN NOT c.is_active THEN 'disabled'
                 WHEN c.status='cooldown' AND julianday(c.cooldown_until)<=julianday('now') THEN 'ok'
                 ELSE c.status END
         FROM workbuddy_auth a LEFT JOIN provider_credentials c
          ON a.credential_id=c.id AND c.provider_id=a.provider_id
         WHERE a.provider_id=? AND a.credential_id IS NOT NULL AND substr(a.access_token,1,6)='ccwb1:' ORDER BY a.id"
    )?;
    let mut entries=stmt.query_map([id],|r|Ok(Row{
        id:r.get(0)?,label:r.get(1)?,cipher:r.get(2)?,
        state:state(&r.get::<_,String>(3)?),legacy:None,
    }))?.collect::<rusqlite::Result<Vec<_>>>()?;

    // 2) 兼容老版拷贝库中的 WorkBuddy 登录态（access_token 非空且非 ccwb1: 密文）
    let mut legacy_stmt = c.prepare(
        "SELECT a.id, a.credential_id, c.label, a.access_token, a.account, coalesce(a.refresh_token,''),
           CASE WHEN a.credential_id IS NULL THEN 'ok' WHEN c.id IS NULL THEN 'unlinked'
           WHEN NOT c.is_active THEN 'disabled' ELSE c.status END
         FROM workbuddy_auth a
         LEFT JOIN provider_credentials c ON a.credential_id = c.id AND c.provider_id = a.provider_id
         WHERE a.provider_id=?1 AND a.access_token IS NOT NULL AND trim(a.access_token)<>''
           AND substr(a.access_token,1,6)<>'ccwb1:'
         ORDER BY a.id",
    )?;
    let legacy_rows = legacy_stmt
        .query_map([id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
                Zeroizing::new(r.get::<_,String>(5)?),r.get::<_,String>(6)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (auth_row_id, cred_id, cred_label, raw_token, raw_account, refresh, status) in legacy_rows {
        let entry_id = cred_id.unwrap_or(auth_row_id);
        if entries.iter().any(|e| e.id == entry_id) {
            continue;
        }
        let (uid, enterprise, label) =
            parse_legacy_account(raw_account.as_deref(), cred_label.as_deref());
        entries.push(Row {
            id: entry_id,
            label,
            cipher: raw_token,
            state:state(&status),
            legacy: Some(LegacyRow {
                auth_row_id,refresh,
                uid,
                enterprise,
            }),
        });
    }

    entries.sort_by_key(|row|row.legacy.is_none());
    if entries.len() > 32
        || entries
            .iter()
            .enumerate()
            .any(|(idx, e)| entries[..idx].iter().any(|x| x.id == e.id))
    {
        return Err(changed());
    }
    Ok(Snapshot {
        id,
        generation,
        entries,
    })
}
impl Snapshot {
    pub fn verify(&self, c: &Connection) -> Result<()> {
        if read(c, self.id)? != *self {
            return Err(changed());
        }
        Ok(())
    }
    pub fn select(&self, id: Option<i64>) -> Result<Vec<Row>> {
        let list: Vec<_> = self
            .entries
            .iter()
            .filter(|r| r.state=="ok" && id.is_none_or(|i| r.id == i))
            .cloned()
            .collect();
        if list.is_empty() {
            if self.entries.iter().any(|r|id.is_none_or(|i|r.id==i)) {
                return Err(fail(409,"WorkBuddy 账号已保存，当前不可用，请检查账号状态"));
            }
            return Err(fail(401, "需要有效的 WorkBuddy 账号"));
        }
        Ok(list)
    }
    fn context(&self, id: i64) -> String {
        format!(
            "chatcoder:workbuddy:v1:{}:{}:{}",
            self.id, id, self.generation
        )
    }
    pub fn open(&self, row: &Row) -> Result<Account> {
        if let Some(legacy) = &row.legacy {
            return Ok(Account {
                token: Zeroizing::new(row.cipher.clone()),
                refresh: legacy.refresh.clone(),
                uid: legacy.uid.clone(),
                enterprise: legacy.enterprise.clone(),
                label: row.label.clone(),
            });
        }
        if row.cipher.len() > 65536 {
            return Err(changed());
        }
        let payload = STANDARD
            .decode(row.cipher.strip_prefix("ccwb1:").ok_or_else(changed)?)
            .map_err(|_| changed())?;
        let bytes = key_vault::unwrap_profile(&self.context(row.id), &payload)?;
        let mut fields = std::str::from_utf8(&bytes)
            .map_err(|_| changed())?
            .split('\n');
        let mut take = || fields.next().map(str::to_string).ok_or_else(changed);
        let session = Account {
            token: Zeroizing::new(take()?),
            uid: take()?,
            enterprise: take()?,
            label: take()?,
            refresh: Zeroizing::new(fields.next().unwrap_or_default().to_owned()),
        };
        if fields.next().is_some() || session.label != row.label {
            return Err(changed());
        }
        Ok(session)
    }
    pub fn status(&self) -> V {
        let list = self
            .entries
            .iter()
            .map(|e| {
                let status=if e.state=="ok" && self.open(e).is_err() {"locked"} else {e.state};
                json!({"credential_id":e.id,"label":e.label,"state":status})
            })
            .collect::<Vec<_>>();
        if let Some(e) = self.entries.iter().rev().find(|e|e.state=="ok").or(self.entries.last()) {
            json!({"status":"logged_in","account_label":e.label,"account":{"label":e.label},"credential_id":e.id,"accounts":list})
        } else {
            json!({"status":"idle","accounts":[]})
        }
    }
    fn receipt_proof(&self, credential_id: i64) -> Option<ReceiptProof> {
        if !self.entries.iter().any(|r|r.id==credential_id) {
            return None;
        }
        fn field(digest: &mut Context, value: &[u8]) {
            digest.update(&(value.len() as u64).to_le_bytes());
            digest.update(value);
        }
        let mut digest = Context::new(&SHA256);
        digest.update(b"chatcoder:workbuddy:postcommit-receipt:v1");
        digest.update(&self.id.to_le_bytes());
        field(&mut digest, self.generation.as_bytes());
        digest.update(&credential_id.to_le_bytes());
        digest.update(&(self.entries.len() as u64).to_le_bytes());
        for row in &self.entries {
            digest.update(&row.id.to_le_bytes());
            field(&mut digest, row.label.as_bytes());
            field(&mut digest, row.cipher.as_bytes());
        }
        Some(ReceiptProof {
            digest: digest.finish().as_ref().try_into().ok()?,
            credential_id,
        })
    }
    pub(super) fn confirms_receipt(&self, proof: ReceiptProof) -> bool {
        self.receipt_proof(proof.credential_id) == Some(proof)
    }
    pub fn save(&self, c: &Connection, account: Account) -> Result {
        self.save_for_receipt(c, account).map(|(value, _)| value)
    }
    pub(super) fn save_for_receipt(
        &self,
        c: &Connection,
        account: Account,
    ) -> Result<(V, ReceiptProof)> {
        self.verify(c)?;
        for entry in &self.entries {
            let prior = self.open(entry)?;
            if prior.uid == account.uid && prior.enterprise == account.enterprise {
                if prior.token == account.token && prior.refresh==account.refresh && entry.state=="ok" {
                    return Err(fail(409,"该账号已登录"));
                }
                if entry.state!="ok" && entry.state!="needs_reauth" {return Err(changed());}
                // plan-auth23-2 同一身份重新授权时原地轮换，保留历史用量与关联编号。
                let id=entry.id;
                let cipher=self.seal(id,&account)?;
                if c.execute("UPDATE provider_credentials SET label=?,status='ok',api_key=NULL,token_ref='ccwb1',extra=NULL WHERE provider_id=? AND id=? AND is_active AND coalesce(api_key,'')=''",
                    params![account.label,self.id,id])?!=1{return Err(changed());}
                if c.execute("UPDATE workbuddy_auth SET access_token=?,account=NULL,refresh_token=NULL,catalog=NULL,updated_at=CURRENT_TIMESTAMP WHERE provider_id=? AND credential_id=?",
                    params![cipher,self.id,id])?!=1{return Err(changed());}
                let saved=read(c,self.id)?;
                let mut status=saved.status();
                status["credential_id"]=json!(id);
                return Ok((status,saved.receipt_proof(id).ok_or_else(changed)?));
            }
        }
        if self.entries.len() >= 32 {return Err(fail(409,"此供应商最多保存 32 个账号"));}
        let id = i64::from_str_radix(&key()?[..13], 16)
            .map_err(|_| bad())?
            .max(1);
        let cipher=self.seal(id,&account)?;
        c.execute("INSERT INTO provider_credentials(id,provider_id,label,token_ref,priority,is_active,status) VALUES(?,?,?,'ccwb1',0,1,'ok')",
            params![id,self.id,account.label])?;
        c.execute("INSERT INTO workbuddy_auth(provider_id,credential_id,access_token,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP)",
            params![self.id,id,cipher])?;
        c.execute(
            "UPDATE providers SET auth_status='logged_in',account_label=? WHERE id=?",
            params![account.label, self.id],
        )?;
        let saved = read(c, self.id)?;
        let proof = saved.receipt_proof(id).ok_or_else(changed)?;
        Ok((saved.status(), proof))
    }
    pub(crate) fn seal(&self,id:i64, account:&Account)->Result<String>{
        if account.uid.is_empty() || account.token.is_empty() || account.label.is_empty() ||
            [&*account.token,&account.uid,&account.enterprise,&account.label,&*account.refresh]
            .iter().any(|v|v.len()>16384||v.chars().any(char::is_control)){return Err(bad());}
        let secret=Zeroizing::new(format!("{}\n{}\n{}\n{}\n{}",*account.token,account.uid,account.enterprise,account.label,*account.refresh));
        let enc=key_vault::wrap_profile(&self.context(id),secret.as_bytes())?;
        Ok(format!("ccwb1:{}",STANDARD.encode(&*enc)))
    }
    pub(super) fn renew(&self,c:&Connection,row:&Row,account:&Account)->Result<Snapshot>{
        let current=read(c,self.id)?;
        if current.generation!=self.generation || !current.entries.contains(row) || row.state!="ok" {
            return Err(changed());
        }
        let cipher=self.seal(row.id,account)?;
        if let Some(legacy)=&row.legacy {
            if c.execute("UPDATE provider_credentials SET token_ref='ccwb1',extra=NULL,api_key=NULL,label=?
                WHERE id=? AND provider_id=? AND coalesce(api_key,'')=''",params![account.label,row.id,self.id])?!=1{return Err(changed());}
            if c.execute("UPDATE workbuddy_auth SET credential_id=?,access_token=?,refresh_token=NULL,account=NULL,catalog=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND provider_id=?",
                params![row.id,cipher,legacy.auth_row_id,self.id])?!=1{return Err(changed());}
        } else if c.execute("UPDATE workbuddy_auth SET access_token=?,updated_at=CURRENT_TIMESTAMP WHERE provider_id=? AND credential_id=? AND access_token=?",
            params![cipher,self.id,row.id,row.cipher])?!=1 {return Err(changed());}
        let saved=read(c,self.id)?;
        saved.open(&saved.select(Some(row.id))?[0])?;
        Ok(saved)
    }
    pub fn logout(&self, c: &Connection, id: Option<i64>) -> Result {
        self.verify(c)?;
        let selected:Vec<_>=self.entries.iter().filter(|e|id.is_none_or(|key|e.id==key)).collect();
        if selected.is_empty(){return Err(changed());}
        for row in selected {
            if let Some(legacy) = &row.legacy {
                c.execute(
                    "DELETE FROM workbuddy_auth WHERE provider_id=? AND id=?",
                    params![self.id, legacy.auth_row_id],
                )?;
            } else {
                c.execute(
                    "DELETE FROM workbuddy_auth WHERE provider_id=? AND credential_id=?",
                    params![self.id, row.id],
                )?;
            }
            c.execute(
                "DELETE FROM provider_credentials WHERE provider_id=? AND id=?",
                params![self.id, row.id],
            )?;
        }
        // plan-auth23-2 用户主动退出后，后续补迁不应复活旧账号。
        c.execute("UPDATE workbuddy_auth SET catalog=json_set(catalog,'$.cc_signed_out',1)
            WHERE provider_id=? AND credential_id IS NULL AND access_token IS NULL AND json_valid(catalog)",[self.id])?;
        let last = self
            .entries
            .iter()
            .rev()
            .find(|e| id.is_some_and(|v| v != e.id));
        c.execute(
            "UPDATE providers SET auth_status=?,account_label=? WHERE id=?",
            params![last.map(|_| "logged_in"), last.map(|e| &e.label), self.id],
        )?;
        read(c, self.id)?;
        Ok(json!({"ok":true}))
    }
}

pub fn sync(c: &Connection, s: &Snapshot, models: Vec<V>) -> Result {
    s.verify(c)?;
    for m in &models {
        let Some(name) = m["name"].as_str().filter(|s| !s.is_empty()) else {
            return Err(bad());
        };
        let context_window = m["context_window"].as_i64();
        let count: i64 = c.query_row(
            "SELECT count(*) FROM models WHERE provider_id=? AND name=?",
            params![s.id, name],
            |r| r.get(0),
        )?;
        if count==0{
            c.execute("INSERT INTO models(tenant_id,provider_id,name,provider,intelligence_level,context_window,source_type,is_active,
            is_multimodal,api_format,reasoning_efforts,workbuddy_meta) VALUES(1,?,?,'workbuddy',2,?,'byok',1,?,'workbuddy',?,?)",
            params![s.id,name,context_window,m["is_multimodal"]==true,m["reasoning_efforts"],m])?;
        }else if count!=1||c.execute("UPDATE models SET workbuddy_meta=?,context_window=CASE WHEN context_window>0 THEN context_window ELSE ? END
            WHERE provider_id=? AND name=? AND api_format='workbuddy' AND coalesce(api_key,'')='' AND coalesce(base_url,'')=''",
            params![m,context_window,s.id,name])?!=1{
            return Err(fail(409,"存在重名或独立配置，未更改原模型清单"))
        }
    }
    Ok(json!({"synced":models.len(),"models":models}))
}
