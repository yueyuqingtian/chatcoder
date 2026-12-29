//! plan-20261216-90：显式受管仓的合并前提交。只直接记录当前文本快照，
//! 使用同一套索引暂存和双方分支 CAS，不安装、回滚或删除用户工作目录中的任何文件。
use super::*;
use std::collections::BTreeMap;

fn manual() -> Fault {
    fail(
        409,
        "存在未跟踪、部分暂存、未确认删除或特殊文件；请在版本控制中先复核并暂存",
    )
}
fn allowed(name: &str) -> bool {
    if name.len() > 800 || !name.split('/').all(valid_component) {
        return false;
    }
    let mut parts = name.split('/').map(|part| part.to_ascii_lowercase());
    parts.all(|part| {
        !matches!(
            part.as_str(),
            ".ssh"
                | ".gnupg"
                | ".npmrc"
                | ".pypirc"
                | ".netrc"
                | ".aws"
                | ".azure"
                | ".kube"
                | "id_rsa"
                | "id_ed25519"
                | "credentials"
                | "credentials.json"
                | "auth.json"
                | "secrets.json"
        ) && ![".pem", ".p12", ".pfx", ".jks", ".keystore", ".key"]
            .iter()
            .any(|ext| part.ends_with(ext))
    })
}

#[derive(Debug, Eq, PartialEq)]
struct Item<'a> {
    name: &'a str,
    old: Option<&'a str>,
    deleted: bool,
}
fn parse(line: &str) -> Result<Item<'_>> {
    let mut fields = line.splitn(9, ' ');
    let (
        Some("1"),
        Some(code),
        Some("N..."),
        Some(a),
        Some(b),
        Some(c),
        Some(head),
        Some(index),
        Some(name),
    ) = (
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
    )
    else {
        return Err(manual());
    };
    if !allowed(name) || !repo::oid(head) || !repo::oid(index) || head.len() != index.len() {
        return Err(manual());
    }
    let zero = |id: &str| id.bytes().all(|b| b == b'0');
    match (code, a, b, c) {
        ("M." | ".M", "100644", "100644", "100644") if !zero(head) && !zero(index) => {}
        ("A.", "000000", "100644", "100644") if zero(head) && !zero(index) => {}
        ("D.", "100644", "000000", "000000") if !zero(head) && zero(index) => {}
        _ => return Err(manual()),
    }
    Ok(Item {
        name,
        old: (code != "A.").then_some(head),
        deleted: code == "D.",
    })
}
fn snapshot(root: &Path) -> Result<Vec<u8>> {
    repo::run(
        root,
        &[
            "status",
            "--porcelain=v2",
            "-z",
            "--no-renames",
            "--untracked-files=all",
        ],
        None,
        None,
    )
}
fn original(root: &Path, items: &[Item<'_>]) -> Result<BTreeMap<String, Vec<u8>>> {
    let ids = items.iter().filter_map(|item| item.old).collect::<Vec<_>>();
    let mut out = BTreeMap::new();
    let mut total = 0;
    for pack in ids.chunks(4) {
        let input = pack.join("\n") + "\n";
        let (code, data) = repo::call(
            root,
            &["cat-file", "--batch"],
            Some(input.as_bytes()),
            None,
            9 << 20,
        )?;
        if code != 0 {
            return Err(changed());
        }
        let mut cursor = data.as_slice();
        for id in pack {
            let newline = cursor
                .iter()
                .position(|b| *b == b'\n')
                .ok_or_else(changed)?;
            let length = repo::string(&cursor[..newline])?
                .strip_prefix(&format!("{id} blob "))
                .and_then(|n| n.parse::<usize>().ok())
                .filter(|n| *n <= FILE_MAX)
                .ok_or_else(too_large)?;
            let bytes = &cursor[newline + 1..];
            if bytes.get(length) != Some(&b'\n') {
                return Err(changed());
            }
            total += length;
            if total > TOTAL_MAX {
                return Err(too_large());
            }
            regular_text(&bytes[..length])?;
            out.insert((*id).to_owned(), bytes[..length].to_vec());
            cursor = &bytes[length + 1..];
        }
        if !cursor.is_empty() {
            return Err(changed());
        }
    }
    Ok(out)
}

fn capture(j: &mut Job) -> Result<()> {
    let root = &j.target.root;
    let status = snapshot(root)?;
    let mut items = Vec::new();
    let mut arg_len = 0;
    for line in repo::string(&status)?.split_terminator('\0') {
        let item = parse(line)?;
        arg_len += item.name.len();
        if items.len() >= 128 || arg_len > 12000 {
            return Err(too_large());
        }
        items.push(item);
    }
    if items.is_empty() {
        return Ok(());
    }
    let names: Vec<_> = items.iter().map(|e| e.name).collect();
    let flags = repo::paths(root, &["ls-files", "-v", "-z"], &names, None)?;
    if repo::string(&flags)?
        .split_terminator('\0')
        .any(|s| !s.starts_with("H "))
    {
        return Err(manual());
    }
    let before = original(root, &items)?;
    let mut total = 0;
    for item in items {
        let result = if item.deleted {
            disk::expect(root, item.name, None)?;
            None
        } else {
            let p = disk::parent_path(root, item.name, None)?;
            let (_, bytes) = disk::fingerprint(&p, FILE_MAX)?;
            total += bytes.len();
            if total > TOTAL_MAX {
                return Err(too_large());
            }
            regular_text(&bytes)?;
            Some(bytes)
        };
        let old = item
            .old
            .map(|oid| before.get(oid).cloned().ok_or_else(changed))
            .transpose()?;
        if old == result {
            return Err(changed());
        }
        j.edits.push(Edit {
            name: item.name.to_owned(),
            old,
            incoming: None,
            result,
        });
    }
    j.record = Some(digest(&status));
    Ok(())
}
pub(super) fn check(j: &Job) -> Result<()> {
    let Some(expected) = &j.record else {
        return Err(denied());
    };
    if &digest(&snapshot(&j.target.root)?) != expected {
        return Err(changed());
    }
    Ok(())
}

pub(crate) struct Plan(Job);
pub(crate) async fn prepare(
    target: (PathBuf, String, String),
    other: (PathBuf, String, String),
    message: String,
) -> Result<Option<Plan>> {
    tokio::task::spawn_blocking(move || {
        let mut j = Job {
            target: Side {
                root: target.0,
                branch: target.1,
                oid: target.2,
            },
            source: Side {
                root: other.0,
                branch: other.1,
                oid: other.2,
            },
            edits: Vec::new(),
            message,
            started: Instant::now(),
            record: None,
            witness: std::sync::OnceLock::new(),
        };
        repo::verify(&j, &j.target.oid)?;
        capture(&mut j)?;
        if j.edits.is_empty() {
            return Ok(None);
        }
        Ok(Some(Plan(j)))
    })
    .await
    .map_err(|_| changed())?
}
pub(crate) async fn commit(plan: Plan) -> Result {
    let writer = WRITER.try_acquire().map_err(|_| changed())?;
    tokio::task::spawn_blocking(move || {
        let _guard = writer;
        let Plan(j) = plan;
        if j.record.is_none() {
            return Err(denied());
        }
        run(j)
    })
    .await
    .map_err(|_| changed())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_entries_do_not_replace_staged_text() {
        let oid = "3".repeat(40);
        let m = |code: &str, name: &str| {
            format!("1 {code} N... 100644 100644 100644 {oid} {oid} {name}")
        };
        for bad in ["MM", ".D", "AM", "UD", "UU", ".T"] {
            assert!(parse(&m(bad, "file")).is_err());
        }
        for bad in [
            ".env.local",
            ".git/config",
            ".chatcoder/receipt",
            "a/id_ed25519",
            "a/../b",
            "a/key.pem",
            "x/.npmrc",
        ] {
            assert!(parse(&m(".M", bad)).is_err());
        }
        assert_eq!(parse(&m("M.", "a/文 字.txt")).unwrap().name, "a/文 字.txt");
        assert!(parse("? not tracked.txt").is_err());
    }
}
