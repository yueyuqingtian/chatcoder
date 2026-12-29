//! 用户可编辑的智能体成员档案。列表不读取长文本，单个预览从本地化静态资源拼接。
//! 此模块只管理档案，不会启动模型或子任务。
use crate::{
    input::{Input, invalid, validation},
    store::*,
};
use std::sync::OnceLock;
const FIELDS: &str = r#"id,name,display_name,description,model_id,reasoning_effort,execution_mode,is_active AS "is_active#bool",revision"#;
const MEMBERS: [(&str, &str, &str, &str); 2] = [
    (
        "explore",
        "探索智能体",
        "阅读、搜索并分析工作区代码",
        "readonly",
    ),
    (
        "general",
        "执行智能体",
        "实现改动、执行命令并验证结果",
        "agent",
    ),
];
fn builtin(key: &str) -> Option<(&'static str, &'static str, &'static str)> {
    MEMBERS
        .iter()
        .find(|(k, ..)| *k == key)
        .map(|&(_, n, d, m)| (n, d, m))
}
pub fn seed(c: &Connection) -> Result<()> {
    for (key, name, desc, mode) in MEMBERS {
        c.execute("INSERT INTO subagent_profiles(name,display_name,description,execution_mode,revision,is_active)
          VALUES(?,?,?,?,0,1)",params![key,name,desc,mode])?;
    }
    Ok(())
}
fn present(mut row: V, detail: bool) -> V {
    let key = row["name"].as_str().unwrap_or("").to_owned();
    let preset = builtin(&key);
    row["builtin"] = V::Bool(preset.is_some());
    if row["display_name"].as_str().is_none_or(str::is_empty) {
        row["display_name"] = json!(preset.map(|m| m.0).unwrap_or(&key));
    }
    let mode = preset.map(|m| m.2).unwrap_or_else(|| {
        if row["execution_mode"] == "readonly" {
            "readonly"
        } else {
            "agent"
        }
    });
    row["execution_mode"] = json!(mode);
    if detail {
        static RES: OnceLock<V> = OnceLock::new();
        let resources = RES.get_or_init(|| {
            serde_json::from_str(include_str!("../assets/member-preview.json"))
                .expect("内置档案语言包")
        });
        let bundle = &resources[mode];
        for field in ["default_prompt", "runtime_rules"] {
            row[field] = bundle[field].clone()
        }
        let prompt = row["system_prompt"]
            .as_str()
            .unwrap_or_else(|| bundle["default_prompt"].as_str().unwrap_or(""));
        let mut preview = json!({});
        for k in ["standard", "ta3"] {
            let cut = &bundle["preview"][k];
            preview[k] = json!(format!(
                "{}{}{}",
                cut[0].as_str().unwrap_or(""),
                prompt,
                cut[1].as_str().unwrap_or("")
            ));
        }
        row["preview"] = preview;
    } else {
        row.as_object_mut().unwrap().remove("system_prompt");
    }
    row
}
fn get(c: &Connection, id: i64) -> Result {
    single(
        rows(
            c,
            &format!("SELECT {FIELDS},system_prompt FROM subagent_profiles WHERE id=?"),
            [id],
        )?,
        "智能体不存在",
    )
}
fn check(i: &Input) -> Result<()> {
    for (key, max) in [
        ("name", 60),
        ("description", 300),
        ("reasoning_effort", 20),
        ("system_prompt", 100000),
    ] {
        if let Some(s) = i.text(key)? {
            if key == "name" && s.is_empty() {
                return Err(invalid("body", key, "string_too_short", json!(s)));
            }
            if s.chars().take(max + 1).count() > max {
                return Err(validation(
                    "body",
                    key,
                    json!(s),
                    "string_too_long",
                    format!("String should have at most {max} characters"),
                    Some(json!({"max_length":max})),
                ));
            }
        }
    }
    for (key, a, b) in [
        ("execution_mode", "readonly", "agent"),
        ("reset", "prompt", "all"),
    ] {
        if key == "reset" && i.method != "PATCH" {
            continue;
        }
        let value = &i.body[key];
        if !value.is_null() && value != a && value != b {
            let expected = format!("'{a}' or '{b}'");
            return Err(validation(
                "body",
                key,
                value.clone(),
                "literal_error",
                format!("Input should be {expected}"),
                Some(json!({"expected":expected})),
            ));
        }
    }
    if let Some(id) = i.number("model_id")?
        && id <= 0
    {
        return Err(validation(
            "body",
            "model_id",
            json!(id),
            "greater_than",
            "Input should be greater than 0".into(),
            Some(json!({"gt":0})),
        ));
    }
    if i.method == "PATCH" && i.number("revision")?.is_some_and(|n| n < 0) {
        return Err(validation(
            "body",
            "revision",
            i.body["revision"].clone(),
            "greater_than_equal",
            "Input should be greater than or equal to 0".into(),
            Some(json!({"ge":0})),
        ));
    }
    Ok(())
}
fn apply(c: &Connection, i: &Input, mut obj: V, creating: bool) -> Result {
    let preset = builtin(obj["name"].as_str().unwrap_or(""));
    let reset = if creating {
        None
    } else {
        i.body["reset"].as_str()
    };
    if reset == Some("all") {
        let (name, desc, mode) =
            preset.ok_or_else(|| fail(422, "仅内置智能体可以恢复整项默认配置"))?;
        obj["display_name"] = json!(name);
        obj["description"] = json!(desc);
        obj["execution_mode"] = json!(mode);
        obj["model_id"] = V::Null;
        obj["reasoning_effort"] = V::Null;
        obj["is_active"] = V::Bool(true)
    } else {
        if creating || i.body.get("name").is_some() {
            let name = i.text("name")?.unwrap_or("").trim();
            if name.is_empty() {
                return Err(fail(422, "请输入智能体名称"));
            }
            obj["display_name"] = json!(name)
        }
        if let Some(mode) = i.body.get("execution_mode") {
            if mode.is_null() || preset.is_some_and(|(_, _, m)| m != mode) {
                return Err(fail(422, "此智能体不能使用所选执行模式"));
            }
            obj["execution_mode"] = mode.clone();
        }
        if i.body.get("is_active").is_some() {
            obj["is_active"] = V::Bool(
                i.boolean("is_active")?
                    .ok_or_else(|| fail(422, "请选择成员启用状态"))?,
            );
        }
        for k in ["description", "reasoning_effort", "system_prompt"] {
            if let Some(v) = i.body.get(k) {
                obj[k] = v.clone()
            }
        }
        if i.body.get("model_id").is_some() {
            obj["model_id"] = json!(i.number("model_id")?)
        }
        if (i.body.get("model_id").is_some() || i.body.get("reasoning_effort").is_some())
            && let Some(id) = obj["model_id"].as_i64()
        {
            let options=c.query_row("SELECT coalesce(m.reasoning_efforts,'[]') FROM models m LEFT JOIN providers p ON p.id=m.provider_id
              WHERE m.id=? AND m.is_active=1 AND (p.id IS NULL OR p.is_active=1)",[id],|r|r.get::<_,String>(0)).optional()?
              .ok_or_else(||fail(422,"所选模型不可用"))?;
            let levels = serde_json::from_str::<Vec<V>>(&options).unwrap_or_default();
            if !obj["reasoning_effort"].is_null() && !levels.contains(&obj["reasoning_effort"]) {
                return Err(fail(422, "所选模型不支持此思考深度"));
            }
        }
    }
    if reset.is_some() {
        obj["system_prompt"] = V::Null
    }
    Ok(obj)
}
fn save(c: &Connection, i: &Input, creating: bool) -> Result {
    check(i)?;
    let id = if creating {
        // 随机 UUID v4 仅作为不可变成员名，不随用户重命名而改变。
        c.query_row("INSERT INTO subagent_profiles(name,execution_mode,revision,is_active)
            VALUES('member-'||lower(hex(randomblob(6)))||'4'||substr(lower(hex(randomblob(2))),1,3)||
            substr('89ab',1+(random() & 3),1)||substr(lower(hex(randomblob(8))),1,15),'agent',0,1) RETURNING id",[],|r|r.get(0))?
    } else {
        i.id("profile_id")?
    };
    let row = get(c, id)?;
    let revision = row["revision"].as_i64().unwrap_or(0);
    if !creating && i.number("revision")?.is_some_and(|v| revision != v) {
        return Err(fail(409, "此智能体已在其他窗口更新"));
    }
    let next = apply(c, i, row, creating)?;
    let changed = c.execute(
        "UPDATE subagent_profiles SET display_name=?,description=?,model_id=?,reasoning_effort=?,
       execution_mode=?,system_prompt=?,is_active=?,revision=revision+? WHERE id=? AND revision=?",
        params![
            next["display_name"].as_str(),
            next["description"].as_str(),
            next["model_id"].as_i64(),
            next["reasoning_effort"].as_str(),
            next["execution_mode"].as_str(),
            next["system_prompt"].as_str(),
            next["is_active"].as_bool(),
            i64::from(!creating),
            id,
            revision
        ],
    )?;
    if changed != 1 {
        return Err(fail(409, "此智能体已在其他窗口更新"));
    }
    Ok(present(get(c, id)?, creating))
}
pub fn handle(c: &Connection, i: &Input) -> Result {
    match i.method.as_str() {
        "POST" => save(c, i, true),
        "PATCH" => save(c, i, false),
        "DELETE" => {
            let id = i.id("profile_id")?;
            let name = c
                .query_row("SELECT name FROM subagent_profiles WHERE id=?", [id], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?
                .ok_or_else(|| fail(404, "智能体不存在"))?;
            if builtin(&name).is_some() {
                return Err(fail(422, "内置智能体无法删除"));
            }
            c.execute("DELETE FROM subagent_profiles WHERE id=?", [id])?;
            Ok(json!({"ok":true}))
        }
        _ if i.route.ends_with("/limits") => {
            let sessions=rows(c,"SELECT s.side_parent_id AS session_id,0 AS subagents_running,count(t.id) AS subsessions_running
                 FROM sessions s LEFT JOIN turns t ON t.session_id=s.id AND t.status='running'
                 WHERE s.side_kind='sub' AND s.status!='archived' AND s.side_parent_id IS NOT NULL GROUP BY s.side_parent_id",[])?;
            let cap = crate::global::limits().cap;
            Ok(json!({"sessions":sessions,"max_concurrent_subagents":cap}))
        }
        _ if i.ids.contains_key("profile_id") => Ok(present(get(c, i.id("profile_id")?)?, true)),
        _ => Ok(V::Array(
            rows(
                c,
                &format!("SELECT {FIELDS} FROM subagent_profiles ORDER BY id"),
                [],
            )?
            .into_iter()
            .map(|v| present(v, false))
            .collect(),
        )),
    }
}
