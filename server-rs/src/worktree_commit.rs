//! plan-20261216-90：仅允许宿主指定的本机受管单仓。此权限不能由合并、建议或创建权限替代。
use super::{Scope, busy, denied, expired};
use crate::{
    App, addon_merge_publish::record, git, input::Input, store::*, worktree_guard as guard,
};
use std::path::Path;

async fn head(root: &Path, check_changes: bool) -> Result<(String, String, bool)> {
    let (code, raw) = git::worktree_local(
        root,
        &[
            "status",
            "--branch",
            "--porcelain=v2",
            "-z",
            "--no-renames",
            if check_changes {
                "--untracked-files=all"
            } else {
                "-uno"
            },
        ],
    )
    .await?;
    let mut fields = raw.split_terminator('\0');
    let oid = fields
        .next()
        .and_then(|v| v.strip_prefix("# branch.oid "))
        .ok_or_else(expired)?;
    let branch = fields
        .next()
        .and_then(|v| v.strip_prefix("# branch.head "))
        .ok_or_else(expired)?;
    if code != 0
        || !matches!(oid.len(), 40 | 64)
        || !oid.bytes().all(|c| c.is_ascii_hexdigit())
        || !guard::valid_branch(branch)
    {
        return Err(expired());
    }
    Ok((
        branch.to_owned(),
        oid.to_owned(),
        fields.any(|v| !v.starts_with("# ")),
    ))
}
async fn submit(app: &App, i: Input) -> Result {
    if !i.body.as_object().is_some_and(|m| {
        m.keys()
            .all(|k| matches!(k.as_str(), "side" | "repo" | "message"))
    }) {
        return Err(fail(422, "请提交工作树侧别和说明"));
    }
    let work = match i.text("side")?.unwrap_or("worktree") {
        "worktree" => true,
        "main" => false,
        _ => return Err(fail(422, "仅支持 worktree 或 main")),
    };
    if i.body.get("side") == Some(&V::Null) || i.body.get("repo") == Some(&V::Null) {
        return Err(fail(422, "侧别和仓库必须为字符串"));
    }
    let owner = Scope::matching(&app.db, &i).await?;
    let what = if work {
        format!("工作树 {}", owner.name)
    } else {
        "主工作区".to_owned()
    };
    let message = i
        .text("message")?
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("chore(worktree): 提交{what}的改动（合并前自动提交）"));
    if message.trim().is_empty() || message.len() > 1024 || message.chars().any(char::is_control) {
        return Err(fail(422, "提交说明需为非空单行文本，最多 1024 字节"));
    }
    let reviewed = guard::check_config(&owner.main).await?;
    let ((base, oid, main_dirty), (branch, id, work_dirty)) =
        tokio::try_join!(head(&owner.main, !work), head(&owner.linked, work))?;
    if branch != owner.branch || branch == base {
        return Err(expired());
    }
    // 空操作仍要求明确权限、双向链接、双方分支和当前登记均有效，但无需构建提交索引。
    if !(if work { work_dirty } else { main_dirty }) {
        if owner != Scope::matching(&app.db, &i).await? {
            return Err(expired());
        }
        return Ok(json!({"ok":true,"committed":false,"message":"没有需要提交的改动"}));
    }
    let (expected, taken) = reviewed.preflight(&owner.name, &owner.branch).await?;
    if !taken || expected != oid {
        return Err(expired());
    }
    let main = (owner.main.clone(), base, oid);
    let linked = (owner.linked.clone(), branch, id);
    let (target, other) = if work { (linked, main) } else { (main, linked) };
    let plan = record::prepare(target, other, message).await?;
    if owner != Scope::matching(&app.db, &i).await? {
        return Err(expired());
    }
    let Some(plan) = plan else {
        return Ok(json!({"ok":true,"committed":false,"message":"没有需要提交的改动"}));
    };
    let out = record::commit(plan).await?;
    if out["committed"] != true {
        return Err(expired());
    }
    Ok(json!({"ok":true,"committed":true,"message":format!("已提交{what}的改动")}))
}
pub(crate) async fn handle(app: &App, i: Input) -> Result {
    if !cfg!(windows)
        || !app.db.writable()
        || std::env::var("CHATCODER_WORKTREE_COMMIT").as_deref() != Ok("1")
    {
        return Err(denied());
    }
    let permit = guard::MUTATION.try_acquire().map_err(|_| busy())?;
    let app = app.clone();
    tokio::spawn(async move {
        let _permit = permit;
        let out = submit(&app, i).await;
        app.disk.clear();
        out
    })
    .await
    .map_err(|_| busy())?
}
