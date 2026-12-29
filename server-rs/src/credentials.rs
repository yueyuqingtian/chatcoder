//! plan-20261217-kernel：新密钥只归受验证的独立桌面资料库，旧账号行不在此处编辑。
use crate::{App, input::Input, key_vault, store::*};
use axum::{
    http::header,
    response::{IntoResponse, Response},
};
use ring::rand::{SecureRandom, SystemRandom};
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

pub const ROUTES: crate::kernel::Routes = &[
    ("GET POST", "/api/providers/{provider_id}/credentials"),
    ("GET", "/api/credentials/{credential_id}/reveal"),
    ("PATCH DELETE", "/api/credentials/{credential_id}"),
    ("POST", "/api/credentials/{credential_id}/reset"),
];

const SELECT: &str = r#"SELECT c.id,c.provider_id,c.label,1 AS "has_api_key#bool",
    '••••' AS api_key_preview,NULL AS token_ref,c.priority,c.is_active AS "is_active#bool",
    CASE WHEN c.is_active=0 THEN 'disabled' WHEN c.status='cooldown' AND coalesce(julianday(c.cooldown_until),0)<=julianday('now') THEN 'ok' ELSE c.status END AS status,
    c.last_error,CASE WHEN julianday(c.cooldown_until)>julianday('now') THEN c.cooldown_until END AS cooldown_until,
    c.last_ok_at,c.credits,c.api_key AS local_cipher,CASE WHEN json_valid(c.extra) AND json_type(CASE WHEN json_valid(c.extra) THEN c.extra ELSE '{}' END,'$.proof')='text' THEN
       json_object('approved_base',json_extract(c.extra,'$.approved_base'),'approved_format',json_extract(c.extra,'$.approved_format'))
       END AS "extra#json",
    coalesce(julianday(c.cooldown_until)>julianday('now'),0) AS "demoted#bool"
    FROM provider_credentials c JOIN providers p ON p.id=c.provider_id
    WHERE c.token_ref IS NULL AND substr(c.api_key,1,6)='ccdp1:' AND c.provider_id=?1
    ORDER BY c.is_active DESC,coalesce(julianday(c.cooldown_until)>julianday('now'),0),
    CASE WHEN p.credential_strategy='sticky' THEN c.last_ok_at END DESC,c.priority,c.id"#;

fn list(c: &Connection, pid: i64) -> Result<Vec<V>> {
    let allowed:bool=c.query_row("SELECT api_format IN ('openai','anthropic','openai-responses','gemini','ollama','commandcode') AND auth_status IS NULL FROM providers WHERE id=?",[pid],|r|r.get(0)).optional()?.ok_or_else(||fail(404,"供应商不存在"))?;
    if !allowed {
        return Err(fail(409, "账号授权凭据需在对应供应商管理"));
    }
    let mut data = rows(c, SELECT, [pid])?;
    let mut preferred = false;
    for record in &mut data {
        let cipher = record
            .as_object_mut()
            .and_then(|r| r.remove("local_cipher"))
            .ok_or_else(missing)?;
        record["key_revision"] = V::String(crate::plan_doc::hash(
            cipher.as_str().ok_or_else(missing)?.as_bytes(),
        ));
        let available =
            record["is_active"] == true && record["demoted"] != true && record["status"] == "ok";
        record["preferred"] = V::Bool(!preferred && available);
        preferred |= available;
    }
    Ok(data)
}
fn missing() -> Fault {
    fail(404, "凭据不存在或不属于此资料库")
}
fn current(c: &Connection, id: i64) -> Result<(i64, String)> {
    c.query_row("SELECT c.provider_id,c.api_key FROM provider_credentials c JOIN providers p ON p.id=c.provider_id
        WHERE c.id=? AND c.token_ref IS NULL AND substr(c.api_key,1,6)='ccdp1:' AND p.auth_status IS NULL
        AND p.api_format IN ('openai','anthropic','openai-responses','gemini','ollama','commandcode')",[id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or_else(missing)
}
fn one(c: &Connection, pid: i64, id: i64) -> Result {
    list(c, pid)?
        .into_iter()
        .find(|v| v["id"] == id)
        .ok_or_else(missing)
}
fn amend(
    c: &Connection,
    pid: i64,
    id: i64,
    body: &V,
    sealed: Option<String>,
    create: bool,
    reset: bool,
) -> Result {
    let label = match body.get("label") {
        None | Some(V::Null) => None,
        Some(V::String(v)) if v.chars().count() <= 120 && !v.chars().any(char::is_control) => {
            Some(v.trim())
        }
        _ => return Err(fail(422, "凭据名称无效")),
    };
    let priority = match body.get("priority") {
        None | Some(V::Null) => None,
        Some(v) => Some(
            v.as_i64()
                .filter(|n| i32::try_from(*n).is_ok())
                .ok_or_else(|| fail(422, "优先级无效"))?,
        ),
    };
    let enabled = match body.get("is_active") {
        None | Some(V::Null) => None,
        Some(v) => Some(v.as_bool().ok_or_else(|| fail(422, "启用状态无效"))?),
    };
    if create {
        list(c, pid)?;
        let secret = sealed.ok_or_else(|| fail(422, "请提供密钥"))?;
        c.execute("INSERT INTO provider_credentials(id,provider_id,label,api_key,priority,is_active,status) VALUES(?,?,?,?,?,?,'ok')",
            params![id,pid,label,secret,priority.unwrap_or(0),enabled.unwrap_or(true)])?;
    } else {
        let clear = reset || sealed.is_some() || enabled == Some(true);
        let active = if reset { Some(true) } else { enabled };
        let count = c.execute(
            "UPDATE provider_credentials SET label=coalesce(?1,label),api_key=coalesce(?2,api_key),
          priority=coalesce(?3,priority),is_active=coalesce(?4,is_active),
          status=CASE WHEN ?5 THEN 'ok' ELSE status END,
          last_error=CASE WHEN ?5 THEN NULL ELSE last_error END,
          cooldown_until=CASE WHEN ?5 THEN NULL ELSE cooldown_until END,
          fail_count=CASE WHEN ?5 THEN 0 ELSE fail_count END
          WHERE id=?6 AND provider_id=?7 AND token_ref IS NULL AND substr(api_key,1,6)='ccdp1:'",
            params![label, sealed, priority, active, clear, id, pid],
        )?;
        if count != 1 {
            return Err(missing());
        }
    }
    one(c, pid, id)
}
fn allocate() -> Result<i64> {
    let mut bytes = [0u8; 8];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| fail(503, "无法分配凭据标识"))?;
    Ok((i64::from_le_bytes(bytes) & ((1i64 << 52) - 1)) + 1)
}
async fn reveal(app: &App, pid: i64, id: i64, old: String) -> Result {
    static PROMPT: Semaphore = Semaphore::const_new(1);
    let permit = PROMPT
        .try_acquire()
        .map_err(|_| fail(429, "已有查看请求等待确认"))?;
    let allowed = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        key_vault::consent(pid, id)
    })
    .await
    .map_err(|_| fail(503, "未收到本机授权"))?;
    if !allowed {
        return Err(fail(403, "已取消查看"));
    }
    // 确认期间不占用数据库，密钥已更换时旧确认自动作废。
    app.db
        .run_then(
            false,
            move |c| {
                if current(c, id)? != (pid, old.clone()) {
                    return Err(fail(409, "凭据已变更，请重新确认"));
                }
                Ok(old)
            },
            move |value| {
                key_vault::open(pid, id, &value).map(|key| json!({"api_key":key.as_str()}))
            },
        )
        .await?
}
pub async fn handle(app: &App, mut input: Input) -> Result<Response> {
    if !app.isolated || !cfg!(windows) {
        return Err(fail(403, "本机密钥仅可从受验证的 Windows 桌面工作台管理"));
    }
    let create = input.route.ends_with("/credentials");
    let (pid, id, old) = if create {
        let pid = input.id("provider_id")?;
        if input.method == "GET" {
            let values = app.db.run(false, move |c| list(c, pid)).await?;
            return Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(values)).into_response());
        }
        (pid, allocate()?, None)
    } else {
        let id = input.id("credential_id")?;
        let (pid, previous) = app.db.run(false, move |c| current(c, id)).await?;
        (pid, id, Some(previous))
    };
    let answer = if input.route.ends_with("/reveal") {
        if input.method != "GET" {
            return Err(fail(405, "需要明确的查看请求"));
        }
        reveal(app, pid, id, old.ok_or_else(missing)?).await?
    } else {
        let reset = input.route.ends_with("/reset");
        let delete = input.method == "DELETE";
        if !delete && !reset && !input.body.is_object() {
            return Err(fail(422, "凭据格式无效"));
        }
        if let Some(obj) = input.body.as_object() {
            if obj.keys().any(|k| {
                reset
                    || delete
                    || !matches!(
                        k.as_str(),
                        "label"
                            | "api_key"
                            | "priority"
                            | "is_active"
                            | "allow_send_to"
                            | "allow_format"
                            | "key_revision"
                    )
            }) {
                return Err(fail(422, "不支持的凭据字段"));
            }
        }
        let raw = input.body.as_object_mut().and_then(|v| v.remove("api_key"));
        let sealed = match raw {
            None | Some(V::Null) => None,
            Some(V::String(value)) => {
                let key = Zeroizing::new(value);
                Some(
                    tokio::task::spawn_blocking(move || key_vault::seal(pid, id, key.trim()))
                        .await
                        .map_err(|_| fail(503, "本机凭据保管库不可用"))??,
                )
            }
            _ => return Err(fail(422, "密钥格式无效")),
        };
        let revoke = input.body.get("allow_send_to") == Some(&V::Null)
            || sealed.is_some()
            || input.body["is_active"] == false;
        let grant = if let Some(target) = input.body.get("allow_send_to").filter(|v| !v.is_null()) {
            let base = target
                .as_str()
                .ok_or_else(|| fail(422, "请确认供应商地址"))?
                .to_owned();
            let format = input.body["allow_format"]
                .as_str()
                .ok_or_else(|| fail(422, "请确认供应商协议"))?
                .to_owned();
            let record = sealed
                .as_ref()
                .or(old.as_ref())
                .ok_or_else(missing)?
                .clone();
            if sealed.is_none()
                && input.body["key_revision"] != crate::plan_doc::hash(record.as_bytes())
            {
                return Err(fail(409, "请刷新并重新核对凭据"));
            }
            if input.body["is_active"] == false {
                return Err(fail(422, "停用时不能授权发送"));
            }
            Some(
                tokio::task::spawn_blocking(move || {
                    crate::provider_transport::prepare_grant(pid, id, &base, &format, &record)
                        .map(|proof| (base, format, proof))
                })
                .await
                .map_err(|_| fail(503, "本机授权未完成"))??,
            )
        } else {
            if input.body.get("allow_format").is_some() {
                return Err(fail(422, "未提供授权地址"));
            }
            None
        };
        app.db
            .run(true, move |c| {
                if let Some(old) = old
                    && current(c, id)? != (pid, old)
                {
                    return Err(fail(409, "凭据已变更，请刷新"));
                }
                if delete {
                    if c.execute(
                        "DELETE FROM provider_credentials WHERE id=? AND provider_id=?",
                        params![id, pid],
                    )? != 1
                    {
                        return Err(missing());
                    }
                    return Ok(json!({"ok":true}));
                }
                let result = amend(c, pid, id, &input.body, sealed, create, reset)?;
                if let Some((base, format, proof)) = grant {
                    if result["is_active"] != true {
                        return Err(fail(409, "请先启用凭据"));
                    }
                    crate::provider_transport::grant(c, pid, id, &base, &format, &proof)?;
                    return one(c, pid, id);
                }
                if revoke {
                    c.execute(
                        "UPDATE provider_credentials SET extra=NULL WHERE id=? AND provider_id=?",
                        params![id, pid],
                    )?;
                    return one(c, pid, id);
                }
                Ok(result)
            })
            .await?
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(answer)).into_response())
}

#[cfg(all(windows, test))]
mod tests {
    use super::*;
    #[test]
    fn credentials_stay_private_and_scoped() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch("INSERT INTO providers(id,name,api_format,is_active,proxy_mode,credential_strategy) VALUES(1,'a','openai',1,'direct','sticky'),(2,'b','openai',1,'direct','sticky')").unwrap();
        let key = "sample-credential-no-login";
        let data = amend(
            &c,
            1,
            9,
            &json!({"label":"示例"}),
            Some(key_vault::seal(1, 9, key).unwrap()),
            true,
            false,
        )
        .unwrap();
        assert_eq!(data["preferred"], true);
        assert!(!data.to_string().contains(key));
        assert!(list(&c, 2).unwrap().is_empty());
        let (_, cipher) = current(&c, 9).unwrap();
        assert_ne!(cipher, key);
        assert_eq!(key_vault::open(1, 9, &cipher).unwrap().as_str(), key);
        assert_eq!(
            amend(&c, 1, 9, &json!({"is_active":false}), None, false, false).unwrap()["status"],
            "disabled"
        );
        assert_eq!(
            amend(&c, 1, 9, &json!({}), None, false, true).unwrap()["status"],
            "ok"
        );
        assert!(amend(&c, 2, 9, &json!({"is_active":false}), None, false, false).is_err());
        assert!(amend(&c, 1, 9, &json!({"priority":"bad"}), None, false, false).is_err());
    }
}
