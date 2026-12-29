//! 本地历史与差异；不执行外部 diff 或文本转换器，不读取跟踪文件的正文作为历史。
use crate::{
    files::{inside, required},
    git::run,
    input::Input,
    store::*,
};
use std::path::Path;
#[path = "git_detail.rs"]
pub(crate) mod detail;
use detail::Details;
fn sha(i: &Input) -> Result<&str> {
    let s = required(i, "sha")?.trim();
    if !(4..=64).contains(&s.len()) || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(fail(400, "提交号不合法"));
    }
    Ok(s)
}
fn refs(s: &str, remotes: &str) -> V {
    let mut out = vec![];
    for r in s.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (kind, name) = if let Some(branch) = r.strip_prefix("HEAD -> ") {
            out.push(json!({"name":"HEAD","kind":"head"}));
            ("branch", branch)
        } else if r == "HEAD" {
            ("head", r)
        } else if let Some(v) = r.strip_prefix("tag: ") {
            ("tag", v)
        } else if r
            .split_once('/')
            .is_some_and(|(p, _)| remotes.lines().any(|n| n == p))
        {
            ("remote", r)
        } else {
            ("branch", r)
        };
        out.push(json!({"kind":kind,"name":name}));
    }
    V::Array(out)
}
fn untracked(p: &Path, path: &str) -> Result {
    use std::io::Read;
    let Ok(file) = inside(p, path) else {
        return Ok(json!({"path":path,"text":"","binary":false,"new":false,"truncated":false}));
    };
    if !file.is_file() {
        return Err(fail(404, "文件不存在"));
    }
    let mut bytes = vec![];
    std::fs::File::open(file)
        .and_then(|f| f.take(256001).read_to_end(&mut bytes))
        .map_err(|_| fail(403, "无法读取文件"))?;
    let binary = bytes.iter().take(8192).any(|b| *b == 0);
    let truncated = !binary && bytes.len() > 256000;
    bytes.truncate(if binary { 0 } else { 256000 });
    Ok(
        json!({"path":path,"text":String::from_utf8_lossy(&bytes),"new":true,"binary":binary,"truncated":truncated}),
    )
}
pub async fn diff(p: &Path, i: &Input) -> Result {
    let path = required(i, "path")?.replace('\\', "/");
    let mut text = if i.route == "/api/git/commit/diff" {
        run(
            p,
            &[
                "show",
                "--format=",
                "--no-ext-diff",
                "--no-textconv",
                "-U3",
                "--no-renames",
                sha(i)?,
                "--",
                &path,
            ],
        )
        .await?
    } else {
        let staged = i.flag("staged")?;
        if !staged
            && run(p, &["ls-files", "--error-unmatch", "--", &path])
                .await
                .is_err()
        {
            return untracked(p, &path);
        }
        let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", "-U3"];
        if staged {
            args.push("--cached")
        }
        args.extend(["--", path.as_str()]);
        run(p, &args).await?
    };
    let binary = text
        .lines()
        .take(10)
        .any(|s| s.starts_with("Binary files "));
    if binary {
        text.clear()
    }
    let truncated = text.len() > 400000;
    if truncated {
        text.truncate(text.floor_char_boundary(400000))
    }
    Ok(json!({"path":path,"text":text,"binary":binary,"new":false,"truncated":truncated}))
}
async fn log(p: &Path, i: &Input) -> Result {
    let count = i.limit(40, 200)?;
    let skip = i.bounds("skip", 0, 100000)?.unwrap_or(0);
    let raw = run(
        p,
        &[
            "log",
            &format!("-n{count}"),
            &format!("--skip={skip}"),
            "--date=iso-strict",
            "--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1f%P%x1f%D%x1e",
        ],
    )
    .await;
    let raw = match raw {
        Ok(s) => s,
        Err(e) => {
            if run(p, &["rev-parse", "--verify", "-q", "HEAD"])
                .await
                .is_err()
            {
                return Ok(json!([]));
            }
            return Err(e);
        }
    };
    let names = if raw
        .split('\x1e')
        .any(|s| s.rsplit('\x1f').next().is_some_and(|s| s.contains('/')))
    {
        run(p, &["remote"]).await?
    } else {
        String::new()
    };
    let mut out = vec![];
    for row in raw.split('\x1e') {
        let f: Vec<_> = row.trim_matches(['\r', '\n']).split('\x1f').collect();
        if f.len() >= 7 {
            out.push(json!({"sha":f[0],"short":f[1],"author":f[2],"date":f[3],"subject":f[4],"parents":f[5].split_whitespace().collect::<Vec<_>>(),"refs":refs(f[6],&names)}));
        }
    }
    Ok(V::Array(out))
}
async fn branches(p: &Path) -> Result {
    let raw=run(p,&["for-each-ref","--format=%(refname)%09%(refname:short)%09%(HEAD)%09%(upstream:short)%09%(committerdate:iso-strict)","refs/heads","refs/remotes"]).await?;
    let mut local = vec![];
    let mut remote = vec![];
    for row in raw.lines() {
        let cols: Vec<_> = row.split('\t').collect();
        if let [kind, name, head, upstream, date] = cols.as_slice() {
            if kind.starts_with("refs/remotes/") {
                if !name.ends_with("/HEAD") {
                    remote.push(json!({"name":name,"date":date}))
                }
            } else {
                local.push(json!({"name":name,"current":*head=="*","date":date,"upstream":if upstream.is_empty(){None}else{Some(upstream)}}));
            }
        }
    }
    local.sort_by_cached_key(|row| (row["current"] != true, row["name"].to_string()));
    remote.sort_by_cached_key(|row| row["name"].to_string());
    Ok(json!({"local":local,"remote":remote}))
}
async fn stashes(p: &Path) -> Result {
    let raw = run(p, &["stash", "list", "--format=%gd%x1f%gs%x1f%aI%x1f%H"]).await?;
    let mut out = vec![];
    for (index, row) in raw.lines().enumerate() {
        let cols: Vec<_> = row.splitn(4, '\x1f').collect();
        if let [label, text, date, id] = cols.as_slice() {
            let pair = text
                .strip_prefix("WIP on ")
                .or_else(|| text.strip_prefix("On "))
                .and_then(|s| s.split_once(':'));
            let branch = pair.map(|s| s.0.trim());
            let message = pair
                .map(|s| s.1.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(text);
            out.push(json!({"ref":label,"index":index,"branch":branch,"message":message,"date":date,"sha":id}));
        }
    }
    Ok(V::Array(out))
}
fn details(source: &str, files: Details) -> Option<V> {
    let cols = source.splitn(6, '\x1f').collect::<Vec<_>>();
    if cols.len() != 6 {
        return None;
    }
    let full = cols[0];
    let parents: Vec<_> = cols[4].split_whitespace().collect();
    let message = cols[5].trim_matches(['\r', '\n']);
    Some(
        json!({"sha":full,"short":full.chars().take(7).collect::<String>(),"author":cols[1],"email":cols[2],
     "date":cols[3],"message":message,"parents":parents,"merge":parents.len()>1,
     "subject":message.lines().next().unwrap_or_default().trim(),"files":files.files,
     "additions":files.additions,"deletions":files.deletions}),
    )
}

fn parsed(raw: &str, reference: &str) -> Option<V> {
    let (meta, tail) = raw.split_once('\0')?;
    let mut cols = meta.splitn(6, '\x1f');
    let hash = cols.next()?;
    if !(hash.len() == 40 || hash.len() == 64)
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
        || !hash.starts_with(&reference.to_ascii_lowercase())
    {
        return None;
    }
    let files = detail::combined(tail)?;
    if !files.files.is_empty() && cols.nth(3)?.split_whitespace().count() > 1 {
        return None;
    }
    details(meta, files)
}

async fn commit(p: &Path, i: &Input) -> Result {
    let reference = sha(i)?;
    const FORMAT: &str = "--pretty=format:%H%x1f%an%x1f%ae%x1f%ad%x1f%P%x1f%B";
    let together = format!("{FORMAT}%x00");
    let probe = run(
        p,
        &[
            "diff-tree",
            "--root",
            "-r",
            "--always",
            "--no-renames",
            "--date=iso-strict",
            &together,
            "--raw",
            "--numstat",
            reference,
        ],
    )
    .await;
    match probe {
        Ok(raw) => {
            if let Some(row) = parsed(&raw, reference) {
                return Ok(row);
            }
        }
        Err(e) if !matches!(e.0.as_u16(), 400 | 413) => return Err(e),
        Err(_) => {}
    }
    // 旧 Git、标签和未确认的混合格式保留原始路径及错误语义。
    let data = run(p, &["show", "-s", "--date=iso-strict", FORMAT, reference]).await?;
    let cols = data.splitn(6, '\x1f').collect::<Vec<_>>();
    if cols.len() != 6 {
        return Err(fail(400, "无法读取该提交"));
    }
    let full = cols[0];
    let a = [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "--no-renames",
        "--numstat",
        full,
    ];
    let b = [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "--no-renames",
        "--name-status",
        full,
    ];
    let (stat, names) = tokio::try_join!(run(p, &a), run(p, &b))?;
    details(&data, detail::split(&names, &stat)).ok_or_else(|| fail(400, "无法读取该提交"))
}
pub async fn handle(p: &Path, i: &Input) -> Result {
    match i.route {
        "/api/git/log" => log(p, i).await,
        "/api/git/branches" => branches(p).await,
        "/api/git/stashes" => stashes(p).await,
        "/api/git/commit" => commit(p, i).await,
        _ => Err(fail(404, "未知 Git 查询")),
    }
}
