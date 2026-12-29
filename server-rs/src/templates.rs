//! 本地工作流模板：内置只读清单、复制、空白模板、历史另存与删除。
//! 不将历史执行状态带入新模板；本模块不执行或提交计划。
use crate::{
    input::{Input, invalid, validation},
    store::*,
};
use std::sync::OnceLock;

#[path="workflow_template_source.rs"]
pub(crate) mod source_guard;

pub(crate) const SELECT: &str = r#"SELECT key,coalesce(nullif(name,''),key) AS name,description,'user' AS source,enabled AS "enabled#bool",
    coalesce(nullif(graph_json,'null'),'{}') AS "plan#json",updated_at FROM workflow_templates"#;
pub(crate) fn presets() -> &'static [V] {
    static PRESETS: OnceLock<Vec<V>> = OnceLock::new();
    PRESETS.get_or_init(|| {
        serde_json::from_str(include_str!("../assets/workflow-presets.json"))
            .expect("内置工作流预设")
    })
}
fn text<'a>(i: &'a Input, key: &str, limit: usize) -> Result<&'a str> {
    if key == "description" && i.body.get(key).is_none() {
        return Ok("");
    }
    let v = i.required(key)?;
    if key == "name" && v.is_empty() {
        return Err(invalid("body", key, "string_too_short", json!(v)));
    }
    if v.chars().take(limit + 1).count() > limit {
        return Err(validation(
            "body",
            key,
            json!(v),
            "string_too_long",
            format!("String should have at most {limit} characters"),
            Some(json!({"max_length":limit})),
        ));
    }
    Ok(v)
}
fn slug(name: &str) -> String {
    let mut base = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            base.push(c)
        } else if !base.is_empty() && !base.ends_with('-') {
            base.push('-')
        }
    }
    let s = base.trim_end_matches('-');
    if s.is_empty() {
        "template".to_owned()
    } else {
        s.chars().take(28).collect()
    }
}
fn save(c: &Connection, name: &str, desc: &str, plan: &V) -> Result {
    let base = slug(name);
    let name = name.chars().take(80).collect::<String>();
    let desc = desc.chars().take(300).collect::<String>();
    let data = plan.to_string();
    for _ in 0..12 {
        let changed = c.execute(
            "INSERT INTO workflow_templates(key,name,description,graph_json,enabled,updated_at)
           VALUES(?||'-'||lower(hex(randomblob(2))),?,?,?,1,?) ON CONFLICT(key) DO NOTHING",
            params![base, name, desc, data, now(c)?],
        )?;
        if changed == 1 {
            return single(
                rows(c, &format!("{SELECT} WHERE id=?"), [c.last_insert_rowid()])?,
                "模板不存在",
            );
        }
    }
    Err(fail(409, "模板标识冲突，请重试"))
}
fn from_history(mut plan: V) -> V {
    let verify = plan["flows"]
        .as_array()
        .and_then(|rows| rows.last())
        .filter(|f| f["title"] == "集成验收")
        .and_then(|f| f["nodes"].as_array())
        .filter(|rows| rows.len() == 1)
        .and_then(|rows| rows.first())
        .filter(|n| n["key"] == "verify" && n["kind"] == "review");
    if let Some(node) = verify {
        let list = |k: &str| node[k].as_array().cloned().unwrap_or_default();
        let after = json!({"acceptance":list("acceptance"),"commands":list("commands")});
        plan["flows"].as_array_mut().unwrap().pop();
        plan["after"] = after;
    } else if plan.get("after").is_none() {
        plan["after"] = V::Null
    }
    plan
}
pub fn handle(c: &Connection, i: &Input) -> Result {
    if i.method == "GET" {
        let mut list = presets().to_vec();
        list.extend(rows(c, &format!("{SELECT} ORDER BY id DESC"), [])?);
        return Ok(V::Array(list));
    }
    if i.method == "DELETE" {
        if c.execute(
            "DELETE FROM workflow_templates WHERE key=?",
            [&i.ids["key"]],
        )? == 0
        {
            return Err(fail(404, "模板不存在"));
        }
        return Ok(json!({"ok":true}));
    }
    if i.route.ends_with("/copy") {
        let preset = presets()
            .iter()
            .find(|p| p["key"] == i.ids["key"])
            .ok_or_else(|| fail(404, "预设不存在"))?;
        let name = format!("{}（副本）", preset["name"].as_str().unwrap_or_default());
        return save(
            c,
            &name,
            preset["description"].as_str().unwrap_or_default(),
            &preset["plan"],
        );
    }
    if i.route.ends_with("/template") {
        let name = text(i, "name", 80)?;
        let desc = text(i, "description", 300)?;
        let row = single(
            rows(
                c,
                r#"SELECT graph_json AS "graph#json" FROM workflow_runs WHERE id=? AND kind='program'"#,
                [i.id("program_id")?],
            )?,
            "工作流不存在",
        )?;
        if row["graph"].as_object().is_none_or(|v| v.is_empty()) {
            return Err(fail(409, "该工作流没有可保存的计划"));
        }
        return save(c, name, desc, &from_history(row["graph"].clone()));
    }
    let name = text(i, "name", 40)?;
    let desc = text(i, "description", 200)?;
    let plan = json!({"title":name,"goal":name,"rationale":"","flows":[
        {"key":"main","title":"子工作流 1","depends_on":[],"nodes":[{"key":"explore","title":"探索","kind":"explore","task":"探索需要改动的代码与约束"}]}]});
    save(c, name, desc, &plan)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_keys_do_not_depend_on_the_locale() {
        assert_eq!(slug("合成 模板"), "template");
        assert_eq!(slug(" New  Demo_01 "), "new-demo-01");
        assert!(!presets().is_empty());
    }
}
