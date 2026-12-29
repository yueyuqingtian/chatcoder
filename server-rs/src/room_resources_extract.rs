//! plan-ui08-1 协作资源安全校验与会话摘要提取辅助模块（从 room_resources.rs 拆分）。
use super::*;

pub(crate) fn safe_mcp_endpoint(row: &V) -> Option<(String, String)> {
    let command = row["command"].as_str().unwrap_or("");
    let args = row["args"].as_str().unwrap_or("");
    let env_raw = row["env"].as_str().unwrap_or("");
    let url_raw = row["url"].as_str().unwrap_or("").trim();
    let transport = row["transport"].as_str().unwrap_or("").trim().to_ascii_lowercase();
    if !command.is_empty() || (!args.is_empty() && args != "[]") || (!env_raw.is_empty() && env_raw != "{}") || url_raw.is_empty() {
        return None;
    }
    if !matches!(transport.as_str(), "sse" | "http" | "streamable-http" | "streamable_http") {
        return None;
    }
    let meta = row["meta"].as_str().unwrap_or("");
    static AUTH_META: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)auth|header|token|secret|credential|password|api[_-]?key|env").unwrap()
    });
    if AUTH_META.is_match(meta) {
        return None;
    }
    let url = reqwest::Url::parse(url_raw).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.port(), None | Some(443))
    {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    static HOST_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:[a-z0-9-]+\.)+[a-z]{2,}$").unwrap());
    if !HOST_RE.is_match(&host)
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host.ends_with(".internal")
        || host.ends_with(".lan")
    {
        return None;
    }
    let path = url.path();
    if !matches!(path, "/mcp" | "/mcp/" | "/sse" | "/sse/") {
        return None;
    }
    let kind = if path.starts_with("/mcp") { "http" } else { "sse" };
    Some((kind.to_owned(), format!("https://{host}{path}")))
}

pub(super) fn read_skill_text(name: &str, content: &str, path_raw: &str) -> Result<String> {
    let mut value = content.trim().to_owned();
    if value.is_empty() && !path_raw.trim().is_empty() {
        let p = Path::new(path_raw.trim());
        let is_skill_md = p
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("skill.md"));
        if p.is_absolute()
            && is_skill_md
            && !path_raw.starts_with("\\\\")
            && !path_raw.starts_with("//")
            && check_no_link(p, false).is_ok()
        {
            if let Ok(mut f) = fs::File::open(p) {
                let mut buf = String::new();
                if f.by_ref().take((SKILL_MAX * 4) as u64 + 16).read_to_string(&mut buf).is_ok() {
                    value = buf.trim_start_matches('\u{feff}').trim().to_owned();
                }
            }
        }
    }
    if value.is_empty() || value.chars().count() > SKILL_MAX || has_private_marker(&value) {
        return Err(fail(
            422,
            format!("技能「{name}」正文不可用、过长或含敏感字段，无法转交"),
        ));
    }
    Ok(value)
}

pub(super) fn resolve_project_ref(root: &Path, name: &str) -> Result<ProjectRef> {
    if name.is_empty()
        || name.len() > 4096
        || name.chars().any(|c| (c as u32) < 32)
        || name.starts_with('\\')
        || name.starts_with("//")
    {
        return Err(fail(422, "无效的项目路径"));
    }
    let rel = Path::new(name);
    if rel.is_absolute() || rel.components().any(|c| matches!(c, Component::ParentDir | Component::Prefix(_) | Component::RootDir)) {
        return Err(fail(422, "只能引用本项目内的文件或目录"));
    }
    let joined = root.join(rel);
    let resolved = joined
        .canonicalize()
        .map_err(|_| fail(422, "引用路径已失效或位于项目外，请重新选择"))?;
    let root_norm = root
        .canonicalize()
        .map_err(|_| fail(409, "项目目录不可用"))?;
    if !resolved.starts_with(&root_norm) || (!resolved.is_file() && !resolved.is_dir()) {
        return Err(fail(422, "引用路径已失效或位于项目外，请重新选择"));
    }
    let rel_norm = resolved
        .strip_prefix(&root_norm)
        .map_err(|_| fail(422, "引用路径位于项目外"))?
        .to_string_lossy()
        .replace('\\', "/");
    let display = resolved
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&rel_norm)
        .to_owned();
    Ok(ProjectRef {
        rel_path: rel_norm,
        name: display,
        is_dir: resolved.is_dir(),
        abs_path: resolved,
    })
}

pub(super) fn resolve_upload_ref(root: &Path, item: &V) -> Result<UploadedFile> {
    let fid = item["file_id"].as_str().unwrap_or("").trim();
    let filename = item["filename"].as_str().unwrap_or("").trim();
    if !hex16(fid) || !transfers::valid(filename) || filename.starts_with('.') {
        return Err(fail(422, "附件引用无效，请重新上传"));
    }
    let dir = root.join(fid);
    check_no_link(&dir, true)?;
    let target = dir.join(filename);
    check_no_link(&target, false)?;
    let root_norm = root.canonicalize().map_err(|_| fail(409, "上传目录不可用"))?;
    let target_norm = target
        .canonicalize()
        .map_err(|_| fail(422, "附件已失效，请重新上传"))?;
    if !target_norm.starts_with(&root_norm) {
        return Err(fail(422, "附件路径越界，已拒绝"));
    }
    let meta = fs::metadata(&target_norm).map_err(|_| fail(422, "无法读取附件"))?;
    if meta.len() > MAX_MEDIA_BYTES as u64 {
        return Err(fail(413, "单个附件不能超过 10 MiB"));
    }
    let mime = item["mime_type"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            mime_guess::from_path(&target_norm)
                .first_raw()
                .unwrap_or("application/octet-stream")
                .to_owned()
        });
    let rel_path = format!("{fid}/{filename}");
    let public = json!({
        "file_id": fid,
        "filename": filename,
        "path": rel_path,
        "url": format!("/api/uploads/{fid}/{}", percent_encoding::utf8_percent_encode(filename, percent_encoding::NON_ALPHANUMERIC)),
        "size": meta.len(),
        "mime_type": mime,
        "type": if is_raster_image(filename) { "image" } else if is_audio(filename) { "audio" } else if is_text_readable(filename) { "text" } else { "file" },
    });
    Ok(UploadedFile {
        meta: public,
        abs_path: target_norm,
        filename: filename.to_owned(),
        mime_type: mime,
    })
}

pub(super) fn chat_digest(c: &Connection, sid: i64, max_chars: usize) -> Result<String> {
    let items = rows(
        c,
        r#"SELECT m.sender_type, m.msg_type, m.content
           FROM messages m
           WHERE m.session_id=?1 AND m.thread_id IS NULL AND m.deleted=0
             AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back')
             AND m.sender_type IN ('user','agent') AND m.msg_type IN ('text','summary')
           ORDER BY m.id ASC"#,
        [sid],
    )?;
    if items.is_empty() {
        return Ok("（该会话暂无公开对话记录）".into());
    }
    let picked: Vec<&V> = if items.len() <= 14 {
        items.iter().collect()
    } else {
        items
            .iter()
            .take(2)
            .chain(items.iter().skip(items.len() - 12))
            .collect()
    };
    let mut lines = Vec::new();
    let mut used = 0usize;
    for msg in picked {
        let raw_content = msg["content"].as_str().unwrap_or("");
        let parsed: V = serde_json::from_str(raw_content).unwrap_or(V::Null);
        let text = parsed["text"].as_str().unwrap_or("").trim();
        if text.is_empty() {
            continue;
        }
        let clean = redact_secrets(text);
        let (snippet, clipped) = clip_chars(&clean, 990);
        let role = if msg["sender_type"] == "user" {
            "用户"
        } else if msg["msg_type"] == "summary" {
            "摘要"
        } else {
            "助手"
        };
        let entry = if clipped {
            format!("[{role}] {snippet}…（已截断）")
        } else {
            format!("[{role}] {snippet}")
        };
        let len = entry.chars().count();
        if used + len > max_chars {
            let rem = max_chars.saturating_sub(used + 16);
            if rem > 60 {
                let (part, _) = clip_chars(&entry, rem);
                lines.push(format!("{part}…（已截断）"));
            }
            break;
        }
        lines.push(entry);
        used += len + 1;
    }
    Ok(if lines.is_empty() {
        "（该会话暂无公开文本记录）".into()
    } else {
        lines.join("\n")
    })
}

pub(super) fn room_digest(c: &Connection, rid: i64, max_chars: usize) -> Result<String> {
    let mut items = rows(
        c,
        r#"SELECT id, prompt, jobs AS "jobs#json" FROM collaboration_rounds WHERE room_id=?1 ORDER BY id DESC LIMIT 6"#,
        [rid],
    )?;
    if items.is_empty() {
        return Ok("（该协作会话暂无执行记录）".into());
    }
    items.reverse();
    let mut blocks = Vec::new();
    let mut used = 0usize;
    for r in items {
        let prompt = redact_secrets(r["prompt"].as_str().unwrap_or("").trim());
        let (p_clip, p_more) = clip_chars(&prompt, 490);
        let mut parts = vec![format!(
            "[协作轮 #{} 任务] {}{}",
            id(&r["id"]),
            p_clip,
            if p_more { "…" } else { "" }
        )];
        for j in list(&r["jobs"]) {
            if j["state"] != "done" {
                continue;
            }
            let reply = redact_secrets(j["text"].as_str().unwrap_or("").trim());
            if reply.is_empty() {
                continue;
            }
            let (r_clip, r_more) = clip_chars(&reply, 690);
            let role = j["role_name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| j["agent"].as_str())
                .unwrap_or("成员");
            let mut files: Vec<String> = list(&j["file_changes"])
                .iter()
                .filter_map(|fc| fc["path"].as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                .collect();
            if files.is_empty() {
                files = list(&j["files"])
                    .iter()
                    .filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                    .collect();
            }
            files.truncate(6);
            let note = if files.is_empty() {
                String::new()
            } else {
                format!("（改动：{}）", files.join(", "))
            };
            parts.push(format!(
                "  - {role}{note}：{r_clip}{}",
                if r_more { "…" } else { "" }
            ));
        }
        let block = parts.join("\n");
        let len = block.chars().count();
        if used + len > max_chars {
            let rem = max_chars.saturating_sub(used + 16);
            if rem > 80 {
                let (part, _) = clip_chars(&block, rem);
                blocks.push(format!("{part}…（已截断）"));
            }
            break;
        }
        blocks.push(block);
        used += len + 2;
    }
    Ok(if blocks.is_empty() {
        "（该协作会话暂无已完成回复）".into()
    } else {
        blocks.join("\n\n")
    })
}
