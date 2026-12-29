//! plan-20261216-91：公开 Git 资料只读。仅允许宿主选定的来源；无凭据、
//! 无工作树签出、无子模块、无钩子、无用户级 Git 设置。只将单次提交中的声明文本交给安装器。
use super::super::{disk, local, root, source, valid_name};
use crate::git_staging;
use crate::{git, store::*, worktree_guard as guard};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

pub(super) type Files = BTreeMap<String, Vec<u8>>;
pub(super) const LIMIT: usize = 8 << 20;
const ITEMS: usize = 512;

fn denied() -> Fault {
    fail(
        403,
        "只允许宿主指定的匿名 HTTPS 仓库或本机镜像；私有仓库请使用原服务",
    )
}
pub(super) fn unsupported() -> Fault {
    fail(
        409,
        "当前仅支持普通声明文件和技能文档；需要执行脚本或其他资源时请使用原服务",
    )
}
pub(super) fn changed() -> Fault {
    fail(
        409,
        "资料已变化或不属于本服务，原有资料已保留，请刷新并核对",
    )
}
fn too_large() -> Fault {
    fail(413, "Git 资料超过本机上限")
}
fn unavailable() -> Fault {
    fail(400, "无法取得指定的 Git 版本，请检查公开仓库与宿主授权")
}
fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

pub(super) use crate::git_staging::Scratch;

struct Catalog {
    url: String,
    revision: Option<String>,
    mirror: Option<PathBuf>,
    protocol: &'static str,
}
impl Catalog {
    fn allowed(url: &str) -> Result<Self> {
        if env::var("CHATCODER_ADDON_GIT_URL").as_deref() != Ok(url)
            || url.len() > 1024
            || url.chars().any(|c| c.is_whitespace() || c.is_control())
            || url.contains(['@', '?', '#', '\\'])
        {
            return Err(denied());
        }
        let revision = env::var("CHATCODER_ADDON_GIT_REVISION").ok();
        if revision.as_deref().is_some_and(|v| !oid(v)) {
            return Err(denied());
        }
        let mirror = env::var("CHATCODER_ADDON_GIT_MIRROR")
            .ok()
            .map(|value| source(&value))
            .transpose()?;
        let protocol = if mirror.as_ref().is_some_and(|p| Path::new(url) == p) {
            "local"
        } else {
            git_staging::protocol(
                url,
                env::var("CHATCODER_ADDON_GIT_LOOPBACK").as_deref() == Ok("1"),
            )?
        };
        if mirror.is_some() && revision.is_none() {
            return Err(denied());
        }
        Ok(Self {
            url: url.to_owned(),
            revision,
            mirror,
            protocol,
        })
    }
    async fn clone_bare(&self, scratch: &Scratch) -> Result<PathBuf> {
        let mut cmd = git_staging::command(scratch, self.protocol)?;
        cmd.args([
            "clone",
            "--bare",
            "--depth=1",
            "--single-branch",
            "--no-tags",
            "--no-recurse-submodules",
            "--template=",
            "--quiet",
            "--",
            &self.url,
            "incoming",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd.spawn().map_err(|_| unavailable())?;
        let status = match tokio::time::timeout(Duration::from_secs(45), child.wait()).await {
            Ok(Ok(s)) => s,
            _ => {
                let _ = child.kill().await;
                return Err(unavailable());
            }
        };
        let path = scratch.path.join("incoming");
        if !status.success() || !guard::local(&path, true) {
            return Err(unavailable());
        }
        Ok(path)
    }
}
async fn read(root: &Path, args: &[&str]) -> Result<String> {
    let (code, s) = git::worktree_local(root, args).await?;
    if code != 0 {
        return Err(unavailable());
    }
    Ok(s)
}
fn declarative(path: &str, plugin: bool) -> bool {
    let low = path.to_ascii_lowercase();
    if low.ends_with(".md") {
        return true;
    }
    plugin
        && matches!(
            low.as_str(),
            "plugin.json"
                | ".chatcoder-plugin/plugin.json"
                | ".qoder-plugin/plugin.json"
                | ".claude-plugin/plugin.json"
                | ".mcp.json"
                | "mcp.json"
        )
}
fn entries(raw: &str, plugin: bool) -> Result<Vec<(String, String, usize)>> {
    let nested = !plugin
        && raw.split_terminator('\0').any(|line| {
            line.split_once('\t')
                .is_some_and(|(_, path)| path.starts_with("skills/"))
        });
    let mut seen = BTreeSet::new();
    let mut total = 0;
    let mut docs = Vec::new();
    for (n, line) in raw.split_terminator('\0').enumerate() {
        if n >= 4096 {
            return Err(too_large());
        }
        let (header, path) = line.split_once('\t').ok_or_else(unsupported)?;
        if path.len() > 500
            || path.split('/').count() > 10
            || path.split('/').any(|p| {
                !valid_name(p)
                    || p.eq_ignore_ascii_case(".git")
                    || p.eq_ignore_ascii_case(".chatcoder")
                    || p.to_ascii_lowercase().starts_with(".env")
            })
            || !seen.insert(path.to_lowercase())
        {
            return Err(unsupported());
        }
        let mut m = header.split_ascii_whitespace();
        let (Some("100644"), Some("blob"), Some(hash), Some(length), None) =
            (m.next(), m.next(), m.next(), m.next(), m.next())
        else {
            return Err(unsupported());
        };
        if !oid(hash) {
            return Err(unsupported());
        }
        if !declarative(path, plugin) {
            if plugin
                && !matches!(
                    path.to_ascii_lowercase().as_str(),
                    "license" | ".gitignore" | ".gitattributes"
                )
            {
                return Err(unsupported());
            }
            continue;
        }
        // 只读取扫描器真正会使用的正文，顶层说明文件不与 skills 子目录混用。
        if !plugin {
            let parts = path.split('/').collect::<Vec<_>>();
            let selected = match parts.as_slice() {
                [_] => !nested,
                ["skills", _] => nested,
                ["skills", _, name] => nested && name.eq_ignore_ascii_case("SKILL.md"),
                _ => false,
            };
            if !selected {
                continue;
            }
        }
        let len = length.parse::<usize>().map_err(|_| unsupported())?;
        if len > 1 << 20 || docs.len() >= ITEMS {
            return Err(too_large());
        }
        total += len;
        if total > LIMIT {
            return Err(too_large());
        }
        docs.push((path.to_owned(), hash.to_owned(), len));
    }
    if plugin
        && !docs
            .iter()
            .any(|(path, _, _)| path == "plugin.json" || path.ends_with("/plugin.json"))
    {
        return Err(unsupported());
    }
    Ok(docs)
}
async fn documents(dir: &Path, revision: &str, plugin: bool) -> Result<Files> {
    let raw = read(dir, &["ls-tree", "-r", "-l", "-z", "--full-tree", revision]).await?;
    let docs = entries(&raw, plugin)?;
    if docs.is_empty() {
        return Ok(Files::new());
    }
    let request = docs
        .iter()
        .map(|(_, id, _)| format!("{id}\n"))
        .collect::<String>();
    let (code, bytes) = git::worktree_indexed(
        dir,
        &["cat-file", "--batch"],
        Some(request.as_bytes()),
        None,
        (LIMIT + ITEMS * 128) as u64,
    )
    .await?;
    if code != 0 {
        return Err(unavailable());
    }
    let mut cursor = bytes.as_slice();
    let mut files = Files::new();
    for (path, id, len) in docs {
        cursor = cursor
            .strip_prefix(format!("{id} blob {len}\n").as_bytes())
            .ok_or_else(changed)?;
        if cursor.get(len) != Some(&b'\n')
            || cursor[..len].contains(&0)
            || std::str::from_utf8(&cursor[..len]).is_err()
        {
            return Err(unsupported());
        }
        files.insert(path, cursor[..len].to_vec());
        cursor = &cursor[len + 1..];
    }
    if !cursor.is_empty() {
        return Err(changed());
    }
    Ok(files)
}
pub(super) async fn fetch(url: &str, plugin: bool) -> Result<(String, Files)> {
    let cat = Catalog::allowed(url)?;
    let base = root("CHATCODER_ADDON_SOURCE_ROOT")?;
    let scratch = disk(move || Scratch::new(&base)).await?;
    let dir = if let Some(m) = &cat.mirror {
        if !guard::local(m, true) || !guard::local(&m.join(".git"), true) {
            return Err(denied());
        }
        guard::repository(m)?;
        guard::check_config(m).await?;
        m.clone()
    } else {
        cat.clone_bare(&scratch).await?
    };
    let rev = read(&dir, &["rev-parse", "--verify", "HEAD^{commit}"])
        .await?
        .trim_end()
        .to_owned();
    if !oid(&rev) || cat.revision.as_ref().is_some_and(|p| *p != rev) {
        return Err(changed());
    }
    let files = documents(&dir, &rev, plugin).await?;
    disk(move || {
        drop(scratch);
        Ok(())
    })
    .await?;
    Ok((rev, files))
}
pub(super) fn materialize(dir: &Path, files: &Files) -> Result<()> {
    local(dir)?;
    for (name, bytes) in files {
        let path = dir.join(name);
        local(&path)?;
        let parent = path.parent().ok_or_else(changed)?;
        fs::create_dir_all(parent).map_err(|_| changed())?;
        local(parent)?;
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .map_err(|_| changed())?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| changed())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn file(mode: &str, name: &str, n: usize) -> String {
        format!("{mode} blob {} {n}\t{name}\0", "a".repeat(40))
    }
    #[test]
    fn declarations_only() {
        let spec = file("100644", "plugin.json", 8);
        let valid = spec.clone() + &file("100644", "skills/notes/SKILL.md", 64);
        assert_eq!(entries(&valid, true).unwrap().len(), 2);
        for item in [
            file("100644", "app.js", 1),
            file("120000", "linked.md", 1),
            file("100755", "skills/a.md", 1),
            file("100644", "PLUGIN.JSON", 2),
            file("100644", "bad.md", (1 << 20) + 1),
        ] {
            assert!(entries(&(spec.clone() + &item), true).is_err());
        }
    }
    #[test]
    fn no_markdown_outside_the_selected_catalog() {
        let root = file("100644", "README.md", 4) + &file("100644", "docs/usage.md", 5);
        assert_eq!(entries(&root, false).unwrap()[0].0, "README.md");
        let nested = root
            + &file("100644", "skills/notes/SKILL.md", 9)
            + &file("100644", "skills/notes/extra.md", 9);
        let cards = entries(&nested, false).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].0, "skills/notes/SKILL.md");
    }
}
