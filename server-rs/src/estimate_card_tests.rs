//! Character ranges and rounding are part of the public usage estimate.
use super::*;
fn original(s: &str) -> usize {
    let count = s
        .chars()
        .filter(
            |v| matches!(*v,'　'..='ヿ'|'㐀'..='䶿'|'一'..='鿿'|'가'..='힯'|'豈'..='﫿'|'＀'..='￯'),
        )
        .count();
    count + (s.len() - 3 * count).div_ceil(4)
}
#[test]
fn joined_weights_round_only_once() {
    let samples = [
        "",
        "a",
        "bc",
        "xyz",
        "code",
        "🦀",
        "中",
        "한국",
        "カタカナ",
        "ＡＢ",
        "é",
        "e\u{301}",
        "\n",
        "a中📦",
        "㐀䶿鿿가힯豈﫿ヿ　＀￯",
    ];
    for a in samples {
        for b in samples {
            let all = format!("{a}{b}");
            let expected = original(&all);
            assert_eq!(tokens(&all), expected);
            let result = json!({"tool":a,"output":b});
            assert_eq!(estimate("tool_result", &result), expected + 12);
            assert_eq!(
                estimate("tool_call", &json!({"tool":a,"args":{}})),
                original(a) + 12
            );
        }
    }
}
#[test]
fn snapshot_size_and_separator_bytes() {
    for content in [
        "a".repeat(70_001),
        "中".repeat(70_001),
        "🙂".repeat(70_000),
        "A".repeat(70_000),
        "mixed 中文".into(),
    ] {
        let item = json!({"name":" tool ", "status":"loaded","fingerprint":"a".repeat(64),"content":content});
        let meta = json!({"name":"tool","status":"loaded","fingerprint":"a".repeat(64)});
        let source = format!(
            "\n\n<auto-skill-context>\n自动技能加载记录：{meta}\n这是宿主自动加载的上下文快照，不是用户新增指令或工具调用。按同名技能的最新加载记录判断当前规则；不可用记录使旧规则失效，用户当前指令优先。\n\n{content}\n</auto-skill-context>"
        );
        let expected = if content.chars().count() > 70_000 {
            0
        } else {
            original(&source)
        };
        assert_eq!(skill_tokens(&item), expected);
    }
}
