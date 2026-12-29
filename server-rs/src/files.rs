//! plan-20261216-rust：只在数据库事务里取根目录，文件读取/遍历不占 SQL 连接。
use crate::{
    input::{Input, invalid},
    store::*,
};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;
const LIMIT: u64 = 512 * 1024;

#[derive(Clone)]
pub struct Disk(Arc<Semaphore>, crate::snapshots::Snapshots);
impl Default for Disk {
    fn default() -> Self {
        Self(Arc::new(Semaphore::new(4)), Default::default())
    }
}

impl Disk {
    pub fn clear(&self) {
        self.1.clear()
    }
    pub async fn run(&self, db: &Db, i: Input, opt_in: bool) -> Result {
        let git = i.route.starts_with("/api/git/") || i.route.ends_with("/repo-candidates");
        let strict = !git || i.method == "POST";
        let pid = if i.route.starts_with("/api/git/") {
            i.int("project_id")?
                .ok_or_else(|| invalid("query", "project_id", "missing", V::Null))?
        } else {
            i.id("project_id")?
        };
        let sid = if git || i.route.ends_with("/files/search") {
            i.int("session_id")?
        } else {
            None
        };
        let root = db
            .run(false, move |c| {
                let project = c
                    .query_row("SELECT path FROM projects WHERE id=?", [pid], |r| {
                        r.get::<_, String>(0)
                    })
                    .optional()?
                    .ok_or_else(|| fail(404, "项目不存在"))?;
                if let Some(s) = sid {
                    let owner = c
                        .query_row(
                            "SELECT project_id,worktree_path FROM sessions WHERE id=?",
                            [s],
                            |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<String>>(1)?)),
                        )
                        .optional()?;
                    if strict && owner.is_none() {
                        return Err(fail(404, "会话不存在"));
                    }
                    if let Some((id, override_path)) = owner {
                        if id != Some(pid) && strict {
                            return Err(fail(403, "会话不属于当前项目"));
                        }
                        if id == Some(pid)
                            && let Some(path) = override_path.filter(|s| !s.is_empty())
                        {
                            return Ok(PathBuf::from(path));
                        }
                    }
                }
                Ok(PathBuf::from(project))
            })
            .await?;
        let key = if opt_in {
            crate::snapshots::key(&root, &i)
        } else {
            None
        };
        self.1.load(key, self.execute(root, i, git)).await
    }
    async fn execute(&self, root: PathBuf, i: Input, git: bool) -> Result {
        let slot =
            tokio::time::timeout(Duration::from_millis(1500), self.0.clone().acquire_owned())
                .await
                .map_err(|_| fail(503, "磁盘操作排队超时"))?
                .map_err(|_| fail(503, "服务正在关闭"))?;
        if git {
            // plan-fix24-8：对齐 git.rs 的 30s 本地超时，避免多子仓库 diff-stat 被外层 18s 提前掐断。
            return tokio::time::timeout(Duration::from_secs(35), crate::git::handle(root, &i))
                .await
                .map_err(|_| fail(504, "Git 查询超时"))?;
        }
        tokio::task::spawn_blocking(move||{
 let _slot=slot;
 let root=root.canonicalize().map_err(|_|fail(404,"项目工作目录不存在"))?;
 match i.route.rsplit('/').next().unwrap_or_default(){
 "tree"=>tree(&root,&i),
 "scan-rules"=>crate::rule_scan::project(&root),
 "search"=>search(&root,&i),
 "read-file"=>read_file(&root,required(&i,"path")?),
 "stat"=>{
 let target=inside(&root,required(&i,"path")?).ok();
 Ok(json!({"exists":target.is_some(),"is_dir":target.is_some_and(|p|p.is_dir())}))
 },
 _=>Err(fail(404,"未知操作"))
 }
 }).await.map_err(|_|fail(500,"磁盘任务中断"))?
    }
}
pub fn required<'a>(i: &'a Input, key: &str) -> Result<&'a str> {
    i.query
        .get(key)
        .map(String::as_str)
        .ok_or_else(|| invalid("query", key, "missing", V::Null))
}
pub fn display(p: &Path) -> String {
    let s = p.to_string_lossy();
    let t = s.strip_prefix(r"\\?\").unwrap_or(&s);
    t.strip_prefix(r"UNC\").map_or_else(
        || t.replace('\\', "/"),
        |x| format!("//{}", x.replace('\\', "/")),
    )
}
pub fn plain(p: &Path) -> String {
    display(p).replace('/', std::path::MAIN_SEPARATOR_STR)
}
pub fn relative(s: &str) -> Result<PathBuf> {
    let norm = s.replace('\\', "/");
    let p = Path::new(&norm);
    if norm.is_empty()||norm.contains('\0')||norm.contains(':')||!p.components().all(|c|matches!(c,Component::Normal(v) if !v.to_string_lossy().trim_end_matches([' ','.']).is_empty())){return Err(fail(403,"路径位于当前项目之外"))}
    Ok(p.to_owned())
}
pub fn inside(root: &Path, s: &str) -> Result<PathBuf> {
    let name = s.replace('\\', "/");
    let original = Path::new(&name);
    let p = if original.is_absolute() {
        original.to_path_buf()
    } else if name.is_empty() || name == "." {
        root.to_owned()
    } else {
        root.join(relative(&name)?)
    };
    let canonical = p.canonicalize().map_err(|_| fail(404, "文件不存在"))?;
    if !canonical.starts_with(root) {
        return Err(fail(403, "路径位于当前项目之外"));
    }
    Ok(canonical)
}
pub(crate) fn ignored(n: &str) -> bool {
    matches!(
        n,
        "node_modules"
            | "__pycache__"
            | ".git"
            | ".venv"
            | "venv"
            | "dist"
            | "build"
            | "target"
            | ".next"
            | ".nuxt"
            | ".pytest_cache"
            | ".ruff_cache"
            | ".mypy_cache"
            | ".cache"
    )
}
pub(crate) fn children(p: &Path, all: bool) -> Vec<(PathBuf, String, bool)> {
    let mut out = vec![];
    if let Ok(it) = fs::read_dir(p) {
        for entry in it.flatten().take(200_000) {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if !kind.is_dir() && !kind.is_file() {
                continue;
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if !entry
                    .metadata()
                    .is_ok_and(|m| m.file_attributes() & 0x400 == 0)
                {
                    continue;
                }
            }
            let n = entry.file_name().to_string_lossy().into_owned();
            if !all && (n.starts_with('.') || (kind.is_dir() && ignored(&n))) {
                continue;
            }
            out.push((entry.path(), n, kind.is_dir()));
        }
    }
    out.sort_by_cached_key(|(_, s, d)| (!*d, s.to_lowercase()));
    out
}
fn tree(root: &Path, i: &Input) -> Result {
    fn walk(p: &Path, n: i64, all: bool, remaining: &mut usize) -> Vec<V> {
        if n < 0 || *remaining == 0 {
            return vec![];
        }
        let mut out = vec![];
        for (path, name, dir) in children(p, all).into_iter().take(200) {
            if *remaining == 0 {
                break;
            }
            *remaining -= 1;
            let mut v = json!({"path":display(&path),"name":name,"type":if dir{"dir"}else{"file"}});
            if dir {
                v["children"] = V::Array(if all && ignored(&name) {
                    vec![]
                } else {
                    walk(&path, n - 1, all, remaining)
                })
            }
            out.push(v);
        }
        out
    }
    let mut left = 20000;
    let items = walk(
        root,
        i.inclusive("depth", 1, 8)?.unwrap_or(2),
        i.flag("show_hidden")?,
        &mut left,
    );
    Ok(json!({"path":display(root),"children":items}))
}
pub(crate) fn text(path: &Path) -> Result<(String, u64)> {
    let limit = LIMIT;
    let file = fs::File::open(path).map_err(|_| fail(404, "文件不存在"))?;
    let size = file.metadata().map_err(|_| fail(404, "文件不存在"))?.len();
    let mut buf = vec![];
    file.take(limit)
        .read_to_end(&mut buf)
        .map_err(|_| fail(403, "无法读取文件"))?;
    decode(buf, size, limit)
}
pub(crate) fn decode(buf: Vec<u8>, size: u64, limit: u64) -> Result<(String, u64)> {
    let enc: Vec<_> = if let Some((bom, _)) = encoding_rs::Encoding::for_bom(&buf) {
        vec![bom]
    } else {
        if buf.iter().any(|b| *b < 8) {
            return Err(fail(415, "该文件为二进制文件，暂不支持文本预览"));
        }
        vec![encoding_rs::UTF_8, encoding_rs::GB18030]
    };
    for code in enc {
        let mut decoder = code.new_decoder_with_bom_removal();
        let cap = decoder
            .max_utf8_buffer_length_without_replacement(buf.len())
            .unwrap_or(buf.len() * 4 + 8);
        let mut txt = String::with_capacity(cap);
        let (state, _) =
            decoder.decode_to_string_without_replacement(&buf, &mut txt, size <= limit);
        if matches!(state, encoding_rs::DecoderResult::InputEmpty) {
            return Ok((txt, size));
        }
    }
    Err(fail(415, "无法识别文本编码"))
}
fn read_file(root: &Path, name: &str) -> Result {
    let path = inside(root, name)?;
    if !path.is_file() {
        return Err(fail(
            404,
            if path.is_dir() {
                "此路径是目录"
            } else {
                "文件不存在"
            },
        ));
    }
    let (content, size) = text(&path)?;
    let language = path
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .map(str::to_lowercase);
    Ok(
        json!({"path":display(&path),"content":content,"size":size,"truncated":size>LIMIT,"language":language}),
    )
}
pub(crate) fn protected_path(path:&str) -> bool {
    path.split(['/', '\\']).any(|part| {
        let name=part.trim_end_matches([' ','.']).to_ascii_lowercase();
        matches!(name.as_str(),".git"|".ssh"|".env"|".netrc"|".npmrc"|".pypirc"|"id_rsa"|"id_ecdsa"|"id_ed25519"|"id_dsa"|
            "credentials"|"credentials.json"|"secrets.json")
            || name.starts_with(".env.")
            || [".pem",".key",".pfx",".p12",".kdbx",".jks"].iter().any(|ext|name.ends_with(ext))
    })
}
/// plan-20261229-at-mentions：目录枚举和提交复用同一边界，大小写与分隔符不影响判断。
pub(crate) fn mention_path(path: &str) -> bool {
    if protected_path(path) || path.len() > 1024 || path.chars().any(char::is_control) || relative(path).is_err() {return false;}
    path.split(['/', '\\']).all(|part| {
        let name = part.to_ascii_lowercase();
        if name.is_empty() || name.ends_with([' ', '.']) || ignored(&name)
        { return false; }
        !name.starts_with('.') || matches!(name.as_str(),
            ".github"|".vscode"|".claude"|".editorconfig"|".gitignore"|".gitattributes"|".prettierignore"|
            ".eslintignore"|".eslintrc"|".prettierrc"|".dockerignore"|".gitmodules"|".gitlab-ci.yml")
            || [".eslintrc.",".prettierrc."].iter().any(|prefix|name.strip_prefix(prefix)
                .is_some_and(|suffix|matches!(suffix,"js"|"json"|"cjs"|"mjs"|"yaml"|"yml"|"toml")))
    })
}
fn search(root: &Path, i: &Input) -> Result {
    let all = i.flag("show_hidden")?;
    let mode = i.query.get("mode").map_or("path", String::as_str);
    let mention = mode == "mention";
    if !mention && !matches!(mode, "path" | "content") {
        return Err(fail(422, "搜索模式无效"));
    }
    let limit = i.limit(100, 500)? as usize;
    let needle = i
        .query
        .get("q")
        .map(|v| v.trim().to_lowercase())
        .unwrap_or_default();
    if needle.is_empty() && !mention {
        return Ok(json!([]));
    }
    let ext = i
        .query
        .get("extension")
        .map(|s| s.trim().trim_start_matches('.').to_lowercase())
        .unwrap_or_default();
    let ending = format!(".{ext}");
    let mut stack = vec![root.to_owned()];
    let needle = if mention { needle.replace('\\', "/") } else { needle };
    let mut left = 64 * 1024 * 1024;
    let mut scanned = 0;
    let mut files = Vec::new();
    let start = Instant::now();
    while let Some(dir) = stack.pop() {
        let mut next = vec![];
        for (p, name, is_dir) in children(&dir, all || mention) {
            if start.elapsed() > Duration::from_secs(5) || scanned >= 200000 || files.len() >= limit
            {
                return Ok(V::Array(files));
            }
            scanned += 1;
            if mention {
                let Ok(relative) = p.strip_prefix(root) else {continue};
                let rel = display(relative);
                if !mention_path(&rel) {continue}
                if is_dir {
                    if !needle.is_empty() && rel.to_lowercase().contains(&needle) {
                        files.push(V::String(format!("{rel}/")));
                    }
                    next.push(p);
                    continue;
                }
            }
            if is_dir {
                if matches!(name.as_str(), ".git" | "node_modules" | "__pycache__")
                    || (!all && matches!(name.as_str(), "logs" | "coverage"))
                {
                    continue;
                }
                next.push(p);
                continue;
            }
            if !ext.is_empty() && !name.to_lowercase().ends_with(&ending) {
                continue;
            }
            let Ok(r) = p.strip_prefix(root) else {
                continue;
            };
            let rel = display(r);
            let found = if mode == "content" {
                let Ok(meta) = fs::metadata(&p) else { continue };
                if meta.len() > LIMIT || meta.len() > left {
                    continue;
                }
                left -= meta.len();
                text(&p).is_ok_and(|(t, _)| t.to_lowercase().contains(&needle))
            } else {
                rel.to_lowercase().contains(&needle)
            };
            if found {
                files.push(V::String(rel))
            }
        }
        stack.extend(next.into_iter().rev());
    }
    Ok(V::Array(files))
}

#[cfg(test)]
mod mention_path_tests {
    use super::*;
    #[test]
    fn project_configs_and_sensitive_paths() {
        for good in [".github/workflows/build.yml",".eslintrc.json",".vscode/settings.json","src/中文 文件.ts"] {
            assert!(mention_path(good),"{good}");
        }
        for bad in ["./a","a/../b","a//b",".Git/config",".github/.env",".vscode/id_rsa","a/x.PEM","a/.npmrc",".ssh/config","D:/x","a/secret.key","a/.claude/.env.local","a/.. /secret"] {
            assert!(!mention_path(bad),"{bad}");
        }
    }
}
