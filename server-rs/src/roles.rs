//! 本地协作角色：内置角色来自应用内 SCM 版本的清单；缺项幂等补齐，不覆盖自定义值。
use crate::{
    input::{Input, invalid, validation},
    store::*,
};
use std::{collections::HashMap, sync::LazyLock};
const TABLE: &str = r#"SELECT id,key,name,description,responsibilities,system_prompt,color,can_plan AS "can_plan#bool",is_builtin AS "is_builtin#bool",coalesce(nullif(sort_order,0),100) AS sort_order FROM collaboration_roles"#;
static BUILTIN: LazyLock<Vec<V>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../assets/builtin-roles.json")).unwrap());
pub fn stamp() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
pub fn ensure(c: &Connection) -> Result<()> {
    let mut stmt=c.prepare_cached("INSERT INTO collaboration_roles(key,name,description,responsibilities,system_prompt,color,can_plan,is_builtin,sort_order,created_at,updated_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7,1,?8,?9,?9 WHERE NOT EXISTS(SELECT 1 FROM collaboration_roles WHERE key=?1)")?;
    let time = stamp();
    for row in BUILTIN.iter() {
        stmt.execute(params![
            row["key"].as_str(),
            row["name"].as_str(),
            row["description"].as_str(),
            row["responsibilities"].as_str(),
            row["system_prompt"].as_str(),
            row["color"].as_str(),
            row["can_plan"].as_bool(),
            row["sort_order"].as_i64(),
            time
        ])?;
    }
    Ok(())
}
pub(crate) fn all(c: &Connection) -> Result<Vec<V>> {
    let mut data = rows(c, &format!("{TABLE} ORDER BY sort_order,id"), [])?;
    for item in &mut data {
        if !item["color"].as_str().is_some_and(color) {
            item["color"] = json!("neutral")
        }
    }
    if crate::rooms::members::ready(c){
        for pref in rows(c,r#"SELECT role_key,prefs AS "prefs#json",revision FROM collaboration_role_defaults"#,[])?{
            if let Some(role)=data.iter_mut().find(|r|r["key"]==pref["role_key"]){
                role["defaults"]=pref["prefs"].clone();role["revision"]=pref["revision"].clone();
            }
        }
    }
    Ok(data)
}
fn color(s: &str) -> bool {
    matches!(
        s,
        "info" | "accent" | "success" | "warning" | "purple" | "neutral"
    )
}
fn key(i: &Input, name: &str) -> Result<String> {
    if let Some(k) = i.text("key")?.map(str::trim).filter(|k| !k.is_empty()) {
        let k = k.to_ascii_lowercase();
        if !(2..=48).contains(&k.len())
            || !k.starts_with(|c: char| c.is_ascii_lowercase())
            || !k
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return Err(fail(
                422,
                "角色标识仅支持小写字母开头，含字母、数字、下划线或短横线",
            ));
        }
        return Ok(k);
    }
    let ascii = name
        .to_ascii_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("_");
    let prefix = if ascii.is_empty() {
        "role".to_owned()
    } else {
        format!("role_{}", &ascii[..ascii.len().min(24)])
    };
    use ring::rand::{SecureRandom, SystemRandom};
    let mut v = [0u8; 3];
    SystemRandom::new()
        .fill(&mut v)
        .map_err(|_| fail(500, "无法生成角色标识"))?;
    Ok(format!("{prefix}_{:02x}{:02x}{:02x}", v[0], v[1], v[2]))
}
pub fn field<'a>(i: &'a Input, k: &str, min: usize, max: usize) -> Result<Option<&'a str>> {
    let Some(s) = i.text(k)?.map(str::trim) else {
        return Ok(None);
    };
    if min > 0 && s.is_empty() {
        return Err(invalid("body", k, "string_too_short", i.body[k].clone()));
    }
    if s.chars().count() > max {
        return Err(validation(
            "body",
            k,
            i.body[k].clone(),
            "string_too_long",
            format!("String should have at most {max} characters"),
            Some(json!({"max_length":max})),
        ));
    }
    Ok(Some(s))
}
pub fn handle(c: &Connection, i: &Input) -> Result {
    if i.method == "GET" {
        return Ok(V::Array(all(c)?));
    }
    ensure(c)?;
    let create = i.method == "POST";
    let name = field(i, "name", 1, 60)?;
    let key = if create {
        key(
            i,
            name.ok_or_else(|| invalid("body", "name", "missing", i.body.clone()))?,
        )?
    } else {
        i.ids["role_key"].clone()
    };
    let existing = c
        .query_row(
            "SELECT is_builtin FROM collaboration_roles WHERE key=?",
            [&key],
            |r| r.get::<_, bool>(0),
        )
        .optional()?;
    if create && existing.is_some() {
        return Err(fail(409, format!("角色标识「{key}」已存在")));
    }
    if !create && existing.is_none() {
        return Err(fail(404, "角色不存在"));
    }
    if i.method == "DELETE" {
        if existing == Some(true) {
            return Err(fail(409, "内置角色不可删除，你可以直接修改其职责和提示词"));
        }
        if crate::rooms::members::ready(c){c.execute("DELETE FROM collaboration_role_defaults WHERE role_key=?",[&key])?;}
        c.execute("DELETE FROM collaboration_roles WHERE key=?", [&key])?;
        return Ok(V::Bool(true));
    }
    let desc = field(i, "description", 0, 240)?;
    let resp = field(i, "responsibilities", 0, 1200)?;
    let prompt = field(i, "system_prompt", 0, 4000)?;
    let label = field(i, "color", 0, 24)?.filter(|s| color(s));
    let plan = i.boolean("can_plan")?;
    let sql = if create {
        "INSERT INTO collaboration_roles(key,name,description,responsibilities,system_prompt,color,can_plan,is_builtin,sort_order,created_at,updated_at) VALUES(?1,?2,coalesce(?3,''),coalesce(?4,''),coalesce(?5,''),coalesce(?6,'neutral'),coalesce(?7,0),0,200,?8,?8)"
    } else {
        "UPDATE collaboration_roles SET name=coalesce(?2,name),description=coalesce(?3,description),responsibilities=coalesce(?4,responsibilities),system_prompt=coalesce(?5,system_prompt),color=coalesce(?6,color),can_plan=coalesce(?7,can_plan),updated_at=?8 WHERE key=?1"
    };
    c.execute(
        sql,
        params![key, name, desc, resp, prompt, label, plan, stamp()],
    )?;
    if let Some(p)=i.body.get("defaults"){
        if !crate::rooms::members::ready(c){return Err(fail(409,"请先升级资料库"))}
        if p.is_null(){c.execute("DELETE FROM collaboration_role_defaults WHERE role_key=?",[&key])?;}
        else{
            let prefs=crate::rooms::members::preference(p)?;
            c.execute("INSERT INTO collaboration_role_defaults VALUES(?,?,1) ON CONFLICT(role_key) DO UPDATE SET prefs=excluded.prefs,revision=revision+1",params![key,prefs])?;
        }
        return all(c)?.into_iter().find(|r|r["key"]==key).ok_or_else(||fail(404,"角色不存在"))
    }
    single(
        rows(c, &format!("{TABLE} WHERE key=?"), [&key])?,
        "角色不存在",
    )
}
fn valid_agent(v: &V) -> bool {
    matches!(v.as_str(), Some("chatcoder" | "codex" | "antigravity"))
}
fn review(v: &V) -> Option<bool> {
    if let Some(value) = v.as_bool() {
        return Some(value);
    }
    if let Some(n) = v.as_f64() {
        return if n == 0.0 {
            Some(false)
        } else if n == 1.0 {
            Some(true)
        } else {
            None
        };
    }
    match v.as_str()?.to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" | "y" | "t" => Some(true),
        "0" | "false" | "no" | "off" | "n" | "f" => Some(false),
        _ => None,
    }
}
fn rework(v: &V) -> Option<i64> {
    let n = match v {
        V::Bool(flag) => i64::from(*flag),
        V::Number(num) => {
            let n = num.as_f64()?;
            if n.fract() != 0.0 {
                return None;
            }
            n as i64
        }
        V::String(raw) => {
            let s = raw.trim();
            let whole = if let Some((a, b)) = s.split_once('.') {
                if b.is_empty() || !b.bytes().all(|v| v == b'0') {
                    return None;
                }
                a
            } else {
                s
            };
            whole.parse::<i64>().ok()?
        }
        _ => return None,
    };
    (0..=3).contains(&n).then_some(n)
}
/// 只校验 HTTP 提交的输入；老库内保留的历史格式仍走原来的容错读取。
pub fn submitted(value: &V) -> Result {
    if value.is_null() {
        return Ok(V::Null);
    }
    let cfg = value.as_object().ok_or_else(|| fail(422, "角色设置无效"))?;
    if cfg.keys().any(|k| {
        !matches!(
            k.as_str(),
            "role_owners" | "planner_agent" | "auto_review" | "max_rework_rounds"
        )
    }) {
        return Err(fail(422, "角色设置包含未知字段"));
    }
    if !value["planner_agent"].is_null() && !valid_agent(&value["planner_agent"]) {
        return Err(fail(422, "规划负责人无效"));
    }
    let mut checked = value.clone();
    if let Some(v) = cfg.get("role_owners") {
        let mut owners = serde_json::Map::new();
        for (key, agent) in v.as_object().ok_or_else(|| fail(422, "角色分配应为对象"))? {
            if !valid_agent(agent) {
                return Err(fail(422, "角色负责人无效"));
            }
            owners.insert(key.trim().to_owned(), agent.clone());
        }
        checked["role_owners"] = V::Object(owners);
    }
    if let Some(v) = cfg.get("auto_review") {
        checked["auto_review"] = json!(review(v).ok_or_else(|| fail(422, "自动审查设置无效"))?);
    }
    if let Some(v) = cfg.get("max_rework_rounds") {
        checked["max_rework_rounds"] =
            json!(rework(v).ok_or_else(|| fail(422, "返工轮数应为 0 到 3 的整数"))?);
    }
    Ok(checked)
}

pub fn normalize(c: &Connection, cfg: &V, members: &mut [V], replace: bool) -> Result {
    ensure(c)?;
    let roles = all(c)?
        .into_iter()
        .map(|v| (v["key"].as_str().unwrap().to_owned(), v))
        .collect::<HashMap<_, _>>();
    let ids: Vec<_> = members.iter().map(|v| v["agent"].clone()).collect();
    let mut owners = serde_json::Map::new();
    if let Some(values) = cfg["role_owners"].as_object() {
        for (k, v) in values {
            if roles.contains_key(k) && ids.contains(v) {
                owners.insert(k.clone(), v.clone());
            } else if replace {
                return Err(fail(422, "角色或成员已变更，请重新选择"));
            }
        }
    }
    if replace {
        let planner = &cfg["planner_agent"];
        if !planner.is_null()
            && (!ids.contains(planner)
                || owners.get("planner").is_some_and(|value| value != planner))
        {
            return Err(fail(422, "规划负责人无效或不一致"));
        }
    } else {
        for m in members.iter() {
            for k in crate::prefix::list(&m["roles"])
                .iter()
                .filter_map(V::as_str)
            {
                if roles.contains_key(k) {
                    owners.entry(k).or_insert_with(|| m["agent"].clone());
                }
            }
        }
    }
    let planner = if ids.contains(&cfg["planner_agent"]) {
        cfg["planner_agent"].clone()
    } else {
        owners
            .get("planner")
            .or_else(|| {
                owners
                    .iter()
                    .find(|(k, _)| roles[*k]["can_plan"] == true)
                    .map(|(_, v)| v)
            })
            .or_else(|| ids.first())
            .cloned()
            .unwrap_or(json!(""))
    };
    if planner != "" {
        owners.entry("planner").or_insert_with(|| planner.clone());
    }
    for member in members.iter_mut() {
        let mut assigned = owners
            .iter()
            .filter(|(_, v)| **v == member["agent"])
            .map(|(k, _)| k.as_str())
            .collect::<Vec<_>>();
        assigned.sort_by_key(|k| (roles[*k]["sort_order"].as_i64().unwrap_or(100), *k));
        member["roles"] = json!(assigned);
    }
    Ok(
        json!({"planner_agent":planner,"role_owners":owners,"auto_review":cfg["auto_review"].as_bool().unwrap_or(true),"max_rework_rounds":cfg["max_rework_rounds"].as_i64().unwrap_or(1).clamp(0,3)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submitted_fields_follow_the_legacy_input_contract() {
        for n in [json!(-1), json!(4), json!(0.5), json!(null), json!("x")] {
            assert!(submitted(&json!({"max_rework_rounds":n})).is_err());
        }
        for cfg in [
            json!({"role_owners":[]}),
            json!({"unexpected":false}),
            json!({"planner_agent":"missing"}),
            json!({"role_owners":{"frontend":"missing"}}),
        ] {
            assert!(submitted(&cfg).is_err());
        }
        assert_eq!(
            submitted(&json!({"max_rework_rounds":"3","auto_review":"false"})).unwrap(),
            json!({"max_rework_rounds":3,"auto_review":false})
        );
    }
}
