//! Query projection only. Never modify persisted user text, rotate credentials or grant file access.
use crate::store::*;
use std::path::Path;

/// One *estimated* message, using the same UTF-8/CJK counting and framing as the usage UI.
pub(crate) fn text(s:&str)->usize{
    crate::messages::estimate_text(s)
}


// plan-core4-1228：分辨率优先，未携带尺寸的多模态附件按体积分档，不解码或重复复制帧。
pub(crate) fn image_tokens(part: &V) -> usize {
    let image = &part["image_url"];
    let dimension = |key: &str| part[key].as_u64().or_else(|| image[key].as_u64())
        .filter(|&v| v > 0).map(|v| v.min(32_768).div_ceil(512) as usize);
    if let (Some(w), Some(h)) = (dimension("width"), dimension("height")) {
        return w * h * 170 + 85;
    }
    let url = image["url"].as_str().or_else(|| image.as_str()).or_else(|| part["url"].as_str());
    let bytes = part["size"].as_u64().or_else(|| part["bytes"].as_u64()).or_else(|| {
        url.filter(|v|v.starts_with("data:image/")).and_then(|v|v.split_once(','))
            .map(|(_,data)| (data.len() / 4 * 3) as u64)
    });
    match bytes {
        Some(1..=32_768) => 765,
        Some(524_289..=2_097_152) => 1_615,
        Some(2_097_153..) => 2_125,
        _ => 1_280,
    }
}

// plan-core4-1228：发起、步前与占用环共用本轮主代理的模型，闲置时回到会话选项。
pub(crate) fn resolve_session_window(c: &Connection, sid: i64, aid: Option<i64>) -> Result<usize> {
    let selected: Option<i64> = c.query_row(
        "SELECT coalesce((SELECT m.context_window FROM agents a JOIN models m ON m.id=a.model_id
            WHERE a.session_id=s.id AND a.kind='main' AND
            ((?2 IS NOT NULL AND a.id=?2) OR (?2 IS NULL AND a.status='running'))
            ORDER BY a.id DESC LIMIT 1), sm.context_window)
         FROM sessions s LEFT JOIN models sm ON sm.id=s.model_id WHERE s.id=?1",
        params![sid,aid], |r|r.get(0),
    ).optional()?.ok_or_else(||fail(404,"会话不存在"))?;
    Ok(window(selected))
}

/// Counts text and schema projections. Image tokenization and actual tokenizer-specific overhead
/// are only known to the provider; never report this estimate as measured usage.
pub(crate) fn row_cost(row:&V)->usize{
    let mut cost=4usize;
    for (key,value) in row.as_object().into_iter().flatten(){
        if key=="role"{continue;}
        if key=="content"&&value.is_array(){
            for part in value.as_array().into_iter().flatten(){
                if part["type"]=="image_url"||part["type"]=="input_image"{cost=cost.saturating_add(image_tokens(part));continue;}
                cost=cost.saturating_add(part["text"].as_str().map(text).unwrap_or_else(||text(&part.to_string())));
            }
        }else{cost=cost.saturating_add(value.as_str().map(text).unwrap_or_else(||text(&value.to_string())).saturating_sub(4));}
    }
    cost
}
// plan-ctx26-1 模型声明的窗口同时用于占用环、压缩和派发，避免大窗口在半程被拒绝。
pub(crate) fn window(configured: Option<i64>) -> usize {
    configured.filter(|&n| n > 0)
        .or_else(|| std::env::var("DEFAULT_CONTEXT_WINDOW").ok()?.parse().ok().filter(|&n| n > 0))
        .unwrap_or(65536) as usize
}

pub(crate) fn threshold(window: usize, ratio: f64) -> usize {
    // 设置按整数百分比保存，浮点乘积向上取整可能让恰好达标的请求多等一个令牌。
    ((window as u128 * (ratio * 100.).round() as u128).div_ceil(100)) as usize
}

pub(crate) fn request_cost(req:&V)->usize{
    let base=["tools","tool_choice","response_format"].iter().filter_map(|k|req.get(*k))
        .fold(4usize,|a,v|a.saturating_add(text(&v.to_string())));
    req["messages"].as_array().into_iter().flatten().fold(base,|a,r|a.saturating_add(row_cost(r)))
}
pub(crate) fn check_outbound(req:&V,window:usize)->Result<()>{
    check_size(request_cost(req), window)
}

fn check_size(size: usize, window: usize) -> Result<()> {
    if window > 0 && size > window {
        return Err(fail(413,format!("本轮请求估算约 {size} tokens，超过模型窗口 {window} tokens（含系统提示和工具）。未截断本轮或发送，请缩小输入或工具范围。")));
    }
    Ok(())
}
// plan-ctx26-1 只改出站副本，保留最新调用批次、调用身份和数据库原文。
pub(crate) fn compact_tool_history(messages: &mut [V], emergency: bool) -> usize {
    let Some(last) = messages
        .iter()
        .rposition(|m| m["role"] == "assistant" && m["tool_calls"].is_array())
    else {
        return 0;
    };
    let mut changed = 0;
    for m in &mut messages[..last] {
        if m["role"] != "tool" {
            continue;
        }
        let Some(body) = m["content"].as_str() else {
            continue;
        };
        if emergency {
            if body.len() > 600 && !body.contains("[因上下文超窗已自动压缩") {
                let head: String = body.chars().take(120).collect();
                m["content"] = json!(format!("{head}…[因上下文超窗已自动压缩，原长 {} 字节]", body.len()));
                changed += 1;
            }
            continue;
        }
        if body.len() < 2048 || body.contains("[旧工具输出已压缩]") {
            continue;
        }
        let head: String = body.chars().take(360).collect();
        let end: String = body
            .chars()
            .rev()
            .take(120)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        m["content"] = json!(format!("{head}\n[旧工具输出已压缩]\n{end}"));
        changed += 1;
    }
    changed
}

pub(crate) fn fit_initial(req: &mut V, window: usize, history: usize) -> Result<usize> {
    prepare(req, window, history, 0, crate::global::limits().compact_ratio).map(|(kept, _)| kept)
}

// plan-ctx26-1 工具、引用、系统提醒全部装配后再判断，避免上一笔用量未覆盖新结果。
pub(crate) fn prepare(
    req: &mut V, window: usize, history: usize, last_input: usize, ratio: f64,
) -> Result<(usize, usize)> {
    let mut size = request_cost(req);
    let rows = req["messages"].as_array_mut().ok_or_else(|| fail(422, "上下文序列无效"))?;
    let start = rows.iter().take_while(|r| r["role"] == "system").count();
    if start.saturating_add(history) >= rows.len() {
        return Err(fail(409, "无法核对可省略的历史范围"));
    }
    if window == 0 { return Ok((history, 0)); }
    let changed = if size.max(last_input) >= threshold(window, ratio) {
        compact_tool_history(rows, false)
    } else { 0 };
    if changed > 0 { size = request_cost(req); }
    if size <= window { return Ok((history, changed)); }
    let rows = req["messages"].as_array_mut().unwrap();
    let prefix = &rows[start..start+history];
    let mut drop = 0;
    while drop < history && (size > window || prefix[drop]["role"] == "tool") {
        size = size.saturating_sub(row_cost(&prefix[drop]));
        drop += 1;
    }
    check_size(size, window)?;
    rows.drain(start..start+drop);
    Ok((history-drop, changed))
}

// plan-ctx26-1 上游分词仍可能超窗，只允许继续移除已核实的历史，不能截断本轮。
pub(crate) fn halve_history(rows: &mut Vec<V>, history: usize) -> usize {
    let start = rows.iter().take_while(|m| m["role"] == "system").count();
    if history == 0 || start.saturating_add(history) >= rows.len() { return 0; }
    let mut drop = history.div_ceil(2);
    while drop < history && rows[start+drop]["role"] == "tool" { drop += 1; }
    rows.drain(start..start+drop);
    drop
}

/// 本次请求中不可压缩的固定开销估算（system/developer 消息 + tools schema），
/// 与老版 `estimate_fixed_overhead_tokens + estimate_tools_tokens` 同口径。
pub(crate) fn fixed_overhead(req: &V) -> i64 {
    let system = req["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| matches!(m["role"].as_str(), Some("system" | "developer")))
        .fold(0usize, |a, m| a.saturating_add(row_cost(m)));
    let tools = req
        .get("tools")
        .filter(|v| !v.is_null())
        .map(|v| text(&v.to_string()))
        .unwrap_or(0);
    system.saturating_add(tools) as i64
}

/// 把最近一次请求实测到的固定开销写入会话 shared_context，
/// 供占用环 est 回退与压缩/恢复后的估算保持同一口径。
pub(crate) fn record_fixed_overhead(c: &Connection, sid: i64, tokens: i64) -> Result<()> {
    c.execute(
        "UPDATE sessions SET shared_context=json_set(CASE WHEN json_valid(shared_context) THEN shared_context ELSE '{}' END,'$.fixed_overhead_tokens',?) WHERE id=?",
        params![tokens.max(0), sid],
    )?;
    Ok(())
}

/// Stable line numbering for read-only tool output. Redaction is visible, not a zero-width disguise.
/// Source storage remains unchanged; this is defense in depth, not permission to relay arbitrary files.
pub(crate) fn safe_lines(s:&str)->String{
    let mut pem=false;let mut lines=Vec::new();
    for line in s.lines(){
        let lower=line.to_ascii_lowercase();
        if lower.contains("-----begin ")&&lower.contains("private key-----"){pem=true;}
        let sensitive=pem||["authorization:","authorization=","bearer ","api_key","apikey","api-key","access_token","refresh_token",
            "client_secret","private_key","password","passwd","secret=","secret:","secret =","cookie:","set-cookie:","sk-","ghp_","github_pat_","xoxb-","akia"].iter().any(|s|lower.contains(s));
        lines.push(if sensitive{"[可能的凭据已隐藏]"}else{line});
        if pem&&lower.contains("-----end ")&&lower.contains("private key-----"){pem=false;}
    }
    lines.join("\n")
}

#[cfg(windows)]
pub(crate) fn project_rule(root:&Path,name:&str)->Option<String>{
    use std::{fs::OpenOptions,io::Read,os::windows::{fs::{OpenOptionsExt,MetadataExt},io::AsRawHandle}};
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION,GetFileInformationByHandle,FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_READ,FILE_ATTRIBUTE_REPARSE_POINT,FILE_ATTRIBUTE_OFFLINE};
    if !matches!(name,"AGENTS.md"|"CLAUDE.md"|"CODEBUDDY.md"|"GEMINI.md"|".cursorrules"|".windsurfrules"){return None;}
    let _pin=crate::room_relay_owner::PinnedProjectRoot::open(&crate::files::plain(root))?;
    let file=OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(root.join(name)).ok()?;
    let m=file.metadata().ok()?;let mut info=BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file is an owned handle, retrieved metadata belongs to that same handle.
    if !m.is_file()||m.len()>65536||m.file_attributes()&(FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_OFFLINE)!=0||
        unsafe{GetFileInformationByHandle(file.as_raw_handle(),&mut info)}==0||info.nNumberOfLinks!=1{return None;}
    let mut buf=String::new();file.take(65537).read_to_string(&mut buf).ok()?;
    if buf.len()>65536||buf.contains('\0'){return None;}
    let cleaned=safe_lines(&buf);
    let value=cleaned.trim().chars().take(6000).collect::<String>();(!value.is_empty()).then_some(value)
}
// The production target is Windows. Do not follow an unpinned foreign-platform rule automatically.
#[cfg(not(windows))]
pub(crate) fn project_rule(_: &Path,_:&str)->Option<String>{None}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_compaction_keeps_latest_batch_and_call_pairs() {
        let mut req = json!({"messages":[
            {"role":"assistant","tool_calls":[{"id":"a"}]},
            {"role":"tool","tool_call_id":"a","content":"内容".repeat(4000)},
            {"role":"assistant","tool_calls":[{"id":"b"}]},
            {"role":"tool","tool_call_id":"b","content":"保留".repeat(4000)}
        ],"tools":[{"description":"文".repeat(2000)}]});
        let last = req["messages"][3].clone();
        let original = req.clone();
        assert_eq!(prepare(&mut req, 20000, 0, 0, 0.95).unwrap(), (0,0));
        assert_eq!(prepare(&mut req, 20000, 0, 0, 0.90).unwrap(), (0,1));
        assert_eq!(req["messages"][1]["tool_call_id"], "a");
        assert_eq!(req["messages"][3], last);
        assert_eq!(prepare(&mut req, 20000, 0, 19000, 0.95).unwrap(), (0,0));
        let mut over = original.clone();
        assert_eq!(prepare(&mut over, 12000, 0, 500, 0.95).unwrap(), (0,1));
        check_outbound(&over, 12000).unwrap();
        let mut api = original;
        assert_eq!(prepare(&mut api, 20000, 0, 19000, 0.95).unwrap(), (0,1));
    }

    #[test]
    fn overflow_retry_protects_system_and_current_turn() {
        let mut rows = vec![json!({"role":"system"}),json!({"role":"system"}),
            json!({"role":"assistant","tool_calls":[{}]}), json!({"role":"tool"}),
            json!({"role":"user"}),json!({"role":"assistant"}),json!({"role":"tool"})];
        let current = rows[4..].to_vec();
        assert_eq!(halve_history(&mut rows,2),2);
        assert_eq!(halve_history(&mut rows,0),0);
        assert_eq!(&rows[2..], &current);
    }
}
