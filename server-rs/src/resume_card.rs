//! 只读协作续接卡：只取最后六轮中指定轮及前两轮，不启动账号切换或外部模型。
use crate::{
    input::{Input, invalid, validation},
    prefix::{id, list},
    store::*,
};
use std::collections::HashSet;

fn field<'a>(v: &'a V, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn name(v: &V) -> &str {
    match field(v, "agent") {
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "chatcoder" => "ChatCoder",
        other => other,
    }
}
fn preview(v: &V, n: usize) -> String {
    if v.is_null() {
        return String::new();
    }
    if v.is_string() {
        return crate::rooms::clip(v, n);
    }
    crate::rooms::clip(
        &V::String(serde_json::to_string_pretty(v).unwrap_or_default()),
        n,
    )
}

fn prior(round: &V) -> String {
    let replies = list(&round["jobs"])
        .iter()
        .filter(|j| !j["text"].is_null() && j["text"] != "")
        .map(|j| {
            format!(
                "{}({})：{}",
                name(j),
                field(j, "state"),
                preview(&j["text"], 240)
            )
        })
        .collect::<Vec<_>>();
    let suffix = if replies.is_empty() {
        "无文本产出".to_owned()
    } else {
        replies.join("；")
    };
    format!(
        "- 历史轮 #{}（{}）：{suffix}",
        id(&round["id"]),
        preview(&round["prompt"], 200)
    )
}

fn progress(target: &V, agent: &str, parts: &mut Vec<String>) {
    let steps = list(&target["plan"]["steps"]);
    if !steps.is_empty() {
        let lines = steps
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let status = s["status"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("pending");
                let role = s["role_name"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| field(s, "role_key"));
                format!(
                    "{}. [{status}] {}（{role} · {}）",
                    i + 1,
                    field(s, "title"),
                    name(s)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        parts.push(format!("协作执行计划进度：\n{lines}"));
    }
    let mut done = Vec::new();
    let mut pending = Vec::new();
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for j in list(&target["jobs"]) {
        if paths.len() < 24 {
            for path in list(&j["file_changes"])
                .iter()
                .map(|f| &f["path"])
                .chain(list(&j["files"]))
                .filter_map(V::as_str)
                .filter(|p| !p.is_empty())
            {
                if seen.insert(path) {
                    paths.push(format!("- {path}"))
                }
                if paths.len() >= 24 {
                    break;
                }
            }
        }
        let label = match field(j, "role_name") {
            "" => name(j).into(),
            role => format!("{}（{role}）", name(j)),
        };
        let status = field(j, "state");
        if status == "done" {
            done.push(format!("- {label} 已完成：{}", preview(&j["text"], 600)));
        } else if field(j, "agent") == agent || matches!(status, "failed" | "stopped" | "queued") {
            let mut detail = format!("已执行 {} 次工具", list(&j["tools"]).len());
            let err = preview(&j["error"], 200);
            let partial = preview(&j["text"], 500);
            if !err.is_empty() {
                detail.push_str(&format!("，中断原因：{err}"))
            }
            if !partial.is_empty() {
                detail.push_str(&format!("\n  已产出内容：{partial}"))
            }
            pending.push(format!("- {label}（状态：{status}）：{detail}"));
        }
    }
    for (label, notes) in [
        ("本轮已完成阶段", done),
        ("工作区已涉及文件", paths),
        ("中断位置与待续接情况", pending),
    ] {
        if !notes.is_empty() {
            parts.push(format!("{label}：\n{}", notes.join("\n")))
        }
    }
}

pub fn read(c: &Connection, i: &Input, n: i64) -> Result {
    let agent = i
        .query
        .get("agent")
        .ok_or_else(|| invalid("query", "agent", "missing", V::Null))?;
    if !matches!(agent.as_str(), "codex" | "antigravity") {
        let expected = "'codex' or 'antigravity'";
        return Err(validation(
            "query",
            "agent",
            json!(agent),
            "literal_error",
            format!("Input should be {expected}"),
            Some(json!({"expected":expected})),
        ));
    }
    preview_for(c, n, agent, i.int("round_id")?)
}
pub(crate) fn preview_for(c: &Connection, n: i64, agent: &str, wanted: Option<i64>) -> Result {
    let context = c
        .query_row(
            "SELECT coalesce(json_extract(contexts,?2),'') FROM collaboration_rooms WHERE id=?1",
            params![n, format!("$.{agent}")],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| fail(404, "找不到会话"))?;
    let mut result = json!({"has_original_context":!context.is_empty(),"context_id":context,
        "round_id":null,"summary":"请继续完成本协作会话中的当前任务。","resume_prompt":"账号已切换，请从上次中断处继续完成上述任务。"});
    // recent 只取整数主键。切片后才回表，既不取 resources 也不解析被跳过的批量工具输出。
    let rounds = rows(
        c,
        r#"
       WITH recent AS MATERIALIZED (SELECT id FROM collaboration_rounds
          WHERE room_id=?1 ORDER BY id DESC LIMIT 6),
       target AS (SELECT max(id) k FROM recent WHERE ?2 IS NULL OR id=?2)
       SELECT r.id, substr(r.prompt,1,1201) AS prompt,
         CASE WHEN octet_length(r.jobs)<=4194304 THEN r.jobs END AS "jobs#json",
         CASE WHEN r.id=t.k AND octet_length(r.plan)<=1048576 THEN r.plan END AS "plan#json",
         (octet_length(r.jobs)>4194304 OR (r.id=t.k AND octet_length(r.plan)>1048576)) AS oversized
       FROM collaboration_rounds r JOIN recent s ON s.id=r.id JOIN target t ON r.id<=t.k ORDER BY r.id DESC LIMIT 3
    "#,
        params![n, wanted],
    )?;
    let Some((target, earlier)) = rounds.split_first() else {
        return Ok(result);
    };
    if rounds
        .iter()
        .any(|r| r["oversized"] == 1 || list(&r["jobs"]).len() > 512)
        || list(&target["plan"]["steps"]).len() > 1024
    {
        return Err(fail(413, "协作历史超过本机预览上限"));
    }
    let mut parts = vec![
        "【任务续接摘要（已切换账号并在新对话中继续）】".to_owned(),
        format!("原始任务：\n{}", preview(&target["prompt"], 1200)),
    ];
    if !earlier.is_empty() {
        parts.push(format!(
            "前期任务与背景：\n{}",
            earlier
                .iter()
                .rev()
                .map(prior)
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    progress(target, agent, &mut parts);
    parts.push("续接要求：\n请先快速核实当前工作区已落盘的文件状态，避免重复已完成的工作，接着从中断处完成剩余开发、验证并汇总最终结果。".into());
    if parts.iter().map(String::len).sum::<usize>() > 1024 * 1024 {
        return Err(fail(413, "续接摘要超过本机预览上限"));
    }
    result["round_id"] = target["id"].clone();
    result["summary"] = V::String(parts.join("\n\n"));
    result["resume_prompt"] = json!("账号已切换，请核实当前状态并从上次中断处继续完成上述任务。");
    Ok(result)
}
