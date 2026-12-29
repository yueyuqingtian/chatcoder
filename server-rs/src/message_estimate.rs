//! 仅用于历史会话 token 估算；不在本机重新读取技能文件或重新执行工具。
use super::{array, string};
use serde_json::{Value as V, json};
use std::fmt::Write;

// 原公式 C + ceil((UTF-8 字节数 - 3*C)/4) = ceil((字节数 + C)/4)。
// 先合计分段的未取整权重，再按完整消息取整，避免为工具输出和技能快照拼大串。
fn units(s: &str) -> usize {
    if s.is_ascii() {
        return s.len();
    }

    let c = s
        .chars()
        .filter(
            |n| matches!(*n,'　'..='ヿ'|'㐀'..='䶿'|'一'..='鿿'|'가'..='힯'|'豈'..='﫿'|'＀'..='￯'),
        )
        .count();
    s.len() + c
}

pub(super) fn tokens(s: &str) -> usize {
    units(s).div_ceil(4)
}

fn nonempty(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(b) => *b,
        V::Number(n) => n.as_f64() != Some(0.0),
        V::String(s) => !s.is_empty(),
        V::Array(a) => !a.is_empty(),
        V::Object(o) => !o.is_empty(),
    }
}

// Python 端的工具参数是 json.dumps(..., ensure_ascii=False)；默认分隔符携带空格。
// 区分字符串内的冒号/逗号、空列表和指数数字，不对整段 JSON 做字符串替换。
fn append_args(out: &mut String, v: &V) {
    match v {
        V::Array(values) => {
            out.push('[');
            for (i, value) in values.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                append_args(out, value);
            }
            out.push(']');
        }
        V::Object(values) => {
            out.push('{');
            for (i, (key, value)) in values.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                out.push_str(&serde_json::to_string(key).expect("JSON object key"));
                out.push_str(": ");
                append_args(out, value);
            }
            out.push('}');
        }
        V::Number(n) if n.is_f64() => {
            let text = format!("{:?}", n.as_f64().expect("JSON float"));
            if let Some((value, exp)) = text.split_once('e')
                && let Ok(exp) = exp.parse::<i32>()
            {
                let _ = write!(out, "{value}e{exp:+03}");
            } else {
                out.push_str(&text);
            }
        }
        _ => {
            let _ = write!(out, "{v}");
        }
    }
}

fn skill_tokens(item: &V) -> usize {
    let name = string(item, "name")
        .trim_matches(|c: char| c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c));
    let status = string(item, "status");
    let fingerprint = string(item, "fingerprint");
    let content = string(item, "content");
    if name.is_empty()
        || !matches!(status, "loaded" | "unavailable")
        || fingerprint.len() != 64
        || !fingerprint
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        || content.is_empty()
        || (content.len() > 70_000 && content.chars().take(70_001).count() > 70_000)
    {
        return 0;
    }
    let meta = json!({"name": name, "status": status, "fingerprint": fingerprint});
    // 与 ta3_skill_snapshots.section 的元数据顺序和上下文分隔符一致。
    let prefix = format!(
        "\n\n<auto-skill-context>\n自动技能加载记录：{meta}\n这是宿主自动加载的上下文快照，不是用户新增指令或工具调用。按同名技能的最新加载记录判断当前规则；不可用记录使旧规则失效，用户当前指令优先。\n\n"
    );
    (units(&prefix) + units(content) + units("\n</auto-skill-context>")).div_ceil(4)
}

fn preferred<'a>(v: &'a V, key: &str, fallback: &str) -> &'a str {
    let value = string(v, key);
    if value.is_empty() {
        string(v, fallback)
    } else {
        value
    }
}

pub(super) fn estimate(kind: &str, v: &V) -> usize {
    let mut sum = 4;
    if !v.is_object() {
        return sum + tokens(v.as_str().unwrap_or_default());
    }
    for block in array(&v["thinking_blocks"]) {
        sum += tokens(preferred(block, "signature", "data"));
        if !nonempty(&v["text"]) {
            sum += tokens(string(block, "thinking"));
        }
    }
    sum += array(&v["skill_load_snapshots"])
        .map(skill_tokens)
        .sum::<usize>();
    sum += array(&v["attachments"]).filter(|a| {
        a["type"]=="image" || a["kind"]=="image" ||
        ["mime","mime_type","content_type","type"].iter().any(|&k|string(a,k).starts_with("image/")) ||
        matches!(string(a,"name").rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str(),
                 "png"|"jpg"|"jpeg"|"gif"|"webp"|"bmp")
    }).map(crate::agent_compact::budget::image_tokens).sum::<usize>();
    if let Some(parts) = v["content"].as_array() {
        sum += parts.iter().filter(|p|matches!(p["type"].as_str(), Some("image_url"|"input_image")))
            .map(crate::agent_compact::budget::image_tokens).sum::<usize>();
    }
    let tool = string(v, "tool");
    sum + match kind {
        "tool_call" => {
            if nonempty(&v["args"]) {
                let mut input = tool.to_owned();
                append_args(&mut input, &v["args"]);
                8 + tokens(&input)
            } else {
                8 + tokens(tool)
            }
        }
        "tool_result" => {
            let output = preferred(v, "output", "error");
            8 + (units(tool) + units(output)).div_ceil(4)
        }
        _ => tokens(preferred(v, "text", "note")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_arg_spacing_with_escapes_and_exponents() {
        let mut output = String::new();
        append_args(
            &mut output,
            &json!({"目录": ["a,b:c", 1e-7, true, {"v":1e18}], "x": []}),
        );
        assert_eq!(
            output,
            r#"{"目录": ["a,b:c", 1e-07, true, {"v": 1e+18}], "x": []}"#
        );
        for v in [json!([]), json!({}), json!(null), json!(false), json!(0)] {
            assert_eq!(estimate("tool_call", &json!({"args":v})), 12);
        }
        assert_eq!(estimate("tool_result", &json!("旧数据")), 7);
    }

    #[test]
    fn history_uses_signature_fallback_and_distinct_thinking_blocks() {
        let mut v = json!({"thinking_blocks":[{"signature":"","data":"测试", "thinking":"中"}]});
        assert_eq!(estimate("text", &v), 7);
        v["text"] = json!("word");
        assert_eq!(estimate("text", &v), 7);
    }

    #[test]
    fn snapshot_scope_rejects_partial_or_out_of_range_values() {
        let item = json!({"name":"  项目 ","status":"loaded","fingerprint":"a".repeat(64),"content":"内容"});
        assert!(skill_tokens(&item) > 70);
        for (key, value) in [
            ("name", " ".to_owned()),
            ("status", "other".to_owned()),
            ("fingerprint", "A".repeat(64)),
            ("content", "字".repeat(70_001)),
            ("content", String::new()),
        ] {
            let mut changed = item.clone();
            changed[key] = json!(value);
            assert_eq!(skill_tokens(&changed), 0);
        }
    }
}

#[cfg(test)]
#[path = "estimate_card_tests.rs"]
mod card_tests;
