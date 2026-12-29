//! 操作路线仅是结构化笔记，不解析或执行步骤。批量写入在单个事务中复用键索引。
use crate::{
    input::{Input, invalid, validation},
    store::*,
};
use std::collections::HashMap;
const FIELDS: &str = r#"SELECT id,CASE WHEN lower(trim(scope))='browser' THEN 'browser' ELSE 'desktop' END AS scope,app_name,intent,principle,
 coalesce(pitfalls,'') AS pitfalls,coalesce(nullif(steps,'null'),'[]') AS "steps#json",usage_count,last_used_at,
 coalesce(nullif(source,''),'agent') AS source,created_at,updated_at FROM desktop_recipes"#;
const SORT: &str = " ORDER BY usage_count DESC,coalesce(updated_at,created_at) DESC,id";
fn clock() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, false)
}
fn scope(s: &str) -> &'static str {
    if s.trim().eq_ignore_ascii_case("browser") {
        "browser"
    } else {
        "desktop"
    }
}
fn fold(s: &str) -> String {
    s.to_lowercase().replace('ß', "ss")
}
fn text<'a>(v: &'a V, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default().trim()
}
fn host(s: &str) -> String {
    let value = fold(s);
    if value.contains('/') {
        let rest = value.split_once("://").map_or(value.as_str(), |(_, v)| v);
        let head = rest.split(['/', '?', '#']).next().unwrap_or_default();
        if !head.is_empty() {
            return head.to_string();
        }
    }
    value
}
type Key = (&'static str, String, String);
fn key(mode: &str, app: &str, intent: &str) -> Key {
    (scope(mode), fold(app.trim()), fold(intent.trim()))
}
fn lookup(c: &Connection) -> Result<HashMap<Key, i64>> {
    let mut out = HashMap::new();
    let mut select =
        c.prepare_cached("SELECT id,scope,app_name,intent FROM desktop_recipes ORDER BY id")?;
    let mut cursor = select.query([])?;
    while let Some(r) = cursor.next()? {
        out.entry(key(
            &r.get::<_, String>(1)?,
            &r.get::<_, String>(2)?,
            &r.get::<_, String>(3)?,
        ))
        .or_insert(r.get(0)?);
    }
    Ok(out)
}
fn read(c: &Connection, id: i64) -> Result {
    single(
        rows(c, &format!("{FIELDS} WHERE id=?"), [id])?,
        "操作路线不存在",
    )
}
fn save(c: &Connection, known: &mut HashMap<Key, i64>, v: &V) -> Result<(i64, bool)> {
    let mode = scope(text(v, "scope"));
    let app = if mode == "browser" {
        host(text(v, "app_name"))
    } else {
        text(v, "app_name").to_owned()
    };
    let purpose = text(v, "intent");
    let notes = text(v, "principle");
    if app.is_empty() {
        return Err(fail(400, "app_name 不能为空"));
    }
    if purpose.is_empty() {
        return Err(fail(400, "intent 不能为空"));
    }
    if notes.is_empty() {
        return Err(fail(
            400,
            "principle（通用原则）不能为空——它是本功能的核心价值",
        ));
    }
    let k = key(mode, &app, purpose);
    let pitfalls = text(v, "pitfalls");
    let steps = v["steps"]
        .as_array()
        .filter(|items| !items.is_empty())
        .map(|_| &v["steps"]);
    let now = clock();
    if let Some(&id) = known.get(&k) {
        c.prepare_cached("UPDATE desktop_recipes SET usage_count=usage_count+1,last_used_at=?1,updated_at=?1,principle=?2,
       pitfalls=coalesce(nullif(?3,''),pitfalls),steps=coalesce(?4,steps),source='user' WHERE id=?5")?
      .execute(params![now,notes,pitfalls,steps,id])?;
        return Ok((id, false));
    }
    c.prepare_cached("INSERT INTO desktop_recipes(scope,app_name,intent,principle,pitfalls,steps,usage_count,last_used_at,source,updated_at)
   VALUES(?1,?2,?3,?4,nullif(?5,''),coalesce(?6,'[]'),1,?7,'user',?7)")?.execute(params![mode,app,purpose,notes,pitfalls,steps,now])?;
    let id = c.last_insert_rowid();
    known.insert(k, id);
    Ok((id, true))
}
fn create(c: &Connection, i: &Input) -> Result {
    for (k, cap) in [
        ("app_name", 120),
        ("intent", 255),
        ("principle", usize::MAX),
    ] {
        let s = i.required(k)?;
        if s.is_empty() {
            return Err(invalid("body", k, "string_too_short", json!(s)));
        }
        if s.chars().count() > cap {
            return Err(validation(
                "body",
                k,
                json!(s),
                "string_too_long",
                format!("String should have at most {cap} characters"),
                Some(json!({"max_length":cap})),
            ));
        }
    }
    if !i.body["steps"].is_null() && !i.body["steps"].is_array() {
        return Err(invalid(
            "body",
            "steps",
            "list_type",
            i.body["steps"].clone(),
        ));
    }
    let (id, created) = save(c, &mut lookup(c)?, &i.body)?;
    Ok(json!({"created":created,"item":read(c,id)?}))
}
fn update(c: &Connection, i: &Input) -> Result {
    let id = i.id("recipe_id")?;
    read(c, id)?;
    for k in ["app_name", "intent", "principle"] {
        if i.text(k)?.is_some_and(|s| s.trim().is_empty()) {
            return Err(fail(400, format!("{k} 不能为空")));
        }
    }
    c.execute("UPDATE desktop_recipes SET scope=coalesce(?1,scope),app_name=coalesce(?2,app_name),intent=coalesce(?3,intent),
     principle=coalesce(?4,principle),pitfalls=CASE WHEN ?5 IS NULL THEN pitfalls ELSE nullif(?5,'') END,source='user',updated_at=?6 WHERE id=?7",
     params![i.text("scope")?.map(scope),i.text("app_name")?.map(str::trim),i.text("intent")?.map(str::trim),i.text("principle")?.map(str::trim),
       i.text("pitfalls")?.map(str::trim),clock(),id])?;
    Ok(json!({"item":read(c,id)?}))
}
fn list(c: &Connection, i: &Input) -> Result {
    let limit = i.int("limit")?.unwrap_or(200);
    let needle = fold(i.query.get("keyword").map_or("", |v| v.trim()));
    let mut items = if needle.is_empty() {
        rows(c, &format!("{FIELDS}{SORT} LIMIT ?"), [limit])?
    } else {
        // 关键词搜索保持 Unicode 大小写转换，命中后才读取可能较大的 steps。
        let mut ids = vec![];
        let mut st = c.prepare_cached(&format!(
            "SELECT id,scope,app_name,intent,principle,pitfalls FROM desktop_recipes{SORT}"
        ))?;
        let mut cursor = st.query([])?;
        while let Some(r) = cursor.next()? {
            if limit >= 0 && ids.len() >= limit as usize {
                break;
            }
            let kind = scope(&r.get::<_, String>(1)?);
            let mut hit = matches!(
                (needle.as_str(), kind),
                ("网页" | "web" | "browser", "browser") | ("桌面" | "desktop", "desktop")
            );
            for col in 2..=5 {
                if !hit
                    && r.get::<_, Option<String>>(col)?
                        .is_some_and(|s| fold(&s).contains(&needle))
                {
                    hit = true
                }
            }
            if hit {
                ids.push(r.get::<_, i64>(0)?)
            }
        }
        rows(
            c,
            &format!("{FIELDS} WHERE id IN(SELECT value FROM json_each(?)){SORT}"),
            [json!(ids)],
        )?
    };
    if limit < 0 {
        items.truncate(items.len().saturating_sub(limit.unsigned_abs() as usize))
    }
    Ok(json!({"count":items.len(),"items":items}))
}
fn import(c: &Connection, i: &Input) -> Result {
    let items = i.body["items"]
        .as_array()
        .ok_or_else(|| fail(400, "导入内容格式不正确：缺少 items 数组"))?;
    if items.len() > 2000 {
        return Err(fail(
            400,
            format!("一次最多导入 2000 条，当前 {} 条", items.len()),
        ));
    }
    let mut known = lookup(c)?;
    let (mut created, mut updated, mut skipped) = (0, 0, 0);
    for item in items {
        match save(c, &mut known, item) {
            Ok((_, true)) => created += 1,
            Ok((_, false)) => updated += 1,
            Err(e) if e.0.as_u16() == 400 => skipped += 1,
            Err(e) => return Err(e),
        }
    }
    Ok(json!({"created":created,"updated":updated,"skipped":skipped}))
}
pub fn handle(c: &Connection, i: &Input) -> Result {
    match i.route.rsplit('/').next().unwrap_or_default() {
        "export" => {
            let records = rows(
                c,
                r#"SELECT CASE WHEN lower(trim(scope))='browser' THEN 'browser' ELSE 'desktop' END AS scope,app_name,intent,principle,
        coalesce(pitfalls,'') AS pitfalls,coalesce(nullif(steps,'null'),'[]') AS "steps#json" FROM desktop_recipes ORDER BY id"#,
                [],
            )?;
            Ok(json!({"version":1,"exported_at":clock(),"count":records.len(),"items":records}))
        }
        "import" => import(c, i),
        "delete" => {
            let ids = i
                .body
                .get("ids")
                .ok_or_else(|| invalid("body", "ids", "missing", i.body.clone()))?
                .as_array()
                .ok_or_else(|| invalid("body", "ids", "list_type", i.body["ids"].clone()))?;
            if ids.is_empty() {
                return Err(fail(400, "未选择要删除的条目"));
            }
            if ids.len() > 500 {
                return Err(fail(400, "一次最多删除 500 条"));
            }
            if !ids.iter().all(V::is_i64) {
                return Err(fail(422, "条目编号必须为整数"));
            }
            let n = c.execute(
                "DELETE FROM desktop_recipes WHERE id IN(SELECT value FROM json_each(?))",
                [&i.body["ids"]],
            )?;
            Ok(json!({"deleted":n}))
        }
        "{recipe_id}" => update(c, i),
        _ => match i.method.as_str() {
            "DELETE" => Ok(json!({"deleted":c.execute("DELETE FROM desktop_recipes",[])?})),
            "POST" => create(c, i),
            _ => list(c, i),
        },
    }
}
#[test]
fn host_and_key() {
    assert_eq!(
        host("https://EXAMPLE.invalid:90/docs"),
        "example.invalid:90"
    );
    assert_eq!(
        key("a", " Straße ", "abc"),
        key("desktop", "STRASSE", "ABC")
    );
}
