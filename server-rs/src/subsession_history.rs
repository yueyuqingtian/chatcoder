//! 权威子会话历史只读入口。只承诺一次读事务中的实体与数据归属，不授予发送或编辑。
use super::Scope;
use crate::{input::{Input, invalid}, store::*};
use std::collections::HashMap;

#[path = "subsession_inspector.rs"]
mod inspector;

pub(crate) const ROUTE: &str = "/api/turns/sessions/{session_id}/subsession-history";
const MAX_ID: i64 = crate::sessions::MAX_UI_ID;

fn required_scope(i: &Input, name: &str) -> Result<i64> {
    i.bounds(name, 1, MAX_ID)?
        .ok_or_else(|| invalid("query", name, "missing", V::Null))
}

#[path = "subsession_public.rs"]
mod public;

pub(crate) fn read(c: &Connection, i: &Input) -> Result {
    if i.route != ROUTE || i.method != "GET" {
        return Err(fail(405, "历史子会话仅支持读取"));
    }
    if i.query.keys().any(|k| !matches!(k.as_str(), "project_id" | "parent_session_id" | "before_id" | "limit" | "view" | "facet" | "cursor")) {
        return Err(fail(422, "不支持的子会话历史筛选"));
    }
    let project = required_scope(i, "project_id")?;
    let parent = required_scope(i, "parent_session_id")?;
    let child = i.id("session_id")?;
    if !(1..=MAX_ID).contains(&child) || child == parent {
        return Err(fail(404, "子会话不存在或不在这个项目与父会话中"));
    }
    let _: Option<i64> = i.bounds("before_id", 1, MAX_ID)?;
    let _: i64 = i.limit(100, 100)?;

    let (project_at, parent_at, child_at, title): (String, String, String, Option<String>) = c.query_row(
        "SELECT p.created_at, a.created_at, s.created_at, s.title
         FROM projects p
         JOIN sessions a ON a.project_id=p.id
         JOIN sessions s ON s.project_id=p.id AND s.side_parent_id=a.id
         WHERE p.id=?1 AND p.archived IS 0
           AND a.id=?2 AND a.side_parent_id IS NULL AND a.status!='archived'
           AND s.id=?3 AND s.side_kind='sub' AND s.status!='archived'",
        params![project, parent, child],
        |r| Ok((r.get(0)?, r.get(1)?,r.get(2)?,r.get(3)?)),
    ).optional()?.ok_or_else(|| fail(404, "子会话不存在或不在这个项目与父会话中"))?;

    if [&project_at,&parent_at,&child_at].into_iter().any(|at|at.trim().is_empty()) {
        return Err(fail(404, "子会话实体无法核对"));
    }

    let witness=json!({"project_id":project,"parent_session_id":parent,"session_id":child,
        "project_created_at":project_at,"parent_created_at":parent_at,"session_created_at":child_at});
    // 详情按需读取；同一事务已经核对项目、父子关系。绝不复用普通会话可写工作台。
    if let Some(view)=i.query.get("view") {
        if i.query.contains_key("before_id") || i.query.contains_key("limit") {return Err(fail(422,"不支持的历史详情窗口"));}
        if view=="inspector-page"{return inspector::next(c,child,&witness,i);}
        if view!="inspector"||i.query.contains_key("facet")||i.query.contains_key("cursor"){return Err(fail(422,"不支持的历史详情窗口"));}
        return Ok(json!({"scope":witness,"read_only":true,"inspector":inspector::read(c,child,&witness)?}));
    }
    if i.query.contains_key("facet")||i.query.contains_key("cursor"){return Err(fail(422,"不支持的历史详情窗口"));}
    // 注册器只把同一 reader 读事务交给这里。成员关系与窗口读不能各开连接，否则会跨换代。
    let mut page = Scope { c, sid: child, thread: None }.page(i)?;
    let selected: Vec<String> = page["boundary_turn_ids"].as_array().into_iter().flatten()
        .filter_map(V::as_i64).map(|n| n.to_string()).collect();
    let turns = if selected.is_empty() {
        json!([])
    } else {
        crate::turns::history_list(c, &Input {
            route: "/api/turns/sessions/{session_id}",
            method: "GET".into(),
            ids: HashMap::from([("session_id".into(), child.to_string())]),
            query: HashMap::from([("turn_ids".into(), selected.join(","))]),
            body: V::Null,
        })?
    };
    // 普通会话的通用轮次还带摘要、计划文件路径等，不能作为历史子会话的公开 DTO。
    // 当前只读正文仅用 id/session_id/inherited；不返回其他列，也不修改通用接口。
    let turns=V::Array(turns.as_array().into_iter().flatten().map(|t|json!({
        "id":t["id"],"session_id":t["session_id"],"inherited":t["inherited"]
    })).collect());
    public::project(&mut page,child);
    Ok(json!({
        "scope": {
            "project_id": project,
            "parent_session_id": parent,
            "session_id": child,
            "project_created_at": project_at,
            "parent_created_at": parent_at,
            "session_created_at": child_at,
        },
        "title": title,
        "read_only": true,
        "page": page,
        "turns": turns,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(project: i64, parent: i64, child: i64) -> Input {
        Input {
            route: ROUTE,
            method: "GET".into(),
            ids: [("session_id".into(), child.to_string())].into(),
            query: [("project_id".into(), project.to_string()), ("parent_session_id".into(), parent.to_string())].into(),
            body: V::Null,
        }
    }

    fn database() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(crate::store::BASE).unwrap();
        c.execute_batch(r#"
            INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree,created_at) VALUES
                (1,'synth-p1','not-opened:p1',0,0,0,0,'project-1'),
                (2,'synth-p2','not-opened:p2',0,0,0,0,'project-2'),
                (3,'synth-p3','not-opened:p3',0,0,1,0,'project-3');
            INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,side_parent_id,side_kind,created_at)
                VALUES (10,1,'parent-a','active',0,'ask',0,'none',0,NULL,NULL,'parent-10'),
                (11,1,'child-a','active',0,'ask',0,'none',0,10,'sub','child-11'),
                (12,1,'side-chat-not-sub','active',0,'ask',0,'none',0,10,'chat','child-12'),
                (13,2,'cross-project','active',0,'ask',0,'none',0,10,'sub','child-13'),
                (14,1,'archived-child','archived',0,'ask',0,'none',0,10,'sub','child-14'),
                (15,1,'child-b','active',0,'ask',0,'none',0,10,'sub','child-15'),
                (20,2,'parent-b','active',0,'ask',0,'none',0,NULL,NULL,'parent-20'),
                (21,2,'child-c','active',0,'ask',0,'none',0,20,'sub','child-21'),
                (30,3,'archived-project-parent','active',0,'ask',0,'none',0,NULL,NULL,'parent-30'),
                (31,3,'archived-project-child','active',0,'ask',0,'none',0,30,'sub','child-31');
            INSERT INTO turns(id,session_id,status,token_usage) VALUES
                (100,10,'completed',0),(110,11,'completed',0),(111,11,'completed',0),(150,15,'completed',0),(210,21,'completed',0);
            INSERT INTO messages(id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted) VALUES
                (1001,10,100,NULL,'user','text','{"text":"PARENT-ONLY"}',0,0),
                (1101,11,110,NULL,'user','text','{"text":"CHILD-ONE"}',0,0),
                (1102,11,110,22,'user','text','{"text":"THREAD-ONLY"}',0,0),
                (1103,11,111,NULL,'user','text','{"text":"CHILD-LATEST","attachments":[{"filename":"placeholder","abs_path":"should-not-return"}]}',0,0),
                (1104,11,111,NULL,'user','text','{"text":"DELETED-ONLY"}',0,1),
                (1501,15,150,NULL,'user','text','{"text":"SIBLING-ONLY"}',0,0),
                (2101,21,210,NULL,'user','text','{"text":"OTHER-PROJECT"}',0,0);
            PRAGMA query_only=ON;
        "#).unwrap();
        c
    }

    #[test]
    fn accepts_only_the_child_and_window_has_no_host_path() {
        let c=database();
        let original=c.total_changes();
        let out=read(&c,&request(1,10,11)).unwrap();
        assert_eq!(out["scope"],json!({"project_id":1,"parent_session_id":10,"session_id":11,"project_created_at":"project-1","parent_created_at":"parent-10","session_created_at":"child-11"}));
        assert_eq!(out["title"],"child-a");
        assert_eq!(out["read_only"],true);
        let copy=out.to_string();
        assert!(copy.contains("CHILD-ONE") && copy.contains("CHILD-LATEST"));
        for forbidden in ["PARENT-ONLY","THREAD-ONLY","SIBLING-ONLY","OTHER-PROJECT","DELETED-ONLY","should-not-return","abs_path"] {
            assert!(!copy.contains(forbidden),"{forbidden}");
        }
        assert_eq!(out["turns"].as_array().unwrap().iter().map(|r|r["id"].as_i64().unwrap()).collect::<Vec<_>>(),[111,110]);
        assert_eq!(out["page"]["items"].as_array().unwrap().len(),2);
        assert_eq!(c.total_changes(),original);
    }

    #[test]
    fn rejects_mismatched_unknown_archived_and_nonsub_relationships() {
        let c=database();
        let original=c.total_changes();
        for (p,parent,id) in [(1,10,10),(1,10,12),(1,10,13),(2,10,13),(1,10,14),(1,20,11),(1,10,999),(2,20,11),(3,30,31),(1,10,0)] {
            let fault=read(&c,&request(p,parent,id)).unwrap_err();
            assert_eq!(fault.0.as_u16(),404,"{p}/{parent}/{id}");
            assert!(!fault.1.to_string().contains("ONLY"));
        }
        assert_eq!(c.total_changes(),original);
    }

    #[test]
    fn before_cursor_hits_same_child_and_does_not_publish_parent_fields() {
        let c=database();
        let original=c.total_changes();
        let mut i=request(1,10,11);
        i.query.insert("limit".into(),"1".into());
        let latest=read(&c,&i).unwrap();
        assert_eq!(latest["page"]["before_id"],1103);
        assert_eq!(latest["page"]["has_before"],true);
        i.query.insert("before_id".into(),"1103".into());
        let earlier=read(&c,&i).unwrap();
        assert_eq!(earlier["page"]["items"][0]["id"],1101);
        assert_eq!(earlier["turns"][0]["session_id"],11);
        assert_eq!(c.total_changes(),original);
    }

    #[test]
    fn refuses_extra_selectors_missing_keys_and_write_verbs() {
        let c=database();
        let original=c.total_changes();
        for key in ["thread_id","turn_id","after_id","around_id","session_id","scope"] {
            let mut i=request(1,10,11);i.query.insert(key.into(),"21".into());
            assert_eq!(read(&c,&i).unwrap_err().0.as_u16(),422);
        }
        let mut i=request(1,10,11);i.query.remove("project_id");
        assert_eq!(read(&c,&i).unwrap_err().0.as_u16(),422);
        i=request(1,10,11);i.method="POST".into();
        assert_eq!(read(&c,&i).unwrap_err().0.as_u16(),405);
        assert_eq!(c.total_changes(),original);
    }
}

