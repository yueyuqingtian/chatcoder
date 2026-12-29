//! plan-auth23-2 只接受已确认来源的同供应商账号。转换和回读都在目标事务内完成。
use crate::{
    store::*,
    ta3::storage as ta,
    workbuddy::{self, vault as wb},
};
use serde::Serialize;
use zeroize::Zeroizing;

#[derive(Default, Debug, Clone, Serialize)]
pub(crate) struct Summary {
    pub ta3: usize,
    pub workbuddy: usize,
    pub skipped: usize,
}

struct Provider {
    id: i64,
    format: String,
    name: String,
    base: String,
    tenant: Option<i64>,
}
fn providers(c: &Connection) -> Result<Vec<Provider>> {
    let mut stmt = c.prepare(
        "SELECT id,api_format,name,rtrim(trim(coalesce(base_url,'')),'/'),tenant_id
        FROM providers WHERE api_format IN ('workbuddy','ta3')",
    )?;
    Ok(stmt
        .query_map([], |r| {
            Ok(Provider {
                id: r.get(0)?,
                format: r.get(1)?,
                name: r.get(2)?,
                base: r.get(3)?,
                tenant: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
fn valid(v: &str, limit: usize) -> bool {
    !v.trim().is_empty() && v.len() <= limit && !v.chars().any(char::is_control)
}
fn value(v: &V, names: &[&str]) -> Option<String> {
    names.iter().find_map(|k| match &v[k] {
        V::String(s) if valid(s, 180) => Some(s.clone()),
        V::Number(n) if n.is_u64() => Some(n.to_string()),
        _ => None,
    })
}
fn legacy_ta(c: &Connection, id: i64) -> Result<Option<(ta::Login, String)>> {
    let row=c.query_row("SELECT access_token,coalesce(refresh_token,''),account,catalog,auth_version,oauth_client_id
        FROM ta3_auth WHERE provider_id=? ORDER BY id DESC LIMIT 1",[id],|r|Ok((
        r.get::<_,Option<String>>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
        r.get::<_,Option<String>>(3)?,r.get::<_,Option<i64>>(4)?,r.get::<_,Option<String>>(5)?
    ))).optional()?;
    let Some((Some(token), refresh, account, catalog, version, client)) = row else {
        return Ok(None);
    };
    if token.starts_with("ccta3:")
        || !valid(&token, 16384)
        || !token.is_ascii()
        || (!refresh.is_empty() && !valid(&refresh, 16384))
        || version != Some(2)
        || !matches!(client.as_deref(), Some("ide-vscode" | "ta3-desktop"))
    {
        return Ok(None);
    }
    let parse = |s: Option<String>| {
        s.and_then(|v| serde_json::from_str::<V>(&v).ok())
            .unwrap_or_default()
    };
    let account = parse(account);
    // plan-errmsg23：旧库可能有多条 ta3_auth 记录且最新一条 catalog 为空；优先选用最近一条包含有效 selectedOrgId 的目录记录。
    let latest_selected_org: Option<String> = c
        .query_row(
            "SELECT json_extract(catalog, '$.selectedOrgId') FROM ta3_auth
             WHERE provider_id=? AND json_valid(catalog)
               AND json_type(catalog, '$.selectedOrgId')='text'
               AND length(trim(json_extract(catalog, '$.selectedOrgId')))>0
             ORDER BY id DESC LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?
        .map(|s: String| s.trim().to_owned())
        .filter(|s| valid(s, 180));
    let org = value(&parse(catalog), &["selectedOrgId"])
        .or(latest_selected_org)
        .or_else(|| value(&account, &["orgId", "org_id"]))
        .unwrap_or_else(|| "personal".into());
    let label =
        value(&account, &["label", "userName", "loginId", "id"]).unwrap_or_else(|| "Ta+3".into());
    if !org
        .bytes()
        .all(|v| v.is_ascii_alphanumeric() || b"-_.:".contains(&v))
        || [&label, &org]
            .iter()
            .any(|v| v.contains(&token) || (!refresh.is_empty() && v.contains(&refresh)))
    {
        return Ok(None);
    }
    Ok(Some((
        ta::Login {
            token: Zeroizing::new(token),
            refresh_token: Zeroizing::new(refresh),
            label,
            org,
            expires: 0,
        },
        client.unwrap(),
    )))
}

fn migrate_ta(
    src: &Connection,
    dst: &Connection,
    p: &Provider,
    full: bool,
    out: &mut Summary,
) -> Result<()> {
    let id = p.id;
    let (filled,marker,exited):(bool,bool,bool)=dst.query_row(
        "SELECT coalesce(max(coalesce(access_token,'')<>''),0),
         coalesce(max(CASE WHEN json_valid(catalog) THEN json_type(catalog,'$.cc_ta3_v1')='text' END),0),
         coalesce(max(CASE WHEN json_valid(catalog) THEN json_extract(catalog,'$.cc_signed_out') END),0)
         FROM ta3_auth WHERE provider_id=?",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    if exited || (filled && (!full || marker)) {
        out.skipped += 1;
        return Ok(());
    }
    let login = legacy_ta(src, id)?;
    if !full && login.is_none() {
        out.skipped += 1;
        return Ok(());
    }
    // 不把迁入的令牌交给自定义地址，未能匹配的授权由用户在新资料内重新建立。
    let trusted = p.base.is_empty() || ta::BASES.contains(&p.base.as_str());
    if !full && !trusted {
        out.skipped += 1;
        return Ok(());
    }
    if full {
        dst.execute("UPDATE models SET api_key=NULL,
            ta3_meta=CASE WHEN json_valid(ta3_meta) THEN json_remove(json_set(ta3_meta,'$.requestHeaders',json('{}')),'$.endpoints','$.apiKey','$.api_key') ELSE ta3_meta END
            WHERE provider_id=? AND api_format='ta3' AND source_type='byok' AND
            CASE WHEN json_valid(ta3_meta) THEN json_type(ta3_meta,'$.profileId')='text' END",[id])?;
    }
    if !marker {
        if !full
            && dst.query_row(
                "SELECT EXISTS(SELECT 1 FROM provider_credentials WHERE provider_id=? AND
            (status<>'needs_reauth' OR coalesce(api_key,'')<>'' OR token_ref IS NOT NULL))",
                [id],
                |r| r.get::<_, bool>(0),
            )?
        {
            out.skipped += 1;
            return Ok(());
        }
        dst.execute("DELETE FROM provider_credentials WHERE provider_id=? AND coalesce(api_key,'')='' AND token_ref IS NULL AND
            (status='needs_reauth' OR id IN (SELECT credential_id FROM ta3_auth WHERE provider_id=?1)
             OR CASE WHEN json_valid(extra) THEN json_extract(extra,'$.kind')='ta3_account' END)",[id])?;
        dst.execute("DELETE FROM ta3_auth WHERE provider_id=?", [id])?;
        dst.execute(
            "UPDATE providers SET auth_status=NULL,account_label=NULL WHERE id=?",
            [id],
        )?;
        ta::create(dst, id)?;
    }
    if let Some((login, client)) = login.filter(|_| trusted) {
        ta::read(dst, id)?.save(dst, Some(login))?;
        dst.execute(
            "UPDATE ta3_auth SET oauth_client_id=? WHERE provider_id=?",
            params![client, id],
        )?;
        ta::read(dst, id)?.open()?;
        out.ta3 += 1;
    } else {
        out.skipped += 1;
    }
    Ok(())
}

fn migrate_wb(
    src: &Connection,
    dst: &Connection,
    p: &Provider,
    full: bool,
    out: &mut Summary,
) -> Result<()> {
    let id = p.id;
    let trusted = p.base.is_empty() || p.base == workbuddy::BASE;
    let (marker,exited):(bool,bool)=dst.query_row("SELECT
        coalesce(max(CASE WHEN json_valid(catalog) THEN json_type(catalog,'$.cc_wb_v1')='text' END),0),
        coalesce(max(CASE WHEN json_valid(catalog) THEN json_extract(catalog,'$.cc_signed_out') END),0)
        FROM workbuddy_auth WHERE provider_id=?",[id],|r|Ok((r.get(0)?,r.get(1)?)))?;
    if exited || (!trusted && !full) {
        out.skipped += 1;
        return Ok(());
    }
    let native:bool=dst.query_row("SELECT EXISTS(SELECT 1 FROM workbuddy_auth WHERE provider_id=? AND substr(access_token,1,6)='ccwb1:')",[id],|r|r.get(0))?;
    if full {
        dst.execute("DELETE FROM workbuddy_auth WHERE provider_id=? AND (coalesce(access_token,'')<>'' AND substr(access_token,1,6)<>'ccwb1:' OR
            (access_token IS NULL AND (account IS NOT NULL OR refresh_token IS NOT NULL)))",[id])?;
        if !native {
            dst.execute(
                "UPDATE providers SET auth_status=NULL,account_label=NULL WHERE id=?",
                [id],
            )?;
        }
    }
    if !trusted {
        out.skipped += 1;
        return Ok(());
    }
    if !marker && !native {
        workbuddy::create(dst, id)?;
    }
    let mut stmt=src.prepare("SELECT a.credential_id,a.access_token,coalesce(a.refresh_token,''),a.account,c.label
        FROM workbuddy_auth a LEFT JOIN provider_credentials c ON c.id=a.credential_id AND c.provider_id=a.provider_id
        WHERE a.provider_id=? AND trim(coalesce(a.access_token,''))<>'' AND substr(a.access_token,1,6)<>'ccwb1:' ORDER BY a.id")?;
    let mut rows = stmt.query([id])?;
    let mut added = 0;
    while let Some(row) = rows.next()? {
        let cid: Option<i64> = row.get(0)?;
        let account = row
            .get::<_, Option<String>>(3)?
            .and_then(|s| serde_json::from_str::<V>(&s).ok())
            .unwrap_or_default();
        let label = row
            .get::<_, Option<String>>(4)?
            .filter(|s| valid(s, 120))
            .or_else(|| value(&account, &["nickname", "label", "name"]))
            .unwrap_or_else(|| "WorkBuddy".into());
        let token = Zeroizing::new(row.get::<_, String>(1)?);
        let refresh = Zeroizing::new(row.get::<_, String>(2)?);
        let Some(uid) = value(&account, &["uid", "userId", "user_id", "id"]) else {
            out.skipped += 1;
            continue;
        };
        let enterprise =
            value(&account, &["enterpriseId", "enterprise_id", "enterprise"]).unwrap_or_default();
        if !valid(&token, 16384)
            || !token.is_ascii()
            || label.contains(token.as_str())
            || (!refresh.is_empty()
                && (!valid(&refresh, 16384) || label.contains(refresh.as_str())))
        {
            out.skipped += 1;
            continue;
        }
        let snap = wb::read(dst, id)?;
        if snap.entries.len() >= 32
            || snap.entries.iter().any(|e| {
                Some(e.id) == cid
                    || snap
                        .open(e)
                        .map_or(true, |a| a.uid == uid && a.enterprise == enterprise)
            })
        {
            out.skipped += 1;
            continue;
        }
        let acc = wb::Account {
            token,
            refresh,
            uid,
            enterprise,
            label,
        };
        if let Some(cid) = cid {
            if cid <= 0 || cid > 9_007_199_254_740_991 {
                out.skipped += 1;
                continue;
            }
            let cipher = snap.seal(cid, &acc)?;
            let changed=dst.execute("UPDATE provider_credentials SET label=?1,token_ref='ccwb1',api_key=NULL,extra=NULL,
                status=CASE WHEN status='needs_reauth' THEN 'ok' ELSE status END
                WHERE provider_id=?2 AND id=?3 AND coalesce(api_key,'')='' AND token_ref IS NULL AND (?4 OR status='needs_reauth')",
                params![acc.label,id,cid,full])?;
            if changed==0 && dst.execute("INSERT OR IGNORE INTO provider_credentials(id,provider_id,label,token_ref,priority,is_active,status)
                VALUES(?,?,?,'ccwb1',0,1,'ok')",params![cid,id,acc.label])?!=1{out.skipped+=1;continue;}
            dst.execute("INSERT INTO workbuddy_auth(provider_id,credential_id,access_token,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP)",
                params![id,cid,cipher])?;
            let saved = wb::read(dst, id)?;
            saved.open(
                saved
                    .entries
                    .iter()
                    .find(|r| r.id == cid)
                    .ok_or_else(|| fail(409, "账号回读失败"))?,
            )?;
            dst.execute(
                "UPDATE providers SET auth_status='logged_in',account_label=? WHERE id=?",
                params![acc.label, id],
            )?;
        } else {
            snap.save(dst, acc)?;
        }
        added += 1;
    }
    if added > 0 || full || native {
        dst.execute("UPDATE models SET api_key=NULL,base_url=NULL WHERE provider_id=?1 AND api_format='workbuddy'
            AND source_type='byok' AND rtrim(trim(base_url),'/')=?2 AND
            (api_key='__workbuddy_session__' OR (coalesce(api_key,'')='' AND json_valid(workbuddy_meta)))",params![id,workbuddy::BASE])?;
    }
    out.workbuddy += added;
    Ok(())
}

pub(crate) fn convert(source: &Connection, target: &Connection, full: bool) -> Result<Summary> {
    let mut out = Summary::default();
    let current = providers(target)?;
    for p in providers(source)? {
        if !current.iter().any(|t| {
            t.id == p.id
                && t.format == p.format
                && t.tenant == p.tenant
                && t.base == p.base
                && t.name == p.name
        }) {
            out.skipped += 1;
            continue;
        }
        if p.format == "ta3" {
            migrate_ta(source, target, &p, full, &mut out)?;
        } else {
            migrate_wb(source, target, &p, full, &mut out)?;
        }
    }
    Ok(out)
}
