//! Session profile selection is metadata, not runtime model settings or an authorization grant.
use super::{profile, Input};
use crate::{
    App,
    session_life::{EntityKey, Phase},
    store::*,
};

fn unavailable() -> Fault {
    fail(404, "会话或配置不属于当前项目")
}
fn layout(c: &Connection) -> Result<()> {
    let ready: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_profile_selections')", [], |r| r.get(0))?;
    if !ready { return Err(fail(409, "当前资料库需要显式升级后才能使用会话配置")); }
    Ok(())
}
struct BoundProject { id: i64, root: String }

fn host_project() -> Result<&'static BoundProject> {
    // A process-owned binding, never an HTTP assertion, renderer origin or app-wide bearer.
    static HOST: std::sync::LazyLock<Option<BoundProject>> = std::sync::LazyLock::new(|| {
        let id = std::env::var("CHATCODER_PROFILE_PROJECT_ID").ok()?.parse::<i64>().ok()?;
        let root = std::env::var("CHATCODER_PROFILE_PROJECT_ROOT").ok()?;
        let path = std::path::Path::new(&root);
        if id <= 0 || !path.is_absolute() || path.components().any(|c| c == std::path::Component::ParentDir) { return None; }
        Some(BoundProject { id, root })
    });
    HOST.as_ref().ok_or_else(|| fail(403, "当前后端未绑定可切换配置的项目"))
}

impl BoundProject {
    fn active_session(&self, c: &Connection, sid: i64, expected: Option<i64>) -> Result<()> {
        if !c.query_row("SELECT EXISTS(SELECT 1 FROM sessions s JOIN projects p ON p.id=s.project_id
            WHERE s.id=?1 AND s.status!='archived' AND p.id=?2 AND p.path=?3 AND p.archived=0
              AND (?4 IS NULL OR p.id=?4))", params![sid,self.id,self.root,expected], |r| r.get::<_,bool>(0))? {
            return Err(unavailable());
        }
        Ok(())
    }

    fn select(&self, c: &Connection, sid: i64, id: i64, expected: Option<i64>) -> Result<(V,V)> {
        self.active_session(c,sid,expected)?;
        layout(c)?;
        let n=c.execute("INSERT INTO session_profile_selections(session_id,project_id,profile_id)
            SELECT s.id,p.id,f.id FROM sessions s JOIN projects p ON s.project_id=p.id
              JOIN config_profiles f ON f.project_id=p.id AND f.scope='project'
            WHERE s.id=?1 AND s.status!='archived' AND p.id=?2 AND p.path=?3 AND p.archived=0
              AND f.id=?4 AND (?5 IS NULL OR p.id=?5)
            ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id,profile_id=excluded.profile_id",
            params![sid,self.id,self.root,id,expected])?;
        if n!=1 {return Err(unavailable());}
        let item=profile(c,id)?;
        let keys=item["data"].as_object().into_iter().flat_map(|m|m.keys()).collect::<Vec<_>>();
        Ok((json!({"ok":true,"profile_id":id}),json!({"profile_id":id,"changed_keys":keys})))
    }
}

pub(crate) async fn switch(app: &App, i: Input) -> Result {
    let sid=i.id("session_id")?;
    let id=i.int("profile_id")?.ok_or_else(||crate::input::invalid("query","profile_id","missing",V::Null))?;
    let expected=i.int("project_id")?;
    let project=host_project()?;
    let book=app.db.session_book();
    if !book.tracked() { return Err(fail(403,"当前资料库未验证会话生命周期，无法切换会话配置")); }
    // Capture before waiting for the writer and compare the exact object inside it.
    // Even a future path reusing a numeric ID cannot redirect this operation.
    let key=EntityKey::Session(sid);
    let life=book.get(key).ok_or_else(unavailable)?;
    let hub=app.hub.clone();
    app.db.run_owned_write_then(
        move |c, book, _| {
            if life.phase()!=Phase::Live || !book.get(key).is_some_and(|current|std::sync::Arc::ptr_eq(&life,&current)) {
                return Err(unavailable());
            }
            let (answer,payload)=project.select(c,sid,id,expected)?;
            Ok((answer,Some((life,payload))))
        },
        move |(_,event)| {
            if let Some((life,payload))=event.take() {
                hub.publish_profile_change(sid,life,payload);
            }
        },
        |(answer,_)| answer,
    ).await
}

pub(super) fn list(c: &Connection, i: &Input) -> Result {
    let sid=i.int("session_id")?.ok_or_else(unavailable)?;
    let expected=i.int("project_id")?;
    let project=host_project()?;
    project.active_session(c,sid,expected)?;
    layout(c)?;
    // Read-only restricted history can continue without creating a process life.
    Ok(V::Array(rows(c,r#"SELECT f.id,f.name,f.scope,f.project_id,f.data AS "data#json",
        EXISTS(SELECT 1 FROM session_profile_selections b WHERE b.session_id=?1 AND b.project_id=?2 AND b.profile_id=f.id) AS "is_active#bool"
        FROM config_profiles f WHERE f.scope='project' AND f.project_id=?2 ORDER BY f.id"#,params![sid,project.id])?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped_profile_metadata_rejects_foreign_archived_or_wrong_root() {
        let mut c=Connection::open_in_memory().unwrap();
        c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
        c.execute_batch(r#"INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
            VALUES(1,'one','/allowed',0,0,0,0),(2,'other','/other',0,0,0,0);
            INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(10,1,'active',0,'default',0,'none',0),(11,1,'archived',0,'default',0,'none',0),(12,2,'active',0,'default',0,'none',0);
            INSERT INTO config_profiles(id,name,scope,project_id,data,is_active)
            VALUES(21,'bound','project',1,'{"theme":"dark"}',0),(22,'other','project',2,'{}',1),(23,'global','global',NULL,'{}',1);"#).unwrap();
        let bound=BoundProject {id:1,root:"/allowed".into()};
        let foreign=BoundProject {id:1,root:"/moved".into()};
        for (binding,sid,profile,expected) in [
            (&bound,11,21,None),(&bound,12,21,None),(&bound,99,21,None),(&foreign,10,21,None),
            (&bound,10,22,None),(&bound,10,23,None),(&bound,10,21,Some(2)),
        ] {
            assert_eq!(binding.select(&c,sid,profile,expected).unwrap_err().0,404);
        }
        let tx=c.transaction().unwrap();
        let (out,event)=bound.select(&tx,10,21,None).unwrap();
        tx.commit().unwrap();
        assert_eq!(out,json!({"ok":true,"profile_id":21}));
        assert_eq!(event,json!({"profile_id":21,"changed_keys":["theme"]}));
        assert_eq!(rows(&c,"SELECT session_id,project_id,profile_id FROM session_profile_selections",[]).unwrap(),
            vec![json!({"session_id":10,"project_id":1,"profile_id":21})]);
        assert_eq!(c.query_row("SELECT count(*) FROM config_profiles WHERE is_active",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        c.execute("UPDATE projects SET archived=1 WHERE id=1",[]).unwrap();
        assert_eq!(bound.active_session(&c,10,None).unwrap_err().0,404);
    }
}
