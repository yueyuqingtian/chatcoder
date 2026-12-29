//! 拓展中心离线视图。插件目录不在主库事务内扫描，计数使用 SQL 聚合。
use crate::{input::Input, microvalidate::text, plugins, store::*};
use std::{collections::HashSet, sync::LazyLock};
pub static CATALOG: LazyLock<V> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/market-bundled.json"))
        .expect("bundled market data")
});
static READER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
// Same effective state for bundled entries, the page cache and the local group.
pub(crate) const ENABLED_SKILL: &str = "(is_active = 1 AND auto_load IS NOT 0)";
fn field<'a>(m: &'a V, k: &str, alt: &'a str) -> &'a str {
    m[k].as_str().filter(|v| !v.is_empty()).unwrap_or(alt)
}
fn base(kind: &str, it: &V, local: bool) -> V {
    let name = text(&it["name"]);
    let mut item = json!({"id":format!("{kind}:{name}"),"kind":kind,"name":name,"displayName":field(it,"displayName",name),
   "descriptionZh":text(&it["descriptionZh"]),"category":field(it,"category",if local{"开发者工具"}else{"全部"}),"tags":it["tags"].as_array().cloned().unwrap_or_default(),
   "author":text(&it["author"]),"downloads":it["downloads"],"featured":it["featured"]==true,"installKind":"market","installed":false,"enabled":false,"source":""});
    if local {
        item["description"] = json!(text(&it["description"]));
        item["version"] = it["version"].clone();
        item["featured"] = V::from(false);
        item["installKind"] = json!(if it["installed"] == true {
            "installed"
        } else {
            "scan"
        });
        for k in ["installed", "enabled", "source", "path"] {
            item[k] = it[k].clone()
        }
        item["skills"] = json!(it["skills"].as_array().cloned().unwrap_or_default());
        item["hasMcp"] = json!(it["hasMcp"] == true);
    }
    item
}
fn catalog(kind: &str, available: V, installed: Vec<V>) -> V {
    let mut items = vec![];
    let mut seen = HashSet::new();
    for row in available["items"].as_array().into_iter().flatten() {
        seen.insert(text(&row["name"]));
        items.push(base(kind, row, true));
    }
    let local = seen.len();
    for entry in CATALOG[kind].as_array().unwrap() {
        let name = text(&entry["name"]);
        if seen.contains(name) {
            continue;
        }
        let mut card = base(kind, entry, false);
        if let Some(meta) = installed
            .iter()
            .rev()
            .find(|v| v["name"] == name || v["marketId"] == name)
        {
            card["installed"] = json!(true);
            card["enabled"] = meta["enabled"].clone();
            card["installKind"] = json!("installed");
            card["localId"] = meta["localId"].clone()
        }
        items.push(card)
    }
    for row in &installed {
        let name = text(&row["name"]);
        if !seen.insert(name) {
            continue;
        }
        items.push(json!({"id":format!("{kind}:local:{name}"),"kind":kind,"name":name,"displayName":name,"descriptionZh":"","category":"","tags":[],"author":"","downloads":null,"featured":false,"installKind":"installed","installed":true,"enabled":row["enabled"],"localId":row["localId"],"source":row["source"],"group":"local"}))
    }
    let mut present = items
        .iter()
        .map(|v| text(&v["category"]))
        .filter(|v| !v.is_empty())
        .collect::<std::collections::BTreeSet<_>>();
    let mut categories = vec![];
    for c in CATALOG["categories"].as_array().unwrap() {
        let name = text(c);
        if present.remove(name) || matches!(name, "全部" | "精选") {
            categories.push(name)
        }
    }
    categories.extend(present);
    let count = items.iter().filter(|r| r["installed"] == true).count();
    json!({"ok":true,"kind":kind,"marketUrl":CATALOG["marketUrl"],"items":items,"categories":categories,"installedCount":count,"localCount":local})
}
pub async fn handle(db: &Db, i: Input) -> Result {
    if i.method == "PATCH" {
        let owned = db.clone();
        // 调用端中断不能把注册表和数据库停留在半次切换。
        return tokio::spawn(async move { plugins::change(&owned, i).await })
            .await
            .map_err(|_| fail(500, "插件更新中断"))?;
    }
    let kind = i.query.get("kind").map(String::as_str).unwrap_or("plugin");
    let route = i.route;
    if route == "/api/market/catalog" && kind != "plugin" {
        let (table, enabled) = match kind {
            "connector" => ("mcp_servers", "is_active"),
            "skill" => ("skills", ENABLED_SKILL),
            _ => return Err(fail(400, "kind 必须为 plugin / skill / connector")),
        };
        let values=db.run(false,move|c|rows(c,&format!(r#"SELECT id AS localId,name,{enabled} AS "enabled#bool",coalesce(source,'') AS source,
        CASE WHEN json_valid(meta) THEN json_extract(meta,'$.market_id') END AS marketId FROM {table} ORDER BY id"#),[])).await?;
        return Ok(catalog(kind, V::Null, values));
    }
    let permit = READER
        .try_acquire()
        .map_err(|_| fail(503, "插件目录繁忙"))?;
    let mut value = tokio::task::spawn_blocking(move || {
        let _gate = permit;
        let rows = plugins::installed()?;
        match route {
            "/api/plugins/installed" => Ok(V::Array(rows)),
            "/api/plugins/marketplace" => plugins::marketplace(&rows),
            "/api/market/installed" => {
                // A marketplace id is a lookup alias, not a second installation.
                let count = rows.len();
                Ok(json!({"ok":true,"counts":{"plugin":count}}))
            }
            _ => Ok(catalog("plugin", plugins::marketplace(&rows)?, rows)),
        }
    })
    .await
    .map_err(|_| fail(500, "插件目录读取异常"))??;
    if route == "/api/market/installed" {
        let (skills,connectors,agents)=db.run(false,|c|{
     Ok(c.query_row("SELECT (SELECT count(*) FROM skills),(SELECT count(*) FROM mcp_servers),(SELECT count(*) FROM agents)",[],
        |r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?)))?)
   }).await?;
        value["counts"]["skill"] = json!(skills);
        value["counts"]["connector"] = json!(connectors);
        value["counts"]["agent"] = json!(agents)
    }
    Ok(value)
}
