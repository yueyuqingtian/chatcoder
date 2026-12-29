//! plan-align23-1 只投影用户点名的扩展说明，不下发连接凭据、启动参数或本机路径。
use super::*;

pub(super) fn extension_rows(c: &Connection, metadata: &V) -> Result<Vec<V>> {
    let mut out = Vec::new();
    for item in metadata.as_array().ok_or_else(invalid)? {
        let kind = item["kind"].as_str().unwrap_or("");
        let sql = match kind {
            "skill" => {
                "SELECT id,is_active,substr(coalesce(content,''),1,8001) FROM skills WHERE name=?1 LIMIT 2"
            }
            "mcp" => {
                "SELECT id,is_active,substr(coalesce(description,''),1,1200) FROM mcp_servers WHERE name=?1 LIMIT 2"
            }
            _ => continue,
        };
        let name = plain(item, "value", 240)?;
        let mut stmt = c.prepare_cached(sql)?;
        let mut rows = stmt.query([name])?;
        let row = rows
            .next()?
            .ok_or_else(|| fail(409, format!("引用的扩展「{name}」不存在，请重新选择")))?;
        if !row.get::<_, bool>(1)? {
            return Err(fail(409, format!("引用的扩展「{name}」已停用")));
        }
        let text = row.get::<_, String>(2)?;
        let id = row.get::<_, i64>(0)?;
        if rows.next()?.is_some() {
            return Err(fail(409, format!("存在同名扩展「{name}」，无法唯一核对")));
        }
        let mut record = json!({"name":name,"kind":kind,"id":id});
        if kind == "skill" {
            if text.trim().is_empty() {
                return Err(fail(
                    409,
                    format!("技能「{name}」缺少已同步的正文，请先同步技能"),
                ));
            }
            record["content"] = json!(text.chars().take(8000).collect::<String>());
            record["truncated"] = json!(text.chars().count() > 8000);
        } else {
            record["description"] = json!(text);
            record["notice"] = json!("连接器已启用，可用工具以本轮实际提供的清单为准");
        }
        out.push(record);
    }
    Ok(out)
}
pub(super) fn plugin_rows(metadata: &V) -> Result<Vec<V>> {
    let installed = crate::plugins::installed()?;
    let mut out = Vec::new();
    for item in metadata
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .filter(|r| r["kind"] == "plugin")
    {
        let name = plain(item, "value", 240)?;
        let mut matching = installed.iter().filter(|r| r["name"] == name);
        let row = matching.next().ok_or_else(unavailable)?;
        if matching.next().is_some() || row["enabled"] != true {
            return Err(unavailable());
        }
        let description = ["descriptionZh", "description"]
            .iter()
            .find_map(|&k| row[k].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("");
        out.push(json!({"kind":"plugin","name":name,"description":description.chars().take(1600).collect::<String>()}));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_selected_active_extension_text() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE skills(id,name,is_active,content);
            CREATE TABLE mcp_servers(id,name,is_active,description,env);
            INSERT INTO skills VALUES(1,'guide',1,'按步骤核对'),(2,'off',0,'隐藏正文');
            INSERT INTO mcp_servers VALUES(3,'docs',1,'文档查询','不应传出');",
        )
        .unwrap();
        let refs = json!([{"kind":"skill","value":"guide"},{"kind":"mcp","value":"docs"}]);
        let out = extension_rows(&c, &refs).unwrap();
        assert_eq!(out[0]["content"], "按步骤核对");
        assert_eq!(out[1]["description"], "文档查询");
        assert!(!json!(out).to_string().contains("不应传出"));
        c.execute("UPDATE skills SET is_active=0", []).unwrap();
        assert!(extension_rows(&c, &refs).is_err());
    }
}
