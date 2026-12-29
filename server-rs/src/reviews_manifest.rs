//! plan-polish23：从 reviews.rs 拆出的已保存轮次变更清单查询与行统计模块，保持原行为不变。
use super::*;

// Transcript-only metadata. No filesystem, content bodies or rollback fallback.
pub(crate) fn manifest_owner(i: &Input) -> Result<(i64, i64, i64)> {
    let miss = || fail(404, "没有可核实的本轮变更记录");
    if i.query.len() != 3
        || i.query.get("scope").map(String::as_str) != Some("turn_manifest")
        || !i.body.is_null()
        || i.method != "GET"
        || i.route != crate::reviews_saved_call::ROUTE
    {
        return Err(fail(422, "无效的已保存变更查询"));
    }
    let sid = i
        .bounds("session_id", 1, crate::sessions::MAX_UI_ID)?
        .ok_or_else(miss)?;
    let pid = i
        .bounds("project_id", 1, crate::sessions::MAX_UI_ID)?
        .ok_or_else(miss)?;
    let tid = i.id("turn_id")?;
    if !(1..=crate::sessions::MAX_UI_ID).contains(&tid) {
        return Err(miss());
    }
    Ok((sid, pid, tid))
}

/// 变更清单的两段式结果：SQL 快照阶段只归约首末写盘记录，增删行数统计
/// 留到阻塞线程池里做（plan-1223-changes-latency：整轮几十个文件的
/// textdiff 若占着 DB 读连接，轮次收尾时其它查询全部排队，卡片就显得很慢）。
pub(crate) struct ManifestRows {
    workspace: String,
    complete: bool,
    unrecorded: bool,
    count: usize,
    edges: BTreeMap<String, (Edge, bool)>,
}

pub(crate) fn saved_manifest(c: &Connection, (sid, pid, tid): (i64, i64, i64)) -> Result<ManifestRows> {
    let miss = || fail(404, "没有可核实的本轮变更记录");
    let root: String = c
        .query_row(
            "SELECT coalesce(nullif(s.worktree_path,''),p.path) FROM turns t
         JOIN sessions s ON t.session_id=s.id JOIN projects p ON p.id=s.project_id
         WHERE t.id=?1 AND s.id=?2 AND p.id=?3 AND t.inherited IS 0
         AND t.status IN ('completed','failed','interrupted','cancelled') AND length(trim(t.completed_at))>0
         AND s.status='active' AND s.side_parent_id IS NULL AND s.side_kind IS NULL
         AND p.archived IS 0 AND length(trim(p.path))>0
         AND NOT EXISTS (SELECT 1 FROM turn_snapshots ts WHERE ts.turn_id=t.id AND
           (ts.session_id IS NOT s.id OR ts.rolled_back IS NOT 0))",
            params![tid, sid, pid],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(miss)?;
    let mut edges = BTreeMap::<String, (Edge, bool)>::new();
    let mut complete = true;
    let mut unrecorded = false;
    {
        let mut q = c.prepare_cached(
            "SELECT CASE WHEN length(CAST(content AS BLOB))<=262144 THEN
            CASE WHEN json_valid(content) THEN coalesce(json_type(content,'$.change_recorded')='false',0) END END
            FROM messages WHERE session_id=?1 AND turn_id=?2 AND thread_id IS NULL AND deleted IS 0
            AND sender_type='agent' AND msg_type='tool_result' ORDER BY id LIMIT 4001",
        )?;
        let mut results = q.query([sid, tid])?;
        let mut n = 0;
        while let Some(r) = results.next()? {
            n += 1;
            if n > 4000 {
                complete = false;
                break;
            }
            match r.get::<_, Option<bool>>(0)? {
                Some(true) => {
                    unrecorded = true;
                    complete = false;
                    break;
                }
                Some(false) => {}
                None => complete = false,
            }
        }
    }
    let mut q = c.prepare_cached(
        "SELECT CASE WHEN length(CAST(path AS BLOB))<=1024 THEN path END,
        CASE WHEN op IN ('create','modify','delete') THEN op END,
        binary,
        CASE WHEN length(CAST(old_content AS BLOB))<=1048576 THEN old_content END,
        CASE WHEN length(CAST(new_content AS BLOB))<=1048576 THEN new_content END,
        CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL WHEN length(CAST(diff_before AS BLOB))<=1048576 THEN diff_before END,
        CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL WHEN length(CAST(diff_after AS BLOB))<=1048576 THEN diff_after END
        FROM rollback_writes
        WHERE session_id=?1 AND turn_id=?2 ORDER BY id LIMIT 4001",
    )?;
    let mut rows = q.query([sid, tid])?;
    let mut count = 0;
    let mut bytes = 0usize;
    let mut stat_bytes = 0usize;
    let base_prefix = format!("{}/", key(&root));
    while let Some(row) = rows.next()? {
        count += 1;
        if count > 4000 {
            return Err(fail(413, "已保存的本轮文件记录过多"));
        }
        let Some(name) = row.get::<_, Option<String>>(0)? else {
            complete = false;
            continue;
        };
        let canonical = key(&name);
        let rel = canonical.strip_prefix(&base_prefix).unwrap_or(&canonical).to_owned();
        bytes += rel.len() + 128;
        if bytes > 1024 * 1024 {
            return Err(fail(413, "已保存的变更清单超出显示上限"));
        }
        if artifact(&rel) {
            continue;
        }
        if rel.is_empty() || crate::merge_frame::path_ok(&rel).is_err() {
            complete = false;
            continue;
        }
        let op = row.get::<_, Option<String>>(1)?.unwrap_or_else(|| "unknown".into());
        let binary = row.get::<_, bool>(2)?;
        let body = [
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, Option<String>>(6)?,
        ];
        stat_bytes += body.iter().flatten().map(|s| s.len()).sum::<usize>();
        let edge = edges.entry(rel).or_insert_with(|| (Edge::default(), true));
        if stat_bytes > STAT_BUDGET {
            edge.1 = false;
        }
        edge.0.push(
            [
                Some(op.as_str()),
                None,
                None,
                body[0].as_deref(),
                body[1].as_deref(),
                body[2].as_deref(),
                body[3].as_deref(),
            ],
            binary,
        );
    }
    Ok(ManifestRows {
        workspace: root,
        complete,
        unrecorded,
        count,
        edges,
    })
}

/// 增删行数统计（阻塞线程池）：纯文本差分 + 仅对新增文件核对磁盘存在性（不读正文）。
pub(crate) fn saved_manifest_json((sid, pid, tid): (i64, i64, i64), m: ManifestRows) -> Result {
    let ManifestRows {
        workspace,
        complete,
        unrecorded,
        count,
        edges,
    } = m;
    let base = if workspace.is_empty() {
        None
    } else {
        Path::new(&workspace).canonicalize().ok()
    };
    let mut files = Vec::new();
    for (path, (edge, stats)) in edges {
        let first = edge.first["op"].as_str().unwrap_or("unknown");
        let last = edge.last["op"].as_str().unwrap_or("unknown");
        let action = match (first, last) {
            ("create", "delete") => continue,
            ("unknown", _) | (_, "unknown") => "unknown",
            ("create", _) => "added",
            (_, "delete") => "deleted",
            _ => "modified",
        };
        // plan-fix19-24：本轮新增但后续被命令删除的临时文件（磁盘已不存在）不再显示在变更卡。
        if action == "added"
            && let Some(root) = base.as_deref()
            && !files::inside(root, &path).is_ok_and(|p| p.is_file())
        {
            continue;
        }
        let stat = if stats {
            net(&edge.first, &edge.last, edge.all_binary, edge.last_had_old, "", path.as_str(), false)
                .and_then(|n| {
                    if n.binary && !n.window {
                        return Some((0usize, 0usize));
                    }
                    let (left, right) = n.texts();
                    let usable = match action {
                        "added" => left.is_none() && right.is_some(),
                        "deleted" => left.is_some() && right.is_none(),
                        "modified" => left.is_some() && right.is_some(),
                        _ => false,
                    };
                    if usable {
                        textdiff::counts(left, right).ok()
                    } else {
                        None
                    }
                })
        } else {
            None
        };
        match stat {
            Some((add, del)) => {
                files.push(json!({"path":path,"action":action,"additions":add,"deletions":del}))
            }
            None => files.push(json!({"path":path,"action":action})),
        }
    }
    Ok(json!({
        "kind": "saved-turn-changes-v1",
        "turn_id": tid,
        "session_id": sid,
        "project_id": pid,
        "complete": complete,
        "unrecorded": unrecorded,
        "record_count": count,
        "files": files
    }))
}
