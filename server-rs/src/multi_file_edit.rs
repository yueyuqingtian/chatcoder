//! plan-align23-2：E02 多文件原子事务式编辑（multi_file_edit / multi_edit）。
//! 兼容单文件 `{ path, edits: [...] }` 与多文件 `{ files: [{ path, edits: [...] }] }` 或 `{ edits: [{ path, old_text, new_text }] }`。
//! 所有目标先在内存完整预检并记录原始字节与 SHA-1；落盘前复核并发修改；任一写入失败即回滚已写入文件。
use crate::{
    agent_tools_fs::{
        FileChange, ToolOutcome, apply_edit_preserving_eols, atomic_write, capped_snapshot_text, capped_snapshot_bytes, file_writer,
        diff_counts, encode_edited_text, mixed_edit_eols, pick_bool, pick_raw_str, pick_str, read_text_decoded,
        resolve_path, sha1_hex,
    },
    store::*,
};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

struct EditOp {
    old_text: String,
    new_text: String,
    replace_all: bool,
}

struct PlannedFile {
    path: PathBuf,
    display: String,
    outside_workspace: bool,
    original_bytes: Vec<u8>,
    next_bytes: Vec<u8>,
    replacements: usize,
    edit_count: usize,
    stat: V,
    change: Option<FileChange>,
}

fn path_key(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    if cfg!(windows) { raw.to_ascii_lowercase() } else { raw }
}

fn parse_op(obj: &V, idx: usize) -> std::result::Result<EditOp, String> {
    let Some(old_text) = pick_raw_str(obj, &["old_text", "old_string", "oldString", "old_str"]) else {
        return Err(format!("第 {} 项缺少 old_text", idx + 1));
    };
    let Some(new_text) = pick_raw_str(obj, &["new_text", "new_string", "newString", "new_str"]) else {
        return Err(format!("第 {} 项缺少 new_text", idx + 1));
    };
    Ok(EditOp {
        old_text: old_text.to_owned(),
        new_text: new_text.to_owned(),
        replace_all: pick_bool(obj, &["replace_all", "replaceAll"], false),
    })
}

fn collect_groups(args: &V) -> std::result::Result<Vec<(String, Vec<EditOp>)>, String> {
    // 格式 1：files: [{ path, edits: [{ old_text, new_text, replace_all? }] }]
    if let Some(files) = args.get("files").and_then(V::as_array) {
        if files.is_empty() {
            return Err("files 必须是非空数组".into());
        }
        let mut out = Vec::with_capacity(files.len());
        for (fi, entry) in files.iter().enumerate() {
            let Some(p) = pick_str(entry, &["path", "file_path", "filepath", "file"]) else {
                return Err(format!("files[{}] 缺少 path", fi));
            };
            let ops = if let Some(list) = entry.get("edits").and_then(V::as_array) {
                if list.is_empty() {
                    return Err(format!("files[{fi}].edits 必须是非空数组"));
                }
                list.iter()
                    .enumerate()
                    .map(|(ei, e)| parse_op(e, ei))
                    .collect::<std::result::Result<Vec<_>, _>>()?
            } else {
                vec![parse_op(entry, fi)?]
            };
            out.push((p.to_owned(), ops));
        }
        return Ok(out);
    }

    // 格式 2：edits: [{ path?, old_text, new_text, replace_all? }]（支持每项自带 path 实现多文件）
    let Some(edits) = args.get("edits").and_then(V::as_array).filter(|a| !a.is_empty()) else {
        return Err("请提供非空的 files 或 edits 数组".into());
    };
    let top_path = pick_str(args, &["path", "file_path", "filepath", "file"]);
    // Only merge adjacent raw paths here. Different spellings can resolve to the
    // same file, so grouping nonadjacent input before resolution reorders edits.
    let mut groups: Vec<(String, Vec<EditOp>)> = Vec::new();
    for (idx, item) in edits.iter().enumerate() {
        let Some(p) = pick_str(item, &["path", "file_path", "filepath", "file"]).or(top_path) else {
            return Err(format!("第 {} 项缺少目标文件 path", idx + 1));
        };
        let op = parse_op(item, idx)?;
        if let Some((_, ops)) = groups.last_mut().filter(|(path, _)| path.as_str() == p) {
            ops.push(op);
        } else {
            groups.push((p.to_owned(), vec![op]));
        }
    }
    Ok(groups)
}

pub fn execute(workspace: &Path, args: &V) -> ToolOutcome {
    let groups = match collect_groups(args) {
        Ok(g) => g,
        Err(e) => return ToolOutcome::err(e),
    };
    // 合并指向同一规范化路径的编辑项，保证重复路径按传入顺序串行预检且仅写盘一次。
    let mut merged_order = Vec::<String>::new();
    let mut merged: BTreeMap<String, (PathBuf, String, bool, Vec<EditOp>)> = BTreeMap::new();
    for (raw_path, ops) in groups {
        let resolved = match resolve_path(workspace, &raw_path) {
            Ok(r) => r,
            Err(e) => return ToolOutcome::err(e),
        };
        let key = path_key(&resolved.path);
        if !merged.contains_key(&key) {
            merged_order.push(key.clone());
            merged.insert(key.clone(), (resolved.path, resolved.display, resolved.outside_workspace, Vec::new()));
        }
        merged.get_mut(&key).unwrap().3.extend(ops);
    }
    if merged_order.len() > 64 {
        return ToolOutcome::err("单次多文件原子编辑最多支持 64 个文件");
    }

    let _writer = match file_writer() {
        Ok(p) => p, Err(e) => return ToolOutcome::err(e),
    };
    // 第一阶段：全部预检与内存模拟，任何失败都零落盘。
    let mut plans = Vec::with_capacity(merged_order.len());
    for key in merged_order {
        let (path, display, outside_workspace, ops) = merged.remove(&key).unwrap();
        if !path.exists() {
            return ToolOutcome::err(format!("文件不存在（未写盘）: {display}"));
        }
        if !path.is_file() {
            return ToolOutcome::err(format!("目标不是普通文件（未写盘）: {display}"));
        }
        let style = match read_text_decoded(&path) {
            Ok(s) => s,
            Err(e) => return ToolOutcome::err(format!("{e}（未写盘）: {display}")),
        };
        let mut text = style.text.clone();
        let mut endings = mixed_edit_eols(&style);
        let mut replacements = 0usize;
        for (idx, op) in ops.iter().enumerate() {
            match apply_edit_preserving_eols(&text, &op.old_text, &op.new_text, op.replace_all, &mut endings) {
                Ok((next, n)) => {
                    text = next;
                    replacements += n;
                }
                Err(e) => {
                    return ToolOutcome::err(format!(
                        "{display} 第 {} 项编辑失败（全部文件均未写盘）: {e}",
                        idx + 1
                    ));
                }
            }
        }
        let next_bytes = encode_edited_text(&style, &text, endings.as_deref());
        let (additions, deletions) = diff_counts(&style.text, &text);
        let stat = json!({"path": display, "additions": additions, "deletions": deletions});
        let change = (!outside_workspace).then(|| FileChange {
            rel_path: display.clone(),
            is_new: false,
            old_content: capped_snapshot_text(&style.text),
            before_bytes: capped_snapshot_bytes(&style.original_bytes),
            new_content: capped_snapshot_text(&text),
            before_hash: Some(sha1_hex(&style.original_bytes)),
            after_hash: Some(sha1_hex(&next_bytes)),
        });
        plans.push(PlannedFile {
            path,
            display,
            outside_workspace,
            original_bytes: style.original_bytes,
            next_bytes,
            replacements,
            edit_count: ops.len(),
            stat,
            change,
        });
    }

    // 第二阶段：写前核验并发修改，防止静默覆盖用户刚保存的内容。
    for p in &plans {
        let now_bytes = match fs::read(&p.path) {
            Ok(b) => b,
            Err(e) => return ToolOutcome::err(format!("写前复核失败（未写盘）: {}: {e}", p.display)),
        };
        if now_bytes != p.original_bytes {
            return ToolOutcome::err(format!("检测到文件在编辑期间被外部修改（未写盘）: {}", p.display));
        }
    }

    let op_id = crate::room_live::key().unwrap_or_else(|_| format!("op-{}", std::process::id()));
    let mut written: Vec<usize> = Vec::with_capacity(plans.len());
    for (idx, p) in plans.iter().enumerate() {
        if let Err(e) = atomic_write(&p.path, &p.next_bytes, Some(&p.original_bytes)) {
            let mut rollback_errors = Vec::new();
            for prev_idx in written.into_iter().rev() {
                let prev = &plans[prev_idx];
                if let Err(re) = atomic_write(&prev.path, &prev.original_bytes, Some(&prev.next_bytes)) {
                    rollback_errors.push(format!("{} ({re})", prev.display));
                }
            }
            return if rollback_errors.is_empty() {
                ToolOutcome::err(format!(
                    "写入 {} 失败，已将本批 {} 个文件全部回滚：{e}",
                    p.display,
                    idx
                ))
            } else {
                ToolOutcome::err(format!(
                    "写入 {} 失败：{e}；以下文件自动回滚失败，请立即核对：{}",
                    p.display,
                    rollback_errors.join("、")
                ))
            };
        }
        written.push(idx);
    }

    let total_edits: usize = plans.iter().map(|p| p.edit_count).sum();
    let total_repl: usize = plans.iter().map(|p| p.replacements).sum();
    let total_add: u64 = plans.iter().filter_map(|p| p.stat["additions"].as_u64()).sum();
    let total_del: u64 = plans.iter().filter_map(|p| p.stat["deletions"].as_u64()).sum();
    let summary_lines: Vec<String> = plans
        .iter()
        .map(|p| {
            format!(
                "- {}（{} 条操作 / {} 处替换，+{} −{}）",
                p.display,
                p.edit_count,
                p.replacements,
                p.stat["additions"].as_u64().unwrap_or(0),
                p.stat["deletions"].as_u64().unwrap_or(0)
            )
        })
        .collect();
    let files_meta: Vec<V> = plans
        .iter()
        .map(|p| {
            json!({
                "path": p.display,
                "edits": p.edit_count,
                "replacements": p.replacements,
                "additions": p.stat["additions"],
                "deletions": p.stat["deletions"],
                "outside_workspace": p.outside_workspace,
            })
        })
        .collect();
    let mut changes: Vec<FileChange> = plans.into_iter().filter_map(|p| p.change).collect();
    let primary_change = (!changes.is_empty()).then(|| changes.remove(0));
    let mut out = ToolOutcome::ok(
        format!(
            "已原子编辑 {} 个文件（{} 条操作 / {} 处替换，+{total_add} −{total_del}，操作号 {op_id}）\n{}",
            files_meta.len(),
            total_edits,
            total_repl,
            summary_lines.join("\n")
        ),
        json!({
            "operation_id": op_id,
            "files": files_meta,
            "file_count": files_meta.len(),
            "edits": total_edits,
            "replacements": total_repl,
        }),
    );
    out.change_stat = Some(json!({
        "path": if files_meta.len() == 1 { files_meta[0]["path"].clone() } else { json!(format!("{} 个文件", files_meta.len())) },
        "additions": total_add,
        "deletions": total_del,
        "operation_id": op_id,
        "files": files_meta,
    }));
    out.file_change = primary_change;
    out.extra_file_changes = changes;
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_tools_fs::fs_write;

    #[test]
    fn mixed_eols_survive_repeated_multiline_edits_and_untouched_regions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mixed.txt");
        fs::write(&path, b"a\r\nleft\nX1\r\nX2\nmid\nX1\nX2\r\nend\n").unwrap();
        let result = execute(dir.path(), &json!({"path":"mixed.txt", "edits":[
            {"old_text":"X1\nX2","new_text":"Y1\nY2\nY3","replace_all":true},
            {"old_text":"Y2\nY3","new_text":"Z","replace_all":true},
            {"old_text":"end","new_text":"end\nmore"}
        ]}));
        assert!(result.ok, "{}", result.error);
        assert_eq!(fs::read(path).unwrap(), b"a\r\nleft\nY1\r\nZ\nmid\nY1\nZ\r\nend\r\nmore\n");
    }

    #[test]
    fn flat_alias_edits_keep_request_and_first_file_order() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::write(ws.join("b.txt"), b"one").unwrap();
        fs::write(ws.join("a.txt"), b"x").unwrap();
        let result = execute(ws, &json!({ "edits": [
            {"path":"b.txt","old_text":"one","new_text":"two"},
            {"path":"a.txt","old_text":"x","new_text":"y"},
            {"path":"./b.txt","old_text":"two","new_text":"three"},
            {"path":"b.txt","old_text":"three","new_text":"four"}
        ] }));
        assert!(result.ok, "{}", result.error);
        assert_eq!(fs::read(ws.join("b.txt")).unwrap(), b"four");
        assert_eq!(fs::read(ws.join("a.txt")).unwrap(), b"y");
        assert_eq!(result.file_change.unwrap().rel_path, "b.txt");
        assert_eq!(result.extra_file_changes.len(), 1);
        assert_eq!(result.extra_file_changes[0].rel_path, "a.txt");
    }

    #[test]
    fn edits_multiple_files_atomically_and_tracks_all_changes() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs_write(ws, &json!({"path":"a.txt","content":"hello alpha\n"}));
        fs_write(ws, &json!({"path":"b.txt","content":"hello beta\n"}));

        let bad = execute(
            ws,
            &json!({
                "files": [
                    {"path": "a.txt", "edits": [{"old_text": "alpha", "new_text": "ALPHA"}]},
                    {"path": "b.txt", "edits": [{"old_text": "missing", "new_text": "BETA"}]}
                ]
            }),
        );
        assert!(!bad.ok);
        assert_eq!(fs::read_to_string(ws.join("a.txt")).unwrap(), "hello alpha\n");
        assert_eq!(fs::read_to_string(ws.join("b.txt")).unwrap(), "hello beta\n");

        let ok = execute(
            ws,
            &json!({
                "edits": [
                    {"path": "a.txt", "old_text": "alpha", "new_text": "ALPHA"},
                    {"path": "b.txt", "old_text": "beta", "new_text": "BETA"},
                    {"path": "a.txt", "old_text": "hello", "new_text": "hi"}
                ]
            }),
        );
        assert!(ok.ok, "{}", ok.error);
        assert_eq!(fs::read_to_string(ws.join("a.txt")).unwrap(), "hi ALPHA\n");
        assert_eq!(fs::read_to_string(ws.join("b.txt")).unwrap(), "hello BETA\n");
        assert!(ok.file_change.is_some());
        assert_eq!(ok.extra_file_changes.len(), 1);
    }
}
