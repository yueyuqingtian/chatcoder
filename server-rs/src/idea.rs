//! plan-20261216-85：只处理登记工程的源码定位与 IDEA 断点元数据。
//! 不附加用户进程，不运行指令。写入另需宿主限定的工程与独立库。
use crate::{
    entries, files,
    input::{Input, invalid},
    store::*,
    worktree_guard,
};
use roxmltree::{Document, Node, ParsingOptions};
use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::Semaphore;
#[path = "idea_disk.rs"]
mod disk;
#[path = "idea_java.rs"]
mod java;

const MAX: u64 = 4 * 1024 * 1024;
const FILE: &str = ".idea/workspace.xml";
const NOTICE: &str =
    "断点已写入 IDEA 配置，需重启（或重新加载工程）IDEA 后生效；运行期写入可能被 IDEA 覆盖";
static SLOTS: Semaphore = Semaphore::const_new(4);
fn denied() -> Fault {
    fail(403, "仅允许本机已登记工程；写入另需宿主明确授权")
}

pub(crate) async fn handle(db: &Db, i: Input) -> Result {
    let root = PathBuf::from(i.required("project_path")?);
    let write = i.route.ends_with("/add") || i.route.ends_with("/remove");
    if !root.is_absolute()
        || (write
            && (!cfg!(windows)
                || !db.writable()
                || env::var_os("CHATCODER_IDEA_ROOT")
                    .map(PathBuf::from)
                    .as_ref()
                    != Some(&root)
                || env::var_os("CHATCODER_IDEA_DATABASE")
                    .map(PathBuf::from)
                    .as_ref()
                    != Some(&db.path)
                || db.path.starts_with(&root)))
    {
        return Err(denied());
    }
    let paths = [files::display(&root), files::plain(&root)];
    let active = db
        .run(false, move |c| {
            Ok(c.query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE archived=0 AND path IN (?,?))",
                paths,
                |r| r.get::<_, bool>(0),
            )?)
        })
        .await?;
    if !active {
        return Err(denied());
    }
    let slots = tokio::time::timeout(
        Duration::from_millis(1200),
        SLOTS.acquire_many(if write { 4 } else { 1 }),
    )
    .await
    .map_err(|_| fail(503, "IDEA 工程操作排队超时"))?
    .map_err(|_| fail(503, "服务正在关闭"))?;
    tokio::task::spawn_blocking(move || {
        let _guard = slots;
        if !worktree_guard::local(&root, true) {
            return Err(denied());
        }
        let canonical = root.canonicalize().map_err(|_| denied())?;
        operate(&canonical, &i, write)
    })
    .await
    .map_err(|_| fail(500, "IDEA 元数据操作中断"))?
}

fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    let f = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(denied()),
    };
    let metadata = f.metadata().map_err(|_| denied())?;
    if !metadata.is_file() {
        return Err(denied());
    }
    if metadata.len() > MAX {
        return Err(fail(413, "工程文件超出 4 MiB 上限"));
    }
    let mut buf = Vec::with_capacity(metadata.len() as usize);
    f.take(MAX + 1)
        .read_to_end(&mut buf)
        .map_err(|_| denied())?;
    if buf.len() as u64 != metadata.len() {
        return Err(fail(409, "文件正在改变，请重试"));
    }
    Ok(Some(buf))
}
fn list_error(reason: &str, writing: bool) -> V {
    if writing {
        json!({"ok":false,"error":reason})
    } else {
        json!({"ok":true,"available":false,"reason":reason,"breakpoints":[]})
    }
}
fn parse(text: &str) -> Option<Document<'_>> {
    Document::parse_with_options(
        text,
        ParsingOptions {
            nodes_limit: 100_000,
            ..Default::default()
        },
    )
    .ok()
    .filter(|d| d.root_element().has_tag_name("project"))
}
fn operate(root: &Path, i: &Input, write: bool) -> Result {
    let locate = i.route.ends_with("/method-at-line");
    let (file, line) = if locate || write {
        let file = i.required("file")?.replace('\\', "/");
        let line = i
            .number("line")?
            .ok_or_else(|| invalid("body", "line", "missing", i.body.clone()))?;
        i.boolean("sync_idea")?;
        if file.len() > 1024 || file.starts_with('/') || file.contains("$PROJECT_DIR$") {
            return Err(denied());
        }
        let path = entries::resolve(root, &file)?;
        if locate {
            if !file.to_ascii_lowercase().ends_with(".java") {
                return Err(denied());
            }
            let Some(bytes) = read(&path)? else {
                return Ok(json!({"ok":false,"error":format!("源文件不存在：{file}")}));
            };
            return java::locate(&String::from_utf8_lossy(&bytes), line);
        }
        if line < 1 {
            return Err(fail(422, "断点行号必须大于 0"));
        }
        (file, line)
    } else {
        (String::new(), 0)
    };
    let ws = entries::resolve(root, FILE)?;
    let Some(old) = read(&ws)? else {
        let suffix = if i.route.ends_with("/add") {
            "（请先在 IDEA 中打开过该工程）"
        } else {
            ""
        };
        return Ok(list_error(&format!("未找到 {FILE}{suffix}"), write));
    };
    let Some(doc) = std::str::from_utf8(&old).ok().and_then(parse) else {
        return Ok(list_error("无法解析 .idea/workspace.xml", write));
    };
    let points = collect(&doc)?;
    if !write {
        let results: Vec<_> = points
            .into_iter()
            .map(|bp| {
                let (rel, ln) = location(root, bp);
                let suspend = bp
                    .attribute("suspend")
                    .filter(|s| !s.is_empty())
                    .unwrap_or("ALL");
                json!({"id":format!("idea:{rel}:{ln}"),"file":rel,"line":(ln!=0).then_some(ln),
                "enabled":bp.attribute("enabled")!=Some("false"),"suspend":suspend,"source":"idea"})
            })
            .collect();
        return Ok(json!({"ok":true,"available":true,"breakpoints":results,
            "path":files::plain(&ws),"count":results.len()}));
    }
    let mut matches = points
        .into_iter()
        .filter(|&p| {
            let (rel, ln) = location(root, p);
            line == ln && rel == file
        })
        .map(|p| p.range())
        .collect::<Vec<_>>();
    let mut xml = doc.input_text().to_owned();
    let mut answer = if i.route.ends_with("/add") {
        if !matches.is_empty() {
            return Ok(
                json!({"ok":true,"added":false,"duplicated":true,"warning":NOTICE,
                    "breakpoint":{"file":file,"line":line}}),
            );
        }
        insert(&doc, &mut xml, &file, line)?;
        json!({"ok":true,"added":true,"breakpoint":{"file":file,"line":line},"warning":NOTICE})
    } else {
        if matches.is_empty() {
            return Ok(json!({"ok":true,"removed":0,"message":"IDEA 中未找到该断点"}));
        }
        let n = matches.len();
        // 倒序一次拼接，避免每删一条都移动剩余全部内容。
        matches.reverse();
        let mut edited = String::with_capacity(xml.len());
        let mut at = 0;
        while let Some(span) = matches.pop() {
            edited.push_str(&xml[at..span.start]);
            at = span.end;
        }
        edited.push_str(&xml[at..]);
        xml = edited;
        json!({"ok":true,"removed":n,"warning":"已从 IDEA 配置移除，需重启 IDEA 后生效；运行期写入可能被 IDEA 覆盖"})
    };
    if xml.len() as u64 > MAX || parse(&xml).is_none() {
        return Err(fail(409, "修改后配置无法安全保存"));
    }
    let backup = disk::publish(root, &old, xml.as_bytes())?;
    answer["backup"] = V::String(files::plain(&backup));
    Ok(answer)
}

fn location(root: &Path, node: Node<'_, '_>) -> (String, i64) {
    let url = node.attribute("url").unwrap_or("").replace('\\', "/");
    let path = url
        .strip_prefix("file://$PROJECT_DIR$/")
        .or_else(|| url.strip_prefix("$PROJECT_DIR$/"))
        .or_else(|| {
            url.strip_prefix("file:///")
                .and_then(|p| Path::new(p).strip_prefix(files::plain(root)).ok()?.to_str())
        })
        .unwrap_or(&url);
    (
        path.trim_start_matches('/').to_owned(),
        node.attribute("line")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
    )
}
fn stage(p: Node<'_, '_>, tag: &str) -> bool {
    p.has_tag_name(tag) && (tag != "component" || p.attribute("name") == Some("XDebuggerManager"))
}
fn collect<'a, 'b>(doc: &'a Document<'b>) -> Result<Vec<Node<'a, 'b>>> {
    let mut frontier = vec![doc.root_element()];
    for tag in [
        "component",
        "breakpoint-manager",
        "breakpoints",
        "line-breakpoint",
    ] {
        frontier = frontier
            .into_iter()
            .flat_map(|n| n.children())
            .filter(|&n| stage(n, tag))
            .collect();
        if frontier.len() > 8192 {
            return Err(fail(413, "断点配置数超过限制"));
        }
    }
    Ok(frontier)
}
fn insert(doc: &Document<'_>, xml: &mut String, file: &str, line: i64) -> Result<()> {
    let mut node = doc.root_element();
    let mut prefix = String::new();
    let mut suffix = String::new();
    for (tag, open) in [
        ("component", "<component name=\"XDebuggerManager\">"),
        ("breakpoint-manager", "<breakpoint-manager>"),
        ("breakpoints", "<breakpoints>"),
    ] {
        if prefix.is_empty()
            && let Some(child) = node.children().find(|&n| stage(n, tag))
        {
            node = child;
        } else {
            prefix.push_str(open);
            suffix = format!("</{tag}>{suffix}");
        }
    }
    let file = file
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let new = format!(
        "{prefix}<line-breakpoint enabled=\"true\" url=\"file://$PROJECT_DIR$/{file}\" line=\"{line}\" suspend=\"ALL\"><option name=\"logMessage\" value=\"true\"/></line-breakpoint>{suffix}"
    );
    let range = node.range();
    let text = &xml[range.clone()];
    if text.ends_with("/>") {
        xml.replace_range(
            range.end - 2..range.end,
            &format!(">{new}</{}>", node.tag_name().name()),
        );
    } else {
        let off = text.rfind("</").ok_or_else(denied)?;
        xml.insert_str(range.start + off, &new);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn edit_keeps_non_breakpoint_text() {
        for input in [
            "<project/>",
            "<project><!--ok--><component name='Other'/></project>",
            "<project><component name='XDebuggerManager'><breakpoint-manager><breakpoints /></breakpoint-manager></component></project>",
        ] {
            let mut xml = input.to_owned();
            insert(&parse(input).unwrap(), &mut xml, "src/A&B.java", 9).unwrap();
            let doc = parse(&xml).unwrap();
            let points = collect(&doc).unwrap();
            assert_eq!(points.len(), 1);
            assert_eq!(
                location(Path::new("."), points[0]),
                ("src/A&B.java".to_owned(), 9)
            );
            assert_eq!(input.contains("<!--ok-->"), xml.contains("<!--ok-->"));
        }
    }
    #[test]
    fn malformed_xml_is_not_a_workspace() {
        for data in ["<project>", "<wrong/>", "<!DOCTYPE project><project/>"] {
            assert!(parse(data).is_none());
        }
    }
}
