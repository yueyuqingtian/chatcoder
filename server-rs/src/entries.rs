//! 工作区文件变更。声明的工作树优先；默认回收失败时不自动升级到永久删除。
use crate::{
    files,
    input::{Input, validation},
    store::*,
};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};
pub(crate) static WRITER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

pub async fn handle(db: &Db, i: Input) -> Result {
    if !db.writable() {
        return Err(fail(403, "当前数据库为只读"));
    }
    let slot = tokio::time::timeout(Duration::from_millis(1500), WRITER.acquire())
        .await
        .map_err(|_| fail(503, "工作区修改排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    let pid = i.id("project_id")?;
    let sid = i.number("session_id")?;
    let path = db
        .run(false, move |c| {
            let root = c
                .query_row("SELECT path FROM projects WHERE id=?", [pid], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?
                .ok_or_else(|| fail(404, "项目不存在"))?;
            let Some(sid) = sid else { return Ok(root) };
            let (owner, worktree) = c
                .query_row(
                    "SELECT project_id,worktree_path FROM sessions WHERE id=?",
                    [sid],
                    |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .optional()?
                .ok_or_else(|| fail(404, "会话不存在"))?;
            if owner != Some(pid) {
                return Err(fail(403, "会话不属于当前项目"));
            }
            Ok(worktree.filter(|s| !s.trim().is_empty()).unwrap_or(root))
        })
        .await?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        if path.is_empty() || !Path::new(&path).is_absolute() {
            return Err(fail(404, "项目工作目录不存在"));
        }
        let root = PathBuf::from(&path)
            .canonicalize()
            .map_err(|_| fail(404, "项目工作目录不存在"))?;
        if !root.is_dir() || root.parent().is_none() {
            return Err(fail(404, "项目工作目录不存在"));
        }
        let reply = operate(&root, &i)?;
        crate::symbols::auto::changed(Path::new(&path));
        Ok(reply)
    })
    .await
    .map_err(|_| fail(500, "文件修改中断"))?
}
fn normal(p: &Path) -> Result<bool> {
    let meta = match p.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(fail(403, "没有权限读取此目录")),
    };
    let linked = meta.is_symlink() || !(meta.is_dir() || meta.is_file());
    #[cfg(windows)]
    let linked = {
        use std::os::windows::fs::MetadataExt;
        linked || meta.file_attributes() & 0x400 != 0
    };
    if linked {
        return Err(fail(403, "不能修改符号链接或通过链接操作文件"));
    }
    Ok(true)
}
pub(crate) fn resolve(root: &Path, raw: &str) -> Result<PathBuf> {
    let raw = raw.trim().replace('\\', "/");
    if raw.is_empty() {
        return Err(fail(400, "路径不能为空"));
    }
    if raw.contains('\0') {
        return Err(fail(400, "路径包含非法字符"));
    }
    let relative = if Path::new(&raw).is_absolute() {
        Path::new(&raw)
            .strip_prefix(files::display(root))
            .map_err(|_| fail(403, "路径位于当前项目之外"))?
            .to_path_buf()
    } else {
        PathBuf::from(&raw)
    };
    if relative.as_os_str().is_empty() || relative == Path::new(".") {
        return Err(fail(403, "不允许操作项目根目录本身"));
    }
    let relative = files::relative(&files::display(&relative))?;
    let mut path = root.to_owned();
    for part in relative.iter() {
        let name = part.to_string_lossy();
        if name.eq_ignore_ascii_case(".git") {
            return Err(fail(403, "禁止修改 .git 内部文件或目录"));
        }
        if !crate::transfers::valid(&name) {
            return Err(fail(403, "路径包含非法字符"));
        }
        path.push(part);
        if normal(&path)? {
            let true_path = path
                .canonicalize()
                .map_err(|_| fail(403, "路径位于当前项目之外"))?;
            if !true_path.starts_with(root)
                || true_path == root
                || true_path
                    .components()
                    .any(|p| p.as_os_str().eq_ignore_ascii_case(".git"))
            {
                return Err(fail(403, "路径位于当前项目之外"));
            }
        }
    }
    Ok(path)
}
fn rel(root: &Path, p: &Path) -> String {
    files::display(p.strip_prefix(root).expect("按根目录解析的子项"))
}
fn available(root: &Path, p: &Path) -> Result<()> {
    if normal(p)? {
        return Err(fail(409, format!("目标已存在: {}", rel(root, p))));
    }
    Ok(())
}
fn failure(e: io::Error) -> Fault {
    match e.kind() {
        io::ErrorKind::AlreadyExists => fail(409, "目标已存在"),
        io::ErrorKind::PermissionDenied => fail(403, "没有权限修改目标"),
        _ => fail(400, "文件操作失败"),
    }
}
fn reply(root: &Path, p: &Path, dir: bool) -> V {
    json!({"ok":true,"name":p.file_name().unwrap_or_default().to_string_lossy(),"path":files::display(p),
        "relative_path":rel(root,p),"type":if dir{"dir"}else{"file"}})
}
fn create(root: &Path, p: &Path, i: &Input) -> Result {
    let dir = match i.required("type")? {
        "dir" => true,
        "file" => false,
        other => {
            return Err(validation(
                "body",
                "type",
                json!(other),
                "literal_error",
                "Input should be 'file' or 'dir'".into(),
                Some(json!({"expected":"'file' or 'dir'"})),
            ));
        }
    };
    let content = i.text("content")?.unwrap_or("");
    available(root, p)?;
    fs::create_dir_all(p.parent().unwrap()).map_err(failure)?;
    if dir {
        fs::create_dir(p).map_err(failure)?
    } else {
        let mut file = fs::File::create_new(p).map_err(failure)?;
        #[cfg(windows)]
        let content = content.replace('\n', "\r\n");
        if let Err(e) = file
            .write_all(content.as_bytes())
            .and_then(|_| file.flush())
        {
            drop(file);
            let _ = fs::remove_file(p);
            return Err(failure(e));
        }
    }
    Ok(reply(root, p, dir))
}
fn auto_name(p: &Path) -> Result<PathBuf> {
    let (stem, suffix) = if p.is_dir() {
        (p.file_name().unwrap().to_string_lossy(), String::new())
    } else {
        (
            p.file_stem().unwrap().to_string_lossy(),
            p.extension()
                .map(|s| format!(".{}", s.to_string_lossy()))
                .unwrap_or_default(),
        )
    };
    for n in 1..=10000 {
        let num = if n == 1 {
            String::new()
        } else {
            format!("_{n}")
        };
        let path = p.with_file_name(format!("{stem}_copy{num}{suffix}"));
        if !normal(&path)? {
            return Ok(path);
        }
    }
    Err(fail(409, "可用副本名称已用尽"))
}

fn duplicate(root: &Path, from: &Path, to: &Path) -> Result<()> {
    // 不跟随目录链接，不覆盖外部创建的同名项，失败只回收本请求确实新建的项。
    let mut stack = vec![(from.to_owned(), to.to_owned())];
    let mut made = vec![];
    let result = (|| {
        while let Some((src, dst)) = stack.pop() {
            let src = resolve(root, &rel(root, &src))?;
            if !normal(&src)? {
                return Err(fail(404, "源文件或目录不存在"));
            }
            let dir = src.is_dir();
            if dir {
                fs::create_dir(&dst).map_err(failure)?;
                made.push((dst.clone(), true));
                for entry in fs::read_dir(&src).map_err(failure)? {
                    let entry = entry.map_err(failure)?;
                    stack.push((entry.path(), dst.join(entry.file_name())));
                }
            } else {
                let mut input = fs::File::open(&src).map_err(failure)?;
                let mut out = fs::File::create_new(&dst).map_err(failure)?;
                made.push((dst, false));
                io::copy(&mut input, &mut out).map_err(failure)?;
                out.set_permissions(input.metadata().map_err(failure)?.permissions())
                    .map_err(failure)?;
            }
        }
        Ok(())
    })();
    if result.is_err() {
        for (p, dir) in made.into_iter().rev() {
            if dir {
                let _ = fs::remove_dir(p);
            } else {
                let _ = fs::remove_file(p);
            }
        }
    }
    result
}
fn remove(root: &Path, path: &Path, dir: bool, i: &Input) -> Result {
    let recursive = i.boolean("recursive")?.unwrap_or(false);
    let permanent = i.boolean("permanent")?.unwrap_or(false);
    if dir {
        let mut dirs = vec![path.to_path_buf()];
        while let Some(folder) = dirs.pop() {
            for entry in fs::read_dir(folder).map_err(failure)? {
                if !recursive {
                    return Err(fail(400, "目录非空，需传 recursive=true 确认删除"));
                }
                let child = entry.map_err(failure)?.path();
                let safe = resolve(root, &rel(root, &child))?;
                if safe.is_dir() {
                    dirs.push(safe)
                }
            }
        }
    }
    if !permanent {
        trash::delete(files::plain(path))
            .map_err(|_| fail(409, "无法移入系统回收站，未改为永久删除"))?;
    } else if dir && recursive {
        fs::remove_dir_all(path).map_err(failure)?;
    } else if dir {
        fs::remove_dir(path).map_err(failure)?;
    } else {
        fs::remove_file(path).map_err(failure)?;
    }
    Ok(
        json!({"ok":true,"path":files::display(path),"relative_path":rel(root,path),"trashed":!permanent,"type":if dir{"dir"}else{"file"}}),
    )
}
fn operate(root: &Path, i: &Input) -> Result {
    let op = i.route.rsplit('/').next().unwrap_or_default();
    let path = resolve(
        root,
        i.required(if op == "rename" { "src" } else { "path" })?,
    )?;
    if op == "create" {
        return create(root, &path, i);
    }
    if !normal(&path)? {
        return Err(fail(
            404,
            if op == "delete" {
                "文件或目录不存在"
            } else {
                "源文件或目录不存在"
            },
        ));
    }
    let dir = path.is_dir();
    if op == "delete" {
        return remove(root, &path, dir, i);
    }
    let rename = op == "rename";
    let dst = if rename {
        resolve(root, i.required("dst")?)?
    } else if let Some(s) = i.text("dst")?.filter(|s| !s.trim().is_empty()) {
        resolve(root, s)?
    } else {
        auto_name(&path)?
    };
    if rename && dst == path {
        return Ok(reply(root, &dst, dir));
    }
    let same = cfg!(windows) && files::display(&path).eq_ignore_ascii_case(&files::display(&dst));
    if dir
        && !same
        && (dst.starts_with(&path)
            || cfg!(windows)
                && files::display(&dst)
                    .to_lowercase()
                    .starts_with(&format!("{}/", files::display(&path).to_lowercase())))
    {
        return Err(fail(
            400,
            if rename {
                "不能将目录移动到其自身内部"
            } else {
                "不能将目录复制到其自身内部"
            },
        ));
    }
    if !rename || !same {
        available(root, &dst)?
    }
    fs::create_dir_all(dst.parent().unwrap()).map_err(failure)?;
    if rename {
        fs::rename(path, &dst).map_err(failure)?
    } else {
        duplicate(root, &path, &dst)?
    }
    Ok(reply(root, &dst, dir))
}
