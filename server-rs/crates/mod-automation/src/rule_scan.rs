//! 项目规则文档只列文件名，不读取或执行规则内容。
use serde_json::{Value as V, json};
use std::{collections::HashSet, fs, path::Path};
const NAMES: [&str; 9] = [
    "AGENTS.md",
    "CLAUDE.md",
    ".cursorrules",
    "CODEBUDDY.md",
    "QODER.md",
    "rules.md",
    "GEMINI.md",
    ".windsurfrules",
    "CONTRIBUTING.md",
];
const FOLDERS: [&str; 5] = [
    ".cursor/rules",
    ".trae/rules",
    ".codebuddy/rules",
    ".qoder/rules",
    ".github/instructions",
];
pub fn project(root: &Path) -> V {
    let mut dirs = vec![root.to_path_buf()];
    if let Ok(list) = fs::read_dir(root) {
        dirs.extend(
            list.flatten()
                .filter(|d| {
                    !d.file_name().to_string_lossy().starts_with('.')
                        && d.file_type().is_ok_and(|t| t.is_dir())
                })
                .take(8)
                .map(|d| d.path()),
        )
    }
    let mut paths = vec![];
    let mut seen = HashSet::new();
    let mut add = |p: &Path| {
        if !p.symlink_metadata().is_ok_and(|info| info.is_file()) {
            return;
        }
        let Ok(rel) = p.strip_prefix(root) else {
            return;
        };
        let key = rel.to_string_lossy().replace('\\', "/");
        if seen.insert(key.clone()) {
            paths.push(key)
        }
    };
    for dir in dirs {
        for name in NAMES {
            add(&dir.join(name))
        }
        for folder in FOLDERS {
            let sub = dir.join(folder);
            if !sub.symlink_metadata().is_ok_and(|m| m.is_dir())
                || !sub.canonicalize().is_ok_and(|p| p.starts_with(root))
            {
                continue;
            }
            let Ok(list) = fs::read_dir(&sub) else {
                continue;
            };
            let mut entries = list
                .flatten()
                .filter(|e| {
                    e.path().extension().is_some_and(|s| {
                        s.eq_ignore_ascii_case("md") || s.eq_ignore_ascii_case("mdc")
                    })
                })
                .take(2048)
                .map(|e| e.path())
                .collect::<Vec<_>>();
            entries.sort_by_cached_key(|p| p.to_string_lossy().to_lowercase());
            for path in entries {
                add(&path)
            }
        }
    }
    json!(paths)
}
