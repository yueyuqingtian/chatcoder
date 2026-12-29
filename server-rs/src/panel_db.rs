//! 仅管理本地面板的非秘密字段；不建立外部数据库连接或启动调试进程。
use crate::{
    input::{Input, invalid},
    store::*,
};

fn project(i: &Input) -> Result<i64> {
    i.int("project_id")?
        .ok_or_else(|| invalid("query", "project_id", "missing", V::Null))
}
fn policy(c: &Connection, i: &Input) -> Result {
    let pid = project(i)?;
    if i.method == "PUT" {
        c.execute("INSERT INTO db_policies(project_id,allow_read,allow_write,allow_ddl,require_approval,row_limit,timeout_s)
        SELECT ?1,1,0,0,1,200,15 WHERE NOT EXISTS (SELECT 1 FROM db_policies WHERE project_id=?1)",[pid])?;
        c.execute("UPDATE db_policies SET allow_read=coalesce(?,allow_read),allow_write=coalesce(?,allow_write),allow_ddl=coalesce(?,allow_ddl),
          require_approval=coalesce(?,require_approval),row_limit=coalesce(?,row_limit),timeout_s=coalesce(?,timeout_s),updated_at=CURRENT_TIMESTAMP
          WHERE id=(SELECT min(id) FROM db_policies WHERE project_id=?)",
          params![i.boolean("allow_read")?,i.boolean("allow_write")?,i.boolean("allow_ddl")?,i.boolean("require_approval")?,i.number("row_limit")?,i.number("timeout_s")?,pid])?;
    }
    let result = rows(
        c,
        r#"SELECT project_id,allow_read AS "allow_read#bool",allow_write AS "allow_write#bool",allow_ddl AS "allow_ddl#bool",
        require_approval AS "require_approval#bool",coalesce(nullif(row_limit,0),200) AS row_limit,coalesce(nullif(timeout_s,0),15) AS timeout_s
        FROM db_policies WHERE project_id=? ORDER BY id LIMIT 1"#,
        [pid],
    )?;
    Ok(result.into_iter().next().unwrap_or_else(|| {
        json!({"project_id":pid,"allow_read":true,"allow_write":false,"allow_ddl":false,
        "require_approval":true,"row_limit":200,"timeout_s":15})
    }))
}
fn port(kind: &str, create: bool) -> Result<i64> {
    match kind {
        "mysql" => Ok(3306),
        "postgresql" => Ok(5432),
        "sqlserver" => Ok(1433),
        other => Err(fail(
            400,
            format!(
                "不支持的数据库类型: {other}{}",
                if create {
                    "（支持 mysql, postgresql, sqlserver）"
                } else {
                    ""
                }
            ),
        )),
    }
}
fn allowed_parameter(key: &str, value: &V) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "zone"
            | "timezone"
            | "charset"
            | "ssl"
            | "sslmode"
            | "connect_timeout"
            | "encoding"
            | "schema"
            | "application_name"
            | "trustservercertificate"
            | "encrypt"
    ) && !matches!(value, V::Object(_) | V::Array(_))
}
fn connections(c: &Connection, i: &Input) -> Result {
    if i.method == "GET" {
        let mut listing = rows(
            c,
            r#"SELECT id,project_id,name,kind,host,coalesce(nullif(port,0),CASE kind WHEN 'mysql' THEN 3306 WHEN 'postgresql' THEN 5432 WHEN 'sqlserver' THEN 1433 ELSE 0 END) AS port,
          "database",username,coalesce(length(password_enc)>0,0) AS "has_password#bool",coalesce(nullif(params,'null'),'{}') AS "params#json",is_active AS "is_active#bool"
          FROM db_connections WHERE project_id=? ORDER BY id"#,
            [project(i)?],
        )?;
        for row in &mut listing {
            if let Some(m) = row["params"].as_object_mut() {
                m.retain(|k, v| allowed_parameter(k, v));
            } else {
                row["params"] = json!({});
            }
        }
        return Ok(V::Array(listing));
    }
    if !i.body["password"].is_null() {
        return Err(fail(409, "当前候选不支持修改此连接的凭据"));
    }
    let config = match &i.body["params"] {
        V::Null => None,
        V::Object(m) if m.iter().all(|(k, v)| allowed_parameter(k, v)) => Some(&i.body["params"]),
        _ => return Err(fail(422, "连接参数无效")),
    };
    if i.method == "POST" {
        let pid = i
            .number("project_id")?
            .ok_or_else(|| invalid("body", "project_id", "missing", i.body.clone()))?;
        let kind = i.required("kind")?;
        let default_port = port(kind, true)?;
        let name = i.required("name")?.trim();
        let host = i.required("host")?.trim();
        if name.is_empty() {
            return Err(fail(400, "连接名称不能为空"));
        }
        if host.is_empty() {
            return Err(fail(400, "主机不能为空"));
        }
        c.execute("INSERT INTO db_connections(project_id,name,kind,host,port,\"database\",username,params,is_active) VALUES(?,?,?,?,?,?,?,coalesce(?,'{}'),?)",
            params![pid,name,kind,host,i.number("port")?.filter(|v|*v!=0).unwrap_or(default_port),i.text("database")?.filter(|v|!v.is_empty()),i.text("username")?.filter(|v|!v.is_empty()),config,i.boolean("is_active")?.unwrap_or(false)])?;
        return Ok(json!({"ok":true,"id":c.last_insert_rowid()}));
    }
    let id = i.id("conn_id")?;
    if !c.query_row(
        "SELECT EXISTS(SELECT 1 FROM db_connections WHERE id=?)",
        [id],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(fail(404, "连接不存在"));
    }
    if i.method == "DELETE" {
        c.execute("DELETE FROM db_connections WHERE id=?", [id])?;
    } else {
        if let Some(value) = i.text("kind")? {
            port(value, false)?;
        }
        c.execute("UPDATE db_connections SET name=coalesce(?,name),kind=coalesce(?,kind),host=coalesce(?,host),port=coalesce(?,port),
          \"database\"=coalesce(?,\"database\"),username=coalesce(?,username),params=coalesce(?,params),is_active=coalesce(?,is_active),updated_at=CURRENT_TIMESTAMP WHERE id=?",
          params![i.text("name")?,i.text("kind")?,i.text("host")?,i.number("port")?,i.text("database")?,i.text("username")?,config,i.boolean("is_active")?,id])?;
    }
    Ok(json!({"ok":true}))
}
pub fn handle(c: &Connection, i: &Input) -> Result {
    match i.route {
        "/api/db/policy" => policy(c, i),
        _ => connections(c, i),
    }
}
