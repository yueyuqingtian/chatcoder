//! plan-co2d-1 只有成员标识参与收件、上下文与历史归属判断。模板只复制可公开的配置。
use super::*;
use crate::room_live::key;
use std::collections::HashMap;
pub(crate) fn ready(c: &Connection) -> bool {
    c.prepare("SELECT 1 FROM collaboration_runs").is_ok()
}
pub(crate) fn digest(value: &V) -> String {
    ring::digest::digest(&ring::digest::SHA256, value.to_string().as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub(crate) fn token(v: &V) -> Result<&str> {
    v.as_str()
        .filter(|s| {
            !s.is_empty() && s.len() <= 96 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        })
        .ok_or_else(|| fail(422, "请求或成员标识无效"))
}
pub(crate) fn field(v: &V, max: usize, required: bool) -> Result<String> {
    let s = v.as_str().unwrap_or("").trim();
    if (required && s.is_empty()) || s.chars().count() > max || s.contains('\0') {
        return Err(fail(422, format!("名称或内容无效，请填写不超过 {max} 字的文本")));
    }
    Ok(s.into())
}
pub(crate) fn strategy(v: &V) -> Result<&str> {
    v.as_str()
        .filter(|s| matches!(*s, "auto" | "parallel" | "discuss" | "orchestrated" | "relay"))
        .ok_or_else(|| fail(422, "请选择本轮协作方式"))
}
pub(crate) fn preference(v: &V) -> Result {
    let agent = match v["agent"].as_str() {
        Some(a @ ("chatcoder" | "codex" | "antigravity")) => a,
        _ => return Err(fail(422, "请选择有效的接入来源")),
    };
    let access = match v["access"].as_str().unwrap_or("readonly") {
        a @ ("readonly" | "ask" | "suggest") => a,
        _ => return Err(fail(422, "成员权限无效")),
    };
    Ok(json!({"agent":agent,"model":field(&v["model"],240,true)?,"effort":field(&v["effort"],40,false)?,
        "access":access,"variant":field(&v["variant"],240,false)?}))
}
fn profile(v: &V) -> Result {
    let mut profile = preference(v)?;
    let name = field(&v["display_name"], 32, true)?;
    if name.chars().any(|c| c.is_whitespace() || c == '@' || c.is_control()) {
        return Err(fail(422, "成员名称不能包含空格或 @"));
    }
    profile["display_name"] = json!(name);
    profile["avatar"] = json!(field(&v["avatar"], 12, false)?);
    profile["role_name"] = json!(field(&v["role_name"], 60, false)?);
    profile["instructions"] = json!(field(&v["instructions"], 8000, false)?);
    profile["roles"] = V::Array(
        list(v.get("role_keys").unwrap_or(&v["roles"]))
            .iter()
            .map(|r| field(r, 64, true).map(V::from))
            .collect::<Result<Vec<_>>>()?,
    );
    if list(&profile["roles"]).len() > 16 {
        return Err(fail(422, "请精简成员角色"));
    }
    Ok(profile)
}
fn normalize_name(s: &str) -> String {
    s.chars()
        .filter(|c| !matches!(c, '\u{200b}'..='\u{200f}' | '\u{feff}'))
        .map(|c| match c {
            '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap(),
            _ => c,
        })
        .collect::<String>()
        .to_lowercase()
}
fn list_profiles(body: &V) -> Result<Vec<V>> {
    let raw = list(&body["members"]);
    if raw.is_empty() || raw.len() > 32 {
        return Err(fail(422, "每个团队需要 1 至 32 位成员"));
    }
    let mut names = HashSet::new();
    let mut refs = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let mut v = profile(item)?;
        let name = normalize_name(v["display_name"].as_str().unwrap());
        if name.is_empty() || !names.insert(name) {
            return Err(fail(422, "成员名称重复，请为每个人起不同的名字"));
        }
        let reference = token(item.get("ref").unwrap_or(&item["member_id"]))?;
        if !refs.insert(reference) {
            return Err(fail(422, "重复的成员标识"));
        }
        v["ref"] = json!(reference);
        out.push(v);
    }
    if !refs.contains(token(&body["lead_ref"])?) {
        return Err(fail(422, "请选择团队内的一位负责人"));
    }
    Ok(out)
}
pub(crate) fn teams(c: &Connection, i: &Input) -> Result {
    if !ready(c) {
        return Err(fail(409, "请先升级资料副本，再使用团队模板"));
    }
    let id = i.ids.get("team_id").map(String::as_str);
    let sql = r#"SELECT id,name,revision,roster AS "members#json",lead_ref,updated FROM collaboration_teams"#;
    if i.method == "GET" {
        return if let Some(id) = id {
            single(rows(c, &format!("{sql} WHERE id=?"), [id])?, "团队不存在")
        } else {
            Ok(V::Array(rows(c, &format!("{sql} ORDER BY updated DESC,id"), [])?))
        };
    }
    let body = &i.body;
    if i.method == "DELETE" {
        let id = id.ok_or_else(|| fail(422, "请指定团队"))?;
        if super::options()["collab_default_team_id"] == id {
            return Err(fail(409, "删除前请先取消默认团队"));
        }
        if c.execute("DELETE FROM collaboration_teams WHERE id=? AND revision=?", params![id, i.int("revision")?])? != 1
        {
            return Err(fail(409, "团队已变化，请刷新后再删除"));
        }
        return Ok(json!(true));
    }
    let name = field(&body["name"], 60, true)?;
    let mut roster = list_profiles(body)?;
    let mut lead = V::Null;
    for p in &mut roster {
        let reference = json!(key()?);
        if p["ref"] == body["lead_ref"] {
            lead = reference.clone();
        }
        p["ref"] = reference;
    }
    let id = if let Some(id) = id {
        if c.execute("UPDATE collaboration_teams SET name=?,roster=?,lead_ref=?,updated=?,revision=revision+1 WHERE id=? AND revision=?",
            params![name,json!(roster),lead.as_str(),roles::stamp(),id,body["revision"].as_i64()])?!=1{return Err(fail(409,"团队已变化，请重新打开编辑器"))}
        id
    } else {
        let id = token(&body["request_id"])?;
        let hash = digest(body);
        if c.execute(
            "INSERT OR IGNORE INTO collaboration_teams VALUES(?,?,1,?,?,?,?)",
            params![id, name, json!(roster), lead.as_str(), roles::stamp(), hash],
        )? == 0
            && !c.query_row(
                "SELECT EXISTS(SELECT 1 FROM collaboration_teams WHERE id=? AND origin_hash=?)",
                params![id, hash],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Err(fail(409, "团队创建请求已被使用"));
        }
        id
    };
    single(rows(c, &format!("{sql} WHERE id=?"), [id])?, "团队不存在")
}

pub(crate) fn decorate(v: &mut V) {
    if v["roles_config"]["contract_version"] == 2 {
        for k in ["contract_version", "roster_rev", "lead_member_id", "default_strategy", "team_origin", "generation"] {
            v[k] = v["roles_config"][k].clone();
        }
    }
}
fn roster(c: &Connection, body: &V, old: &V) -> Result<(Vec<V>, V, V)> {
    if !ready(c) {
        return Err(fail(409, "资料库尚未升级，无法创建新版团队"));
    }
    let prev = list(&old["members"]);
    let prior = old["roster_rev"].as_u64().unwrap_or(0);
    if !old.is_null() && body["roster_rev"].as_u64() != Some(prior) {
        return Err(fail(409, "成员已变化，请重新打开团队"));
    }
    let profiles = list_profiles(body)?;
    let mut out = Vec::new();
    let mut used = HashSet::new();
    let mut mapping = HashMap::new();
    let mut contexts = json!({});
    let mut owners = json!({});
    let mut lead = V::Null;
    for (mut p, item) in profiles.into_iter().zip(list(&body["members"])) {
        let reference = p["ref"].take();
        p.as_object_mut().unwrap().remove("ref");
        let previous = if !item["member_id"].is_null() {
            let id = token(&item["member_id"])?;
            if !used.insert(id) {
                return Err(fail(422, "同一成员出现多次"));
            }
            Some(prev.iter().find(|m| m["member_id"] == id).ok_or_else(|| fail(409, "成员已移除，请重新添加"))?)
        } else {
            None
        };
        if p["agent"] == "codex" {
            p["account_id"] = item["account_id"].clone();
        }
        if p["agent"] == "antigravity" {
            p["variant"] = json!(crate::agy_cli::verified_variant(&p)?);
        }
        let checked = collab::members(c, &json!([p]))?.remove(0);
        for k in ["model", "name", "effort", "account_id", "variant", "window"] {
            if !checked[k].is_null() {
                p[k] = checked[k].clone();
            }
        }
        let id = if let Some(v) = previous { v["member_id"].clone() } else { json!(key()?) };
        let addr = id.as_str().unwrap();
        let reset = list(&body["reset_contexts"]).contains(&id) || body["reset_all"] == true;
        let same = previous.filter(|m| {
            !reset
                && ["model", "agent", "account_id", "variant", "effort", "roles", "instructions", "access"]
                    .iter()
                    .all(|k| m[*k] == p[*k])
        });
        p["member_id"] = id.clone();
        p["binding_revision"] = if let Some(m) = same { m["binding_revision"].clone() } else { json!(key()?) };
        p["context_epoch"] = if let Some(m) = same { m["context_epoch"].clone() } else { json!(key()?) };
        if same.is_some() && !old["contexts"][addr].is_null() {
            contexts[addr] = old["contexts"][addr].clone();
        }
        for r in list(&p["roles"]).iter().filter_map(V::as_str) {
            if owners[r].is_null() {
                owners[r] = id.clone();
            }
        }
        if reference == body["lead_ref"] {
            lead = id.clone();
        }
        mapping.insert(reference.as_str().unwrap().to_owned(), id);
        out.push(p);
    }
    let mode = strategy(&body["default_strategy"])?;
    let origin = if let Some(id) = body["team_origin"]["id"].as_str() {
        let rev = body["team_origin"]["revision"].as_i64();
        if !c.query_row(
            "SELECT EXISTS(SELECT 1 FROM collaboration_teams WHERE id=? AND revision=?)",
            params![id, rev],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(fail(409, "模板有更新，请重新选择团队"));
        }
        json!({"id":id,"revision":rev})
    } else {
        old["team_origin"].clone()
    };
    let generation = if old["generation"].is_string() { old["generation"].clone() } else { json!(key()?) };
    let cfg = json!({"contract_version":2,"generation":generation,"roster_rev":prior+1,"lead_member_id":lead,"planner_agent":lead,
        "role_owners":owners,"team_origin":origin,"default_strategy":mode,"member_map":mapping});
    Ok((out, cfg, contexts))
}

pub(super) fn create(
    c: &Connection,
    i: &Input,
    pid: i64,
    title: &str,
    delta: &mut crate::session_life::SessionDelta,
) -> Result {
    let request = token(&i.body["request_id"])?;
    let hash = digest(&i.body);
    if let Some((rid,prior))=c.query_row("SELECT id,json_extract(roles_config,'$.origin_hash') FROM collaboration_rooms WHERE project_id=? AND json_valid(roles_config) AND json_extract(roles_config,'$.request_id')=?",params![pid,request],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?{
        if prior!=hash{return Err(fail(409,"创建请求已被使用"))}
        return room(c,rid)
    }
    let (members, mut cfg, contexts) = roster(c, &i.body, &V::Null)?;
    cfg["request_id"] = json!(request);
    cfg["origin_hash"] = json!(hash);
    c.execute("INSERT INTO collaboration_rooms(project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config) VALUES(?,?,?,?,?,0,0,'parallel',?)",params![pid,title,json!(members),contexts,roles::stamp(),cfg])?;
    let rid = c.last_insert_rowid();
    delta.born(crate::session_life::EntityKey::Room(rid));
    room(c, rid)
}
pub(super) fn edit(c: &Connection, i: &Input, old: &V, running: bool) -> Result {
    let n = id(&old["id"]);
    let body = &i.body;
    if ["add", "remove", "order", "update", "roles_config", "default_mode", "replace_role_owners"]
        .iter()
        .any(|k| body.get(*k).is_some())
    {
        return Err(fail(409, "member_identity_required 请在新版团队面板修改成员"));
    }
    let structural =
        body.get("members").is_some() || body.get("reset_contexts").is_some() || body.get("reset_all").is_some();
    if structural || body["archived"] == true {
        if running||c.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_runs WHERE room_id=? AND state IN ('waiting_user','paused_limit','paused_error','running','stopping'))",[n],|r|r.get::<_,bool>(0))?{
            return Err(fail(409,"请先完成或停止当前任务"))
        }
    }
    if structural {
        if body["contract_version"] != 2 {
            return Err(fail(409, "请使用新版协作编辑成员"));
        }
        let (members, mut cfg, contexts) = roster(c, body, old)?;
        for k in ["request_id", "origin_hash"] {
            cfg[k] = old["roles_config"][k].clone();
        }
        c.execute(
            "UPDATE collaboration_rooms SET members=?,roles_config=?,contexts=? WHERE id=?",
            params![json!(members), cfg, contexts, n],
        )?;
    }
    c.execute("UPDATE collaboration_rooms SET title=coalesce(?,title),pinned=coalesce(?,pinned),archived=coalesce(?,archived),updated=? WHERE id=?",
        params![roles::field(i,"title",1,120)?,i.boolean("pinned")?,i.boolean("archived")?,roles::stamp(),n])?;
    room(c, n)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_is_an_allowlist_not_a_session_copy() {
        let v = json!({"agent":"chatcoder","model":"1","ref":"p1","display_name":"林舟","api_key":"private","context_id":"secret","account_id":98,"project_read":{"project":2}});
        let one = profile(&v).unwrap();
        for key in ["api_key", "account_id", "context_id", "project_read"] {
            assert!(one.get(key).is_none())
        }
        let mut dup = v.clone();
        dup["ref"] = json!("p2");
        assert!(list_profiles(&json!({"members":[v,dup],"lead_ref":"p1"})).is_err());
        assert_eq!(normalize_name("ＡＢ"), normalize_name("ab"));
    }
}
