//! plan-20261216-89：工作树退役仅解除已获准的登记。资料和原分支均保留。
//! 先记录意图，释放写锁后处理 Git，最后在独立写事务里复核所有关联。
use crate::{App, files::plain, input::Input, store::*, worktree_guard as guard};
use std::{env, path::PathBuf};

#[path = "worktree_retire_disk.rs"]
mod disk;

fn denied() -> Fault {
    fail(403, "只允许宿主明确授权的本机受管工作树")
}
fn changed() -> Fault {
    fail(
        409,
        "工作树已变化、正在使用或仍有关联资料；未强制清理，请核对后再试",
    )
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Key {
    Project(i64),
    Session(i64),
}
impl Key {
    fn session(self) -> Option<i64> {
        if let Self::Session(id) = self {
            Some(id)
        } else {
            None
        }
    }
    fn child(self) -> Option<i64> {
        if let Self::Project(id) = self {
            Some(id)
        } else {
            None
        }
    }
}

#[derive(Clone, Eq, PartialEq, Debug)]
struct Plan {
    key: Key,
    receipt: i64,
    parent: i64,
    root: PathBuf,
    target: PathBuf,
    name: String,
    branch: String,
    stamp: String,
    created: String,
}

impl Plan {
    fn load(c: &Connection, key: Key) -> Result<Self> {
        let (pid, name, path, branch, stamp, created) = match key {
            Key::Project(id) => {
                let row = c
                    .query_row(
                        r#"SELECT parent_project_id,name,path,worktree_branch,updated_at,created_at
                    FROM projects WHERE id=? AND is_worktree=1 AND archived=0 AND pinned=0
                    AND auto_scan_rules=0 AND COALESCE(rules_docs,'null') IN ('null','[]')
                    AND icon IS NULL AND color IS NULL AND parent_project_id IS NOT NULL
                    AND worktree_branch IS NOT NULL"#,
                        [id],
                        |r| {
                            Ok((
                                r.get::<_, i64>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                Some(r.get::<_, String>(3)?),
                                r.get::<_, String>(4)?,
                                r.get::<_, String>(5)?,
                            ))
                        },
                    )
                    .optional()?
                    .ok_or_else(|| fail(400, "工作树不存在或仍保留自定义配置"))?;
                // 不触发级联删除；同时排除没有声明外键的配置、记忆和数据源等关联。
                let protected = c.query_row(
                    r#"SELECT EXISTS(SELECT 1 FROM sessions WHERE project_id=?1)
                  OR EXISTS(SELECT 1 FROM projects WHERE parent_project_id=?1)
                  OR EXISTS(SELECT 1 FROM config_profiles WHERE project_id=?1)
                  OR EXISTS(SELECT 1 FROM collaboration_rooms WHERE project_id=?1)
                  OR EXISTS(SELECT 1 FROM db_connections WHERE project_id=?1)
                  OR EXISTS(SELECT 1 FROM db_policies WHERE project_id=?1)
                  OR EXISTS(SELECT 1 FROM memory_entries WHERE project_id=?1)"#,
                    [id],
                    |r| r.get::<_, bool>(0),
                )?;
                if protected {
                    return Err(changed());
                }
                row
            }
            Key::Session(id) => c
                .query_row(
                    r#"SELECT project_id,worktree_path,updated_at,created_at
                FROM sessions WHERE id=? AND project_id IS NOT NULL AND status!='archived'
                AND COALESCE(worktree_path,'')!=''"#,
                    [id],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            format!("session_{id}"),
                            r.get::<_, String>(1)?,
                            None,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    },
                )
                .optional()?
                .ok_or_else(|| fail(400, "会话无工作树"))?,
        };
        let root: String = c.query_row(r#"SELECT path FROM projects p WHERE p.id=?1 AND is_worktree=0
            AND archived=0 AND NOT EXISTS(SELECT 1 FROM turns t JOIN sessions s ON s.id=t.session_id
            WHERE s.project_id=?1 AND t.status IN ('pending','running','awaiting_confirmation'))
            AND NOT EXISTS(SELECT 1 FROM sessions WHERE (worktree_path=?2 AND id IS NOT ?3) OR workspace_root=?2)
            AND NOT EXISTS(SELECT 1 FROM projects WHERE path=?2 AND id IS NOT ?4)"#,
            params![pid, path, key.session(), key.child()], |r|r.get(0)).optional()?.ok_or_else(changed)?;
        // 只接受与当前实体精确对应、未曾消费过的创建凭单。不能凭路径猜测归属。
        let (receipt, issued) = c
            .query_row(
                r#"SELECT a.id,json_extract(a.detail,'$.branch') FROM audit_logs a
             WHERE a.action='worktree.created' AND a.session_id IS ?1 AND a.turn_id IS NULL
             AND json_valid(a.detail) AND json_extract(a.detail,'$.project_id')=?2
             AND json_extract(a.detail,'$.session_id') IS ?1 AND json_extract(a.detail,'$.name')=?3
             ORDER BY a.id DESC LIMIT 1"#,
                params![key.session(), pid, name],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
            .ok_or_else(denied)?;
        if receipt <= 0
            || branch.is_some_and(|b| b != issued)
            || !guard::valid_name(&name)
            || !guard::valid_branch(&issued)
        {
            return Err(denied());
        }
        let plan = Self {
            key,
            receipt,
            parent: pid,
            root: root.into(),
            target: path.into(),
            name,
            branch: issued,
            stamp,
            created,
        };
        plan.pending(c)?;
        Ok(plan)
    }
    fn archive(&self) -> Result<PathBuf> {
        let base = self.target.parent().ok_or_else(denied)?;
        Ok(base.join(format!(".retired-{}", self.receipt)))
    }
    fn detail(&self) -> V {
        json!({"receipt":self.receipt,"project_id":self.parent,"child":self.key.child(),"session_id":self.key.session(),
             "name":self.name,"path":plain(&self.target),"branch":self.branch,"updated_at":self.stamp,"created_at":self.created})
    }
    fn pending(&self, c: &Connection) -> Result<Option<(i64, V)>> {
        let row=c.query_row(r#"SELECT id,action,detail FROM audit_logs WHERE id>?1 AND
            action IN ('worktree.retiring','worktree.retired','worktree.stale')
            AND json_valid(detail) AND json_extract(detail,'$.receipt')=?1 ORDER BY id DESC LIMIT 1"#,
            [self.receipt], |r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,V>(2)?))).optional()?;
        match row {
            None => Ok(None),
            Some((id, kind, detail))
                if kind == "worktree.retiring" && detail["row"] == self.detail() =>
            {
                Ok(Some((id, detail)))
            }
            _ => Err(changed()),
        }
    }
    fn recheck(&self, c: &Connection) -> Result<()> {
        if Self::load(c, self.key)? != *self {
            return Err(changed());
        }
        Ok(())
    }
    fn prepare(&self, c: &Connection, detail: &V) -> Result<i64> {
        self.recheck(c)?;
        if let Some((id, earlier)) = self.pending(c)? {
            if earlier != *detail {
                return Err(changed());
            }
            return Ok(id);
        }
        c.execute(
            "INSERT INTO audit_logs(session_id,action,detail) VALUES(?1,'worktree.retiring',?2)",
            params![self.key.session(), detail],
        )?;
        Ok(c.last_insert_rowid())
    }
    fn detach(&self, c: &Connection) -> Result<()> {
        let changed_rows = match self.key {
            Key::Session(id) => c.execute("UPDATE sessions SET worktree_path=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=? AND worktree_path=?",
                params![id,self.parent,plain(&self.target)])?,
            Key::Project(id) => c.execute("DELETE FROM projects WHERE id=? AND parent_project_id=? AND path=? AND is_worktree=1",
                params![id,self.parent,plain(&self.target)])?,
        };
        if changed_rows != 1 {
            return Err(changed());
        }
        Ok(())
    }
    fn finish(&self, c: &Connection, id: i64, detail: &V) -> Result {
        self.recheck(c)?;
        if c.execute("UPDATE audit_logs SET action='worktree.retired' WHERE id=? AND action='worktree.retiring' AND detail=?",
             params![id,detail])?!=1 {return Err(changed());}
        self.detach(c)?;
        let mut out = json!({"ok":true,"branch":self.branch,"branch_deleted":false,
             "retired_path":plain(&self.archive()?),"retained":true});
        if self.key.child().is_some() {
            out["deleted_sessions"] = json!(0);
            out["detached"] = json!(true);
        }
        Ok(out)
    }
    fn stale(&self, c: &Connection) -> Result {
        self.recheck(c)?;
        if self.pending(c)?.is_some()
            || !disk::missing(&self.target)
            || !disk::missing(&self.archive()?)
        {
            return Err(changed());
        }
        c.execute(
            "INSERT INTO audit_logs(action,detail) VALUES('worktree.stale',?)",
            [json!({"receipt":self.receipt,"row":self.detail()})],
        )?;
        self.detach(c)?;
        Ok(json!({"id":self.key.child(),"name":self.name,"path":plain(&self.target)}))
    }
}

async fn cleanup(db: &Db) -> Result {
    let root = env::var_os("CHATCODER_WORKTREE_ROOT")
        .map(PathBuf::from)
        .ok_or_else(denied)?;
    guard::authorized(&root, &db.path)?;
    let project = plain(&root);
    let (plans, skipped) = db
        .run(false, move |c| {
            let mut statement = c.prepare(
                r#"SELECT w.id FROM projects w JOIN projects p ON w.parent_project_id=p.id
          WHERE p.path=? AND p.is_worktree=0 AND p.archived=0 AND w.is_worktree=1 AND w.archived=0
          ORDER BY w.id LIMIT 129"#,
            )?;
            let ids = statement
                .query_map([project], |r| r.get::<_, i64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if ids.len() > 128 {
                return Err(fail(413, "工作树过多，请分批逐项检查"));
            }
            let mut eligible = Vec::new();
            let mut skipped = 0;
            for id in ids {
                match Plan::load(c, Key::Project(id)) {
                    Ok(p) if p.pending(c)?.is_none() => eligible.push(p),
                    Ok(_) => skipped += 1,
                    Err(f) if f.0.is_client_error() => skipped += 1,
                    Err(f) => return Err(f),
                }
            }
            Ok((eligible, skipped))
        })
        .await?;
    disk::clean_missing(db, root, plans, skipped).await
}
async fn execute(db: &Db, key: Option<Key>) -> Result {
    match key {
        None => cleanup(db).await,
        Some(key) => {
            let (plan, previous) = db
                .run(false, move |c| {
                    let p = Plan::load(c, key)?;
                    let previous = p.pending(c)?;
                    Ok((p, previous))
                })
                .await?;
            disk::retire(db, plan, previous).await
        }
    }
}
pub async fn handle(app: &App, input: Input) -> Result {
    if !cfg!(windows)
        || !app.db.writable()
        || env::var("CHATCODER_WORKTREE_RETIRE").as_deref() != Ok("1")
    {
        return Err(denied());
    }
    if input.flag("force")?
        || (!input.body.is_null() && !input.body.as_object().is_some_and(|m| m.is_empty()))
    {
        return Err(fail(
            409,
            "不支持强制删除或级联清理。仅可解除工作树登记并保留原目录与分支",
        ));
    }
    let key = match (input.method.as_str(), input.route) {
        ("DELETE", "/api/projects/worktrees/{worktree_project_id}") => {
            Some(Key::Project(input.id("worktree_project_id")?))
        }
        ("DELETE", "/api/sessions/{session_id}/worktree") => {
            Some(Key::Session(input.id("session_id")?))
        }
        ("POST", "/api/projects/worktrees/cleanup-stale") => None,
        _ => return Err(denied()),
    };
    let permit = guard::MUTATION.try_acquire().map_err(|_| changed())?;
    let app = app.clone();
    tokio::spawn(async move {
        let _permit = permit;
        let out = execute(&app.db, key).await;
        app.disk.clear();
        out
    })
    .await
    .map_err(|_| changed())?
}
