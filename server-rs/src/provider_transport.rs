//! plan-20261217-kernel：仅主工作台明确启用的 BYOK 供应商可接收对话。模型行不得覆盖目的地址。
//! 密文、请求头和模型正文分离，确认与解密不占用 SQLite 连接。
use crate::plan_doc::hash;
use crate::{key_vault, protocol::Format, store::*};
use reqwest::{Url, header::HeaderValue};
use std::collections::HashMap;
use zeroize::Zeroizing;

#[derive(Clone, PartialEq)]
pub struct Binding {
    pub url: Url,
    pub format: Format,
    provider: i64,
    credential: i64,
    model: i64,
    record: String,
    name: String,
    base: String,
    proof: String,
    pub proxy_mode: String,
    pub proxy_url: String,
    owner: Option<(i64, i64)>,
    room_owner: Option<i64>,
    aux_session: Option<i64>,
    actor_owner: Option<(i64, i64, i64)>, // (turn, main agent, planner model)
}
pub fn endpoint(kind: &str, base: &str) -> Option<(Format, Url)> {
    let format = match kind {
        "openai" | "commandcode" => Format::Chat,
        "openai-responses" => Format::Responses,
        "anthropic" => Format::Messages,
        "gemini" => Format::Gemini,
        "ollama" => Format::Ollama,
        _ => return None,
    };
    let mut url = Url::parse(base).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
        || url.host_str().is_none()
        || base.contains('\\')
        || base.len() > 2048
        || !(base.starts_with("https://") || base.starts_with("http://"))
        || base.starts_with("https:///")
        || base.starts_with("http:///")
        || base.chars().any(char::is_control)
        || base.contains('@')
        || base.chars().any(char::is_whitespace)
    {
        return None;
    }
    let path = url.path().trim_end_matches('/');
    let suffix = match format {
        Format::Chat => "/chat/completions",
        Format::Responses => "/responses",
        Format::Messages => "/messages",
        Format::Ollama => "/api/chat",
        Format::Gemini => "",
    };
    let path = if path.is_empty() {
        match format {
            Format::Gemini => "/v1beta",
            Format::Ollama => "",
            _ => "/v1",
        }
    } else {
        path
    };
    let target = if format == Format::Ollama && path.ends_with("/chat") {
        path.to_owned()
    } else if !suffix.is_empty() && path.ends_with(suffix) {
        path.to_owned()
    } else {
        format!("{path}{suffix}")
    };
    url.set_path(&target);
    Some((format, url))
}

// plan-20261217-kernel：列表与发送使用同一组约束。按供应商取一次凭据，支持 HTTP(S)/IP/Ollama/代理与侧边或工作树会话。
const FROM: &str = " FROM providers p JOIN provider_credentials k ON k.provider_id=p.id";
const ELIGIBLE:&str=" WHERE p.is_active=1 AND p.auth_status IS NULL AND coalesce(p.api_key,'')=''
          AND k.is_active=1 AND k.token_ref IS NULL AND substr(k.api_key,1,6)='ccdp1:'
          AND k.status IN ('ok','cooldown') AND coalesce(julianday(k.cooldown_until),0)<=julianday('now')
          AND json_extract(CASE WHEN json_valid(k.extra) THEN k.extra ELSE '{}' END,'$.approved_base')=p.base_url
          AND json_extract(CASE WHEN json_valid(k.extra) THEN k.extra ELSE '{}' END,'$.approved_format')=p.api_format
          AND json_type(CASE WHEN json_valid(k.extra) THEN k.extra ELSE '{}' END,'$.proof')='text'";
const ORDER: &str =
    " ORDER BY CASE WHEN p.credential_strategy='sticky' THEN k.last_ok_at END DESC,k.priority,k.id";
const FIELDS: &str =
    "SELECT p.id,p.api_format,p.base_url,k.id,k.api_key,json_extract(k.extra,'$.proof'),coalesce(p.proxy_mode,'direct'),coalesce(p.proxy_url,'')";
fn read(row: &rusqlite::Row) -> rusqlite::Result<Option<Binding>> {
    let (provider, kind, base, credential, record, proof, proxy_mode, proxy_url) = (
        row.get(0)?,
        row.get::<_, String>(1)?,
        row.get::<_, String>(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get::<_, String>(6)?,
        row.get::<_, String>(7)?,
    );
    Ok(endpoint(&kind, &base).map(|(format, url)| Binding {
        url,
        format,
        provider,
        credential,
        model: 0,
        record,
        proof,
        proxy_mode,
        proxy_url,
        base,
        name: String::new(),
        owner: None,
        room_owner: None,
        aux_session: None,
        actor_owner: None,
    }))
}
pub fn inventory(c: &Connection) -> Result<HashMap<i64, Binding>> {
    let mut out = HashMap::new();
    let mut stmt = c.prepare_cached(&format!("{FIELDS}{FROM}{ELIGIBLE}{ORDER}"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if let Some(b) = read(row)? {
            out.entry(b.provider).or_insert(b);
        }
    }
    Ok(out)
}
pub fn select(c: &Connection, mid: i64) -> Result<Option<Binding>> {
    let sql=format!("{FIELDS},m.name{FROM} JOIN models m ON m.provider_id=p.id{ELIGIBLE} AND m.id=? AND m.is_active=1 AND coalesce(m.api_key,'')=''
          AND p.api_format=m.api_format AND coalesce(m.base_url,'') IN ('',p.base_url){ORDER} LIMIT 1");
    c.prepare_cached(&sql)?
        .query_row([mid], |row| {
            let mut b = read(row)?;
            if let Some(value) = &mut b {
                value.model = mid;
                value.name = row.get(8)?;
            }
            Ok(b)
        })
        .optional()
        .map(Option::flatten)
        .map_err(Into::into)
}
fn digest(base: &str, kind: &str, record: &str) -> String {
    hash(
        format!(
            "chatcoder/main-dialogue/v1/{kind}/{base}/{}",
            hash(record.as_bytes())
        )
        .as_bytes(),
    )
}
pub fn prepare_grant(pid: i64, id: i64, base: &str, kind: &str, record: &str) -> Result<String> {
    if endpoint(kind, base).is_none() {
        return Err(fail(422, "需要有效的 HTTP/HTTPS 供应商地址和支持的协议"));
    }
    key_vault::open(pid, id, record)?;
    key_vault::seal(pid, id, &digest(base, kind, record))
}
impl Binding {
    pub fn revision(&self, mid: i64, name: &str, kind: &str, base: &str) -> Option<String> {
        (self.format.name() == kind && self.base == base)
            .then(|| hash(format!("{mid}/{name}/{}", self.proof).as_bytes()))
    }
    pub fn stamp(&self) -> String {
        self.revision(self.model, &self.name, self.format.name(), &self.base)
            .unwrap()
    }
    pub fn attach(mut self, c: &Connection, sid: i64) -> Result<Self> {
        let project = c
            .query_row(
                "SELECT s.project_id FROM sessions s JOIN projects p ON p.id=s.project_id
            WHERE s.id=? AND s.model_id=? AND s.status='active' AND NOT p.archived",
                params![sid, self.model],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| fail(409, "会话项目或模型已变化，未发送"))?;
        self.owner = Some((sid, project));
        Ok(self)
    }
    /// The explicitly configured desktop actor is a separate credential binding,
    /// bound only to this live ordinary turn and its authorized main planner.
    /// It must not use the unmetered single-purpose aux path or impersonate the
    /// session model. Re-run all checks immediately before each actual send.
    pub(crate) fn attach_actor(mut self, c: &Connection, sid: i64, tid: i64, aid: i64) -> Result<Self> {
        if crate::global::limits().desktop_actor_model_id != self.model {
            return Err(fail(409, "操控快模型设置已变化，未发送"));
        }
        let (project, planner): (i64, i64) = c.query_row(
            "SELECT s.project_id,a.model_id FROM sessions s JOIN projects p ON p.id=s.project_id
             JOIN turns t ON t.session_id=s.id JOIN agents a ON a.session_id=s.id AND a.turn_id=t.id
             WHERE s.id=?1 AND t.id=?2 AND a.id=?3 AND s.status='active' AND NOT p.archived
             AND t.status='running' AND NOT t.inherited AND a.kind='main' AND a.status='running'
             AND s.permission_mode IN ('agent','workflow') AND s.model_id=a.model_id
             AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='turn.cancel')",
            params![sid,tid,aid], |r| Ok((r.get(0)?,r.get(1)?)),
        ).optional()?.ok_or_else(|| fail(409, "操控快模型的会话、主代理或轮次授权已变化，未发送"))?;
        if planner == self.model { return Err(fail(409, "快模型与主模型相同，继续使用主模型")); }
        // A BYOK planner must still own the original admitted request. Local
        // planners have no native provider receipt; they cannot impersonate a
        // revoked BYOK planner to send to another provider.
        if let Some(main) = select(c, planner)? {
            verify_turn(c, sid, tid, &main.attach(c, sid)?)?;
        } else if c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='native.provider.send')",
            params![sid,tid], |r| r.get::<_,bool>(0))? {
            return Err(fail(409, "主模型授权已撤销，未发送操控快模型"));
        }
        self.owner = Some((sid,project));
        self.room_owner = None;
        self.aux_session = None;
        self.actor_owner = Some((tid,aid,planner));
        Ok(self)
    }
    pub fn attach_room(mut self, c: &Connection, rid: i64) -> Result<Self> {
        let ok: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM collaboration_rooms r JOIN projects p ON p.id=r.project_id WHERE r.id=?1 AND NOT r.archived AND NOT p.archived)",
            [rid],
            |r| r.get(0),
        )?;
        if !ok {
            return Err(fail(409, "协作房间或项目已归档，未发送"));
        }
        self.owner = None;
        self.room_owner = Some(rid);
        self.aux_session = None;
        self.actor_owner = None;
        Ok(self)
    }
    /// plan-r0108-14：审批解释/语音校对等单次纯文本辅助请求绑定；允许使用专用模型或切换后的会话模型，不强制 s.model_id == self.model。
    pub fn attach_aux(mut self, c: &Connection, sid: i64) -> Result<Self> {
        if sid > 0 {
            let ok: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND status='active')",
                [sid],
                |r| r.get(0),
            )?;
            if !ok {
                return Err(fail(409, "会话未处于活跃状态，未发送辅助请求"));
            }
        }
        self.owner = None;
        self.room_owner = None;
        self.aux_session = Some(sid);
        self.actor_owner = None;
        Ok(self)
    }
    pub fn project(&self) -> Option<i64> {
        self.owner.map(|o| o.1)
    }
    pub fn permits(&self, sid: i64, model: &V) -> bool {
        if model != &self.name {
            return false;
        }
        if let Some((owner, _)) = self.owner {
            return owner == sid;
        }
        if let Some(rid) = self.room_owner {
            return sid == -rid || sid == 0;
        }
        if let Some(aux_sid) = self.aux_session {
            return aux_sid == sid;
        }
        false
    }

    pub async fn authorize(&self, db: &Db, tid: i64) -> Result<(&'static str, HeaderValue)> {
        if let Some(aux_sid) = self.aux_session {
            let candidate = self.clone();
            let header = tokio::task::spawn_blocking(move || candidate.header())
                .await
                .map_err(|_| fail(503, "密钥读取未完成"))??;
            let expected = self.clone();
            db.run(false, move |c| {
                let current = select(c, expected.model)?
                    .ok_or_else(|| fail(409, "模型授权已撤销"))?
                    .attach_aux(c, aux_sid)?;
                if current != expected {
                    return Err(fail(409, "供应商或会话配置已变化，未发送"));
                }
                Ok(())
            })
            .await?;
            return Ok(header);
        }
        if let Some(rid) = self.room_owner {
            let candidate = self.clone();
            let header = tokio::task::spawn_blocking(move || candidate.header())
                .await
                .map_err(|_| fail(503, "密钥读取未完成"))??;
            let expected = self.clone();
            db.run(false, move |c| {
                let current = select(c, expected.model)?
                    .ok_or_else(|| fail(409, "模型授权已撤销"))?
                    .attach_room(c, rid)?;
                if current != expected {
                    return Err(fail(409, "供应商或房间配置已变化，未发送"));
                }
                Ok(())
            })
            .await?;
            return Ok(header);
        }
        let (sid, _) = self.owner.ok_or_else(|| fail(409, "未绑定发送会话"))?;
        if let Some((actor_tid, aid, _)) = self.actor_owner {
            if tid != actor_tid { return Err(fail(409, "快模型轮次不匹配，未发送")); }
            let candidate = self.clone();
            let header = tokio::task::spawn_blocking(move || candidate.header())
                .await.map_err(|_| fail(503, "密钥读取未完成"))??;
            let expected = self.clone();
            db.run(true, move |c| {
                let current = select(c, expected.model)?.ok_or_else(|| fail(409, "快模型授权已撤销"))?
                    .attach_actor(c, sid, actor_tid, aid)?;
                if expected != current { return Err(fail(409, "快模型或主会话授权已变化，未发送")); }
                persist_dispatch(c, sid, actor_tid)?;
                let detail = json!({"model_id":current.model,"revision":current.stamp(),
                    "project":current.project(),"main_agent_id":aid});
                c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail)
                 SELECT ?1,?2,'native.provider.actor_dispatch',?3
                 WHERE NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
                    AND action='native.provider.actor_dispatch' AND detail=?3)", params![sid,actor_tid,detail])?;
                if !c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
                    AND action='native.provider.actor_dispatch' AND detail=?3)", params![sid,actor_tid,detail], |r|r.get::<_,bool>(0))? {
                    return Err(fail(409, "无法确认快模型发送回执，未发送"));
                }
                Ok(())
            }).await?;
            return Ok(header);
        }
        let candidate = self.clone();
        let header = tokio::task::spawn_blocking(move || candidate.header())
            .await
            .map_err(|_| fail(503, "密钥读取未完成"))??;
        // plan-20261217-kernel：解密不占连接。先落下可能已出站的边界，再把请求交给网络；
        // 若此时崩溃，宁可要求核查也不能将已收费的请求误当作可安全重试。
        let expected = self.clone();
        db.run(true, move |c| {
            let current = select(c, expected.model)?
                .ok_or_else(|| fail(409, "模型授权已撤销"))?
                .attach(c, sid)?;
            if current != expected {
                return Err(fail(409, "供应商或会话配置已变化，未发送"));
            }
            mark_dispatch(c, sid, tid, &current)
        })
        .await?;
        Ok(header)
    }
    fn header(&self) -> Result<(&'static str, HeaderValue)> {
        let approved = key_vault::open(self.provider, self.credential, &self.proof)?;
        if *approved != digest(&self.base, self.format.name(), &self.record) {
            return Err(fail(409, "凭据授权与目标不一致"));
        }
        let key = key_vault::open(self.provider, self.credential, &self.record)?;
        let (name, value) = match self.format {
            Format::Messages => ("x-api-key", key),
            Format::Gemini => ("x-goog-api-key", key),
            _ => (
                "authorization",
                Zeroizing::new(format!("Bearer {}", key.as_str())),
            ),
        };
        let mut value =
            HeaderValue::from_str(&value).map_err(|_| fail(422, "密钥不能用于请求头"))?;
        value.set_sensitive(true);
        Ok((name, value))
    }
}
pub fn grant(c: &Connection, pid: i64, id: i64, base: &str, kind: &str, proof: &str) -> Result<()> {
    if endpoint(kind, base).is_none() {
        return Err(fail(422, "需要有效的 HTTP/HTTPS 供应商地址和支持的协议"));
    }
    let changed = c.execute(
        "UPDATE provider_credentials SET extra=? WHERE id=? AND provider_id=?
         AND EXISTS(SELECT 1 FROM providers WHERE id=? AND base_url=? AND api_format=? AND auth_status IS NULL
          AND coalesce(api_key,'')='')",
        params![json!({"approved_base":base,"approved_format":kind,"proof":proof}), id, pid, pid, base, kind],
    )?;
    if changed != 1 {
        return Err(fail(409, "供应商已变更，请重新确认目的地址"));
    }
    Ok(())
}
enum SendEvidence {
    NoMatch,
    Match,
    Unverifiable,
}

fn send_evidence(
    c: &Connection,
    sid: i64,
    tid: Option<i64>,
    value: &str,
    project: Option<i64>,
) -> Result<SendEvidence> {
    // Only fixed SQL fragments vary by scope; caller values are always bound.
    // A known duplicate already denies a new intent. A turn requires readable
    // evidence throughout its own scope, even when another row would match.
    let (scope, matches, match_rank, damaged_rank) = if tid.is_some() {
        (
            " AND turn_id=?4",
            "json_extract(detail,'$.revision')=?2 AND json_extract(detail,'$.project')=?3",
            1_i64,
            2_i64,
        )
    } else {
        ("", "json_extract(detail,'$.request')=?2", 2_i64, 1_i64)
    };
    let sql = format!(
        "SELECT coalesce(max(CASE WHEN json_valid(detail,10) THEN
            CASE WHEN json_type(detail,'$.request')='text'
                AND json_extract(detail,'$.request')<>''
                AND json_type(detail,'$.revision')='text'
                AND json_extract(detail,'$.revision')<>''
                AND json_type(detail,'$.project') IN ('integer','real')
            THEN CASE WHEN {matches} THEN {match_rank} ELSE 0 END
            ELSE {damaged_rank} END
        ELSE {damaged_rank} END),0)
        FROM audit_logs WHERE session_id=?1 AND action='native.provider.send'{scope}"
    );
    let mut statement = c.prepare_cached(&sql)?;
    let rank = match tid {
        Some(tid) => statement.query_row(params![sid, value, project, tid], |r| r.get::<_, i64>(0)),
        None => statement.query_row(params![sid, value], |r| r.get::<_, i64>(0)),
    }?;
    Ok(match rank {
        0 => SendEvidence::NoMatch,
        value if value == match_rank => SendEvidence::Match,
        _ => SendEvidence::Unverifiable,
    })
}

fn unverifiable_send() -> Fault {
    fail(409, "原发送记录无法核对，未发送本次请求")
}

// plan-20261217-kernel：入口保存授权版本和请求号，不持久化请求头。重复提交须先核对已有轮次。
pub fn verify_intent(c: &Connection, sid: i64, b: &Binding, body: &V) -> Result<String> {
    if body["provider_revision"] != b.stamp()
        || body["project_id"].as_i64() != b.project()
        || body["model_id"] != b.model
    {
        return Err(fail(409, "项目、模型或发送授权已变化，请刷新后重试"));
    }
    request_number(c,sid,body)
}
pub(crate) fn request_number(c:&Connection,sid:i64,body:&V)->Result<String>{
    let id = body["client_request_id"]
        .as_str()
        .filter(|s| {
            (16..=80).contains(&s.len())
                && s.bytes().all(|x| x.is_ascii_alphanumeric() || x == b'-')
        })
        .ok_or_else(|| fail(422, "需要有效的发送请求编号"))?;
    match send_evidence(c, sid, None, id, None)? {
        SendEvidence::NoMatch => Ok(id.to_owned()),
        SendEvidence::Match => Err(fail(409, "该请求已提交，请核对会话记录")),
        SendEvidence::Unverifiable => Err(unverifiable_send()),
    }
}
pub fn remember(c: &Connection, sid: i64, tid: i64, b: &Binding, request: &str) -> Result<()> {
    record_request(c,sid,tid,&b.stamp(),b.project(),request)
}
pub(crate) fn record_request(c:&Connection,sid:i64,tid:i64,revision:&str,project:Option<i64>,request:&str)->Result<()>{
    let detail = json!({"revision":revision,"project":project,"request":request,"delivery":"admitted"});
    let added = c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'native.provider.send',?)",
        params![sid,tid,detail])?;
    if added != 1 || !c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs
        WHERE id=?1 AND session_id=?2 AND turn_id=?3 AND action='native.provider.send' AND detail=?4)",
        params![c.last_insert_rowid(),sid,tid,detail], |r| r.get::<_,bool>(0))? {
        return Err(fail(409, "无法确认发送受理记录，未发送"));
    }
    Ok(())
}
pub fn verify_turn(c: &Connection, sid: i64, tid: i64, b: &Binding) -> Result<()> {
    match send_evidence(c, sid, Some(tid), &b.stamp(), b.project())? {
        SendEvidence::Match => Ok(()),
        SendEvidence::NoMatch => Err(fail(409, "原轮次的项目或授权已变化，请重新发起")),
        SendEvidence::Unverifiable => Err(unverifiable_send()),
    }
}
// plan-20261217-kernel：同轮提问、追加输入和经确认的计划可以继续，但只需一条不可回退的
// 出站标记。保留原受理凭证，不修改已写入的审计记录，也不在持锁期间连接供应商。
fn mark_dispatch(c: &Connection, sid: i64, tid: i64, b: &Binding) -> Result<()> {
    verify_turn(c, sid, tid, b)?;
    let running: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND id=?2 AND status='running'
          AND NOT inherited AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
          AND action='turn.cancel'))",
        [sid, tid],
        |r| r.get(0),
    )?;
    if !running {
        return Err(fail(409, "原轮次已停止，未发送"));
    }
    persist_dispatch(c, sid, tid)
}

fn persist_dispatch(c: &Connection, sid: i64, tid: i64) -> Result<()> {
    c.execute(
        "INSERT INTO audit_logs(session_id,turn_id,action,detail)
         SELECT ?1,?2,'native.provider.dispatch','{}'
         WHERE NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
           AND action='native.provider.dispatch')",
        [sid, tid],
    )?;
    // A zero-row write is valid only when this same turn really already
    // has its dispatch marker (question/follow-up). Never infer it from
    // successful SQL execution alone, or a later resume may re-send.
    if !c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
        AND action='native.provider.dispatch')", [sid,tid], |r| r.get::<_,bool>(0))? {
        return Err(fail(409, "无法确认发送前记录，未发送"));
    }
    Ok(())
}

// 旧版只有一条发送审计，没有出站前标记。不能凭没有本地输出推断供应商没收到。
pub fn before_dispatch(c: &Connection, sid: i64, tid: i64) -> Result<bool> {
    Ok(c.query_row(
        "SELECT count(*)=1 AND count(*) FILTER(WHERE action='native.provider.send'
           AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.delivery')='admitted' ELSE 0 END)=1
         FROM audit_logs WHERE session_id=? AND turn_id=?
           AND action IN ('native.provider.send','native.provider.dispatch','turn.cancel')",
        [sid, tid],
        |r| r.get(0),
    )?)
}

pub fn verify_resume(c: &Connection, sid: i64, tid: i64, b: &Binding) -> Result<()> {
    verify_turn(c, sid, tid, b)?;
    if !before_dispatch(c, sid, tid)? {
        return Err(fail(409, "供应商可能已收到原请求，请先核对记录，未重发"));
    }
    Ok(())
}

pub fn reject_retarget(c: &Connection, sid: i64, tid: i64) -> Result<()> {
    if c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=? AND turn_id=? AND action IN ('native.provider.send','native.provider.dispatch'))",
        params![sid,tid],|r|r.get::<_,bool>(0))?{return Err(fail(409,"原轮次的授权已失效，未改投其他服务"));}
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dispatch_sql_success_is_not_proof_if_the_exact_marker_is_missing() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE audit_logs(session_id INTEGER,turn_id INTEGER,action TEXT,detail TEXT);
            INSERT INTO audit_logs VALUES(2,9,'native.provider.dispatch','{}');
            CREATE TEMP TRIGGER ignore_fixture BEFORE INSERT ON main.audit_logs
              WHEN NEW.session_id=1 BEGIN SELECT RAISE(IGNORE); END;").unwrap();
        assert_eq!(persist_dispatch(&c, 1, 9).unwrap_err().0.as_u16(), 409);
        persist_dispatch(&c, 2, 9).unwrap();
        c.execute_batch("DROP TRIGGER ignore_fixture;").unwrap();
        persist_dispatch(&c, 1, 9).unwrap();
        persist_dispatch(&c, 1, 9).unwrap();
        assert_eq!(c.query_row("SELECT count(*) FROM audit_logs", [], |r| r.get::<_,i64>(0)).unwrap(), 2);
    }

    #[test]
    fn explicit_destinations_only() {
        for value in [
            "https://user:pass@example.invalid",
            "https://example.invalid/?key=1",
            "https://example.invalid/#frag",
            "file:///c:/data",
        ] {
            assert!(endpoint("openai", value).is_none());
        }
        let (_, url) = endpoint("openai", "https://example.invalid/v1/").unwrap();
        assert_eq!(url.as_str(), "https://example.invalid/v1/chat/completions");
        let (fmt, ollama_url) = endpoint("ollama", "http://127.0.0.1:11434").unwrap();
        assert_eq!(fmt, Format::Ollama);
        assert_eq!(ollama_url.as_str(), "http://127.0.0.1:11434/api/chat");
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn no_network_key_binding_test() {
        let path = std::env::temp_dir().join(format!(
            "cc-byok-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = Db::start(path.clone(), true, true, false).unwrap();
        let bound=db.run(true,|c|{
            c.execute_batch("INSERT INTO providers(id,name,api_format,is_active,base_url,proxy_mode,credential_strategy)
              VALUES(1,'P','openai',1,'https://example.invalid/v1','inherit','sticky');
              INSERT INTO models(id,name,provider_id,intelligence_level,source_type,is_active,is_multimodal,api_format)
              VALUES(1,'M',1,1,'byok',1,0,'openai')")?;
            let data=key_vault::seal(1,2,"synthetic-only")?;
            c.execute("INSERT INTO provider_credentials(id,provider_id,api_key,priority,is_active,status) VALUES(2,1,?,1,1,'ok')",[&data])?;
            assert!(select(c,1)?.is_none());
            let proof=prepare_grant(1,2,"https://example.invalid/v1","openai",&data)?;
            assert!(grant(c,1,2,"https://other.invalid","openai",&proof).is_err());
            grant(c,1,2,"https://example.invalid/v1","openai",&proof)?;
            c.execute_batch("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
                VALUES(1,'test','offline',0,0,0,0);
                INSERT INTO sessions(id,project_id,model_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
                VALUES(1,1,1,'active',0,'agent',0,'none',0);
                INSERT INTO turns(id,session_id,status,token_usage) VALUES(1,1,'running',0)")?;
            let binding = select(c,1)?.unwrap().attach(c,1)?;
            remember(c,1,1,&binding,"local-synthetic-request")?;
            verify_resume(c,1,1,&binding)?;
            Ok(binding)
        }).await.unwrap();
        assert!(bound.authorize(&db, 2).await.is_err());
        assert!(!bound.permits(2, &json!("M")));
        assert!(!bound.permits(1, &json!("another")));
        let (name, value) = bound.authorize(&db, 1).await.unwrap();
        assert_eq!(name, "authorization");
        assert!(value.is_sensitive());
        assert_eq!(value, "Bearer synthetic-only");
        let copy = bound.clone();
        db.run(true, move |c| {
            assert!(verify_resume(c, 1, 1, &copy).is_err());
            verify_turn(c, 1, 1, &copy)?;
            mark_dispatch(c, 1, 1, &copy)?;
            assert_eq!(
                c.query_row(
                    "SELECT count(*) FROM audit_logs WHERE action='native.provider.dispatch'",
                    [],
                    |r| r.get::<_, i64>(0)
                )?,
                1
            );
            c.execute("UPDATE providers SET base_url='https://other.invalid'", [])?;
            Ok(())
        })
        .await
        .unwrap();
        assert!(bound.authorize(&db, 1).await.is_err());
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}
