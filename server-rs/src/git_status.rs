//! plan-r0108-13：Git 状态解析、上限截断保护、多仓库扫描聚合与 diff 统计。
use super::{NOT_REPO, run, top};
use crate::{
    files::{display, inside, plain},
    store::*,
};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};

const GROUPS: [&str; 4] = ["staged", "unstaged", "untracked", "conflicts"];
// plan-r0108-13：单次状态返回条目上限，避免巨型未跟踪目录撑爆 JSON 响应与前端内存。
pub(super) const MAX_STATUS_ENTRIES: usize = 2000;

fn num(value: &str) -> i64 {
    value.trim_start_matches(['+', '-']).parse().unwrap_or(0)
}

fn entry(v: &mut V, key: &str, path: &str, code: &str, old: Option<&str>) {
    let row = json!({"path":path,"code":code,"old_path":old});
    v[key].as_array_mut().unwrap().push(row);
}

fn clean(v: &V) -> bool {
    GROUPS
        .iter()
        .all(|k| v[*k].as_array().is_some_and(|r| r.is_empty()))
}

pub(super) fn parse(root: &Path, raw: &str) -> V {
    let mut item = json!({
        "root": display(root),
        "branch": null,
        "upstream": null,
        "oid": null,
        "ahead": 0,
        "behind": 0,
        "detached": false,
        "staged": [],
        "unstaged": [],
        "untracked": [],
        "conflicts": [],
        "state": "normal",
    });
    let mut total_count = 0usize;
    let mut kept = 0usize;
    for line in raw.lines() {
        if let Some(head) = line.strip_prefix("# branch.head ") {
            if head == "(detached)" {
                item["detached"] = V::Bool(true)
            } else {
                item["branch"] = json!(head)
            }
        } else if let Some(oid) = line.strip_prefix("# branch.oid ") {
            item["oid"] = json!(oid.chars().take(12).collect::<String>())
        } else if let Some(up) = line.strip_prefix("# branch.upstream ") {
            item["upstream"] = json!(up)
        } else if let Some((a, b)) = line
            .strip_prefix("# branch.ab ")
            .and_then(|s| s.split_once(' '))
        {
            item["ahead"] = json!(num(a));
            item["behind"] = json!(num(b))
        } else if let Some(path) = line.strip_prefix("? ") {
            total_count += 1;
            if kept < MAX_STATUS_ENTRIES {
                entry(&mut item, "untracked", path, "?", None);
                kept += 1;
            }
        } else if matches!(line.as_bytes().first(), Some(b'1' | b'2' | b'u')) {
            let kind = line.as_bytes()[0];
            let cols = if kind == b'1' {
                9
            } else if kind == b'2' {
                10
            } else {
                11
            };
            let p: Vec<_> = line.splitn(cols, ' ').collect();
            if p.len() != cols || p[1].len() != 2 || !p[1].is_ascii() {
                continue;
            }
            let path = p[cols - 1];
            if kind == b'u' {
                total_count += 1;
                if kept < MAX_STATUS_ENTRIES {
                    entry(&mut item, "conflicts", path, p[1], None);
                    kept += 1;
                }
                continue;
            }
            let (path, old) = if kind == b'2' {
                path.split_once('\t')
                    .map_or((path, None), |(a, b)| (a, Some(b)))
            } else {
                (path, None)
            };
            if &p[1][..1] != "." {
                total_count += 1;
                if kept < MAX_STATUS_ENTRIES {
                    entry(&mut item, "staged", path, &p[1][..1], old);
                    kept += 1;
                }
            }
            if &p[1][1..] != "." {
                total_count += 1;
                if kept < MAX_STATUS_ENTRIES {
                    entry(&mut item, "unstaged", path, &p[1][1..], old);
                    kept += 1;
                }
            }
        }
    }
    item["clean"] = V::Bool(total_count == 0 && clean(&item));
    if total_count > MAX_STATUS_ENTRIES {
        item["truncated"] = V::Bool(true);
        item["total_count"] = json!(total_count);
    }
    item
}

pub(crate) async fn status(root: &Path, summary: bool) -> Result<V> {
    // plan-r0108-13：默认使用 --untracked-files=normal 折叠巨型未跟踪目录，避免 10k+ 文件展开拖垮后端与前端。
    let data = run(
        root,
        &["status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
    )
    .await?;
    if summary {
        // 分支与数量足够，不要为每个文件分配完整的状态对象。
        let (headers, changes) = summary_lines(&data);
        let mut item = parse(root, headers);
        item["changes"] = json!(changes);
        return Ok(item);
    }
    let mut value = parse(root, &data);
    let dir = root.to_owned();
    value["state"] = json!(
        tokio::task::spawn_blocking(move || crate::git_state::activity(&dir))
            .await
            .map_err(|_| fail(500, "无法检查仓库状态"))?
    );
    Ok(value)
}

pub(crate) fn scan(root: &Path) -> Vec<(String, PathBuf)> {
    let mut found = vec![];
    if root.join(".git").exists() {
        found.push((String::new(), root.to_owned()))
    }
    let mut level = vec![root.to_owned()];
    for _ in 0..2 {
        let mut next = vec![];
        for dir in level {
            let Ok(list) = std::fs::read_dir(dir) else {
                continue;
            };
            for child in list.flatten().take(10000) {
                if !crate::git_state::direct_dir(&child) {
                    continue;
                }
                let name = child.file_name().to_string_lossy().into_owned();
                if name.starts_with('.')
                    || matches!(
                        name.as_str(),
                        "node_modules"
                            | "dist"
                            | "build"
                            | "target"
                            | "out"
                            | "venv"
                            | "env"
                            | "__pycache__"
                            | "vendor"
                            | "bin"
                            | "obj"
                    )
                {
                    continue;
                }
                let p = child.path();
                if p.join(".git").exists() {
                    if !p.canonicalize().is_ok_and(|p| p.starts_with(root)) {
                        continue;
                    }
                    if let Ok(rel) = p.strip_prefix(root) {
                        found.push((display(rel), p.clone()))
                    }
                    if found.len() >= 64 {
                        return found;
                    }
                } else if next.len() < 10000 {
                    next.push(p)
                }
            }
        }
        level = next;
    }
    found.sort_by_cached_key(|(n, _)| n.to_lowercase());
    found
}

pub(super) fn summary(path: &Path, rel: &str, st: &V, candidate: bool) -> V {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let mut v = json!({"rel":rel,"name":name,"path":display(path),"is_root":rel.is_empty(),"branch":st["branch"]});
    if candidate {
        let has = st["oid"].as_str().is_some_and(|s| s != "(initial)");
        if !has {
            v["branch"] = json!("")
        } else if st["detached"] == true {
            v["branch"] = json!("HEAD")
        }
        if !rel.is_empty() {
            v["name"] = json!(rel)
        }
        v["has_commits"] = json!(has);
        v["dirty"] = json!(has && st["clean"] == false);
    } else {
        for k in ["detached", "ahead", "behind"] {
            v[k] = st[k].clone()
        }
        v["changes"] = st["changes"].clone();
    }
    v
}

pub(super) fn aggregate(root: &Path, items: &[(String, PathBuf, V)]) -> Result {
    if items.is_empty() {
        return Err(fail(400, NOT_REPO));
    }
    let mut v = json!({"root":plain(root),"repos":[],"branch":null,"detached":false,"upstream":null,"oid":null,"state":"normal","staged":[],"unstaged":[],"untracked":[],"conflicts":[]});
    if items.len() == 1 {
        for k in ["branch", "upstream", "detached", "oid"] {
            v[k] = items[0].2[k].clone()
        }
    }
    for k in ["ahead", "behind"] {
        v[k] = json!(
            items
                .iter()
                .filter_map(|(_, _, st)| st[k].as_i64())
                .sum::<i64>()
        )
    }
    let mut total_count = 0usize;
    let mut kept = 0usize;
    let mut any_truncated = false;
    for (prefix, _, st) in items {
        if st["truncated"] == true {
            any_truncated = true;
        }
        let repo_total = st["total_count"].as_u64().map(|n| n as usize).unwrap_or_else(|| {
            GROUPS
                .iter()
                .map(|k| st[*k].as_array().map_or(0, Vec::len))
                .sum()
        });
        total_count += repo_total;
        v["repos"]
            .as_array_mut()
            .unwrap()
            .push(json!({"rel":prefix,"branch":st["branch"],"clean":st["clean"]}));
        for k in GROUPS {
            for mut r in st[k].as_array().unwrap().iter().cloned() {
                if kept >= MAX_STATUS_ENTRIES {
                    any_truncated = true;
                    break;
                }
                if !prefix.is_empty() {
                    for f in ["path", "old_path"] {
                        if let Some(p) = r[f].as_str() {
                            r[f] = json!(format!("{prefix}/{p}"))
                        }
                    }
                }
                v[k].as_array_mut().unwrap().push(r);
                kept += 1;
            }
        }
    }
    v["clean"] = json!(total_count == 0 && clean(&v));
    if any_truncated || total_count > MAX_STATUS_ENTRIES {
        v["truncated"] = V::Bool(true);
        v["total_count"] = json!(total_count);
    }
    Ok(v)
}

fn untracked(root: PathBuf, paths: Vec<String>) -> usize {
    use std::io::Read;
    let mut total = 0;
    for p in paths.into_iter().take(300) {
        let Ok(p) = inside(&root, &p) else { continue };
        if !p.is_file() {
            continue;
        }
        let Ok(f) = std::fs::File::open(p) else {
            continue;
        };
        let mut bytes = vec![];
        if f.take(1_000_001).read_to_end(&mut bytes).is_err()
            || bytes.is_empty()
            || bytes.len() > 1_000_000
            || bytes.iter().take(8192).any(|n| *n == 0)
        {
            continue;
        }
        total +=
            bytes.iter().filter(|n| **n == b'\n').count() + usize::from(!bytes.ends_with(b"\n"));
    }
    total
}

async fn repo_stat(rel: String, p: PathBuf, st: V) -> (V, i64, i64, usize, bool) {
    let head = st["oid"] != "(initial)";
    let mut data = String::new();
    let mut stats_ok = true;
    for switch in if st["skip_numstat"] == true {
        vec![]
    } else if head {
        vec![Some("HEAD")]
    } else {
        vec![Some("--cached"), None]
    } {
        let mut args = vec![
            "diff",
            "--numstat",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
        ];
        if let Some(opt) = switch {
            args.push(opt)
        }
        // plan-fix24-7：对齐老版 allow_errors=True；单个子仓库 numstat 失败时降级为 -1，不拖垮整个多仓库工具卡。
        match run(&p, &args).await {
            Ok(out) => data.push_str(&out),
            Err(_) => {
                stats_ok = false;
                break;
            }
        }
    }
    let (mut a, mut d) = if stats_ok { (0, 0) } else { (-1, -1) };
    if stats_ok {
        for line in data.lines() {
            let mut cols = line.split('\t');
            a += num(cols.next().unwrap_or_default());
            d += num(cols.next().unwrap_or_default());
        }
    }
    let files: HashSet<_> = GROUPS
        .iter()
        .flat_map(|k| st[*k].as_array().unwrap())
        .filter_map(|e| e["path"].as_str())
        .collect();
    let paths: Vec<_> = st["untracked"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["path"].as_str().map(str::to_owned))
        .collect();
    if stats_ok && !paths.is_empty() {
        let root = p.clone();
        if let Ok(extra) = tokio::task::spawn_blocking(move || untracked(root, paths)).await {
            a += extra as i64;
        }
    }
    let file_count = files.len();
    let name = p.file_name().and_then(|s| s.to_str()).unwrap_or_default();
    let row = json!({"rel":rel,"name":name,"branch":st["branch"],"detached":st["detached"],"oid":st["oid"],"ahead":st["ahead"],"behind":st["behind"],"files":file_count,"additions":a,"deletions":d});
    (row, a, d, file_count, stats_ok)
}

pub(super) async fn stats(repos: Vec<(String, PathBuf, V)>) -> Result {
    if repos.is_empty() {
        return Err(fail(400, NOT_REPO));
    }
    // plan-fix24-7：并发读取多子仓库 diff-stat（由全局 LIMIT 信号量限流），并按相对路径稳定排序。
    let mut batch = tokio::task::JoinSet::new();
    for (rel, p, st) in repos {
        batch.spawn(repo_stat(rel, p, st));
    }
    let mut rows = vec![];
    let (mut added, mut deleted, mut count, mut all_ok) = (0_i64, 0_i64, 0_usize, true);
    while let Some(item) = batch.join_next().await {
        let (row, a, d, f, ok) = item.map_err(|_| fail(500, "读取仓库统计失败"))?;
        if ok {
            added += a;
            deleted += d;
        } else {
            all_ok = false;
        }
        count += f;
        rows.push(row);
    }
    rows.sort_by_cached_key(|v| v["rel"].as_str().unwrap_or_default().to_lowercase());
    Ok(json!({
        "additions": if all_ok { added } else { -1 },
        "deletions": if all_ok { deleted } else { -1 },
        "files": count,
        "repos": rows
    }))
}

fn summary_lines(data: &str) -> (&str, usize) {
    let mut end = 0;
    for s in data.split_inclusive('\n') {
        if !s.starts_with('#') {
            break;
        }
        end += s.len()
    }
    (
        &data[..end],
        data[end..]
            .lines()
            .filter(|v| !v.is_empty() && !v.starts_with('#'))
            .count(),
    )
}

// 只消费当前 status；不会再次读取或在请求间缓存仓库内容。
// 仅白名单中的普通已提交仓库且无任何 tracked 状态可跳过 numstat。
// 未跟踪文件仍由原始字节/数量上限统计；空库和未知 porcelain 仍走原分支。
fn skip_numstat(raw: &str) -> bool {
    let mut head = false;
    for line in raw.lines() {
        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            if head || !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|c| c.is_ascii_hexdigit())
            {
                return false;
            }
            head = true
        } else if !line.starts_with("# ") && !line.starts_with("? ") {
            return false;
        }
    }
    head
}

async fn discover_status(root: &Path, summary: bool, stats: bool) -> Result {
    if !stats {
        return status(root, summary).await;
    }
    // plan-fix24-9：先跑 --untracked-files=normal；仅在存在已提交 HEAD 且含未跟踪目录时限时 1.5s 尝试 =all，超时立即回退 normal。
    let normal = run(
        root,
        &["status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
    )
    .await?;
    let has_head = normal
        .lines()
        .find_map(|l| l.strip_prefix("# branch.oid "))
        .is_some_and(|oid| oid != "(initial)");
    let has_untracked_dir = normal.lines().any(|l| l.starts_with("? ") && l.ends_with('/'));
    let raw = if has_head && has_untracked_dir {
        match tokio::time::timeout(
            Duration::from_millis(1500),
            run(root, &["status", "--porcelain=v2", "--branch", "--untracked-files=all"]),
        )
        .await
        {
            Ok(Ok(full)) => full,
            _ => normal,
        }
    } else {
        normal
    };
    let mut snapshot = parse(root, &raw);
    snapshot["skip_numstat"] = V::Bool(skip_numstat(&raw));
    Ok(snapshot)
}

pub(super) async fn discover(root: PathBuf, action: &str) -> Result<Vec<(String, PathBuf, V)>> {
    let base = root.clone();
    let scan_task = tokio::task::spawn_blocking(move || scan(&base));
    let only_summary = action == "repos";
    let stats = action == "diff-stat";
    let mut found = vec![];
    let mut batch = tokio::task::JoinSet::new();
    if root.join(".git").exists() {
        let dir = root.clone();
        batch.spawn(async move {
            let st = discover_status(&dir, only_summary, stats).await.ok()?;
            Some((String::new(), dir, st))
        });
    } else if action != "repo-candidates" && top(&root).await.is_ok() {
        if let Ok(st) = discover_status(&root, only_summary, stats).await {
            found.push((String::new(), root.clone(), st));
        }
        let _ = scan_task.await;
        return Ok(found);
    }
    let dirs = scan_task.await.map_err(|_| fail(500, "扫描目录失败"))?;
    for (rel, dir) in dirs.into_iter().filter(|(rel, _)| !rel.is_empty()) {
        batch.spawn(async move {
            let val = discover_status(&dir, only_summary, stats).await.ok()?;
            Some((rel, dir, val))
        });
    }
    while let Some(job) = batch.join_next().await {
        if let Some(item) = job.map_err(|_| fail(500, "读取仓库状态失败"))? {
            found.push(item)
        }
    }
    found.sort_by_cached_key(|(name, _, _)| name.to_lowercase());
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_counts_only_entries() {
        assert_eq!(
            summary_lines("# branch.head main\n? new.txt\n1 .M sample.ts\n"),
            ("# branch.head main\n", 2)
        );
        assert_eq!(
            summary_lines("# branch.head main\n"),
            ("# branch.head main\n", 0)
        );
        assert_eq!(summary_lines(""), ("", 0));
    }

    #[test]
    fn only_verified_clean_status_skips_git_diff() {
        let metadata = format!(
            "# branch.oid {}\n# branch.head (detached)\n",
            "f".repeat(40)
        );
        assert!(skip_numstat(&metadata));
        assert!(skip_numstat(
            &(metadata.clone() + "? 中文.txt\n? 文档/2.md\n")
        ));
        for other in [
            "u UU ...",
            "1 M. ...",
            "2 R. ...",
            "! unknown",
            "bad status",
            "# branch.oid 0",
        ] {
            assert!(!skip_numstat(&(metadata.clone() + other)));
        }
        for no_head in ["", "# branch.oid (initial)", "# branch.oid abcdef", "? x\n"] {
            assert!(!skip_numstat(no_head));
        }
    }

    #[test]
    fn parse_caps_giant_status_and_marks_truncated() {
        let mut raw = String::from("# branch.head main\n");
        for i in 0..2300 {
            raw.push_str(&format!("? dir/file_{i}.txt\n"));
        }
        let parsed = parse(Path::new("."), &raw);
        assert_eq!(parsed["untracked"].as_array().unwrap().len(), MAX_STATUS_ENTRIES);
        assert_eq!(parsed["truncated"], true);
        assert_eq!(parsed["total_count"], 2300);
        assert_eq!(parsed["clean"], false);
    }
}
