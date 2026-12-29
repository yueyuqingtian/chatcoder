//! 暂停指纹与漂移比较：只处理项目内 execute 声明范围，不跟随链接。
//! SQL 的读取/写回分两阶段；读取磁盘和查询 HEAD 时不占用连接。
use crate::{files, git, store::*};
use glob::{MatchOptions, Pattern};
use ring::digest::{SHA1_FOR_LEGACY_USE_ONLY, digest};
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_FILES: usize = 2000;
const HASH_BYTES: u64 = 256 * 1024;
const TEXT_BYTES: u64 = 32 * 1024;
const MAX_SCAN: usize = 100_000;

#[derive(PartialEq, Eq)]
pub struct Scope {
    pub(crate) session: i64,
    workspace: String,
    project: Option<String>,
    patterns: BTreeSet<String>,

    pub seq: i64,
}
impl Scope {
    pub fn load(c: &Connection, id: i64) -> Result<Self> {
        let (workspace, project, seq, session, parent): (_, _, _, i64, Option<i64>) = c
            .query_row(
                "SELECT r.workspace,p.path,r.last_seq,r.session_id,r.parent_run_id FROM workflow_runs r
       LEFT JOIN sessions s ON s.id=r.session_id LEFT JOIN projects p ON p.id=s.project_id
       WHERE r.id=? AND r.kind='program'",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?
            .ok_or_else(|| fail(404, "工作流不存在"))?;
        // An owned program does not confer authority over foreign child rows.
        // Do this before decoding patterns or allowing any filesystem sample.
        if parent.is_some() || !crate::workflow_dag::same_program_children(c, id, session)? {
            return Err(crate::workflow_dag::stale());
        }
        let mut patterns = BTreeSet::new();
        for v in rows(
            c,
            r#"SELECT n.write_scope_json AS "scope#json" FROM workflow_nodes n JOIN workflow_runs r
      ON n.run_id=r.id WHERE r.parent_run_id=?1 AND r.session_id=?2 AND r.kind='flow'
       AND n.kind='execute' AND n.write_scope_json IS NOT NULL"#,
            params![id,session],
        )? {
            for p in v["scope"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(V::as_str)
            {
                patterns.insert(p.replace('\\', "/").trim_matches('/').to_owned());
            }
        }
        Ok(Self {
            session,
            workspace,
            project,
            patterns,
            seq,
        })
    }
    #[cfg(feature="concentrated-session-stop-preview")]
    pub(crate) async fn capture_native_stop(&self) -> Result {
        let mark=self.capture().await?;
        if !self.workspace.is_empty()&&!mark.is_object(){
            return Err(fail(409,"无法核对工作区暂停指纹，未请求整会话停止"));
        }
        Ok(mark)
    }
    pub async fn capture(&self) -> Result {
        self.capture_for(None).await
    }

    // plan-20261216-native-qa：单文件差异不消费 HEAD，也不应为返回一个文件存入整份新快照。
    async fn capture_for(&self, only: Option<String>) -> Result {
        let need_head = only.is_none();
        if self.workspace.is_empty() {
            return Ok(V::Null);
        }
        let Some(project) = self.project.clone() else {
            return Ok(V::Null);
        };
        let workspace = PathBuf::from(&self.workspace);
        if !workspace.is_absolute() {
            return Ok(V::Null);
        }
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        // plan-align23-1 文件扫描积压不能长期占住交互请求额度。
        let ticket = tokio::time::timeout(std::time::Duration::from_millis(1500), SLOTS.acquire())
            .await.map_err(|_| fail(503, "工作区变更检查排队超时，请稍后重试"))?
            .map_err(|_| fail(503, "文件读取已结束"))?;
        let patterns = self.patterns.clone();
        let (directory, mut record) = tokio::task::spawn_blocking(move || {
            let _permit = ticket;
            let Ok(base) = PathBuf::from(project).canonicalize() else {
                return (None, V::Null);
            };
            let Ok(root) = workspace.canonicalize() else {
                return (None, V::Null);
            };
            if !root.starts_with(&base) || !root.is_dir() {
                return (None, V::Null);
            }
            let value = scan(&root, &patterns, only.as_deref());
            (Some(root), value)
        })
        .await
        .map_err(|_| fail(500, "工作区指纹任务中断"))?;
        if need_head && let Some(root) = directory {
            let head = git::run(&root, &["rev-parse", "--short", "HEAD"])
                .await
                .ok();
            record["head"] = json!(head.as_deref().map(str::trim).filter(|s| !s.is_empty()));
        }
        Ok(record)
    }
}
fn allowed(s: &str) -> bool {
    !s.is_empty()
        && !s.split('/').any(|v| {
            let n = v.to_ascii_lowercase();
            matches!(
                n.as_str(),
                ".git" | ".ssh" | ".env" | ".aws" | ".gnupg" | ".npmrc"
            ) || n.starts_with(".env.")
        })
}
fn limited_read(p: &Path) -> Option<Vec<u8>> {
    let mut buf = vec![];
    fs::File::open(p)
        .ok()?
        .take(HASH_BYTES + 1)
        .read_to_end(&mut buf)
        .ok()?;
    (buf.len() <= HASH_BYTES as usize).then_some(buf)
}
fn fingerprint(p: &Path) -> (String, Option<String>) {
    let Ok(stat) = p.metadata() else {
        return ("unreadable".into(), None);
    };
    let Some(ns) = stat
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
    else {
        return ("unreadable".into(), None);
    };
    let mut hash = String::from("-");
    let mut text = None;
    if stat.len() <= HASH_BYTES {
        let Some(data) = limited_read(p) else {
            return ("unreadable".into(), None);
        };
        let result = digest(&SHA1_FOR_LEGACY_USE_ONLY, &data);
        hash = result.as_ref()[..6]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if stat.len() <= TEXT_BYTES {
            text = String::from_utf8(data).ok()
        }
    }
    (format!("{}:{ns}:{hash}", stat.len()), text)
}
fn candidates(root: &Path, patterns: &BTreeSet<String>) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    let mut seen = HashSet::new();
    let options = MatchOptions {
        case_sensitive: !cfg!(windows),
        require_literal_separator: true,
        require_literal_leading_dot: true,
    };
    let mut remaining = MAX_SCAN;
    for raw in patterns {
        if !allowed(raw) || raw.len() > 1024 || files::relative(raw).is_err() {
            continue;
        }
        if !raw.contains(['?', '*', '[']) {
            names.insert(raw.clone());
            if names.len() >= MAX_FILES {
                break;
            }
            continue;
        }
        let Ok(pattern) = Pattern::new(raw) else {
            continue;
        };
        let prefix = raw
            .split('/')
            .take_while(|x| !x.contains(['?', '*', '[']))
            .collect::<Vec<_>>()
            .join("/");
        let Ok(base) = files::inside(root, &prefix) else {
            continue;
        };
        let depth = if raw.contains("**") {
            64
        } else {
            raw.split('/').count()
        };
        let mut pending = vec![base];
        while let Some(parent) = pending.pop() {
            if remaining == 0 || names.len() >= MAX_FILES {
                break;
            }
            if !seen.insert((raw, parent.clone())) {
                continue;
            }
            let Ok(items) = fs::read_dir(parent) else {
                continue;
            };
            let mut children = items.flatten().take(remaining).collect::<Vec<_>>();
            children.sort_unstable_by_key(|e| e.file_name());
            remaining -= children.len();
            for item in children {
                if names.len() >= MAX_FILES {
                    break;
                }
                let Ok(kind) = item.file_type() else { continue };
                if kind.is_symlink() {
                    continue;
                }
                let path = item.path();
                let Ok(rel) = path.strip_prefix(root) else {
                    continue;
                };
                let key = files::plain(rel).replace('\\', "/");
                if !allowed(&key) {
                    continue;
                }
                if kind.is_dir() && rel.components().count() < depth {
                    if let Ok(sub) = path.canonicalize()
                        && sub.starts_with(root)
                        && sub == path
                    {
                        pending.push(sub)
                    }
                } else if kind.is_file() && pattern.matches_with(&key, options) {
                    names.insert(key);
                }
            }
        }
    }
    names
}
fn scan(root: &Path, patterns: &BTreeSet<String>, only: Option<&str>) -> V {
    let mut files = json!({});
    let mut contents = json!({});
    let mut left = 512 * 1024;
    let names = candidates(root, patterns);
    if only.is_some_and(|wanted| !names.contains(wanted)) {
        return json!({"v":2,"files":files,"contents":contents,"head":null});
    }
    for rel in names {
        // 仍按全量快照的排序扣除文本预算；不能因只取一条而让预算外内容变得可读。
        if only.is_some_and(|wanted| rel.as_str() > wanted) {
            break;
        }
        let selected = only.is_none_or(|wanted| rel == wanted);
        if !selected && left == 0 {
            continue;
        }
        let Ok(path) = files::inside(root, &rel) else {
            if selected && !root.join(&rel).exists() {
                files[&rel] = json!("absent")
            }
            continue;
        };
        if !path.is_file() {
            if selected {
                files[&rel] = json!("absent");
            }
            continue;
        }
        if !allowed(
            &files::plain(path.strip_prefix(root).unwrap_or(Path::new(""))).replace('\\', "/"),
        ) {
            continue;
        }
        let (value, text) = fingerprint(&path);
        if selected {
            files[&rel] = V::String(value);
        }
        if let Some(s) = text {
            if s.len() <= left {
                left -= s.len();
                if selected {
                    contents[&rel] = V::String(s);
                }
            } else {
                left = 0
            }
        }
    }
    json!({"v":2,"files":files,"contents":contents,"head":null})
}

fn files_of(record: &V) -> &V {
    if record["v"] == 2 {
        &record["files"]
    } else {
        record
    }
}
fn value<'a>(files: &'a V, key: &str) -> &'a str {
    files[key].as_str().unwrap_or("absent")
}

// Existing fingerprints are historical data, not permission to disclose an
// out-of-scope path after the workflow's approved write patterns changed.
struct ReportPatterns<'a> {
    plain: BTreeSet<&'a str>,
    globs: Vec<Pattern>,
}
impl<'a> ReportPatterns<'a> {
    fn new(values: &'a BTreeSet<String>) -> Self {
        let mut valid = Self { plain: BTreeSet::new(), globs: Vec::new() };
        for raw in values {
            if !allowed(raw) || raw.len() > 1024 || files::relative(raw).is_err() { continue; }
            if !raw.contains(['?', '*', '[']) {
                valid.plain.insert(raw);
            } else if let Ok(pattern) = Pattern::new(raw) {
                valid.globs.push(pattern);
            }
        }
        valid
    }
    fn includes(&self, path: &str) -> bool {
        let options = MatchOptions {
            case_sensitive: !cfg!(windows),
            require_literal_separator: true,
            require_literal_leading_dot: true,
        };
        self.plain.contains(path) || self.globs.iter().any(|glob| glob.matches_with(path, options))
    }
}

#[cfg(test)]
mod report_scope_tests {
    use super::*;

    #[test]
    fn old_fingerprint_names_do_not_override_current_scope() {
        let raw = ["docs/**", "notes/known.md", "../outside/**"].map(str::to_owned).into_iter().collect();
        let patterns = ReportPatterns::new(&raw);
        assert!(patterns.includes("docs/thread/still-allowed.md"));
        assert!(patterns.includes("notes/known.md"));
        assert!(!patterns.includes("notes/other.md"));
        assert!(!patterns.includes("old/secret.md"));
        assert!(!patterns.includes("../outside/secret.md"));
    }
}

pub async fn report(db: &Db, i: crate::input::Input) -> Result {
    let id = i.id("program_id")?;
    let rel = if i.route.ends_with("/diff") {
        Some(files::required(&i, "path")?.to_owned())
    } else {
        None
    };
    let (scope, old) = db
        .run(false, move |c| {
            let scope = Scope::load(c, id)?;
            let text = c.query_row(
                "SELECT fingerprint_json FROM workflow_runs WHERE id=?",
                [id],
                |r| r.get::<_, Option<String>>(0),
            )?;
            let old = text
                .as_deref()
                .and_then(|s| serde_json::from_str::<V>(s).ok())
                .unwrap_or(V::Null);
            Ok((scope, old))
        })
        .await?;
    if old.as_object().is_none_or(|v| v.is_empty()) || scope.workspace.is_empty() {
        return if rel.is_some() {
            Err(fail(409, "没有暂停时的记录，无法比较"))
        } else {
            Ok(json!({"files":[],"head":null}))
        };
    }
    let fresh = scope.capture_for(rel.clone()).await?;
    if fresh.is_null() {
        return Err(fail(409, "工作流目录不可用，请检查项目位置"));
    }
    let a = files_of(&old);
    let b = files_of(&fresh);
    let admitted = ReportPatterns::new(&scope.patterns);
    let changed = BTreeSet::from_iter(
        [a, b]
            .iter()
            .flat_map(|v| v.as_object().into_iter().flat_map(|x| x.keys()))
            .filter(|p| {
                rel.as_ref().is_none_or(|want| want == *p)
                    && admitted.includes(p)
                    && allowed(p)
                    && files::relative(p).is_ok()
                    && value(a, p) != value(b, p)
            })
            .cloned(),
    );
    let Some(path) = rel else {
        let head = match (old["head"].as_str(), fresh["head"].as_str()) {
            (Some(first), Some(next)) if !first.is_empty() && !next.is_empty() && first != next => {
                json!({"from":first,"to":next})
            }
            _ => V::Null,
        };
        return Ok(json!({"files":changed,"head":head}));
    };
    if !changed.contains(&path) {
        return Err(fail(409, "该文件不在本次改动清单中"));
    }
    let existed = value(a, &path) != "absent";
    let present = value(b, &path) != "absent";
    let status = if !existed {
        "added"
    } else if present {
        "modified"
    } else {
        "deleted"
    };
    let prior = old["contents"][&path].as_str();
    let current = fresh["contents"][&path].as_str();
    if (existed && prior.is_none()) || (present && current.is_none()) {
        return Ok(
            json!({"path":path,"status":status,"diff":null,"reason":"文件较大或不是 UTF-8 文本，无法展示差异"}),
        );
    }
    let name = path.clone();
    let before = prior.unwrap_or("").to_owned();
    let after = current.unwrap_or("").to_owned();
    let diff =
        tokio::task::spawn_blocking(move || crate::textdiff::unified(&name, &before, &after))
            .await
            .map_err(|_| fail(500, "差异计算中断"))??;
    Ok(json!({"path":path,"status":status,"diff":diff,"reason":null}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_path_preserves_budget_and_scope() {
        let root =
            std::env::temp_dir().join(format!("chatcoder-scope-batch-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let mut names = BTreeSet::new();
        for n in 0..17 {
            let name = format!("doc-{n:02}.txt");
            fs::write(root.join(&name), vec![b'a'; TEXT_BYTES as usize]).unwrap();
            names.insert(name);
        }
        let all = scan(&root, &names, None);
        for target in ["doc-00.txt", "doc-15.txt", "doc-16.txt", "other.txt"] {
            let one = scan(&root, &names, Some(target));
            for key in ["files", "contents"] {
                assert!(one[key].as_object().unwrap().len() <= 1);
                assert_eq!(one[key][target], all[key][target]);
            }
        }
        assert!(all["contents"]["doc-16.txt"].is_null());
        for name in names {
            fs::remove_file(root.join(&name)).unwrap();
        }
        fs::remove_dir(&root).unwrap();
    }
    #[test]
    fn scope_limit_and_missing() {
        let root =
            std::env::temp_dir().join(format!("chatcoder-scope-test-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        fs::create_dir(root.join("source")).unwrap();
        let file = root.join("source/test.txt");
        fs::write(&file, "abc").unwrap();
        let snap = scan(
            &root,
            &BTreeSet::from([
                "**/*.txt".into(),
                "source/empty.rs".into(),
                "../elsewhere".into(),
            ]),
            None,
        );
        assert_eq!(snap["files"].as_object().unwrap().len(), 2);
        assert!(
            snap["files"]["source/test.txt"]
                .as_str()
                .unwrap()
                .ends_with(":a9993e364706")
        );
        assert_eq!(snap["files"]["source/empty.rs"], "absent");
        assert_eq!(snap["contents"]["source/test.txt"], "abc");
        fs::remove_file(file).unwrap();
        fs::remove_dir(root.join("source")).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
