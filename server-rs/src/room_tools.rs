//! plan-ui02-1 协作只读许可仅绑定当前房间、项目、成员和本轮，不继承主会话的写入或审批权限。
use crate::{agent_tools::{self, ToolContext}, agent_tools_fs, store::*};

pub(crate) fn prepare(room: &V, body: &V, rid: i64, mid: i64) -> Result<Option<ToolContext>> {
    let Some(grant) = body.get("project_read") else { return Ok(None) };
    if std::env::var("CHATCODER_AGENT_TOOLS").as_deref() != Ok("1")
        || rid <= 0 || mid <= 0 || grant["model"] != mid || grant["project"] != room["project_id"]
        || body["targets"] != json!(["chatcoder"]) || room["members"].as_array().map(Vec::len) != Some(1)
        || room["members"][0]["agent"] != "chatcoder"
    {
        return Err(fail(409, "本轮项目读取授权已变化，请重新选择项目和成员"));
    }
    Ok(Some(ToolContext {
        sid: -rid, tid: 0, project_id: room["project_id"].as_i64().ok_or_else(|| fail(409,"缺少项目"))?,
        workspace: room["path"].as_str().ok_or_else(|| fail(409, "目录不可用"))?.into(),
        mode: "readonly".into(),
    }))
}

pub(crate) fn schemas() -> V {
    V::Array(agent_tools::schemas_for_mode("readonly", false, false).into_iter()
        .filter(|s| matches!(s["function"]["name"].as_str(), Some("fs_list" | "fs_read")))
        .collect())
}

pub(crate) fn verify(c: &Connection, ctx: &ToolContext) -> Result<()> {
    let valid: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_rounds t JOIN collaboration_rooms r ON t.room_id=r.id
          JOIN projects p ON r.project_id=p.id
          WHERE t.id=?1 AND r.id=?2 AND p.id=?3 AND p.path=?4 AND t.running AND NOT r.archived AND NOT p.archived
            AND ((json_extract(t.jobs,'$[0].agent')='chatcoder' AND json_extract(r.members,'$[0].agent')='chatcoder'
            AND json_extract(t.jobs,'$[0].model')=json_extract(r.members,'$[0].model')
            AND json_extract(t.jobs,'$[0].dispatch') IS NOT 'team-v2')
            OR EXISTS(SELECT 1 FROM json_each(t.jobs) j JOIN json_each(r.members) m
            ON json_extract(m.value,'$.member_id')=json_extract(j.value,'$.member_id')
            WHERE json_extract(j.value,'$.dispatch')='team-v2' AND json_extract(j.value,'$.agent')='chatcoder'
            AND json_extract(j.value,'$.state')='running' AND json_extract(j.value,'$.read_authorized')=1
            AND json_extract(j.value,'$.binding_revision')=json_extract(m.value,'$.binding_revision'))))",
        params![ctx.tid, -ctx.sid, ctx.project_id, ctx.workspace.to_string_lossy()], |r|r.get(0))?;
    if !valid { return Err(fail(409, "项目、房间或成员已变化，本轮读取已结束")); }
    Ok(())
}

pub(crate) fn allowed(ctx: &ToolContext, name: &str, args: &V) -> bool {
    if !matches!(name, "fs_list" | "fs_read") || !args.is_object()
        || args.get("file_path").is_some() || args.get("filepath").is_some() { return false; }
    let path = match args.get("path") {
        Some(V::String(s)) => s.trim(),
        None if name == "fs_list" => ".",
        _ => return false,
    };
    !path.contains(':') && !path.starts_with(['/', '\\'])
        && !path.split(['/', '\\']).any(|part| part == "..")
        && agent_tools_fs::resolve_path(&ctx.workspace, path).is_ok_and(|r| !r.outside_workspace)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn room_read_is_limited_to_project_and_two_tools() {
        let ctx = ToolContext { sid:-1,tid:2,project_id:3,workspace:std::env::current_dir().unwrap(),mode:"readonly".into() };
        assert_eq!(schemas().as_array().unwrap().len(),2);
        assert!(allowed(&ctx,"fs_list",&json!({})));
        assert!(allowed(&ctx,"fs_read",&json!({"path":"Cargo.toml"})));
        for args in [json!({"path":"../other"}),json!({"path":"/tmp"}),json!({"path":"C:/test"}),
            json!({"path":".","filepath":"../other"}),json!({"file_path":"../other"})] {
            assert!(!allowed(&ctx,"fs_read",&args));
        }
        for name in ["fs_write","terminal_exec","ask_user_question","memory_search"] {
            assert!(!allowed(&ctx,name,&json!({"path":"."})));
        }
    }
}
