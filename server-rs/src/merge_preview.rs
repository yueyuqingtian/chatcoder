//! 工作树的只读三方预览。固定双方真实 HEAD，使用二进制安全路径，永不写入源仓库。
use crate::{
    files, git,
    input::Input,
    merge_frame::{self as f, Frame, invalid},
    merge_scratch,
    store::*,
    worktree_read,
};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::Semaphore;

#[path = "merge_advice.rs"]
pub(crate) mod advice;
#[path = "merge_confirm.rs"]
pub(crate) mod confirm;
#[derive(Debug, PartialEq, Eq, Clone)]
struct State {
    stamp: [u8; 32],
    head: String,
    branch: String,
    dirty: bool,
    other: Vec<String>,
}
async fn state(dir: &Path) -> Result<State> {
    let raw = git::run(
        dir,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--no-renames",
            "--untracked-files=all",
            "-z",
        ],
    )
    .await?;
    let mut s = State {
        stamp: ring::digest::digest(&ring::digest::SHA256, raw.as_bytes())
            .as_ref()
            .try_into()
            .map_err(|_| invalid())?,
        head: String::new(),
        branch: String::new(),
        dirty: false,
        other: vec![],
    };
    for line in raw.split_terminator('\0') {
        if let Some(name) = line.strip_prefix("# branch.head ") {
            s.branch = name.into();
        } else if let Some(hex) = line.strip_prefix("# branch.oid ") {
            s.head = f::hash(hex)?.into();
        } else if line.starts_with("u ") {
            return Err(fail(409, "工作树还有未解决的冲突"));
        } else if let Some(path) = line.strip_prefix("? ") {
            if !path.starts_with(".chatcoder/") {
                if s.other.len() >= 4096 {
                    return Err(fail(413, "未跟踪的文件过多"));
                }
                s.other.push(path.to_owned());
                s.dirty = true;
            }
        } else if line.starts_with("1 ") {
            s.dirty = true;
        }
    }
    if s.head.is_empty() || s.branch.is_empty() {
        return Err(invalid());
    }
    if s.branch == "(detached)" {
        s.branch = "HEAD".into();
    }
    Ok(s)
}
fn pick(items: &[V], requested: &str) -> Result<(String, String)> {
    if items.is_empty() {
        return Err(fail(400, "工作树目录不存在或已损坏，无法操作"));
    }
    let raw = requested.replace('\\', "/");
    let raw = raw.trim();
    let wanted = if matches!(raw, "." | "./") {
        ""
    } else {
        raw.trim_matches('/')
    };
    let item = if raw.is_empty() {
        if items.len() > 1 {
            let labels = items
                .iter()
                .map(|v| {
                    v["rel"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .or(v["name"].as_str())
                        .unwrap_or("")
                })
                .collect::<Vec<_>>()
                .join("、");
            return Err(fail(
                400,
                format!("该工作树包含多个仓库（{labels}），请先选择要操作的仓库"),
            ));
        }
        &items[0]
    } else {
        items
            .iter()
            .find(|v| v["rel"] == wanted)
            .ok_or_else(|| fail(400, format!("工作树中没有仓库「{requested}」")))?
    };
    Ok((
        item["rel"].as_str().ok_or_else(invalid)?.into(),
        item["source"].as_str().ok_or_else(invalid)?.into(),
    ))
}
async fn pair(db: &Db, id: i64, repo: &str) -> Result<(PathBuf, PathBuf)> {
    let (path,parent)=db.run(false,move|c|{
        c.query_row("SELECT p.path,w.path FROM projects p LEFT JOIN projects w ON p.parent_project_id=w.id
         WHERE p.id=? AND p.is_worktree=1",[id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?)))
        .optional()?.ok_or_else(||fail(400,"工作树不存在"))
    }).await?;
    let parent = parent.ok_or_else(|| fail(400, "找不到主工作区"))?;
    let items = worktree_read::members(path.clone(), false).await?;
    let (rel, source) = pick(&items, repo)?;
    tokio::task::spawn_blocking(move || {
        let canonical = |p: &str| Path::new(p).canonicalize().map_err(|_| invalid());
        let left = canonical(&source)?;
        let right = files::inside(&canonical(&path)?, &rel)?;
        if !left.starts_with(canonical(&parent)?)
            || left == right
            || !left.join(".git").is_dir()
            || !right.join(".git").is_file()
        {
            return Err(fail(403, "工作树与主工作区不匹配"));
        }
        Ok((left, right))
    })
    .await
    .map_err(|_| invalid())?
}
fn binary(parts: &Frame) -> bool {
    parts
        .iter()
        .flatten()
        .any(|p| p.contains(&0) || std::str::from_utf8(p).is_err())
}
fn text(data: &f::Bytes) -> Option<&str> {
    data.as_deref()
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
}
async fn analyze(name: &str, frame: &Frame) -> Result<V> {
    let [b, t, o] = frame;
    let both = b != o && b != t;
    let change = match (b != o, b != t) {
        (true, true) => "both",
        (true, false) => "ours",
        (false, true) => "theirs",
        (false, false) => "none",
    };
    let status = if b.is_none() {
        "added"
    } else if t.is_none() {
        "deleted"
    } else {
        "modified"
    };
    let bin = binary(frame);
    let (mut conflict, mut reason, mut manual) = (false, "", false);
    let merged = if o == b || o == t {
        text(t).map(str::to_owned)
    } else if t == b {
        text(o).map(str::to_owned)
    } else if !bin && let (Some(a), Some(base), Some(c)) = (text(o), text(b), text(t)) {
        let (data, blocked) = merge_scratch::merge([a.into(), base.into(), c.into()]).await?;
        if blocked {
            conflict = true;
            reason = "git 判定为真冲突";
        }
        Some(data)
    } else {
        conflict = true;
        manual = true;
        reason = if bin {
            "二进制文件，git 无法自动合并，请选择保留哪一侧"
        } else {
            "内容发生新增/删除冲突，请手动选择保留的一侧"
        };
        None
    };
    // 即使只有一侧改了非文本，也不得把解码失败的内容当成删除交给应用层。
    if bin && ((both && o != t) || (t.is_some() && merged.is_none())) {
        conflict = true;
        manual = true;
        reason = "二进制文件，git 无法自动合并，请选择保留哪一侧";
    }
    Ok(
        json!({"path":name,"status":status,"change_side":change,"binary":bin,"has_auto_merge":!conflict,
       "needs_manual":manual,"conflict":conflict,"merged":merged,"reason":reason}),
    )
}

async fn resolve(db: &Db, i: &Input, mut context: Option<&mut advice::Context>) -> Result {
    let name = if i.route.ends_with("/file") || i.route.ends_with("/ai") {
        Some(i.required("path")?.replace('\\', "/"))
    } else {
        None
    };
    let dir = if i.body.get("direction").is_some() {
        i.required("direction")?
    } else {
        "to_main"
    };
    let repo = if i.body.get("repo").is_some() {
        i.required("repo")?
    } else {
        ""
    };
    let to_main = match dir {
        "to_main" => true,
        "from_main" => false,
        _ => return Err(fail(400, format!("不支持的合并方向: {dir}"))),
    };
    if let Some(p) = &name {
        f::path_ok(p)?;
    }
    let (main, wt) = pair(db, i.id("worktree_project_id")?, repo).await?;
    if let Some(ctx) = context.as_ref()
        && (Path::new(&files::plain(&main)) != ctx.roots.0
            || Path::new(&files::plain(&wt)) != ctx.roots.1)
    {
        return Err(fail(403, "工作树与本机建议授权范围不一致"));
    }
    let (common, head) = tokio::try_join!(state(&main), state(&wt))?;
    let (ours, source, od, sd) = if to_main {
        (&common, &head, &main, &wt)
    } else {
        (&head, &common, &wt, &main)
    };
    let raw = git::run(&main, &["merge-base", "--all", &common.head, &head.head])
        .await
        .map_err(|_| invalid())?;
    let base = f::hash(raw.trim())?;
    let wants_preview = name.is_none() && i.boolean("for_apply")?.unwrap_or(false);
    let candidate = if wants_preview && confirm::enabled(db) {
        Some(confirm::begin(db, i, (&main, &wt), (&common, &head), base).await?)
    } else {
        None
    };
    let mut frames = f::collect(
        (od, &ours.other),
        (sd, &source.other),
        base,
        name.as_deref(),
    )
    .await?;
    let (a, b) = tokio::try_join!(state(&main), state(&wt))?;
    if a != common || b != head {
        return Err(invalid());
    }
    if let Some(name) = name {
        let frame = frames.remove(&name).ok_or_else(invalid)?;
        let [bb, t, o] = &frame;
        let mut result = json!({"ok":true,"path":name,"base":text(bb),"ours":text(o),"theirs":text(t),
            "base_rev":base,"ours_rev":ours.branch,"theirs_rev":source.branch,"binary":binary(&frame)});
        if source.dirty || ours.dirty {
            // 未提交内容是内存覆盖，不伪造持久化对象号，不写用户对象库。
            result["source_dirty"] = json!(source.dirty);
            result["target_dirty"] = json!(ours.dirty);
        }
        return Ok(result);
    }
    let mut files = vec![];
    let mut has_conflict = false;
    for (name, frame) in &frames {
        let record = analyze(name, frame).await?;
        // 仅复用文字冲突的同批快照；自动合入不占用模型，也不重复读取 Git 对象。
        if let Some(ctx) = context.as_mut()
            && record["conflict"] == true
            && record["binary"] == false
            && record["needs_manual"] == false
            && ctx.conflicts.len() < 16
        {
            let [base, incoming, old] = frame;
            ctx.conflicts.insert(
                name.clone(),
                json!({"base":text(base),"ours":text(old),"theirs":text(incoming)}),
            );
        }
        has_conflict |= record["conflict"] == true;
        files.push(record);
    }
    let mut output = json!({"ok":true,"engine":"git","direction":dir,"base_branch":common.branch,"branch":head.branch,
        "source_dirty":source.dirty,"target_dirty":ours.dirty,"has_conflict":has_conflict});
    if wants_preview && !files.is_empty() {
        if let Some(candidate) = candidate {
            match confirm::issue(candidate, frames, &files).await {
                Ok(token) => output["preview_id"] = json!(token),
                Err(e) => output["apply_disabled"] = e.1["message"].clone(),
            }
        } else {
            output["apply_disabled"] = json!("未开放合并写入，仅提供只读比较");
        }
    }
    output["files"] = V::Array(files);
    Ok(output)
}
pub async fn handle(db: &Db, i: &Input) -> Result {
    request(db, i, None).await
}
async fn request(db: &Db, i: &Input, context: Option<&mut advice::Context>) -> Result {
    static SLOTS: Semaphore = Semaphore::const_new(2);
    let _permit = SLOTS
        .try_acquire()
        .map_err(|_| fail(429, "当前正在预览其他工作树，请稍后重试"))?;
    tokio::time::timeout(Duration::from_secs(20), resolve(db, i, context))
        .await
        .map_err(|_| fail(504, "工作树预览超时"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn delete_modify_is_not_clean() {
        let v = analyze("note", &[Some(vec![1]), None, Some(vec![2])])
            .await
            .unwrap();
        assert_eq!(v["conflict"], true);
        assert_eq!(v["needs_manual"], true);
        let bin = analyze("a.bin", &[None, Some(vec![0, 255]), None])
            .await
            .unwrap();
        assert_eq!(bin["binary"], true);
        assert_eq!(bin["needs_manual"], true);
    }
    #[test]
    fn pick_requires_member() {
        let two = vec![
            json!({"rel":"","source":"main"}),
            json!({"rel":"sub","source":"second"}),
        ];
        assert!(pick(&two, "").is_err());
        assert_eq!(pick(&two, "/sub/").unwrap().1, "second");
        assert_eq!(pick(&two, ".").unwrap().1, "main");
        assert!(pick(&two, "foreign").is_err());
    }
}
