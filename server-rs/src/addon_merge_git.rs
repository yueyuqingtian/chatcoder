//! Keep the user's staging index separate from the tree actually committed.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
pub(super) fn call(
    root: &Path,
    argv: &[&str],
    input: Option<&[u8]>,
    index: Option<&Path>,
    cap: u64,
) -> Result<(i32, Vec<u8>)> {
    tokio::runtime::Handle::current().block_on(git::worktree_indexed(root, argv, input, index, cap))
}
pub(super) fn run(
    root: &Path,
    argv: &[&str],
    input: Option<&[u8]>,
    index: Option<&Path>,
) -> Result<Vec<u8>> {
    let (code, bytes) = call(root, argv, input, index, 2 << 20)?;
    if code != 0 {
        return Err(changed());
    }
    Ok(bytes)
}
pub(super) fn string(bytes: &[u8]) -> Result<&str> {
    std::str::from_utf8(bytes).map_err(|_| denied())
}
fn object_id(bytes: &[u8]) -> Result<String> {
    let s = string(bytes)?.trim_end();
    if !oid(s) {
        return Err(changed());
    }
    Ok(s.to_owned())
}
// 只在当前一次经授权的写入任务中复用路径和配置解读；没有跨请求缓存。
pub(super) struct Witness {
    target: PathBuf,
    source: PathBuf,
    common: PathBuf,
    configuration: disk::Fingerprint,
}
fn config(root: &Path, common: &Path, known: Option<&Witness>) -> Result<disk::Fingerprint> {
    let file = common.join("config");
    let proof = disk::fingerprint(&file, FILE_MAX)?.0;
    if let Some(old) = known {
        if old.common != common || old.configuration != proof {
            return Err(changed());
        }
    } else {
        let bytes = run(
            root,
            &[
                "config",
                "--local",
                "--no-includes",
                "--name-only",
                "--list",
            ],
            None,
            None,
        )?;
        for key in string(&bytes)?
            .lines()
            .map(|s| s.trim().to_ascii_lowercase())
        {
            if [
                "include.",
                "includeif.",
                "filter.",
                "extensions.",
                "submodule.",
                "maintenance.",
                "gpg.",
                "remote.",
                "url.",
                "hook.",
                "sendemail.",
            ]
            .iter()
            .any(|p| key.starts_with(p))
                || key.contains("gpgsign")
                || key.ends_with(".signingkey")
                || key.ends_with(".promisor")
                || matches!(
                    key.as_str(),
                    "core.worktree"
                        | "core.sparsecheckout"
                        | "core.splitindex"
                        | "core.alternaterefscommand"
                        | "core.hookspath"
                        | "core.fsmonitor"
                        | "core.attributesfile"
                )
            {
                return Err(denied());
            }
        }
        proof.check(&file, FILE_MAX)?;
    }
    let hooks = common.join("hooks");
    if !disk::missing(&hooks)? {
        disk::directory(&hooks)?;
        for (i, row) in fs::read_dir(&hooks).map_err(io)?.enumerate() {
            if i >= 128 {
                return Err(denied());
            }
            let entry = row.map_err(io)?;
            if !entry.file_name().to_string_lossy().ends_with(".sample") {
                return Err(denied());
            }
        }
    }
    for name in [
        "objects/info/alternates",
        "config.worktree",
        "shallow",
        "commondir",
    ] {
        if !disk::missing(&common.join(name))? {
            return Err(denied());
        }
    }
    for name in ["objects", "refs", "refs/heads"] {
        disk::directory(&common.join(name))?;
    }
    Ok(proof)
}
fn pointer(path: &Path) -> Result<String> {
    let data = disk::fingerprint(path, 4096)?.1;
    Ok(string(&data)?.trim_end().to_owned())
}
fn head(s: &Side, expected: &str, prior: Option<(&Path, &Path)>) -> Result<(PathBuf, PathBuf)> {
    disk::directory(&s.root)?;
    let meta = s.root.join(".git");
    if meta.is_dir() {
        disk::directory(&meta)?
    } else {
        disk::fingerprint(&meta, 4096)?;
    }
    let (private, common) = if let Some((private, common)) = prior {
        // 每轮复核双向指针和当前分支，不能沿用旧的引用值。
        if private != common {
            crate::worktree_guard::linked(common.parent().ok_or_else(denied)?, &s.root)?;
        }
        (private.to_owned(), common.to_owned())
    } else {
        let b = run(
            &s.root,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--absolute-git-dir",
                "--git-common-dir",
                "HEAD",
            ],
            None,
            None,
        )?;
        let parts = string(&b)?.lines().collect::<Vec<_>>();
        let [top, priv_dir, main, id] = parts.as_slice() else {
            return Err(changed());
        };
        if Path::new(top) != s.root || *id != expected {
            return Err(changed());
        }
        (PathBuf::from(priv_dir), PathBuf::from(main))
    };
    for dir in [&private, &common] {
        disk::directory(dir)?;
        disk::same_volume(&s.root, dir)?;
    }
    if private == common {
        if common != meta {
            return Err(denied());
        }
    } else if private.parent() != Some(common.join("worktrees").as_path())
        || pointer(&meta)?
            .strip_prefix("gitdir: ")
            .is_none_or(|p| Path::new(p) != private)
        || Path::new(&pointer(&private.join("gitdir"))?) != meta
    {
        return Err(denied());
    }
    if pointer(&private.join("HEAD"))? != format!("ref: refs/heads/{}", s.branch) {
        return Err(changed());
    }
    for name in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
        "BISECT_START",
        "index.lock.lock",
        "config.worktree",
    ] {
        if !disk::missing(&private.join(name))? {
            return Err(changed());
        }
    }
    for prefix in ["refs/heads", "logs/refs/heads"] {
        let mut path = common.join(prefix);
        for part in s.branch.split('/') {
            path.push(part);
            if disk::missing(&path)? {
                break;
            }
            if path.is_dir() {
                disk::directory(&path)?
            } else {
                disk::fingerprint(&path, INDEX_MAX)?;
            }
        }
    }
    if prior.is_some() {
        let reference = common.join("refs/heads").join(&s.branch);
        if disk::missing(&reference)? {
            // packed-refs、非标准布局仍交回 Git 检查，且必须解析到原来的同一对目录。
            let again = head(s, expected, None)?;
            if again.0 != private || again.1 != common {
                return Err(changed());
            }
        } else if pointer(&reference)? != expected {
            return Err(changed());
        }
    }
    Ok((private, common))
}
pub(super) fn verify(j: &Job, oid: &str) -> Result<PathBuf> {
    let known = j.witness.get();
    let (target, common) = head(
        &j.target,
        oid,
        known.map(|v| (v.target.as_path(), v.common.as_path())),
    )?;
    let (source, other) = head(
        &j.source,
        &j.source.oid,
        known.map(|v| (v.source.as_path(), v.common.as_path())),
    )?;
    if target == source
        || common != other
        || !(target == common || source == common)
        || !disk::missing(&source.join("index.lock"))?
    {
        return Err(changed());
    }
    let configuration = config(&j.target.root, &common, known)?;
    if known.is_none() {
        j.witness
            .set(Witness {
                target: target.clone(),
                source,
                common,
                configuration,
            })
            .map_err(|_| changed())?;
    }
    Ok(target)
}
pub(super) fn paths(
    root: &Path,
    initial: &[&str],
    names: &[&str],
    index: Option<&Path>,
) -> Result<Vec<u8>> {
    let mut args = initial.to_vec();
    args.push("--");
    args.extend_from_slice(names);
    run(root, &args, None, index)
}
fn entries(root: &Path, names: &[&str], index: Option<&Path>) -> Result<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    let bytes = paths(root, &["ls-files", "--stage", "-z"], names, index)?;
    for entry in string(&bytes)?.split_terminator('\0') {
        let (stage, name) = entry.split_once('\t').ok_or_else(changed)?;
        let fields = stage.split_ascii_whitespace().collect::<Vec<_>>();
        let ["100644", hash, "0"] = fields.as_slice() else {
            return Err(denied());
        };
        if !oid(hash)
            || !names.contains(&name)
            || map.insert(name.to_owned(), hash.to_string()).is_some()
        {
            return Err(changed());
        }
    }
    Ok(map)
}
fn clean(j: &Job) -> Result<()> {
    let names = j.edits.iter().map(|e| e.name.as_str()).collect::<Vec<_>>();
    for s in [&j.target, &j.source] {
        if !run(&s.root, &["ls-files", "-u", "-z"], None, None)?.is_empty() {
            return Err(changed());
        }
    }
    let indexed = entries(&j.target.root, &names, None)?;
    entries(&j.source.root, &names, None)?;
    let flags = paths(&j.target.root, &["ls-files", "-v", "-z"], &names, None)?;
    if string(&flags)?
        .split_terminator('\0')
        .any(|v| !v.starts_with("H "))
    {
        return Err(changed());
    }
    let mut originals = Vec::new();
    if !paths(
        &j.target.root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        &names,
        None,
    )?
    .is_empty()
    {
        return Err(changed());
    }
    for edit in &j.edits {
        if indexed.contains_key(&edit.name) != edit.old.is_some() {
            return Err(changed());
        }
        if let (Some(id), Some(bytes)) = (indexed.get(&edit.name), &edit.old) {
            originals.push((id.as_str(), bytes.as_slice()))
        }
        disk::expect(&j.source.root, &edit.name, edit.incoming.as_deref())?;
        disk::expect(&j.target.root, &edit.name, edit.old.as_deref())?;
    }
    blobs(&j.target.root, &originals)
}
fn blobs(root: &Path, objects: &[(&str, &[u8])]) -> Result<()> {
    for pack in objects.chunks(4) {
        let mut request = String::new();
        for (id, _) in pack {
            request.push_str(id);
            request.push('\n')
        }
        let (code, bytes) = call(
            root,
            &["cat-file", "--batch"],
            Some(request.as_bytes()),
            None,
            9 << 20,
        )?;
        if code != 0 {
            return Err(changed());
        }
        let mut cursor = bytes.as_slice();
        for (id, expected) in pack {
            let line = cursor
                .iter()
                .position(|b| *b == b'\n')
                .ok_or_else(changed)?;
            let prefix = format!("{id} blob ");
            let len = string(&cursor[..line])?
                .strip_prefix(&prefix)
                .and_then(|v| v.parse::<usize>().ok())
                .filter(|n| *n <= FILE_MAX)
                .ok_or_else(changed)?;
            let bytes = &cursor[line + 1..];
            if bytes.get(len) != Some(&b'\n') {
                return Err(changed());
            }
            let actual = &bytes[..len];
            if actual != *expected
                && actual != regular_text(expected)?.replace("\r\n", "\n").as_bytes()
            {
                return Err(changed());
            }
            cursor = &bytes[len + 1..];
        }
        if !cursor.is_empty() {
            return Err(changed());
        }
    }
    Ok(())
}
fn frozen(j: &Job, s: &State, names: &[&str]) -> Result<(String, disk::Fingerprint)> {
    let root = &j.target.root;
    let staged = s.directory.join("stage-index");
    let selected = s.directory.join("commit-index");
    if j.record.is_some() {
        // 已暂存删除时索引里本就没有对应行，不能再次 add 或读取工作区缺失文件。
        let existing = j
            .edits
            .iter()
            .filter(|e| e.result.is_some())
            .map(|e| e.name.as_str())
            .collect::<Vec<_>>();
        if !existing.is_empty() {
            paths(root, &["add"], &existing, Some(&staged))?;
        }
    } else {
        paths(root, &["add"], names, Some(&staged))?;
    }
    let rows = entries(root, names, Some(&staged))?;
    let mut lines = String::new();
    let mut objects = vec![];
    for e in j.edits.iter().filter(|e| e.result != e.old) {
        match (rows.get(&e.name), &e.result) {
            (Some(hash), Some(bytes)) => {
                lines.push_str(&format!("100644 {hash} 0\t{}\0", e.name));
                objects.push((hash.as_str(), bytes.as_slice()));
            }
            (None, None) => lines.push_str(&format!(
                "0 {}\t{}\0",
                "0".repeat(j.target.oid.len()),
                e.name
            )),
            _ => return Err(changed()),
        }
    }
    blobs(root, &objects)?;
    // 明确提交时，快照已覆盖全部改动，后面仍用 diff-tree 核对完整集合。
    // 三方合并只提交选中项，继续独立组装索引，绝不能夹带用户的其余暂存项。
    let tree_index = if j.record.is_some() {
        &staged
    } else {
        run(root, &["read-tree", &j.target.oid], None, Some(&selected))?;
        run(
            root,
            &["update-index", "-z", "--index-info"],
            Some(lines.as_bytes()),
            Some(&selected),
        )?;
        &selected
    };
    let tree = object_id(&run(root, &["write-tree"], None, Some(tree_index))?)?;
    let diff = run(
        root,
        &[
            "diff-tree",
            "-r",
            "--no-renames",
            "--name-only",
            "-z",
            "--no-commit-id",
            &j.target.oid,
            &tree,
        ],
        None,
        None,
    )?;
    if string(&diff)?
        .split_terminator('\0')
        .collect::<BTreeSet<_>>()
        != names.iter().copied().collect::<BTreeSet<_>>()
    {
        return Err(changed());
    }
    let (proof, data) = disk::fingerprint(&staged, INDEX_MAX)?;
    if proof.id == s.original.id {
        return Err(changed());
    }
    let mut lock = OpenOptions::new().write(true).open(&s.lock).map_err(io)?;
    if disk::identity(&lock, false)? != s.lock_id || lock.metadata().map_err(io)?.len() != 0 {
        return Err(changed());
    }
    lock.write_all(&data).map_err(io)?;
    lock.sync_all().map_err(io)?;
    drop(lock);
    let frozen = disk::fingerprint(&s.lock, INDEX_MAX)?.0;
    if frozen.id != s.lock_id || frozen.hash != proof.hash {
        return Err(changed());
    }
    Ok((tree, frozen))
}
fn publish_ref(j: &Job, s: &mut State, tree: &str, index: &disk::Fingerprint) -> Result<()> {
    let root = &j.target.root;
    let parent = &j.target.oid;
    let oid = object_id(&run(
        root,
        &[
            "-c",
            "user.name=chatcoder",
            "-c",
            "user.email=chatcoder@local",
            "commit-tree",
            tree,
            "-p",
            parent,
            "-m",
            &j.message,
        ],
        None,
        None,
    )?)?;
    let commands = format!(
        "start\nverify refs/heads/{} {}\nupdate refs/heads/{} {} {}\nprepare\ncommit\n",
        j.source.branch, j.source.oid, j.target.branch, oid, parent
    );
    s.note(
        "compare-and-swap",
        json!({"tree":tree,"candidate":oid,"index":index.hash}),
    )?;
    if verify(j, parent)? != s.index.parent().ok_or_else(changed)?
        || j.started.elapsed() > Duration::from_secs(150)
    {
        return Err(changed());
    }
    disk::recheck(j, s)?;
    if j.record.is_some() {
        record::check(j)?;
    }
    index.check(&s.lock, INDEX_MAX)?;
    s.uncertain = true;
    let (code, _) = call(
        root,
        &["update-ref", "--stdin", "--no-deref"],
        Some(commands.as_bytes()),
        None,
        2 << 20,
    )?;
    if code != 0 {
        if head(&j.target, parent, None).is_ok() {
            s.uncertain = false
        }
        return Err(changed());
    }
    if verify(j, &oid)? != s.index.parent().ok_or_else(changed)? {
        return Err(changed());
    }
    let actual = run(root, &["rev-parse", "HEAD^", "HEAD^{tree}"], None, None)?;
    if string(&actual)?.lines().collect::<Vec<_>>() != [parent.as_str(), tree] {
        return Err(changed());
    }
    disk::recheck(j, s)?;
    index.check(&s.lock, INDEX_MAX)?;
    s.note("replace-index", json!({"oid":oid}))?;
    disk::replace_index(s, index)?;
    s.note("published", json!({"oid":oid}))?;
    Ok(())
}
pub(super) fn publish(j: &Job, s: &mut State) -> Result<Option<Vec<String>>> {
    if j.record.is_some() {
        record::check(j)?;
    } else {
        clean(j)?;
    }
    let names = j
        .edits
        .iter()
        .filter(|e| e.result != e.old)
        .map(|e| e.name.as_str())
        .collect::<Vec<_>>();
    if names.is_empty() {
        return Ok(None);
    }
    s.note("validated", json!(names))?;
    if j.record.is_none() {
        disk::install(j, s)?;
    }
    disk::recheck(j, s)?;
    let (tree, index) = frozen(j, s, &names)?;
    publish_ref(j, s, &tree, &index)?;
    Ok(Some(names.into_iter().map(str::to_owned).collect()))
}
