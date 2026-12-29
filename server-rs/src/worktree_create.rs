//! 本机工作树采用“声明意图→不持库锁运行 Git→独立事务复核登记”。
//! 断线不取消已获准的写操作；不回滚删除文件，异常后只认同一意图、完整干净的原始工作树。
use crate::{App, files::plain, input::Input, store::*, worktree_guard as guard};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

fn changed() -> Fault {
    fail(409, "项目或工作树意图已变化，请刷新检查工作树，勿重复创建")
}
fn ambiguous() -> Fault {
    fail(
        409,
        "工作树状态待核对；请检查原目标和分支，未自动删除任何文件",
    )
}

struct Request {
    project: Option<i64>,
    sid: Option<i64>,
    name: String,
    branch: String,
    repo: Option<PathBuf>,
    repos: Vec<PathBuf>,
}
impl Request {
    fn parse(i: Input) -> Result<Self> {
        let (project, sid, name, branch, repo, repos) = if i.route.starts_with("/api/sessions/") {
            let sid = i.id("session_id")?;
            (
                None,
                Some(sid),
                format!("session_{sid}"),
                i.query
                    .get("branch")
                    .filter(|s| !s.is_empty())
                    .cloned()
                    .unwrap_or_else(|| format!("chatcoder/session-{sid}")),
                None,
                Vec::new(),
            )
        } else {
            if !i.body.is_object() {
                return Err(fail(422, "请提交工作树参数"));
            }
            let project = i.id("project_id")?;
            let name = i
                .text("name")?
                .filter(|s| !s.is_empty())
                .map(|s| s.trim().to_owned())
                .unwrap_or_else(|| {
                    format!(
                        "wt-{}",
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs()
                    )
                });
            let branch = i
                .text("branch")?
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("chatcoder/{name}"));
            let (repo, repos) = match &i.body["repos"] {
                V::Null => (None, Vec::new()),
                V::Array(x) if x.is_empty() => (None, Vec::new()),
                V::Array(x) if x.len() == 1 => (
                    Some(PathBuf::from(
                        x[0].as_str().ok_or_else(|| fail(422, "仓库必须为路径"))?,
                    )),
                    Vec::new(),
                ),
                V::Array(x) => {
                    if x.len() > 16 {
                        return Err(fail(422, "单次最多同时为 16 个仓库创建工作树"));
                    }
                    let mut list = Vec::with_capacity(x.len());
                    for entry in x {
                        let raw = entry
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| fail(422, "仓库必须为有效路径"))?;
                        list.push(PathBuf::from(raw));
                    }
                    (None, list)
                }
                _ => return Err(fail(422, "仓库应为路径列表")),
            };
            (Some(project), None, name, branch, repo, repos)
        };
        if !guard::valid_name(&name) {
            return Err(fail(400, "工作树名称非法（不能包含路径分隔符或特殊字符）"));
        }
        if !guard::valid_branch(&branch) {
            return Err(fail(400, "工作树分支名非法，请检查名称"));
        }
        Ok(Self {
            project,
            sid,
            name,
            branch,
            repo,
            repos,
        })
    }
    fn source(&self, c: &Connection) -> Result<(i64, PathBuf)> {
        let project = if let Some(sid) = self.sid {
            let (pid,wt,archived,busy)=c.query_row("SELECT project_id,worktree_path,status='archived',EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status IN ('running','pending','awaiting_confirmation')) FROM sessions WHERE id=?1",[sid],
            |r|Ok((r.get::<_,Option<i64>>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,bool>(2)?,r.get::<_,bool>(3)?))).optional()?.ok_or_else(||fail(400,"会话不存在或未关联项目"))?;
            if wt.is_some_and(|p| !p.is_empty()) {
                return Err(fail(400, "会话已存在工作树"));
            }
            if archived || busy {
                return Err(fail(409, "已归档或仍在处理的会话不能切换工作树"));
            }
            pid.ok_or_else(|| fail(400, "会话不存在或未关联项目"))?
        } else {
            self.project.ok_or_else(changed)?
        };
        let (path, wt, archived) = c
            .query_row(
                "SELECT path,is_worktree,archived FROM projects WHERE id=?",
                [project],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, bool>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| fail(400, "项目不存在"))?;
        if wt {
            return Err(fail(400, "工作树之下不能再创建工作树"));
        }
        if archived {
            return Err(changed());
        }
        let root = PathBuf::from(path);
        if self.repo.as_ref().is_some_and(|v| v != &root) {
            return Err(fail(403, "仓库须与项目路径一致"));
        }
        Ok((project, root))
    }
}
struct Plan {
    request: Request,
    project: i64,
    root: PathBuf,
    target: PathBuf,
    oid: String,
}
impl Plan {
    fn check(&self, c: &Connection) -> Result<()> {
        if self.request.source(c)? != (self.project, self.root.clone()) {
            return Err(changed());
        }
        if c.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE path=?1) OR EXISTS(SELECT 1 FROM sessions WHERE worktree_path=?1)",[plain(&self.target)],|r|r.get::<_,bool>(0))?{return Err(fail(400,format!("工作树目录已存在: {}",plain(&self.target))))}
        Ok(())
    }
    fn receipt(&self) -> V {
        json!({"project_id":self.project,"name":self.request.name,"branch":self.request.branch,"base":self.oid,"session_id":self.request.sid})
    }
    fn pending(&self, c: &Connection) -> Result<Option<i64>> {
        self.check(c)?;
        let mut rows=c.prepare("SELECT id,detail FROM audit_logs WHERE session_id IS ?1 AND turn_id IS NULL AND action='worktree.prepared' ORDER BY id DESC LIMIT 257")?;
        let mut cursor = rows.query(params![self.request.sid])?;
        let mut n = 0;
        let expected = self.receipt();
        while let Some(row) = cursor.next()? {
            n += 1;
            if n > 256 {
                return Err(ambiguous());
            }
            let detail: V = row.get(1)?;
            if detail == expected {
                return Ok(Some(row.get(0)?));
            }
            if detail["project_id"] == self.project
                && (detail["name"] == self.request.name || detail["branch"] == self.request.branch)
            {
                return Err(ambiguous());
            }
        }
        Ok(None)
    }
    fn persist(&self, c: &Connection, id: i64) -> Result {
        self.check(c)?;
        if c.execute("UPDATE audit_logs SET action='worktree.created' WHERE id=?1 AND action='worktree.prepared' AND detail=?2",params![id,self.receipt()])?!=1{return Err(changed())}
        let path = plain(&self.target);
        let r = &self.request;
        if let Some(sid) = r.sid {
            if c.execute("UPDATE sessions SET worktree_path=?1,updated_at=CURRENT_TIMESTAMP WHERE id=?2 AND project_id=?3 AND COALESCE(worktree_path,'')=''",params![path,sid,self.project])?!=1{return Err(changed())}
            return Ok(json!({"ok":true,"path":path,"branch":r.branch}));
        }
        c.execute("INSERT INTO projects(name,path,auto_scan_rules,pinned,archived,is_worktree,parent_project_id,worktree_branch) VALUES(?1,?2,0,0,0,1,?3,?4)",params![r.name,path,self.project,r.branch])?;
        let pid = c.last_insert_rowid();
        let child = json!({"project_id":pid,"path":path,"branch":r.branch,"name":r.name,"repo":plain(&self.root)});
        Ok(
            json!({"ok":true,"count":1,"worktrees":[child],"project_id":pid,"path":path,"branch":r.branch,"name":r.name}),
        )
    }
}
async fn checked_dirs(
    root: &Path,
    db: &Path,
    name: &str,
    branch: &str,
    create: bool,
) -> Result<PathBuf> {
    let (root, db, name, branch) = (
        root.to_owned(),
        db.to_owned(),
        name.to_owned(),
        branch.to_owned(),
    );
    tokio::task::spawn_blocking(move || {
        guard::authorized(&root, &db)?;
        guard::parents(&root, &name, &branch, create)
    })
    .await
    .map_err(|_| changed())?
}
// plan-align23-2：F09 多仓库工作树事务式创建。全部仓库先完成只读预检，任一失败立即回滚已建工作树与分支。
async fn run_multi(app: &App, r: Request) -> Result {
    use std::collections::HashSet;
    let project = r.project.ok_or_else(changed)?;
    let root_path: PathBuf = app
        .db
        .run(false, move |c| {
            let (path, wt, archived) = c
                .query_row(
                    "SELECT path,is_worktree,archived FROM projects WHERE id=?",
                    [project],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?, row.get::<_, bool>(2)?)),
                )
                .optional()?
                .ok_or_else(|| fail(400, "项目不存在"))?;
            if wt { return Err(fail(400, "工作树之下不能再创建工作树")); }
            if archived { return Err(changed()); }
            Ok(PathBuf::from(path))
        })
        .await?;
    let canon_root = std::fs::canonicalize(&root_path)
        .map(|p| PathBuf::from(plain(&p)))
        .map_err(|_| fail(400, "项目目录不可用"))?;
    let mut seen = HashSet::<String>::new();
    let mut targets = Vec::<(PathBuf, PathBuf, String, String)>::new();
    for raw in &r.repos {
        let candidate = if raw.is_absolute() { raw.clone() } else { canon_root.join(raw) };
        let real = std::fs::canonicalize(&candidate)
            .map(|p| PathBuf::from(plain(&p)))
            .map_err(|_| fail(403, "仓库路径不存在或不可访问"))?;
        let under_project = if cfg!(windows) {
            let a = plain(&real).to_ascii_lowercase();
            let b = plain(&canon_root).trim_end_matches(['\\', '/']).to_ascii_lowercase();
            a == b || a.starts_with(&format!("{b}\\")) || a.starts_with(&format!("{b}/"))
        } else {
            real.starts_with(&canon_root)
        };
        if !under_project {
            return Err(fail(403, "所选仓库必须位于当前项目目录内"));
        }
        let key = if cfg!(windows) { plain(&real).to_ascii_lowercase() } else { plain(&real) };
        if !seen.insert(key) {
            return Err(fail(422, "仓库列表中存在重复路径"));
        }
        guard::repository(&real)?;
        let target = guard::parents(&real, &r.name, &r.branch, false)?;
        let (oid, taken) = guard::preflight(&real, &r.name, &r.branch).await?;
        guard::unused(&target, &r.branch, taken)?;
        targets.push((real, target, oid, r.branch.clone()));
    }
    let check_paths: Vec<String> = targets.iter().map(|(_, t, _, _)| plain(t)).collect();
    app.db
        .run(false, move |c| {
            for p in check_paths {
                let exists: bool = c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM projects WHERE path=?1) OR EXISTS(SELECT 1 FROM sessions WHERE worktree_path=?1)",
                    [&p],
                    |row| row.get(0),
                )?;
                if exists {
                    return Err(fail(400, format!("工作树目录已存在: {p}")));
                }
            }
            Ok(())
        })
        .await?;

    let mut created = Vec::<(PathBuf, PathBuf, String, String)>::new();
    for (repo, target, oid, branch) in targets {
        if let Err(e) = async {
            guard::parents(&repo, &r.name, &branch, true)?;
            guard::add(&repo, &target, &branch, &oid).await?;
            guard::verify(&repo, &target, &branch, &oid).await
        }
        .await
        {
            let mut rollback_failed = Vec::new();
            for (prev_repo, prev_target, _, prev_branch) in created.into_iter().rev() {
                let rm = crate::git::worktree_local(&prev_repo, &["worktree", "remove", "--force", &plain(&prev_target)]).await;
                let br = crate::git::worktree_local(&prev_repo, &["branch", "-D", &prev_branch]).await;
                if rm.map(|(c, _)| c).unwrap_or(-1) != 0 || br.map(|(c, _)| c).unwrap_or(-1) != 0 {
                    rollback_failed.push(plain(&prev_repo));
                }
            }
            let detail = e.1["message"].as_str().unwrap_or("创建失败");
            return if rollback_failed.is_empty() {
                Err(fail(409, format!("仓库 {} 创建失败，已回滚本批已建工作树：{detail}", plain(&repo))))
            } else {
                Err(fail(409, format!("仓库 {} 创建失败：{detail}；以下仓库自动回滚未完成：{}", plain(&repo), rollback_failed.join("、"))))
            };
        }
        created.push((repo, target, oid, branch));
    }

    let name = r.name.clone();
    let branch = r.branch.clone();
    app.db
        .run(true, move |c| {
            let mut items = Vec::with_capacity(created.len());
            for (repo, target, oid, br) in &created {
                let repo_label = repo.file_name().and_then(|s| s.to_str()).unwrap_or("repo");
                let child_name = format!("{name}/{repo_label}");
                let path = plain(target);
                c.execute(
                    "INSERT INTO projects(name,path,auto_scan_rules,pinned,archived,is_worktree,parent_project_id,worktree_branch) VALUES(?1,?2,0,0,0,1,?3,?4)",
                    params![child_name, path, project, br],
                )?;
                let pid = c.last_insert_rowid();
                c.execute(
                    "INSERT INTO audit_logs(session_id,action,detail) VALUES(NULL,'worktree.created',?1)",
                    params![json!({"project_id":project,"child_project_id":pid,"repo":plain(repo),"path":path,"branch":br,"base":oid,"name":name})],
                )?;
                items.push(json!({"project_id":pid,"path":path,"branch":br,"name":child_name,"repo":plain(repo)}));
            }
            let first = &items[0];
            Ok(json!({
                "ok":true,"count":items.len(),"worktrees":items,
                "project_id":first["project_id"],"path":first["path"],
                "branch":branch,"name":name
            }))
        })
        .await
}

async fn run(app: &App, r: Request) -> Result {
    if r.repos.len() > 1 {
        return run_multi(app, r).await;
    }
    let db = &app.db;
    let (request, project, root) = db
        .run(false, move |c| {
            let (pid, src) = r.source(c)?;
            Ok((r, pid, src))
        })
        .await?;
    let target = checked_dirs(&root, &db.path, &request.name, &request.branch, false).await?;
    let (oid, taken) = guard::preflight(&root, &request.name, &request.branch).await?;
    let plan = Arc::new(Plan {
        request,
        project,
        root,
        target,
        oid,
    });
    let p = plan.clone();
    let previous = db.run(false, move |c| p.pending(c)).await?;
    let id = if let Some(id) = previous {
        id
    } else {
        let name = &plan.request.name;
        let branch = &plan.request.branch;
        guard::unused(&plan.target, branch, taken)?;
        let path = checked_dirs(&plan.root, &db.path, name, branch, true).await?;
        if path != plan.target {
            return Err(changed());
        }
        let p = plan.clone();
        let id=db.run(true,move|c|{
            if p.pending(c)?.is_some(){return Err(changed())}
            c.execute("INSERT INTO audit_logs(session_id,action,detail) VALUES(?1,'worktree.prepared',?2)",params![p.request.sid,p.receipt()])?;
            Ok(c.last_insert_rowid())
        }).await?;
        guard::add(&plan.root, &plan.target, branch, &plan.oid)
            .await
            .map_err(|_| ambiguous())?;
        id
    };
    guard::verify(&plan.root, &plan.target, &plan.request.branch, &plan.oid)
        .await
        .map_err(|_| ambiguous())?;
    db.run(true, move |c| plan.persist(c, id)).await
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.db.writable() {
        return Err(fail(403, "当前数据库为只读"));
    }
    let request = Request::parse(i)?;
    let permit = guard::MUTATION
        .try_acquire()
        .map_err(|_| fail(409, "工作树正在变更，请勿重复操作"))?;
    let app = app.clone();
    tokio::spawn(async move {
        let _permit = permit;
        let out = run(&app, request).await;
        app.disk.clear();
        out
    })
    .await
    .map_err(|_| ambiguous())?
}
