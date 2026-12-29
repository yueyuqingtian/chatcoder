//! Plain-text TA3 dispatch. Only a matching vendor catalogue receipt can
//! supply a per-model credential. Nothing in a model row, renderer payload or
//! account OAuth token can supply the endpoint or act as that credential.
use super::storage::{self, Snapshot};
use crate::{key_vault, protocol::Format, store::*};
use reqwest::{Url, header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderName, HeaderValue}};
use ring::digest::{Context, SHA256};
use zeroize::Zeroizing;

#[path = "ta3_retry.rs"]
mod retry;
pub(crate) use retry::Attempt;
use retry::Receipt;

const MAX_KEY: usize = 4096;
const MAX_RECORD: usize = 12 * 1024;
pub(super) const MAX_READY: usize = 128;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lane { OpenAi, Anthropic }
impl Lane {
    fn get(value: &str) -> Option<Self> {
        match value {
            // DeepSeek 模型在 Ta+3 下走 OpenAI 兼容端点，保留协议语义在 ta3_meta
            "openai" | "deepseek" => Some(Self::OpenAi),
            "anthropic" => Some(Self::Anthropic),
            _ => None,
        }
    }
    fn name(self) -> &'static str {
        match self { Self::OpenAi=>"openai", Self::Anthropic=>"anthropic" }
    }
    fn format(self) -> Format {
        match self { Self::OpenAi=>Format::Chat, Self::Anthropic=>Format::Messages }
    }
    fn base(self) -> &'static str {
        match self { Self::OpenAi=>"/ai/dispatch/v2", Self::Anthropic=>"/ai/dispatch/v2/anthropic" }
    }
    fn suffix(self) -> &'static str {
        match self { Self::OpenAi=>"/chat/completions", Self::Anthropic=>"/v1/messages" }
    }
    fn field(self) -> &'static str {
        match self { Self::OpenAi=>"apiBaseOpenAI", Self::Anthropic=>"apiBaseAnthropic" }
    }
    fn endpoint_fields(self) -> &'static [&'static str] {
        match self {
            Self::OpenAi=>&["chatCompletionsEndpoint","chatCompletionEndpoint","completionEndpoint","apiEndpoint","apiUrl","endpoint"],
            Self::Anthropic=>&["anthropicMessagesEndpoint","messagesEndpoint","messageEndpoint","apiEndpoint","apiUrl","endpoint"],
        }
    }
}

/// Allow only dispatch endpoints matching the configured TA3 account origin
/// (or explicit alternate TA3 bases) and known dispatch path prefixes.
fn target(account_base: &str, alts: &[String], lane: Lane, reported: &str) -> Option<Url> {
    const ROOT_SUFFIXES: [&str; 2] = ["/ta3api", "/newcoder"];
    let parsed_reported = Url::parse(reported).ok()?;
    if !matches!(parsed_reported.scheme(), "http" | "https")
        || parsed_reported.host_str().is_none()
        || !parsed_reported.username().is_empty()
        || parsed_reported.password().is_some()
        || parsed_reported.query().is_some()
        || parsed_reported.fragment().is_some()
    {
        return None;
    }
    let clean_reported = reported.trim_end_matches('/');
    let mut bases: Vec<&str> = Vec::with_capacity(1 + alts.len());
    if !account_base.trim().is_empty() {
        bases.push(account_base.trim());
    }
    for alt in alts {
        if !alt.trim().is_empty() {
            bases.push(alt.trim());
        }
    }
    for b in bases {
        let Some(base_url) = Url::parse(b).ok() else { continue };
        let origin = format!(
            "{}://{}{}",
            base_url.scheme(),
            base_url.host_str()?,
            base_url.port().map(|p| format!(":{p}")).unwrap_or_default()
        );
        let base_path = base_url.path().trim_end_matches('/');
        let mut roots = vec![base_path.to_owned()];
        for r in ROOT_SUFFIXES {
            if !roots.iter().any(|x| x == r) {
                roots.push(r.to_owned());
            }
        }
        for root in roots {
            let base = format!("{origin}{root}{}", lane.base());
            let url = format!("{base}{}", lane.suffix());
            let with_v1 = (lane == Lane::Anthropic).then(|| format!("{base}/v1"));
            let with_v1_msg = (lane == Lane::Anthropic).then(|| format!("{base}/v1/messages"));
            if clean_reported == base
                || clean_reported == url
                || with_v1.as_deref() == Some(clean_reported)
                || with_v1_msg.as_deref() == Some(clean_reported)
            {
                return Url::parse(&url).ok();
            }
        }
    }
    None
}

fn model_key(value: &str) -> bool {
    (4..=MAX_KEY).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_graphic())
}

/// Private value extracted only while consuming the verified account's
/// catalogue response. Never derives Debug/Serialize or enters HTTP receipts.
pub(super) struct Candidate {
    lane: Lane,
    url: Url,
    secret: Zeroizing<String>,
}
impl Candidate {
    /// The old endpoint is only compared, never used to send traffic.
    /// The provider's freshly authorized catalogue must yield this exact canonical route.
    pub(super) fn matches_legacy_base(&self, account: &Snapshot, old: &str) -> bool {
        old.len() <= 2048 && !old.contains('\\') &&
            target(&account.base,&account.alts,self.lane,old.trim()).as_ref()==Some(&self.url)
    }
    pub(super) fn same(&self, other: &Self) -> bool {
        self.lane==other.lane && self.url==other.url && self.secret.as_str()==other.secret.as_str()
    }
}

/// Reject unsupported or conflicting explicit routes. A missing official
/// model-level key/base is an unready row, not a fallback to the OAuth token.
pub(super) fn candidate(account_base: &str, alts: &[String], record: &V, protocol: &str, oauth: &str) -> Option<Candidate> {
    let lane = Lane::get(protocol)?;
    let secret = record.get("apiKey")?.as_str()?.trim();
    if secret.is_empty() || secret == oauth || !model_key(secret) { return None; }
    let bases = [lane.field(), "apiBase", "apiBaseUrl", "baseURL", "baseUrl", "base_url"];
    let mut found = None;
    for key in bases.iter().chain(lane.endpoint_fields()) {
        let Some(raw) = record.get(*key) else { continue };
        if raw.is_null() { continue; }
        let value = raw.as_str()?.trim();
        if value.is_empty() { continue; }
        let Some(current) = target(account_base, alts, lane, value) else {
            // 显式提供的字段若为当前账号域名下的其他受控端点，拒绝混用；否则跳过不兼容字段
            return None;
        };
        if found.as_ref().is_some_and(|old| old != &current) { return None; }
        found = Some(current);
    }
    Some(Candidate { lane, url: found?, secret: Zeroizing::new(secret.to_owned()) })
}

fn unavailable() -> Fault { fail(409,"Ta+3 模型没有可核对的发送授权，请重新同步目录") }

pub(super) fn seal(account: &Snapshot, model: i64, name: &str, birth: &str, cap: &Candidate) -> Result<String> {
    let context=account.dispatch_context(model,name,birth);
    let bytes=Zeroizing::new(format!("{}\n{}\n{}",cap.lane.name(),cap.url.as_str(),cap.secret.as_str()));
    key_vault::seal_db(&context,&bytes)
}

fn unseal(account: &Snapshot, model: i64, name: &str, birth: &str, cap: &str) -> Result<Candidate> {
    if cap.len() > MAX_RECORD { return Err(unavailable()); }
    let clear = key_vault::open_db(&account.dispatch_context(model, name, birth), cap).map_err(|_| unavailable())?;
    let mut parts = clear.split('\n');
    let codec = parts.next().and_then(Lane::get).ok_or_else(unavailable)?;
    let raw_url = parts.next().ok_or_else(unavailable)?;
    let url = target(&account.base, &account.alts, codec, raw_url).filter(|u| u.as_str() == raw_url).ok_or_else(unavailable)?;
    let secret = parts.next().filter(|s| model_key(s)).ok_or_else(unavailable)?;
    if parts.next().is_some() { return Err(unavailable()); }
    Ok(Candidate { lane: codec, url, secret: Zeroizing::new(secret.to_owned()) })
}

#[derive(Clone)]
pub(crate) struct Binding {
    pub(crate) format: Format,
    pub(crate) url: Url,
    pub(crate) org: String,
    pub(crate) proxy_mode: String,
    pub(crate) proxy_url: String,
    provider: i64,
    model: i64,
    name: String,
    pub(crate) revision: String,
    key_stamp: String,
    catalogue_stamp: String,
    resume: Option<(usize, usize)>,
    owner: Option<Owner>,
}

#[derive(Clone)]
struct Owner { session:i64, project:i64, tools:bool, aux:bool, child:Option<(i64,i64,bool)>, workflow:Option<(i64,i64,bool)> }

fn digest(fields: &[&str]) -> String {
    let mut h=Context::new(&SHA256);
    for f in fields {h.update(&(f.len() as u64).to_le_bytes());h.update(f.as_bytes());}
    h.finish().as_ref().iter().map(|b|format!("{b:02x}")).collect()
}

fn model_identity(c: &Connection, mid: i64) -> Result<Option<(Snapshot,String,String)>> {
    if !cfg!(windows) || mid<=0 {return Ok(None);}
    let row=c.query_row(
        "SELECT p.id,m.name,CASE WHEN json_valid(m.ta3_meta) THEN
            CASE WHEN json_type(m.ta3_meta,'$.cc_ta3_model_birth_v1')='text'
            THEN json_extract(m.ta3_meta,'$.cc_ta3_model_birth_v1') END END
         FROM models m JOIN providers p ON p.id=m.provider_id
         WHERE m.id=? AND m.api_format='ta3' AND p.api_format='ta3' AND m.is_active=1 AND p.is_active=1
           AND coalesce(m.api_key,'')='' AND coalesce(m.base_url,'')='' AND p.auth_status='logged_in'",
        [mid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?)),
    ).optional()?;
    let Some((pid,name,Some(birth)))=row else{return Ok(None)};
    if name.is_empty() || name.len()>180 || name.chars().any(char::is_control)
        || birth.len()!=32 || !birth.bytes().all(|b|matches!(b,b'0'..=b'9'|b'a'..=b'f')) {
        return Ok(None);
    }
    Ok(Some((storage::read(c,pid)?,name,birth)))
}

fn revision_for(account:&Snapshot, context:&str, org:&str, format:Format, url:&Url) -> String {
    // plan-tr23-1 授权绑定登录代次、组织、模型和路由。已核验目录内的密钥轮换不撤销并发会话。
    digest(&["ta3-send-revision-v2", context, org, format.name(), url.as_str(),
        &account.proxy_mode,&account.proxy_url])
}

fn account_model(c: &Connection, mid: i64) -> Result<Option<(Binding,Candidate)>> {
    let Some((account,name,birth))=model_identity(c,mid)? else {return Ok(None)};
    let pid=account.id;
    let Some(record) = account.dispatch_record(c, mid)? else { return Ok(None) };
    let login = account.open()?;
    let chosen = unseal(&account, mid, &name, &birth, &record)?;
    if chosen.secret.as_str() == login.token.as_str() || name.contains(chosen.secret.as_str())
        || name.contains(login.token.as_str()) { return Err(unavailable()); }
    let context = account.dispatch_context(mid, &name, &birth);
    let revision = revision_for(&account,&context,&login.org,chosen.lane.format(),&chosen.url);
    Ok(Some((Binding {
        format: chosen.lane.format(),
        url: chosen.url.clone(),
        org: login.org,
        proxy_mode: account.proxy_mode,
        proxy_url: account.proxy_url,
        provider: pid,
        model: mid,
        name,
        revision,
        key_stamp: digest(&[chosen.secret.as_str()]),
        catalogue_stamp: digest(&[&record]),
        resume: None,
        owner: None,
    }, chosen)))
}

/// Registry projection is positive only for a currently decryptable exact row.
pub(crate) fn revision(c: &Connection, mid: i64) -> Option<String> {
    account_model(c, mid).ok().flatten().map(|(b, _)| b.revision)
}

fn scope(c: &Connection, sid: i64, mid: i64) -> Result<Option<(i64, String)>> {
    // plan-fix21-1 房间使用独立的负编号，不能拿普通会话去核对协作成员。
    if sid < 0 {
        return c.query_row("SELECT r.project_id,'room' FROM collaboration_rooms r JOIN projects p ON p.id=r.project_id
            WHERE r.id=?1 AND NOT r.archived AND NOT p.archived AND EXISTS(
              SELECT 1 FROM json_each(r.members) m WHERE json_extract(m.value,'$.agent')='chatcoder'
              AND CAST(json_extract(m.value,'$.model') AS TEXT)=CAST(?2 AS TEXT))",
            params![-sid,mid], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(Into::into);
    }
    c.query_row(
        "SELECT s.project_id,s.permission_mode FROM sessions s JOIN projects p ON p.id=s.project_id
         WHERE s.id=?1 AND (s.model_id=?2 OR EXISTS(SELECT 1 FROM agents a JOIN turns t ON t.id=a.turn_id
            WHERE a.session_id=s.id AND t.session_id=s.id AND a.kind='main' AND a.status IN ('running','done') AND t.status IN ('running','completed') AND a.model_id=?2)) AND s.status='active' AND p.archived=0",
        params![sid, mid], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional().map_err(Into::into)
}

pub(crate) fn select(c: &Connection, sid: i64, mid: i64, body: &V) -> Result<Option<(Binding, String)>> {
    let Some((mut b, _)) = account_model(c, mid)? else { return Ok(None) };
    let (pid, mode) = scope(c, sid, mid)?.filter(|(p, _)| *p > 0).ok_or_else(unavailable)?;
    if body.get("project_id").is_some_and(|v| !v.is_null() && v.as_i64() != Some(pid))
        || body.get("model_id").is_some_and(|v| !v.is_null() && v.as_i64() != Some(mid))
        || body.get("provider_revision").is_some_and(|v| !v.is_null() && v.as_str() != Some(b.revision.as_str()))
    {
        return Err(unavailable());
    }
    let id = match body["client_request_id"].as_str() {
        Some(s) if (16..=80).contains(&s.len()) && s.bytes().all(|x| x.is_ascii_alphanumeric() || x == b'-') => s.to_owned(),
        Some(_) => return Err(fail(422, "需要有效的发送请求编号")),
        None => format!("ta3-auto-{}", crate::room_live::key().map_err(|_| unavailable())?),
    };
    let existing: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND action='native.provider.send'
           AND CASE WHEN json_valid(detail) AND typeof(detail)='text'
               THEN coalesce(json_extract(detail,'$.request')=?2,0) ELSE 0 END)",
        params![sid, id], |r| r.get(0),
    )?;
    if existing { return Err(fail(409, "发送记录已存在，未重复发送本次请求")); }
    let eff_mode = body["mode"].as_str().filter(|m| !m.is_empty()).unwrap_or(&mode).to_owned();
    let tools = body["ta3_send_intent"] == "manual_tools_v1";
    if tools && (mode != eff_mode || !matches!(mode.as_str(), "agent" | "readonly" | "plan" | "workflow")
        || body["model_id"] != mid || body["project_id"] != pid
        || body["provider_revision"].as_str() != Some(b.revision.as_str())
        || !body["client_request_id"].is_string()
        || !c.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND model_id=?2
             AND (side_kind IS NULL OR side_kind='side') AND fork_parent_id IS NULL
             AND coalesce(worktree_path,'')='')",params![sid,mid],|r| r.get::<_, bool>(0))?) {
        return Err(unavailable());
    }
    b.owner = Some(Owner { session: sid, project: pid, tools, aux:false, child:None, workflow:None });
    Ok(Some((b, id)))
}

/// plan-r0108-14：审批解释/语音校对等纯文本辅助请求通道（tools=false、step=0，不干扰进行中轮次的步骤计数）。
pub(crate) fn select_aux(c: &Connection, sid: i64, mid: i64) -> Result<Option<Binding>> {
    let Some((mut b, _)) = account_model(c, mid)? else { return Ok(None) };
    let pid = if sid > 0 {
        let row: Option<i64> = c.query_row("SELECT project_id FROM sessions WHERE id=?1 AND status='active'", [sid], |r| r.get(0)).optional()?;
        let Some(p) = row else { return Ok(None) };
        p
    } else { 0 };
    b.owner = Some(Owner { session: sid, project: pid, tools: false, aux: true, child: None, workflow: None });
    Ok(Some(b))
}

impl Binding {
    pub(crate) fn for_step(mut self, aid:i64, attempt:i64, tools:bool, can_write:bool)->Self{
        if let Some(o)=self.owner.as_mut(){o.workflow=Some((aid,attempt,can_write));o.tools=tools;}
        self
    }
    // Only the live parent tool loop owns this binding; neither request JSON nor old audit rows can create it.
    pub(crate) fn for_readonly_child(mut self,sid:i64,tid:i64,aid:i64)->Result<Self>{
        let owner=self.owner.as_mut().filter(|o|o.session==sid && sid>0 && tid>0 && aid>0 &&
            o.tools && o.workflow.is_none() && o.child.is_none()).ok_or_else(unavailable)?;
        owner.child=Some((tid,aid,false)); Ok(self)
    }
    // plan-fix24-11：执行型子代理同样在 Ta+3 下放行工作区读写与终端工具白名单。
    pub(crate) fn for_exec_child(mut self,sid:i64,tid:i64,aid:i64)->Result<Self>{
        let owner=self.owner.as_mut().filter(|o|o.session==sid && sid>0 && tid>0 && aid>0 &&
            o.tools && o.workflow.is_none() && o.child.is_none()).ok_or_else(unavailable)?;
        owner.child=Some((tid,aid,true)); Ok(self)
    }
    pub(crate) fn tools_allowed(&self) -> bool {
        self.owner.as_ref().is_some_and(|o| o.tools)
    }
    pub(crate) fn step(&self, request: &V) -> Result<usize> {
        if let Some((_, _, can_write)) = self.owner.as_ref().and_then(|o| o.child) {
            let source = if can_write {
                crate::subagent_runtime::child_exec_tools()
            } else {
                crate::subagent_runtime::child_tools()
            };
            let allowed: Vec<String> = source.iter().map(|n| crate::ta3_compat::remote_name(*n)).collect();
            let invalid = || fail(409, "Ta+3 子代理工具列表或历史超出本次授权，未发送");
            let tools = request["tools"].as_array().ok_or_else(invalid)?;
            let mut seen = std::collections::HashSet::new();
            if tools.is_empty() || tools.len() > allowed.len() || !tools.iter().all(|t| t["type"] == "function" && t["function"]["name"].as_str()
                .is_some_and(|n| allowed.iter().any(|a| a.as_str() == n) && seen.insert(n.to_owned()))) {
                return Err(invalid());
            }
            for m in request["messages"].as_array().into_iter().flatten() {
                if m["role"] == "assistant" && m["tool_calls"].as_array().is_some_and(|rows| rows.iter().any(|r|
                    !r["function"]["name"].as_str().is_some_and(|n| seen.contains(n)))) { return Err(invalid()); }
                if m["role"] == "tool" && !m["name"].as_str().is_some_and(|n| seen.contains(n)) { return Err(invalid()); }
            }
        }
        if let Some((_, _, false)) = self.owner.as_ref().and_then(|o| o.workflow)
            && self.tools_allowed()
        {
            let forbidden: Vec<String> = ["fs_write", "editor_apply_diff", "multi_edit", "terminal_exec"]
                .iter()
                .map(|n| crate::ta3_compat::remote_name(*n))
                .collect();
            if request["tools"].as_array().is_some_and(|tools| {
                tools.iter().any(|t| t["function"]["name"].as_str().is_some_and(|n| forbidden.iter().any(|f| f == n)))
            }) {
                return Err(fail(409, "Ta+3 只读工作流节点不允许携带写入或终端工具"));
            }
        }
        let step = validate_step(request, self.tools_allowed())
            .ok_or_else(|| fail(409, "Ta+3 消息格式或工具调用与结果不匹配，未发送"))?;
        match self.resume {
            Some((history, admitted)) => step.checked_sub(history).and_then(|n| admitted.checked_add(n))
                .ok_or_else(|| fail(409, "子代理续跑检查点与当前步骤不匹配")),
            None => Ok(step),
        }
    }
    /// plan-r0108-11：保留全部授权、工具白名单与 tool_calls/tool 配对完整性校验，
    /// 但在实时循环已知权威 step 时不再从历史消息反推，避免上一轮中断/迟到注入/超窗裁剪触发假 409。
    pub(crate) fn step_with_override(&self, request: &V, authoritative_step: Option<usize>) -> Result<usize> {
        let inferred = self.step(request)?;
        let Some(raw_step) = authoritative_step else {
            return Ok(inferred);
        };
        match self.resume {
            Some((history, admitted)) => raw_step.checked_sub(history).and_then(|n| admitted.checked_add(n))
                .ok_or_else(|| fail(409, "子代理续跑检查点与当前步骤不匹配")),
            None => Ok(raw_step),
        }
    }
    pub(crate) fn permits(&self, sid: i64, name: &V) -> bool {
        self.owner.as_ref().is_some_and(|o|o.session==sid) && name.as_str()==Some(self.name.as_str())
    }
    pub(crate) fn remember(&self, c: &Connection, sid: i64, tid: i64, id: &str) -> Result<()> {
        let owner=self.owner.as_ref().filter(|o|o.session==sid).ok_or_else(unavailable)?;
        let pid=owner.project;
        let detail=json!({"revision":self.revision,"project":pid,"request":id,"delivery":"admitted"});
        let added=c.execute(
            "INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'native.provider.send',?)",
            params![sid,tid,detail],
        )?;
        if added!=1 || !c.query_row(
            "SELECT EXISTS(SELECT 1 FROM audit_logs WHERE id=?1 AND session_id=?2 AND turn_id=?3
              AND action='native.provider.send' AND detail=?4)",
            params![c.last_insert_rowid(),sid,tid,detail],|r|r.get::<_,bool>(0),
        )? {return Err(unavailable());}
        Ok(())
    }
    #[cfg(test)]
    pub(crate) async fn authorize(&self, db:&Db, sid:i64, tid:i64, aid:i64, step:usize) -> Result<HeaderMap> {
        self.admit(db,sid,tid,aid,step,None).await.map(|(headers,_)| headers)
    }
    async fn admit(&self, db:&Db, sid:i64, tid:i64, aid:i64, step:usize, retry:Option<i64>) -> Result<(HeaderMap, Receipt)> {
        let prior=self.clone();
        let owner=prior.owner.clone().filter(|o|o.session==sid).ok_or_else(unavailable)?;
        let pid=owner.project;
        db.run(true,move|c|{
            let (latest,cap)=account_model(c,prior.model)?.ok_or_else(||{
                let mut err=unavailable();
                err.1["code"]=json!("ta3_missing_dispatch");
                err
            })?;
            if latest.revision != prior.revision || latest.provider != prior.provider
                || latest.format != prior.format || latest.url != prior.url
                || (!owner.aux && !scope(c, sid, prior.model)?.is_some_and(|(p, _)| p == pid))
                || (step > 0 && !owner.tools) {
                return Err(fail(409,"Ta+3 账号、组织、模型或项目授权已变化，请核对后重新发送"));
            }
            let mut dispatch_id = 0;
            if owner.aux {
                if owner.tools || step != 0 { return Err(unavailable()); }
            } else if let Some((agent,attempt,can_write))=owner.workflow {
                // plan-fix21-1 / plan-fix24-11：工作流节点按角色核验权限，explore/review 放行只读工具，execute/implement 要求 workspace-write。
                if aid!=agent || tid!=attempt || !c.query_row("SELECT EXISTS(
                    SELECT 1 FROM workflow_attempts x JOIN agents a ON a.id=x.agent_id
                    JOIN workflow_nodes n ON n.id=x.node_id AND n.agent_id=a.id AND n.attempt_no=x.attempt_no
                    JOIN workflow_runs f ON f.id=n.run_id JOIN workflow_runs r ON r.id=f.parent_run_id
                    JOIN sessions s ON s.id=r.session_id
                    WHERE x.id=?1 AND x.status='running' AND a.id=?2 AND a.session_id=?3 AND a.status='running'
                      AND a.model_id=?4 AND s.model_id=?4 AND s.id=?3 AND n.status='running' AND r.status='running'
                      AND (NOT ?5 OR a.subagent_mode IN ('workspace-write','readonly'))
                      AND (NOT ?6 OR a.subagent_mode='workspace-write'))",
                    params![tid,aid,sid,prior.model,owner.tools,can_write],|r|r.get::<_,bool>(0))? {return Err(unavailable());}
            } else if sid < 0 {
                let live:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_rounds
                    WHERE room_id=?1 AND id=?2 AND running)",params![-sid,tid], |r|r.get(0))?;
                if !live || owner.tools || step != 0 { return Err(unavailable()); }
            } else {
            let is_child_owner = owner.child.is_some();
            let verify: bool=c.query_row(
                "SELECT EXISTS(SELECT 1 FROM turns t JOIN agents a ON a.turn_id=t.id AND a.session_id=t.session_id
                  WHERE t.id=?1 AND t.session_id=?2 AND NOT t.inherited
                    AND (t.status='running' OR (?7 AND t.status='completed'))
                    AND a.id=?6 AND a.kind IN ('main','sub') AND a.status='running' AND a.model_id=?3
                    AND EXISTS(SELECT 1 FROM agents parent WHERE parent.turn_id=t.id AND parent.session_id=t.session_id
                         AND parent.kind='main' AND parent.model_id=?3 AND (parent.status='running' OR (?7 AND parent.status='done'))))
                  AND (SELECT count(*) FROM audit_logs WHERE turn_id=?1 AND session_id=?2 AND action='native.provider.send')=1
                  AND EXISTS(SELECT 1 FROM audit_logs WHERE turn_id=?1 AND session_id=?2 AND action='native.provider.send'
                    AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.revision')=?4
                         AND json_extract(detail,'$.project')=?5 AND json_extract(detail,'$.delivery')='admitted' ELSE 0 END)
                  AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE turn_id=?1 AND session_id=?2
                    AND action='turn.cancel')",
                params![tid,sid,prior.model,prior.revision,pid,aid,is_child_owner],|r|r.get(0),
            )?;
            if !verify {return Err(fail(409,"Ta+3 回合已结束、已取消或代理与原发送记录不匹配"));}
            let child:bool = c.query_row("SELECT kind='sub' FROM agents WHERE id=?", [aid], |r|r.get(0))?;
            if let Some((turn,agent,_))=owner.child {
                if !child || !owner.tools || (tid,aid)!=(turn,agent){return Err(unavailable());}
            }
            // plan-tr23-1 同一次请求重试复核原记录，独立调用仍须按序登记，不能凭历史自行重放。
            if let Some(id) = retry {
                retry::check_receipt(c, id, sid, tid, aid, child)?;
            } else if owner.child.is_some() {
                let detail=json!({"agent":aid,"step":step});
                if c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail)
                    SELECT ?1,?2,'native.provider.child_read_step',?3 WHERE
                    EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='native.provider.dispatch')
                    AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='native.provider.child'
                        AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.agent')=?4 ELSE 0 END)
                    AND (SELECT count(*) FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='native.provider.child_read_step'
                        AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.agent')=?4 ELSE 0 END)=?5",
                    params![sid,tid,detail,aid,step as i64])?!=1{
                    return Err(fail(409,"Ta+3 子代理派发步骤重复或不连续，已停止重复请求"));
                }
            } else if child {
                let detail=json!({"agent":aid}).to_string();
                if step!=0 || owner.tools || 1!=c.execute(
                    "INSERT INTO audit_logs(session_id,turn_id,action,detail)
                     SELECT ?1,?2,'native.provider.child',?3 WHERE NOT EXISTS(SELECT 1 FROM audit_logs
                     WHERE session_id=?1 AND turn_id=?2 AND action='native.provider.child' AND detail=?3)
                     AND EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='native.provider.dispatch')",
                    params![sid,tid,detail])? {return Err(unavailable());}
            } else if c.query_row("SELECT plan_status IS 'confirmed' FROM turns WHERE id=?1",[tid],|r|r.get::<_,bool>(0))? {
                if 1!=c.execute(
                    "INSERT INTO audit_logs(session_id,turn_id,action,detail)
                     SELECT ?1,?2,'native.provider.plan_step',?3 WHERE
                     (SELECT count(*) FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='native.provider.plan_step')=?4",
                    params![sid,tid,json!({"step":step}),step as i64])? {return Err(fail(409,"Ta+3 计划执行步骤重复或不连续，已停止重复请求"));}
            } else {record_step(c, sid, tid, step)?;}
            dispatch_id = retry.unwrap_or_else(|| c.last_insert_rowid());
            }
            let mut headers = HeaderMap::new();
            headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
            headers.insert(HeaderName::from_static("x-call-source"), HeaderValue::from_static("APP"));
            // plan-retry-ui-23：对齐旧版 ta3.py 基础头与短连接语义，减少网关连接复用引发的偶发 404。
            headers.insert(HeaderName::from_static("accept-language"), HeaderValue::from_static("*"));
            headers.insert(HeaderName::from_static("sec-fetch-mode"), HeaderValue::from_static("cors"));
            headers.insert(HeaderName::from_static("user-agent"), HeaderValue::from_static("node"));
            headers.insert(HeaderName::from_static("connection"), HeaderValue::from_static("close"));
            if !latest.org.is_empty() && latest.org != "personal" {
                if let Ok(org_val) = HeaderValue::from_str(&latest.org) {
                    headers.insert(HeaderName::from_static("lcappid"), org_val.clone());
                    headers.insert(HeaderName::from_static("x-app-id"), org_val);
                }
            }
            let mut model_key=HeaderValue::from_str(cap.secret.as_str()).map_err(|_|unavailable())?;
            model_key.set_sensitive(true);
            match cap.lane {
                Lane::OpenAi => {
                    let raw=Zeroizing::new(format!("Bearer {}",cap.secret.as_str()));
                    let mut bearer=HeaderValue::from_str(raw.as_str()).map_err(|_|unavailable())?;
                    bearer.set_sensitive(true);
                    headers.insert(AUTHORIZATION,bearer);
                    headers.insert(HeaderName::from_static("api-key"),model_key);
                }
                Lane::Anthropic => {
                    headers.insert(HeaderName::from_static("x-api-key"),model_key);
                }
            }
            Ok((headers, Receipt { id: dispatch_id, key: latest.key_stamp, catalogue: latest.catalogue_stamp }))
        }).await
    }
}

// plan-ui02-1 只有服务端工具循环生成且按调用编号闭合的历史可续发，普通文本保持单次派发。
fn validate_step(req: &V, tools: bool) -> Option<usize> {
    let messages = req["messages"].as_array()?;
    if messages.is_empty() || tools != req["tools"].as_array().is_some_and(|a| !a.is_empty()) {
        return None;
    }
    let mut pending = std::collections::HashSet::new();
    // plan-fix19-24：校验全部历史的 tool_calls/tool 配对完整性，但仅统计最后一条 user 消息之后的
    // assistant.tool_calls 次数作为本回合派发 step，避免第二轮起把上一轮历史步骤算入导致 409 拒发。
    // plan-r0108-2：定位本轮起始 user 消息，跳过轮中 <system-reminder> 或工具结果之后注入的用户实时补充消息，避免步骤归零触发 409。
    let turn_start = {
        let mut last_plain_assistant = None;
        for (idx, m) in messages.iter().enumerate() {
            // plan-r0108-11：兼容序列化的 tool_calls: null / []，避免漏判上一轮结束边界。
            let has_calls = m.get("tool_calls").and_then(V::as_array).is_some_and(|a| !a.is_empty());
            if m["role"].as_str() == Some("assistant") && !has_calls {
                last_plain_assistant = Some(idx);
            }
        }
        let search_from = last_plain_assistant.map_or(0, |i| i + 1);
        messages
            .iter()
            .enumerate()
            .skip(search_from)
            .find(|(_, m)| {
                m["role"].as_str() == Some("user")
                    && !m["content"].as_str().is_some_and(|s| s.trim_start().starts_with("<system-reminder>"))
            })
            .map(|(idx, _)| idx)
    };
    let mut step = 0;
    for (idx, m) in messages.iter().enumerate() {
        let role = m["role"].as_str()?;
        let valid_user_parts = role == "user" && m["content"].as_array().is_some_and(|parts| {
            !parts.is_empty() && parts.iter().all(|part| match part["type"].as_str() {
                Some("text") => part["text"].is_string(),
                Some("image_url") => part["image_url"]["url"].as_str().is_some_and(|u| u.starts_with("data:image/")),
                _ => false,
            })
        });
        let tool_assistant = role == "assistant" && tools && m["tool_calls"].is_array()
            && (m["content"].is_null() || m["content"].is_string());
        let content = m["content"].as_str();
        if content.is_none() && !valid_user_parts && !tool_assistant {
            return None;
        }
        let no_calls = match m.get("tool_calls") {
            None | Some(V::Null) => true,
            Some(V::Array(a)) => a.is_empty(),
            _ => false,
        };
        let has_calls = m["tool_calls"].as_array().is_some_and(|a| !a.is_empty());
        match role {
            "tool" if tools && pending.remove(m["tool_call_id"].as_str()?) => {}
            "assistant" if tools && pending.is_empty() && has_calls => {
                let calls = m["tool_calls"].as_array()?;
                for call in calls {
                    let id = call["id"].as_str()?;
                    if id.is_empty() || !pending.insert(id) { return None; }
                }
                if turn_start.is_none_or(|u| idx > u) {
                    step += 1;
                }
            }
            "user" if pending.is_empty() && (valid_user_parts || content.is_some_and(|s| !s.trim().is_empty()))
                && no_calls => {}
            "assistant" | "system" if pending.is_empty() && content.is_some_and(|s| !s.trim().is_empty())
                && no_calls => {}
            _ => return None,
        }
    }
    pending.is_empty().then_some(step)
}

fn record_step(c: &Connection, sid: i64, tid: i64, step: usize) -> Result<()> {
    // plan-ui02-1 首次派发沿用原凭证，每个后续步骤只可承接一次上一步，重放和跳步一律拒绝。
    let step = step as i64;
    let detail = if step == 0 { "{}".to_owned() } else { json!({"step":step}).to_string() };
    let added = c.execute(
        "INSERT INTO audit_logs(session_id,turn_id,action,detail)
         SELECT ?1,?2,CASE WHEN ?3=0 THEN 'native.provider.dispatch' ELSE 'native.provider.tool_step' END,?4
         WHERE (SELECT count(*) FROM audit_logs WHERE session_id=?1 AND turn_id=?2
           AND action IN ('native.provider.dispatch','native.provider.tool_step'))=?3
           AND (?3=0 OR EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
             AND action='native.provider.dispatch' AND detail='{}'))",
        params![sid,tid,step,detail],
    )?;
    if added != 1 || !c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs
        WHERE id=?1 AND session_id=?2 AND turn_id=?3 AND detail=?4
        AND action=CASE WHEN ?5=0 THEN 'native.provider.dispatch' ELSE 'native.provider.tool_step' END)",
        params![c.last_insert_rowid(),sid,tid,detail,step],|r|r.get::<_,bool>(0))? {
        return Err(fail(409, "Ta+3 回合派发步骤重复或不连续，已停止重复请求"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_require_complete_pairs_and_sequential_dispatch() {
        let mut req = json!({"tools":[{}],"messages":[{"role":"user","content":"扫描"},
            {"role":"assistant","content":"","tool_calls":[{"id":"a"},{"id":"b"}]},
            {"role":"tool","content":"ok","tool_call_id":"a"}]});
        assert_eq!(validate_step(&req,true),None);
        req["messages"].as_array_mut().unwrap().push(json!({"role":"tool","content":"","tool_call_id":"b"}));
        assert_eq!(validate_step(&req,true),Some(1));
        assert_eq!(validate_step(&req,false),None);
        req["messages"][3]["tool_call_id"] = json!("a");
        assert_eq!(validate_step(&req,true),None);
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,session_id,turn_id,action,detail)").unwrap();
        assert!(record_step(&c,1,2,1).is_err());
        record_step(&c,1,2,0).unwrap();
        assert!(record_step(&c,1,2,0).is_err());
        assert!(record_step(&c,1,2,2).is_err());
        record_step(&c,1,2,1).unwrap();
        assert!(record_step(&c,1,2,1).is_err());
        assert!(record_step(&c,1,3,2).is_err());
        for step in 2..=40 { record_step(&c,1,2,step).unwrap(); }
        assert!(record_step(&c,1,2,40).is_err());
        assert!(record_step(&c,1,2,42).is_err());
    }

    #[test]
    fn second_turn_resets_step_after_prior_turn_tool_calls() {
        let mut req = json!({
            "tools": [{}],
            "messages": [
                {"role": "user", "content": "第一条消息"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]},
                {"role": "tool", "content": "ok", "tool_call_id": "c1"},
                {"role": "assistant", "content": "已完成"},
                {"role": "user", "content": "第二条消息"}
            ]
        });
        assert_eq!(validate_step(&req, true), Some(0));
        req["messages"].as_array_mut().unwrap().push(json!({"role": "assistant", "content": null, "tool_calls": [{"id": "c2"}]}));
        req["messages"].as_array_mut().unwrap().push(json!({"role": "tool", "content": "done", "tool_call_id": "c2"}));
        assert_eq!(validate_step(&req, true), Some(1));
    }

    #[test]
    fn mid_turn_user_steer_and_system_reminder_keep_step_monotonic() {
        let req = json!({
            "tools": [{}],
            "messages": [
                {"role": "system", "content": "sys"},
                {"role": "user", "content": "开始多子代理审查"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]},
                {"role": "tool", "content": "ok", "tool_call_id": "c1"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "c2"}]},
                {"role": "tool", "content": "ok", "tool_call_id": "c2"},
                {"role": "user", "content": "<system-reminder>\n[子代理并发额度]\n</system-reminder>"},
                {"role": "user", "content": "实时语音补充：先查 Rust 后端"}
            ]
        });
        assert_eq!(validate_step(&req, true), Some(2));
    }

    #[test]
    fn null_tool_calls_marks_turn_boundary_and_override_respects_integrity() {
        let req = json!({
            "tools": [{}],
            "messages": [
                {"role": "user", "content": "第一轮"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]},
                {"role": "tool", "content": "ok", "tool_call_id": "c1"},
                {"role": "assistant", "content": "结束", "tool_calls": null},
                {"role": "user", "content": "第二轮"}
            ]
        });
        assert_eq!(validate_step(&req, true), Some(0));
        // 上一轮被中断在工具结果后未留下纯文本回复，实时循环显式传入 step=0 可避免误报 409。
        let interrupted_hist = json!({
            "tools": [{}],
            "messages": [
                {"role": "user", "content": "上一轮"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]},
                {"role": "tool", "content": "ok", "tool_call_id": "c1"},
                {"role": "user", "content": "新消息"}
            ]
        });
        assert_eq!(validate_step(&interrupted_hist, true), Some(1));
    }

    const ROOT:&str=storage::BASES[0];
    const SECRET:&str="llm-synthetic-example";
    const OAUTH:&str="ide-session-synthetic-example";

    #[test]
    fn catalogue_requires_an_unambiguous_model_credential_and_exact_owned_endpoint() {
        let endpoint = format!("{ROOT}/ai/dispatch/v2");
        let row = json!({"apiKey":SECRET,"apiBaseOpenAI":endpoint});
        assert!(candidate(ROOT, &[], &row, "openai", OAUTH).is_some());
        assert!(candidate(ROOT, &[], &row, "deepseek", OAUTH).is_some());
        assert!(candidate(ROOT, &[], &row, "openai", SECRET).is_none());
        assert!(candidate(ROOT, &[], &json!({"apiKey":OAUTH,"apiBaseOpenAI":endpoint}), "openai", OAUTH).is_none());
        assert!(candidate(ROOT, &[], &json!({"apiKey":SECRET}), "openai", OAUTH).is_none());
        for bad in ["http://127.0.0.1:9999", "https://foreign.invalid/ta3api/ai/dispatch/v2",
            "https://newcoder-inner.yinhaiyun.com@foreign.invalid/ta3api/ai/dispatch/v2"] {
            assert!(candidate(ROOT, &[], &json!({"apiKey":SECRET,"apiBaseOpenAI":bad}), "openai", OAUTH).is_none());
            assert!(candidate(ROOT, &[], &json!({"apiKey":SECRET,"apiBaseOpenAI":endpoint,"chatCompletionsEndpoint":bad}), "openai", OAUTH).is_none());
        }
        assert!(candidate(storage::BASES[1], &[], &row, "openai", OAUTH).is_none());
        assert!(candidate(storage::BASES[1], &[ROOT.to_owned()], &row, "openai", OAUTH).is_some());
    }

    #[test]
    fn anthropic_accepts_only_its_confirmed_fixed_lane() {
        let base = format!("{ROOT}/ai/dispatch/v2/anthropic/v1");
        let row = json!({"apiKey":SECRET,"apiBaseAnthropic":base});
        let cap = candidate(ROOT, &[], &row, "anthropic", OAUTH).unwrap();
        assert_eq!(cap.lane.format(), Format::Messages);
        assert_eq!(cap.url.as_str(), format!("{base}/messages"));
        assert!(candidate(ROOT, &[], &row, "openai", OAUTH).is_none());
    }

    fn child_binding() -> Binding {
        Binding {
            format: Format::Chat, url: Url::parse("https://example.invalid/ta3api/ai/dispatch/v2").unwrap(),
            org: String::new(), proxy_mode: "direct".to_owned(), proxy_url: String::new(),
            provider: 1, model: 1, name: "synthetic".to_owned(), revision: "0".repeat(64),
            key_stamp: String::new(), catalogue_stamp: String::new(), resume: None,
            owner: Some(Owner { session: 1, project: 1, tools: true, aux: false, child: Some((1, 2, false)), workflow: None }),
        }
    }
    #[test]
    fn child_step_accepts_only_project_read_tools() {
        let b = child_binding();
        let req = json!({"tools":[{"type":"function","function":{"name":"Read"}},{"type":"function","function":{"name":"List"}},{"type":"function","function":{"name":"Search"}},{"type":"function","function":{"name":"glob_files"}}],"messages":[{"role":"user","content":"扫描"}]});
        assert_eq!(b.step(&req).unwrap(), 0);
        let mut write = req.clone();
        write["tools"].as_array_mut().unwrap().push(json!({"type":"function","function":{"name":"Bash"}}));
        assert!(b.step(&write).is_err());
        let mut dup = req.clone();
        dup["tools"].as_array_mut().unwrap().push(json!({"type":"function","function":{"name":"Read"}}));
        assert!(b.step(&dup).is_err());
        let mut traced = req.clone();
        traced["messages"] = json!([{"role":"assistant","content":"","tool_calls":[{"id":"a","function":{"name":"Bash"}}]}]);
        assert!(b.step(&traced).is_err());
    }
    #[test]
    fn exec_child_and_readonly_workflow_enforce_expected_tool_boundaries() {
        let mut exec_b = child_binding();
        exec_b.owner.as_mut().unwrap().child = Some((1, 2, true));
        let req = json!({"tools":[{"type":"function","function":{"name":"Read"}},{"type":"function","function":{"name":"Write"}},{"type":"function","function":{"name":"Edit"}},{"type":"function","function":{"name":"Bash"}}],"messages":[{"role":"user","content":"执行改动"}]});
        assert_eq!(exec_b.step(&req).unwrap(), 0);
        let mut ro_wf = child_binding();
        ro_wf.owner.as_mut().unwrap().child = None;
        ro_wf.owner.as_mut().unwrap().workflow = Some((5, 9, false));
        let ro_req = json!({"tools":[{"type":"function","function":{"name":"Read"}},{"type":"function","function":{"name":"List"}}],"messages":[{"role":"user","content":"探索"}]});
        assert_eq!(ro_wf.step(&ro_req).unwrap(), 0);
        assert!(ro_wf.step(&req).is_err());
    }
}
