//! 会话产物与撤销顺序。不要为列表读取具体文件内容或让磁盘查询占用 SQLite 连接。
use crate::{files, reviews::key, store::*};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
};
use tokio::sync::Semaphore;

struct Write {
    turn: i64,
    path: String,
    existed: bool,
    present: Option<bool>,
}
fn each(c: &Connection, sid: i64, lock: bool, mut op: impl FnMut(Write)) -> Result<()> {
    let mut q = c.prepare_cached(
        "SELECT turn_id,path,op,binary,old_content IS NOT NULL,new_content IS NOT NULL,
        CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN 0 WHEN ?2 THEN diff_before IS NOT NULL ELSE coalesce(diff_before!='',0) END,
        CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN 0 WHEN ?2 THEN diff_after IS NOT NULL ELSE coalesce(diff_after!='',0) END
        FROM rollback_writes WHERE session_id=?1 ORDER BY id",
    )?;
    let mut rows = q.query(params![sid, lock])?;
    while let Some(r) = rows.next()? {
        let action = r.get::<_, Option<String>>(2)?;
        let binary: bool = r.get(3)?;
        let (old, new, window_before, window_after): (bool, bool, bool, bool) =
            (r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?);
        let (existed, present) = match action.as_deref() {
            Some("create") => (false, Some(true)),
            Some("modify") => (true, Some(true)),
            Some("delete") => (true, Some(false)),
            _ => (
                old || window_before || binary,
                if new || window_after || binary {
                    Some(true)
                } else if old {
                    Some(false)
                } else {
                    None
                },
            ),
        };
        op(Write {
            turn: r.get(0)?,
            path: key(&r.get::<_, String>(1)?),
            existed,
            present,
        })
    }
    Ok(())
}
pub fn revert_lock(c: &Connection, sid: i64) -> Result {
    let mut grouped = BTreeMap::<i64, HashMap<String, (bool, Option<bool>)>>::new();
    each(c, sid, true, |w| {
        grouped
            .entry(w.turn)
            .or_default()
            .entry(w.path)
            .or_insert((w.existed, w.present))
            .1 = w.present;
    })?;
    let ids = grouped
        .into_iter()
        .filter_map(|(id, paths)| {
            paths
                .values()
                .any(|&(existed, present)| existed || present != Some(false))
                .then_some(id)
        })
        .collect::<Vec<_>>();
    Ok(json!({"latest_turn_id":ids.last(),"pending_turn_ids":ids}))
}
type Locations = (String, Vec<(String, Option<bool>)>);
fn locations(c: &Connection, sid: i64) -> Result<Locations> {
    let workspace = c
        .query_row(
            "SELECT coalesce(nullif(s.worktree_path,''),p.path,'') FROM sessions s
         LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?",
            [sid],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_default();
    let mut ordered = vec![];
    let mut last = HashMap::new();
    if !workspace.is_empty() {
        each(c, sid, false, |w| {
            if last.insert(w.path.clone(), w.present).is_none() {
                ordered.push(w.path)
            }
        })?;
    }
    let files = ordered
        .into_iter()
        .map(|k| {
            let v = last.remove(&k).unwrap();
            (k, v)
        })
        .collect();
    Ok((workspace, files))
}
pub async fn products(db: &Db, sid: i64) -> Result {
    static IO: Semaphore = Semaphore::const_new(2);
    let permit = tokio::time::timeout(std::time::Duration::from_secs(2), IO.acquire())
        .await
        .map_err(|_| fail(503, "产物查询繁忙"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    let (workspace, entries) = db.run(false, move |c| locations(c, sid)).await?;
    tokio::task::spawn_blocking(move || {
        let _slot = permit;
        let root = if workspace.is_empty() {
            None
        } else {
            Path::new(&workspace).canonicalize().ok()
        };
        let mut paths = vec![];
        for (path, alive) in entries {
            // plan-fix19-24：即使写盘记录末态为 create/modify，也要核实文件在磁盘上仍存在，
            // 避免 AI 用命令删除后的临时文件仍残留在右侧摘要「产物」列表。
            if alive == Some(false) {
                continue;
            }
            let exists = match root.as_deref() {
                Some(base) => files::inside(base, &path).is_ok_and(|p| p.is_file()),
                None => alive.unwrap_or(false),
            };
            if exists {
                paths.push(path)
            }
        }
        Ok(json!({"files":paths}))
    })
    .await
    .map_err(|_| fail(500, "读取产物列表失败"))?
}
