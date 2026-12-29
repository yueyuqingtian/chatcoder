//! plan-align23-1 文件预备、回滚消息与发布结果共用一个数据库提交观察者。
use super::*;

fn select(plan: Plan) -> Result<Selection> {
    let ids = plan
        .snapshots
        .iter()
        .map(|r| id(&r["turn_id"]))
        .collect::<Vec<_>>();
    if plan.base.workspace.is_empty()
        || plan.writes.is_empty()
        || !ids.contains(&plan.base.tid)
        || plan
            .writes
            .iter()
            .any(|w| !ids.contains(&id(&w["turn_id"])))
    {
        return Err(fail(409, "文件快照或写入记录不完整，未回滚"));
    }
    for snapshot in &plan.snapshots {
        for key in ["files", "new"] {
            let values = &snapshot[key];
            if !values.is_null()
                && !values.as_array().is_some_and(|items| {
                    items.iter().all(|v| {
                        v.as_str()
                            .or_else(|| v["path"].as_str())
                            .is_some_and(|s| !s.is_empty())
                    })
                })
            {
                return Err(fail(409, "文件快照格式不完整，未回滚"));
            }
        }
    }
    let mut files = Vec::new();
    for w in &plan.writes {
        let name = reviews::project_key(
            &plan.base.workspace,
            w["path"].as_str().ok_or_else(unsupported)?,
        );
        if !files.contains(&name) {
            files.push(name);
        }
    }
    Ok(Selection { plan, ids, files })
}
fn confirm(c: &Connection, s: &Selection) -> Result<()> {
    let tid = s.plan.base.tid;
    if undo::read(c, tid)? != s.plan {
        return Err(interrupted());
    }
    undo::ready(c, s.plan.base.sid, tid)
}
fn commit(
    c: &Connection,
    s: &Selection,
    batch: &Batch,
    restore: bool,
    host: &Supervisor,
) -> Result<(i64, V)> {
    confirm(c, s)?;
    let restored = batch.steps.iter().filter(|x| x.staged.is_some()).count();
    let deleted = batch.steps.len() - restored;
    let conflicts = &batch.conflicts;
    let paths = conflicts.iter().map(|x| &x["path"]).collect::<Vec<_>>();
    let info = json!({"ok":true,"restored":restored,"deleted":deleted,"failed":0,"skipped":conflicts.len(),
        "conflicts":paths,"conflict_details":conflicts,"turn_ids":s.ids,
        "detail":format!("恢复 {restored} 个，删除 {deleted} 个，冲突跳过 {} 个",conflicts.len())});
    undo::commit_history(c, s.plan.base.tid, restore, host, Some(info), true)
}
pub(crate) async fn run(app: &App, plan: Plan, restore: bool, allow: bool) -> Result<(i64, V)> {
    let selection = Arc::new(select(plan)?);
    let permit = tokio::time::timeout(Duration::from_millis(1500), entries::WRITER.acquire())
        .await
        .map_err(|_| fail(429, "文件回滚排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    let check = selection.clone();
    app.db.run(false, move |c| confirm(c, &check)).await?;
    let input = selection.clone();
    let first = FirstWrite::new(app.supervisor.clone());
    let owner = tokio::task::spawn_blocking(move || {
        let (batch, _) = prepare(&input, allow, first)?;
        Ok::<_, Fault>(Arc::new(CommitOwner {
            batch,
            _writer: Arc::new(permit),
        }))
    })
    .await
    .map_err(|_| problem())??;
    let worker = owner.clone();
    let observer = owner.clone();
    let supervisor = app.supervisor.clone();
    let result = app
        .db
        .run_then(
            true,
            move |c| commit(c, &selection, &worker.batch, restore, &supervisor),
            move |reply| {
                observer.batch.observe_commit();
                reply
            },
        )
        .await;
    let clean = tokio::task::spawn_blocking(move || CommitOwner::finish(owner))
        .await
        .map_err(|_| problem())?;
    app.disk.clear();
    if result.is_err() && !clean {
        return Err(problem());
    }
    let (sid, mut receipt) = result?;
    if !clean {
        receipt["recovery_warning"] = json!("已回滚，目录保留了恢复副本，请核对后手动清理");
    }
    Ok((sid, receipt))
}

#[cfg(test)]
#[path = "rollback_files_tests.rs"]
mod tests;
