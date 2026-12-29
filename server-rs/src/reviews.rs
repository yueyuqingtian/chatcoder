//! 变更清单/按需 diff/审核。SQL 在短事务读取快照，释放连接后才进行行匹配。
//! 写入审核仅更改 file_reviews；不提交、回滚或改动任何工作区文件。
use crate::{
    files,
    input::{Input, invalid},
    store::*,
    textdiff,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::sync::Semaphore;
const RECORD_BUDGET: usize = 32 * 1024 * 1024;
// 变更清单只为在卡片上给出增删行数：超预算就不再拉取写盘前后正文，
// 宁可这几行不显示 +/-，也不把历史消息流读成几十兆内存。
const STAT_BUDGET: usize = 8 * 1024 * 1024;

pub(crate) fn key(name: &str) -> String {
    let path = name.replace('\\', "/");
    let mut s = path.trim();
    while let Some(part) = s.strip_prefix("./") {
        s = part
    }
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c != '/' || !out.ends_with('/') {
            out.push(c)
        }
    }
    out.truncate(out.trim_end_matches('/').len());
    out
}
pub(crate) fn project_key(workspace: &str, name: &str) -> String {
    let (root, k) = (key(workspace), key(name));
    let (root, k) = if cfg!(windows) {
        (root.to_lowercase(), k.to_lowercase())
    } else {
        (root, k)
    };
    k.strip_prefix(&format!("{root}/")).unwrap_or(&k).to_owned()
}
fn artifact(path: &str) -> bool {
    let path = path.to_lowercase();
    let mut pieces = path.rsplit('/');
    let name = pieces.next().unwrap_or("");
    if matches!(name, "latest.yml" | "latest-mac.yml" | "latest-linux.yml")
        || [
            ".asar",
            ".blockmap",
            ".pyc",
            ".pyo",
            ".class",
            ".tsbuildinfo",
            ".exe",
            ".msi",
            ".msix",
            ".dmg",
            ".appimage",
            ".deb",
            ".rpm",
            ".snap",
            ".nupkg",
            ".whl",
            ".jar",
            ".war",
        ]
        .iter()
        .any(|s| name.ends_with(s))
    {
        return true;
    }
    pieces.any(|p| {
        matches!(
            p,
            "dist"
                | "dist-electron"
                | "build"
                | "out"
                | "output"
                | "coverage"
                | "release"
                | "releases"
                | "storybook-static"
                | ".next"
                | ".nuxt"
                | ".output"
                | ".svelte-kit"
                | ".turbo"
                | ".parcel-cache"
                | ".cache"
                | ".vite"
                | ".rollup.cache"
                | "mac-arm64"
                | "mac-universal"
                | "mas-x64"
                | "mas-arm64"
                | "mas-universal"
                | "app.asar.unpacked"
                | "target"
                | "obj"
                | ".gradle"
                | "__pycache__"
                | ".pytest_cache"
                | ".mypy_cache"
                | ".ruff_cache"
                | ".tox"
                | ".nox"
                | ".icon-ico"
                | "node_modules"
                | "vendor"
                | "bower_components"
                | ".pnpm-store"
                | ".venv"
                | "venv"
        ) || p.ends_with("-unpacked")
            || p.ends_with(".egg-info")
            || p.ends_with(".dist-info")
    })
}

pub fn mark(c: &Connection, i: &Input) -> Result {
    let turn = i.id("turn_id")?;
    let paths = i
        .body
        .get("paths")
        .ok_or_else(|| invalid("body", "paths", "missing", i.body.clone()))?;
    let paths = paths
        .as_array()
        .ok_or_else(|| invalid("body", "paths", "list_type", paths.clone()))?;
    let reviewed = match i.body.get("reviewed") {
        None => true,
        Some(V::Bool(b)) => *b,
        Some(v) => match v.as_str().map(str::to_lowercase).as_deref() {
            Some("true" | "1" | "on" | "yes" | "y" | "t") => true,
            Some("false" | "0" | "off" | "no" | "n" | "f") => false,
            _ if v == 1 => true,
            _ if v == 0 => false,
            _ => return Err(invalid("body", "reviewed", "bool_parsing", v.clone())),
        },
    };
    let mut keys = BTreeSet::new();
    for (idx, p) in paths.iter().enumerate() {
        let Some(s) = p.as_str() else {
            let mut fault = invalid("body", "paths", "string_type", p.clone());
            fault.1["detail"][0]["loc"] = json!(["body", "paths", idx]);
            return Err(fault);
        };
        if !s.trim().is_empty() {
            keys.insert(key(s));
        }
    }
    if keys.is_empty() {
        return Ok(json!({"ok":true,"updated":0}));
    }
    let mut updated = 0;
    // 旧版可能使用反斜杠存储；同时更新旧键与规范键，重复请求计数为零。
    let mut q =
        c.prepare_cached("SELECT id,path FROM file_reviews WHERE turn_id=? AND reviewed!=?")?;
    let mut data = q.query(params![turn, reviewed])?;
    let mut legacy = Vec::new();
    while let Some(row) = data.next()? {
        let path: String = row.get(1)?;
        if !keys.contains(&path) && keys.contains(&key(&path)) {
            legacy.push(row.get::<_, i64>(0)?);
        }
    }
    let mut update = c.prepare_cached("UPDATE file_reviews SET reviewed=? WHERE id=?")?;
    for id in legacy {
        updated += update.execute(params![reviewed, id])?
    }
    let mut upsert=c.prepare_cached("INSERT INTO file_reviews(turn_id,path,reviewed) VALUES (?,?,?)
        ON CONFLICT(turn_id,path) DO UPDATE SET reviewed=excluded.reviewed WHERE file_reviews.reviewed!=excluded.reviewed")?;
    for path in keys {
        updated += upsert.execute(params![turn, path, reviewed])?
    }
    Ok(json!({"ok":true,"updated":updated}))
}

#[derive(Default)]
struct Snapshot {
    workspace: String,
    records: Vec<V>,
    changes: BTreeMap<String, Edge>,
    reviewed: BTreeSet<String>,
    inherited: bool,
}

// The list compares the first state with the last per normalised path. Keep
// every binary flag in the reduction, but don't retain intermediate bodies.
// Details still preserve individual writes for call filtering and fallbacks.
#[derive(Default)]
struct Edge {
    first: V,
    last: V,
    all_binary: bool,
    last_had_old: bool,
}
impl Edge {
    fn push(&mut self, fields: [Option<&str>; 7], binary: bool) {
        let [op, _, _, old, new, before, after] = fields;
        if self.first.is_null() {
            self.all_binary = binary;
            self.first["op"] = op.into();
            self.first["old_content"] = old.into();
            self.first["diff_before"] = before.into();
            self.first["binary"] = V::Bool(binary);
        } else {
            self.all_binary &= binary;
        }
        self.last_had_old = old.is_some();
        self.last["binary"] = V::Bool(binary);
        self.last["op"] = op.into();
        for (key, value) in [("new_content", new), ("diff_after", after)] {
            let target = &mut self.last[key];
            if let (V::String(s), Some(text)) = (&mut *target, value) {
                // Don't pin the capacity of a large intermediate write when
                // the final version is tiny, or double it on later growth.
                if text.len() > s.capacity()
                    || (s.capacity() >= 32768 && text.len() < s.capacity() / 4)
                {
                    *s = text.to_owned();
                } else {
                    s.clear();
                    s.push_str(text);
                }
            } else {
                *target = value.into();
            }
        }
    }
}
pub(crate) fn more(c: &Connection, i: &Input, turn: i64, sid: i64) -> Result<String> {
    let mut ids: BTreeSet<i64> = i
        .query
        .get("turn_ids")
        .into_iter()
        .flat_map(|q| q.split(','))
        .filter_map(|id| id.trim().parse::<i64>().ok())
        .filter(|&id| id > turn)
        .collect();
    if !ids.is_empty() {
        let wanted = serde_json::to_string(&ids).unwrap();
        ids.clear();
        // 仅系统续跑可以与原轮跨 id 聚合；json_type 区分布尔 true 与数字 1。
        let mut q=c.prepare_cached("SELECT t.id FROM turns t JOIN messages m ON m.id=t.user_message_id
            WHERE t.session_id=? AND t.id IN (SELECT value FROM json_each(?)) AND json_valid(m.content)
              AND (json_type(m.content,'$.goal_continuation')='true' OR json_type(m.content,'$.subagent_wakeup')='true'
              OR json_type(m.content,'$.workflow_wakeup')='true')")?;
        let mut data = q.query(params![sid, wanted])?;
        while let Some(row) = data.next()? {
            ids.insert(row.get(0)?);
        }
    }
    ids.insert(turn);
    Ok(serde_json::to_string(&ids).unwrap())
}
// 单轮直接由(session_id, turn_id, id)有序读取。合并续跑只排序命中主键，
// 不是把所有写入前后正文放进 SQLite 临时 B-Tree；最终仍按全局写入序。
const SINGLE: &str = "SELECT path,op,binary,call_key,old_content,new_content,CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL ELSE diff_before END AS diff_before,CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL ELSE diff_after END AS diff_after
  FROM rollback_writes WHERE session_id=? AND turn_id=? ORDER BY id";
const MULTIPLE: &str =
    "SELECT path,op,binary,call_key,old_content,new_content,CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL ELSE diff_before END AS diff_before,CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL ELSE diff_after END AS diff_after
  FROM rollback_writes WHERE id IN (SELECT id FROM rollback_writes
   WHERE session_id=? AND turn_id IN (SELECT value FROM json_each(?))) ORDER BY id";

fn collect(c: &Connection, i: &Input, detail: bool) -> Result<Snapshot> {
    let turn = i.id("turn_id")?;
    let mut snapshot = Snapshot::default();
    if detail {
        let path = files::required(i, "path")?.replace('\\', "/");
        let inherited=c.query_row("SELECT coalesce(s.fork_snapshot,'{}') FROM turns t JOIN sessions s ON s.id=t.session_id
          WHERE t.id=? AND t.inherited=1",[turn],|row|row.get::<_,String>(0)).optional()?;
        if let Some(raw) = inherited {
            if raw.len() > RECORD_BUDGET {
                return Err(fail(413, "变更快照过大"));
            }
            let fork: V = serde_json::from_str(&raw).map_err(|_| fail(500, "历史记录格式异常"))?;
            snapshot.inherited = true;
            let call = i.query.get("call_key").filter(|s| !s.is_empty());
            snapshot.records = fork["writes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|w| {
                    w["turn_id"] == turn
                        && w["path"].as_str().unwrap_or("").replace('\\', "/") == path
                        && call.is_none_or(|s| w["call_key"].as_str() == Some(s))
                })
                .cloned()
                .collect();
            return Ok(snapshot);
        }
    }
    let context = c
        .query_row(
            "SELECT s.id,coalesce(nullif(s.worktree_path,''),p.path,'') FROM sessions s
        LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=coalesce(
          (SELECT session_id FROM turn_snapshots WHERE turn_id=?1 ORDER BY id DESC LIMIT 1),
          (SELECT session_id FROM rollback_writes WHERE turn_id=?1 LIMIT 1))",
            [turn],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((sid, workspace)) = context.filter(|(_, w)| !w.is_empty()) else {
        return Ok(snapshot);
    };
    snapshot.workspace = workspace;
    let ids = more(c, i, turn, sid)?;
    if !detail {
        let mut q=c.prepare_cached("SELECT path FROM file_reviews WHERE turn_id IN (SELECT value FROM json_each(?)) AND reviewed=1")?;
        let mut data = q.query([&ids])?;
        while let Some(row) = data.next()? {
            snapshot
                .reviewed
                .insert(project_key(&snapshot.workspace, &row.get::<_, String>(0)?));
        }
    }
    let target = if detail {
        Some(key(files::required(i, "path")?).to_lowercase())
    } else {
        None
    };
    // 绝对/相对路径、后缀与唯一 basename 三类匹配，都必须具有相同的末段。
    // 仅预筛末段不同的记录；精确优先级、call_key 与混合 binary 仍由 detail 决定。
    let leaf = target.as_deref().and_then(|p| p.rsplit('/').next());
    let mut stmt = c.prepare_cached(if ids.contains(',') { MULTIPLE } else { SINGLE })?;
    let mut data = if ids.contains(',') {
        stmt.query(params![sid, ids])?
    } else {
        stmt.query([sid, turn])?
    };
    let mut size = 0;
    while let Some(row) = data.next()? {
        let path: String = row.get(0)?;
        let change = if detail {
            None
        } else {
            let normalized = project_key(&snapshot.workspace, &path);
            if artifact(&normalized) {
                continue;
            }
            Some(normalized)
        };
        let included = detail
            && leaf.is_none_or(|name| key(&path).to_lowercase().rsplit('/').next() == Some(name));
        // Charge and validate the complete turn, even for discarded bodies.
        size += path.len() + 128;
        if size > RECORD_BUDGET {
            return Err(fail(413, "变更快照过大"));
        }
        let keys = [
            "op",
            "binary",
            "call_key",
            "old_content",
            "new_content",
            "diff_before",
            "diff_after",
        ];
        let mut fields = [None; 7];
        let mut binary = false;
        for (j, slot) in fields.iter_mut().enumerate() {
            if j == 1 {
                binary = row.get(2)?;
                continue;
            }
            *slot = row
                .get_ref(j + 1)?
                .as_str_or_null()
                .map_err(|_| fail(500, "数据库读写异常"))?;
            if let Some(text) = slot {
                size += text.len() + 128;
                if size > RECORD_BUDGET {
                    return Err(fail(413, "变更快照过大"));
                }
            }
        }
        if let Some(path) = change {
            snapshot
                .changes
                .entry(path)
                .or_default()
                .push(fields, binary);
        } else if included {
            let mut item = V::Null;
            item["path"] = V::String(path);
            for (k, v) in keys.into_iter().zip(fields) {
                if k == "binary" {
                    item[k] = V::Bool(binary);
                } else if let Some(text) = v {
                    item[k] = V::String(text.to_owned());
                }
            }
            snapshot.records.push(item);
        }
    }
    Ok(snapshot)
}
struct Net<'a> {
    before: Option<&'a str>,
    after: Option<&'a str>,
    fallback: Option<String>,
    binary: bool,
    window: bool,
    action: &'static str,
}
impl<'a> Net<'a> {
    fn texts(&self) -> (Option<&str>, Option<&str>) {
        (self.before, self.after.or(self.fallback.as_deref()))
    }
}
fn disk_copy(workspace: &str, path: &str) -> Option<String> {
    let root = Path::new(workspace).canonicalize().ok()?;
    let p = files::inside(&root, path).ok()?;
    let meta = p.metadata().ok()?;
    if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
        return None;
    }
    std::fs::read_to_string(p)
        .ok()
        .map(|s| s.replace("\r\n", "\n"))
}
fn net<'a>(
    first: &'a V,
    last: &'a V,
    binary: bool,
    last_had_old: bool,
    workspace: &str,
    path: &str,
    single: bool,
) -> Option<Net<'a>> {
    let window = !first["diff_before"].is_null() || !last["diff_after"].is_null();
    let existed = match first["op"].as_str() {
        Some("create") => false,
        Some("delete" | "modify") => true,
        _ => {
            !first["old_content"].is_null()
                || first["diff_before"].as_str().is_some_and(|s| !s.is_empty())
                || first["binary"] == true
        }
    };
    let exists = match last["op"].as_str() {
        Some("create" | "modify") => Some(true),
        Some("delete") => Some(false),
        _ if !last["new_content"].is_null()
            || last["diff_after"].as_str().is_some_and(|s| !s.is_empty())
            || last["binary"] == true =>
        {
            Some(true)
        }
        _ if last_had_old => Some(false),
        _ => None,
    };
    let (before, after) = if window {
        (first["diff_before"].as_str(), last["diff_after"].as_str())
    } else {
        (first["old_content"].as_str(), last["new_content"].as_str())
    };
    let fallback = if !window && !binary && after.is_none() && exists != Some(false) {
        disk_copy(workspace, path)
    } else {
        None
    };
    let present = if single && (binary || window) {
        exists != Some(false)
    } else if single {
        after.is_some() || fallback.is_some()
    } else {
        exists.unwrap_or(after.is_some() || fallback.is_some())
    };
    if !single && !existed && !present {
        return None;
    }
    let action = if !existed {
        "added"
    } else if present {
        "modified"
    } else {
        "deleted"
    };
    Some(Net {
        before,
        after,
        fallback,
        binary,
        window,
        action,
    })
}
fn list(s: Snapshot) -> Result {
    let base = if s.workspace.is_empty() {
        None
    } else {
        Path::new(&s.workspace).canonicalize().ok()
    };
    let mut changes = vec![];
    for (path, edge) in s.changes {
        if let Some(n) = net(
            &edge.first,
            &edge.last,
            edge.all_binary,
            edge.last_had_old,
            &s.workspace,
            &path,
            false,
        ) {
            // plan-fix19-24：本轮新增但磁盘上已不存在的临时文件不计入净变更列表。
            if n.action == "added"
                && let Some(root) = base.as_deref()
                && !files::inside(root, &path).is_ok_and(|p| p.is_file())
            {
                continue;
            }
            let (left, right) = n.texts();
            let (add, del) = if n.binary && !n.window {
                (0, 0)
            } else {
                textdiff::counts(left, right)?
            };
            changes.push(json!({"path":path,"action":n.action,"additions":add,"deletions":del,"reviewed":s.reviewed.contains(&path)}));
            if changes.len() == 2000 {
                break;
            }
        }
    }
    Ok(V::Array(changes))
}
fn detail(s: Snapshot, i: &Input) -> Result {
    let path = files::required(i, "path")?;
    let call = i.query.get("call_key").filter(|k| !k.is_empty());
    let full = i.flag("full_file")?;
    if s.inherited {
        let first = s
            .records
            .first()
            .ok_or_else(|| fail(404, "该历史记录没有保存此文件的变更详情"))?;
        let last = s.records.last().unwrap();
        let (old, new) = if s.records.iter().any(|w| w["binary"] == true) {
            ("diff_before", "diff_after")
        } else {
            ("old_content", "new_content")
        };
        let action = match last["op"].as_str() {
            Some("create") => "added",
            Some("delete") => "deleted",
            _ => "modified",
        };
        return textdiff::payload(
            path,
            first[old].as_str(),
            last[new].as_str(),
            action,
            call.is_some(),
            full,
            Some("继承的历史变更，仅供查看"),
        );
    }
    if s.workspace.is_empty() {
        return Err(fail(404, "该 turn 无快照"));
    }
    let missing = || fail(404, "该 turn 无此文件的写盘记录");
    let target = key(path).to_lowercase();
    let names = s
        .records
        .iter()
        .map(|w| (key(w["path"].as_str().unwrap_or("")).to_lowercase(), w))
        .collect::<Vec<_>>();
    let mut group = names
        .iter()
        .filter(|(k, _)| k == &target)
        .map(|(_, w)| *w)
        .collect::<Vec<_>>();
    if group.is_empty() && !target.is_empty() {
        let tail = format!("/{target}");
        group = names
            .iter()
            .filter(|(k, _)| k.ends_with(&tail) || target.ends_with(&format!("/{k}")))
            .map(|(_, w)| *w)
            .collect();
        if group.is_empty() {
            let candidates = names
                .iter()
                .filter(|(k, _)| k.rsplit('/').next() == target.rsplit('/').next())
                .collect::<Vec<_>>();
            if let Some((unique, _)) = candidates.first()
                && candidates.iter().all(|(k, _)| k == unique)
            {
                group = candidates.into_iter().map(|(_, w)| *w).collect()
            }
        }
    }
    let mut single = false;
    if let Some(call) = call {
        let hits = group
            .iter()
            .filter(|w| w["call_key"].as_str() == Some(call))
            .copied()
            .collect::<Vec<_>>();
        if !hits.is_empty() {
            group = hits;
            single = true
        } else if group
            .iter()
            .all(|w| w["call_key"].as_str().is_some_and(|s| !s.is_empty()))
        {
            return Err(missing());
        }
    }
    let original = group
        .first()
        .and_then(|w| w["path"].as_str())
        .ok_or_else(missing)?;
    let first = *group.first().ok_or_else(missing)?;
    let last = *group.last().ok_or_else(missing)?;
    let n = net(
        first,
        last,
        group.iter().all(|w| w["binary"] == true),
        !last["old_content"].is_null(),
        &s.workspace,
        original,
        single,
    )
    .ok_or_else(missing)?;
    let (left, right) = n.texts();
    if n.window {
        return textdiff::payload(
            path,
            left,
            right,
            n.action,
            single,
            false,
            Some("文件较大，仅展示变更窗口；完整内容按写盘前备份恢复"),
        );
    }
    if n.binary || (!single && group[0]["binary"] == true) {
        if !n.binary
            && let Some(old) = group
                .iter()
                .filter(|w| w["binary"] != true)
                .find_map(|w| w["old_content"].as_str())
            && let Some(current) = disk_copy(&s.workspace, original)
        {
            return textdiff::payload(
                path,
                Some(old),
                Some(&current),
                n.action,
                false,
                full,
                Some("该轮部分编辑文件读取失败，已降级展示最近可用版本 diff"),
            );
        }
        let reason = if n.action == "deleted" {
            "二进制/大文件，本轮已删除，不展示文本 diff，撤销时按写盘前备份恢复"
        } else {
            "二进制/大文件，不展示文本 diff，回滚按写盘前备份恢复"
        };
        return Ok(
            json!({"path":path,"before":null,"after":null,"truncated":false,"reason":reason,"lines":null,
            "additions":0,"deletions":0,"single_edit":single,"action":n.action}),
        );
    }
    textdiff::payload(path, left, right, n.action, single, full, None)
}
#[path = "reviews_manifest.rs"]
mod manifest;
pub(crate) use manifest::{manifest_owner, saved_manifest, saved_manifest_json};
pub async fn read(db: &Db, i: Input) -> Result {
    static LIMIT: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();
    let lane = LIMIT.get_or_init(|| Arc::new(Semaphore::new(2))).clone();
    let permit = tokio::time::timeout(Duration::from_millis(1200), lane.acquire_owned())
        .await
        .map_err(|_| fail(503, "变更审核排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    let is_detail = i.route.ends_with("/diff");
    let (snapshot, i, permit) = db
        .run(false, move |c| Ok((collect(c, &i, is_detail)?, i, permit)))
        .await?;
    tokio::task::spawn_blocking(move || {
        let _slot = permit;
        if is_detail {
            detail(snapshot, &i)
        } else {
            list(snapshot)
        }
    })
    .await
    .map_err(|_| fail(500, "变更比较失败"))?
}

#[cfg(test)]
#[path = "review_card_tests.rs"]
mod card_tests;
