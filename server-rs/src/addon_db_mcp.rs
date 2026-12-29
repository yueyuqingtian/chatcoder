//! plan-align23-2：F10 内置数据库 MCP 完整工具集（db_schema / db_query / db_execute）。
//! 复用 db_connections、db_policies 与 key_vault；严禁向模型暴露密码；默认强制审批写操作。
use crate::{db_probe::Target, store::*};
use std::time::Duration;
use zeroize::Zeroizing;

pub const SCHEMA: &str = "mcp_database_db_schema";
pub const QUERY: &str = "mcp_database_db_query";
pub const EXECUTE: &str = "mcp_database_db_execute";

const SENSITIVE_COL_PARTS: &[&str] = &["password", "passwd", "secret", "token", "api_key", "apikey", "credential", "private_key"];
const MAX_CELL_CHARS: usize = 512;
const MAX_OUTPUT_ROWS: usize = 500;

#[derive(Clone, Debug)]
struct Policy {
    allow_read: bool,
    allow_write: bool,
    allow_ddl: bool,
    require_approval: bool,
    row_limit: usize,
    timeout_s: u64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            allow_read: true,
            allow_write: false,
            allow_ddl: false,
            require_approval: true,
            row_limit: 200,
            timeout_s: 15,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SqlKind {
    Read,
    Write,
    Ddl,
    Invalid(&'static str),
}

fn strip_comments_and_strings(sql: &str) -> (String, bool) {
    let bytes = sql.as_bytes();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;
    let mut seen_semicolon = false;
    let mut has_trailing_after_semi = false;
    while i < bytes.len() {
        let b = bytes[i];
        // 行注释 --
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // 块注释 /* ... */
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
            continue;
        }
        // 单引号字符串
        if b == b'\'' {
            if seen_semicolon {
                has_trailing_after_semi = true;
            }
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push_str(" '' ");
            continue;
        }
        if b == b';' {
            seen_semicolon = true;
            i += 1;
            continue;
        }
        let ch = sql[i..].chars().next().unwrap();
        i += ch.len_utf8();
        if seen_semicolon && !ch.is_whitespace() {
            has_trailing_after_semi = true;
        }
        out.push(ch);
    }
    (out, has_trailing_after_semi)
}

pub(crate) fn classify_sql(sql: &str) -> SqlKind {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return SqlKind::Invalid("SQL 语句不能为空");
    }
    if trimmed.len() > 32_768 {
        return SqlKind::Invalid("SQL 语句超过 32KB 上限");
    }
    let (cleaned, multi) = strip_comments_and_strings(trimmed);
    if multi {
        return SqlKind::Invalid("一次仅允许执行单条 SQL 语句");
    }
    let tokens: Vec<String> = cleaned
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_uppercase())
        .collect();
    let Some(first) = tokens.first().map(String::as_str) else {
        return SqlKind::Invalid("未识别到有效的 SQL 关键字");
    };
    let has_ddl = |t: &[String]| {
        t.iter().any(|w| {
            matches!(
                w.as_str(),
                "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "RENAME" | "GRANT" | "REVOKE"
            )
        })
    };
    let has_write = |t: &[String]| {
        t.iter().any(|w| {
            matches!(
                w.as_str(),
                "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "MERGE" | "CALL" | "EXEC" | "EXECUTE" | "OUTFILE" | "DUMPFILE"
            )
        })
    };
    match first {
        "SELECT" | "WITH" | "SHOW" | "DESCRIBE" | "DESC" | "EXPLAIN" => {
            if has_ddl(&tokens) || has_write(&tokens) {
                return SqlKind::Invalid("只读查询不得包含写入、执行或结构变更语句");
            }
            SqlKind::Read
        }
        "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "MERGE" => {
            if has_ddl(&tokens) {
                return SqlKind::Ddl;
            }
            SqlKind::Write
        }
        "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "RENAME" | "GRANT" | "REVOKE" => SqlKind::Ddl,
        _ => SqlKind::Invalid("不支持的 SQL 语句类型"),
    }
}

fn is_sensitive_col(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    SENSITIVE_COL_PARTS.iter().any(|k| low.contains(k))
}

fn mask_cell(col: &str, val: Option<String>) -> V {
    if is_sensitive_col(col) {
        return json!("[已脱敏]");
    }
    match val {
        None => V::Null,
        Some(s) => {
            if s.chars().count() > MAX_CELL_CHARS {
                let cut: String = s.chars().take(MAX_CELL_CHARS).collect();
                json!(format!("{cut}…"))
            } else {
                json!(s)
            }
        }
    }
}

fn is_valid_ident(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
}

fn load_policy(c: &Connection, project_id: i64) -> Result<Policy> {
    let row = c
        .query_row(
            "SELECT allow_read,allow_write,allow_ddl,require_approval,
                    coalesce(nullif(row_limit,0),200),coalesce(nullif(timeout_s,0),15)
             FROM db_policies WHERE project_id=? ORDER BY id LIMIT 1",
            [project_id],
            |r| {
                Ok(Policy {
                    allow_read: r.get::<_, i64>(0)? != 0,
                    allow_write: r.get::<_, i64>(1)? != 0,
                    allow_ddl: r.get::<_, i64>(2)? != 0,
                    require_approval: r.get::<_, i64>(3)? != 0,
                    row_limit: r.get::<_, i64>(4)?.clamp(1, MAX_OUTPUT_ROWS as i64) as usize,
                    timeout_s: r.get::<_, i64>(5)?.clamp(1, 60) as u64,
                })
            },
        )
        .optional()?;
    Ok(row.unwrap_or_default())
}

pub(crate) fn requires_approval(c: &Connection, project_id: i64) -> bool {
    load_policy(c, project_id).map(|p| p.require_approval).unwrap_or(true)
}

fn resolve_connection(c: &Connection, project_id: i64, name: &str) -> Result<(Target, Policy, Zeroizing<String>)> {
    let active: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM mcp_servers WHERE source='builtin' AND name='database' AND transport='builtin' AND is_active=1)",
        [],
        |r| r.get(0),
    )?;
    if !active {
        return Err(fail(409, "数据库连接器未启用"));
    }
    let cid: i64 = c
        .query_row(
            "SELECT d.id FROM db_connections d JOIN projects p ON p.id=d.project_id
             WHERE d.project_id=?1 AND d.is_active=1 AND NOT p.archived AND d.name=?2 COLLATE NOCASE
             ORDER BY d.id LIMIT 1",
            params![project_id, name.trim()],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| fail(404, "未找到已启用的同名数据库连接"))?;
    let target = crate::db_probe::load(c, cid)?;
    target.validate()?;
    let pol = load_policy(c, project_id)?;
    let secret = if target.cipher.is_empty() {
        Zeroizing::new(String::new())
    } else {
        crate::key_vault::open_db(&target.context(), &target.cipher)?
    };
    Ok((target, pol, secret))
}

pub(crate) fn schemas() -> Vec<V> {
    vec![
        json!({"type":"function","function":{
            "name":SCHEMA,"description":"读取指定数据库连接中的表结构或某张表的列信息（不包含账号密码）。",
            "parameters":{"type":"object","required":["connection"],"properties":{
                "connection":{"type":"string","description":"数据库连接名称"},
                "table":{"type":"string","description":"可选，指定表名查看列定义"}
            },"additionalProperties":false}
        }}),
        json!({"type":"function","function":{
            "name":QUERY,"description":"在指定数据库连接上执行单条只读 SQL 查询，受项目策略行数与超时限制，敏感列自动脱敏。",
            "parameters":{"type":"object","required":["connection","sql"],"properties":{
                "connection":{"type":"string"},
                "sql":{"type":"string"},
                "limit":{"type":"integer","minimum":1,"maximum":500}
            },"additionalProperties":false}
        }}),
        json!({"type":"function","function":{
            "name":EXECUTE,"description":"在指定数据库连接上执行单条数据变更或 DDL 语句（受项目策略控制，默认需要用户显式确认）。",
            "parameters":{"type":"object","required":["connection","sql"],"properties":{
                "connection":{"type":"string"},
                "sql":{"type":"string"}
            },"additionalProperties":false}
        }}),
    ]
}

type DriverErr = Box<dyn std::error::Error + Send + Sync>;
type DriverResult<T> = std::result::Result<T, DriverErr>;

async fn run_pg_query(t: &Target, password: &str, sql: &str, limit: usize) -> DriverResult<V> {
    use tokio_postgres::{Config, SimpleQueryMessage, config::SslMode};
    let mut cfg = Config::new();
    cfg.host(&t.host).port(t.port).user(&t.user).password(password)
        .ssl_mode(if t.local() { SslMode::Prefer } else { SslMode::Require });
    if !t.database.is_empty() { cfg.dbname(&t.database); }
    let tls = postgres_native_tls::MakeTlsConnector::new(native_tls::TlsConnector::new()?);
    let (client, connection) = cfg.connect(tls).await?;
    let msgs = tokio::select! {
        r = client.simple_query(sql) => r?,
        _ = connection => return Err("连接提前关闭".into()),
    };
    let mut columns = Vec::<String>::new();
    let mut rows = Vec::<V>::new();
    let mut truncated = false;
    for msg in msgs {
        if let SimpleQueryMessage::Row(row) = msg {
            if columns.is_empty() {
                columns = row.columns().iter().map(|c| c.name().to_owned()).collect();
            }
            if rows.len() >= limit {
                truncated = true;
                break;
            }
            let mut obj = serde_json::Map::new();
            for (idx, col) in columns.iter().enumerate() {
                obj.insert(col.clone(), mask_cell(col, row.get(idx).map(str::to_owned)));
            }
            rows.push(V::Object(obj));
        }
    }
    Ok(json!({"columns": columns, "rows": rows, "row_count": rows.len(), "truncated": truncated}))
}

async fn run_pg_exec_clean(t: &Target, password: &str, sql: &str) -> DriverResult<u64> {
    use tokio_postgres::{Config, config::SslMode};
    let mut cfg = Config::new();
    cfg.host(&t.host).port(t.port).user(&t.user).password(password)
        .ssl_mode(if t.local() { SslMode::Prefer } else { SslMode::Require });
    if !t.database.is_empty() { cfg.dbname(&t.database); }
    let tls = postgres_native_tls::MakeTlsConnector::new(native_tls::TlsConnector::new()?);
    let (mut client, connection) = cfg.connect(tls).await?;
    let count = tokio::select! {
        r = async {
            let tx = client.transaction().await?;
            let n = tx.execute(sql, &[]).await?;
            tx.commit().await?;
            Ok::<u64, tokio_postgres::Error>(n)
        } => r?,
        _ = connection => return Err("连接提前关闭".into()),
    };
    Ok(count)
}

async fn run_mysql_query(t: &Target, password: &str, sql: &str, limit: usize) -> DriverResult<V> {
    use mysql_async::{Conn, OptsBuilder, SslOpts, Value, prelude::Queryable};
    let mut opts = OptsBuilder::default()
        .ip_or_hostname(&t.host).tcp_port(t.port)
        .user(Some(t.user.clone())).pass(Some(password)).prefer_socket(false);
    if !t.local() { opts = opts.ssl_opts(SslOpts::default()); }
    if !t.database.is_empty() { opts = opts.db_name(Some(t.database.clone())); }
    let mut conn = Conn::new(opts).await?;
    let raw_rows: Vec<mysql_async::Row> = conn.query(sql).await?;
    let mut columns = Vec::<String>::new();
    let mut rows = Vec::<V>::new();
    let mut truncated = false;
    for r in raw_rows {
        if columns.is_empty() {
            columns = r.columns_ref().iter().map(|c| c.name_str().into_owned()).collect();
        }
        if rows.len() >= limit {
            truncated = true;
            break;
        }
        let mut obj = serde_json::Map::new();
        for (idx, col) in columns.iter().enumerate() {
            let cell = match r.as_ref(idx) {
                None | Some(Value::NULL) => None,
                Some(Value::Bytes(b)) => Some(String::from_utf8_lossy(b).into_owned()),
                Some(Value::Int(n)) => Some(n.to_string()),
                Some(Value::UInt(n)) => Some(n.to_string()),
                Some(Value::Float(n)) => Some(n.to_string()),
                Some(Value::Double(n)) => Some(n.to_string()),
                Some(other) => Some(format!("{other:?}")),
            };
            obj.insert(col.clone(), mask_cell(col, cell));
        }
        rows.push(V::Object(obj));
    }
    let _ = conn.disconnect().await;
    Ok(json!({"columns": columns, "rows": rows, "row_count": rows.len(), "truncated": truncated}))
}

async fn run_mysql_exec(t: &Target, password: &str, sql: &str) -> DriverResult<u64> {
    use mysql_async::{Conn, OptsBuilder, SslOpts, TxOpts, prelude::Queryable};
    let mut opts = OptsBuilder::default()
        .ip_or_hostname(&t.host).tcp_port(t.port)
        .user(Some(t.user.clone())).pass(Some(password)).prefer_socket(false);
    if !t.local() { opts = opts.ssl_opts(SslOpts::default()); }
    if !t.database.is_empty() { opts = opts.db_name(Some(t.database.clone())); }
    let mut conn = Conn::new(opts).await?;
    let mut tx = conn.start_transaction(TxOpts::default()).await?;
    tx.query_drop(sql).await?;
    let affected = tx.affected_rows();
    tx.commit().await?;
    let _ = conn.disconnect().await;
    Ok(affected)
}

async fn run_mssql_query(t: &Target, password: &str, sql: &str, limit: usize) -> DriverResult<V> {
    use tiberius::{AuthMethod, Client, Config, EncryptionLevel};
    use tokio_util::compat::TokioAsyncWriteCompatExt;
    let mut cfg = Config::new();
    cfg.host(&t.host); cfg.port(t.port); cfg.encryption(EncryptionLevel::Required);
    if !t.database.is_empty() { cfg.database(&t.database); }
    cfg.authentication(AuthMethod::sql_server(&t.user, password));
    let stream = tokio::net::TcpStream::connect((t.host.as_str(), t.port)).await?;
    let mut client = Client::connect(cfg, stream.compat_write()).await?;
    let rows_raw = client.simple_query(sql).await?.into_first_result().await?;
    let mut columns = Vec::<String>::new();
    let mut rows = Vec::<V>::new();
    let mut truncated = false;
    for r in rows_raw {
        if columns.is_empty() {
            columns = r.columns().iter().map(|c| c.name().to_owned()).collect();
        }
        if rows.len() >= limit {
            truncated = true;
            break;
        }
        let mut obj = serde_json::Map::new();
        for (idx, col) in columns.iter().enumerate() {
            let text = r.try_get::<&str, _>(idx).ok().flatten().map(str::to_owned)
                .or_else(|| r.try_get::<i64, _>(idx).ok().flatten().map(|n| n.to_string()))
                .or_else(|| r.try_get::<i32, _>(idx).ok().flatten().map(|n| n.to_string()))
                .or_else(|| r.try_get::<f64, _>(idx).ok().flatten().map(|n| n.to_string()))
                .or_else(|| r.try_get::<bool, _>(idx).ok().flatten().map(|n| n.to_string()));
            obj.insert(col.clone(), mask_cell(col, text));
        }
        rows.push(V::Object(obj));
    }
    Ok(json!({"columns": columns, "rows": rows, "row_count": rows.len(), "truncated": truncated}))
}

async fn run_mssql_exec(t: &Target, password: &str, sql: &str) -> DriverResult<u64> {
    use tiberius::{AuthMethod, Client, Config, EncryptionLevel};
    use tokio_util::compat::TokioAsyncWriteCompatExt;
    let mut cfg = Config::new();
    cfg.host(&t.host); cfg.port(t.port); cfg.encryption(EncryptionLevel::Required);
    if !t.database.is_empty() { cfg.database(&t.database); }
    cfg.authentication(AuthMethod::sql_server(&t.user, password));
    let stream = tokio::net::TcpStream::connect((t.host.as_str(), t.port)).await?;
    let mut client = Client::connect(cfg, stream.compat_write()).await?;
    let res = client.execute(sql, &[]).await?;
    Ok(res.total())
}

pub(crate) async fn call(db: &Db, project_id: i64, tool: &str, args: &V) -> crate::agent_tools_fs::ToolOutcome {
    use crate::agent_tools_fs::ToolOutcome;
    let Some(conn_name) = args["connection"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return ToolOutcome::err("缺少 connection 参数");
    };
    let name_owned = conn_name.to_owned();
    let (target, pol, secret) = match db.run(false, move |c| resolve_connection(c, project_id, &name_owned)).await {
        Ok(v) => v,
        Err(e) => return ToolOutcome::err(e.1["message"].as_str().unwrap_or("无法读取数据库连接")),
    };
    let timeout = Duration::from_secs(pol.timeout_s);
    match tool {
        SCHEMA => {
            if !pol.allow_read {
                return ToolOutcome::err("当前项目数据库策略禁止读取");
            }
            let table = args["table"].as_str().map(str::trim).filter(|s| !s.is_empty());
            if let Some(tb) = table && !is_valid_ident(tb) {
                return ToolOutcome::err("表名包含非法字符");
            }
            let sql = match (target.kind.as_str(), table) {
                ("postgresql", None) => "SELECT table_schema,table_name,table_type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema,table_name LIMIT 200".to_owned(),
                ("postgresql", Some(tb)) => {
                    let t = tb.split('.').next_back().unwrap_or(tb);
                    format!("SELECT table_schema,table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_name='{t}' ORDER BY ordinal_position LIMIT 200")
                }
                ("mysql", None) => "SELECT table_schema,table_name,table_type FROM information_schema.tables WHERE table_schema=DATABASE() ORDER BY table_name LIMIT 200".to_owned(),
                ("mysql", Some(tb)) => {
                    let t = tb.split('.').next_back().unwrap_or(tb);
                    format!("SELECT table_name,column_name,column_type,is_nullable,column_key FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='{t}' ORDER BY ordinal_position LIMIT 200")
                }
                ("sqlserver", None) => "SELECT TOP 200 TABLE_SCHEMA,TABLE_NAME,TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA,TABLE_NAME".to_owned(),
                ("sqlserver", Some(tb)) => {
                    let t = tb.split('.').next_back().unwrap_or(tb);
                    format!("SELECT TOP 200 TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='{t}' ORDER BY ORDINAL_POSITION")
                }
                _ => return ToolOutcome::err("不支持的数据库类型"),
            };
            let res = tokio::time::timeout(timeout, async {
                match target.kind.as_str() {
                    "postgresql" => run_pg_query(&target, &secret, &sql, 200).await,
                    "mysql" => run_mysql_query(&target, &secret, &sql, 200).await,
                    "sqlserver" => run_mssql_query(&target, &secret, &sql, 200).await,
                    _ => Err("不支持的数据库类型".into()),
                }
            }).await;
            drop(secret);
            match res {
                Ok(Ok(data)) => ToolOutcome::ok(data.to_string(), data),
                Err(_) => ToolOutcome::err("读取数据库结构超时"),
                Ok(Err(_)) => ToolOutcome::err("读取数据库结构失败，请检查连接、凭据和 TLS 设置"),
            }
        }
        QUERY => {
            if !pol.allow_read {
                return ToolOutcome::err("当前项目数据库策略禁止查询");
            }
            let Some(sql) = args["sql"].as_str() else {
                return ToolOutcome::err("缺少 sql 参数");
            };
            match classify_sql(sql) {
                SqlKind::Read => {}
                SqlKind::Invalid(msg) => return ToolOutcome::err(msg),
                _ => return ToolOutcome::err("db_query 仅允许只读查询，写操作请使用 db_execute"),
            }
            let limit = args["limit"].as_u64().map(|n| (n as usize).clamp(1, pol.row_limit)).unwrap_or(pol.row_limit);
            let res = tokio::time::timeout(timeout, async {
                match target.kind.as_str() {
                    "postgresql" => run_pg_query(&target, &secret, sql, limit).await,
                    "mysql" => run_mysql_query(&target, &secret, sql, limit).await,
                    "sqlserver" => run_mssql_query(&target, &secret, sql, limit).await,
                    _ => Err("不支持的数据库类型".into()),
                }
            }).await;
            drop(secret);
            match res {
                Ok(Ok(data)) => ToolOutcome::ok(data.to_string(), data),
                Err(_) => ToolOutcome::err("数据库查询超时"),
                Ok(Err(_)) => ToolOutcome::err("数据库查询失败，请核对 SQL、权限和连接状态"),
            }
        }
        EXECUTE => {
            let Some(sql) = args["sql"].as_str() else {
                return ToolOutcome::err("缺少 sql 参数");
            };
            match classify_sql(sql) {
                SqlKind::Write if pol.allow_write => {}
                SqlKind::Ddl if pol.allow_ddl => {}
                SqlKind::Write => return ToolOutcome::err("当前项目数据库策略未开启写入权限（allow_write）"),
                SqlKind::Ddl => return ToolOutcome::err("当前项目数据库策略未开启结构变更权限（allow_ddl）"),
                SqlKind::Read => return ToolOutcome::err("只读查询请使用 db_query"),
                SqlKind::Invalid(msg) => return ToolOutcome::err(msg),
            }
            let res = tokio::time::timeout(timeout, async {
                match target.kind.as_str() {
                    "postgresql" => run_pg_exec_clean(&target, &secret, sql).await,
                    "mysql" => run_mysql_exec(&target, &secret, sql).await,
                    "sqlserver" => run_mssql_exec(&target, &secret, sql).await,
                    _ => Err("不支持的数据库类型".into()),
                }
            }).await;
            drop(secret);
            match res {
                Ok(Ok(rows_affected)) => {
                    let data = json!({"ok": true, "rows_affected": rows_affected});
                    ToolOutcome::ok(format!("执行成功，影响行数：{rows_affected}"), data)
                }
                Err(_) => ToolOutcome::err("数据库变更执行超时（请核对目标库状态）"),
                Ok(Err(_)) => ToolOutcome::err("数据库变更失败，事务已尝试回滚"),
            }
        }
        _ => ToolOutcome::err("未知数据库工具"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_sql_strictly_and_blocks_multi_statement() {
        assert_eq!(classify_sql("SELECT id FROM users;"), SqlKind::Read);
        assert_eq!(classify_sql("/* note */ WITH cte AS (SELECT 1) SELECT * FROM cte"), SqlKind::Read);
        assert_eq!(classify_sql("SELECT 'DROP TABLE x' AS note"), SqlKind::Read);
        assert!(matches!(classify_sql("SELECT 1; DROP TABLE users"), SqlKind::Invalid(_)));
        assert!(matches!(classify_sql("SELECT * FROM a; DELETE FROM a"), SqlKind::Invalid(_)));
        assert_eq!(classify_sql("UPDATE users SET name='a' WHERE id=1"), SqlKind::Write);
        assert_eq!(classify_sql("CREATE TABLE demo(id INT)"), SqlKind::Ddl);
    }

    #[test]
    fn masks_sensitive_columns() {
        assert_eq!(mask_cell("password_hash", Some("abc".into())), json!("[已脱敏]"));
        assert_eq!(mask_cell("api_token", Some("xyz".into())), json!("[已脱敏]"));
        assert_eq!(mask_cell("username", Some("alice".into())), json!("alice"));
    }
}
