//! plan-20261217-kernel：测试只执行固定版本查询。远端强制校验证书，连接期间不持有应用库事务。
use crate::store::*;
use std::time::Duration;
use zeroize::Zeroizing;

#[derive(Clone, PartialEq)]
pub(crate) struct Target {
    pub(crate) id: i64,
    pub(crate) project: i64,
    pub(crate) kind: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) database: String,
    pub(crate) user: String,
    pub(crate) cipher: String,
    pub(crate) timeout: u64,
}

pub(crate) fn load(c: &Connection, id: i64) -> Result<Target> {
    c.query_row("SELECT d.id,d.project_id,d.kind,d.host,coalesce(nullif(d.port,0),CASE d.kind WHEN 'mysql' THEN 3306 WHEN 'postgresql' THEN 5432 ELSE 1433 END),
       coalesce(d.\"database\",''),coalesce(d.username,''),coalesce(d.password_enc,''),
       max(1,min(60,coalesce((SELECT timeout_s FROM db_policies WHERE project_id=d.project_id ORDER BY id LIMIT 1),15)))
       FROM db_connections d JOIN projects p ON d.project_id=p.id AND NOT p.archived WHERE d.id=?",
       [id],|r|Ok(Target{id:r.get(0)?,project:r.get(1)?,kind:r.get(2)?,host:r.get(3)?,port:r.get(4)?,
           database:r.get(5)?,user:r.get(6)?,cipher:r.get(7)?,timeout:u64::from(r.get::<_,u16>(8)?)}))
       .optional()?.ok_or_else(||fail(404,"连接或所属项目不存在"))
}
impl Target {
    pub(crate) fn context(&self) -> String {
        format!(
            "chatcoder/database/v1/{}",
            json!([
                self.project,
                self.id,
                self.kind,
                self.host,
                self.port,
                self.database,
                self.user
            ])
        )
    }
    pub(crate) fn local(&self) -> bool {
        self.host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|h| h.is_loopback())
    }
    pub(crate) fn validate(&self) -> Result<()> {
        if self.host.is_empty()
            || self.host.len() > 255
            || self.port == 0
            || !self
                .host
                .bytes()
                .all(|v| v.is_ascii_alphanumeric() || b".-_:".contains(&v))
            || self.user.chars().any(char::is_control)
            || self.database.chars().any(char::is_control)
        {
            return Err(fail(422, "请检查主机、端口、数据库和用户名"));
        }
        Ok(())
    }
}

// 变更连接身份后，旧密码不可自动投往新地址。密码留空仅在连接身份不变时保留。
pub fn save(c: &Connection, mut input: crate::input::Input) -> Result {
    let previous = if input.method == "PATCH" {
        Some(load(c, input.id("conn_id")?)?)
    } else {
        None
    };
    let password = match input
        .body
        .as_object_mut()
        .and_then(|m| m.remove("password"))
    {
        None | Some(V::Null) => None,
        Some(V::String(v)) if v.len() <= 4096 && !v.contains('\0') => Some(Zeroizing::new(v)),
        _ => return Err(fail(422, "数据库密码格式无效")),
    };
    let answer = crate::panel_db::handle(c, &input)?;
    let id = previous
        .as_ref()
        .map(|p| p.id)
        .or_else(|| answer["id"].as_i64())
        .ok_or_else(|| fail(500, "未确认连接编号"))?;
    let target = load(c, id)?;
    target.validate()?;
    if let Some(password) = password {
        let data = if password.is_empty() {
            None
        } else {
            Some(crate::key_vault::seal_db(&target.context(), &password)?)
        };
        c.execute(
            "UPDATE db_connections SET password_enc=? WHERE id=?",
            params![data, id],
        )?;
    } else if previous
        .as_ref()
        .is_some_and(|p| !p.cipher.is_empty() && p.context() != target.context())
    {
        return Err(fail(409, "连接身份已改变，请重新输入数据库密码"));
    }
    Ok(answer)
}

pub async fn test(db: &Db, id: i64) -> Result {
    let (target, secret) = db
        .run_then(
            false,
            move |c| load(c, id),
            |t| {
                t.validate()?;
                let secret = if t.cipher.is_empty() {
                    Zeroizing::new(String::new())
                } else {
                    crate::key_vault::open_db(&t.context(), &t.cipher)?
                };
                Ok::<_, Fault>((t, secret))
            },
        )
        .await??;
    let result = tokio::time::timeout(
        Duration::from_secs(target.timeout),
        version(&target, &secret),
    )
    .await;
    drop(secret);
    if db.run(false, move |c| load(c, id)).await? != target {
        return Err(fail(409, "测试期间连接已变更"));
    }
    match result {
        Ok(Ok(v)) if !v.trim().is_empty() => Ok(
            json!({"ok":true,"server":v.chars().filter(|v|!v.is_control()).take(120).collect::<String>()}),
        ),
        Err(_) => Ok(json!({"ok":false,"error":"数据库连接或版本查询超时"})),
        _ => Ok(json!({"ok":false,"error":"无法读取数据库版本，请检查服务、凭据和 TLS 证书。"})),
    }
}
type DriverResult<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
async fn version(t: &Target, password: &str) -> DriverResult<String> {
    match t.kind.as_str() {
        "postgresql" => postgres(t, password).await,
        "mysql" => mysql(t, password).await,
        "sqlserver" => sqlserver(t, password).await,
        _ => Err("不支持此数据库类型".into()),
    }
}
async fn postgres(t: &Target, password: &str) -> DriverResult<String> {
    use tokio_postgres::{Config, SimpleQueryMessage, config::SslMode};
    let mut config = Config::new();
    config
        .host(&t.host)
        .port(t.port)
        .user(&t.user)
        .password(password)
        .ssl_mode(if t.local() {
            SslMode::Prefer
        } else {
            SslMode::Require
        });
    if !t.database.is_empty() {
        config.dbname(&t.database);
    }
    let tls = postgres_native_tls::MakeTlsConnector::new(native_tls::TlsConnector::new()?);
    let (client, connection) = config.connect(tls).await?;
    // 两个 future 一起退出，超时后不留下脱离请求的连接任务。
    let records = tokio::select! {
        rows=client.simple_query("SELECT version()")=>rows?,
        _=connection=>return Err("连接提前关闭".into()),
    };
    for result in &records {
        if let SimpleQueryMessage::Row(row) = result {
            return Ok(row.get(0).ok_or("无版本")?.to_owned());
        }
    }
    Err("无版本".into())
}
async fn mysql(t: &Target, password: &str) -> DriverResult<String> {
    use mysql_async::{Conn, OptsBuilder, SslOpts, prelude::Queryable};
    let mut options = OptsBuilder::default()
        .ip_or_hostname(&t.host)
        .tcp_port(t.port)
        .user(Some(t.user.clone()))
        .pass(Some(password))
        .prefer_socket(false);
    if !t.local() {
        options = options.ssl_opts(SslOpts::default())
    }
    if !t.database.is_empty() {
        options = options.db_name(Some(t.database.clone()))
    }
    let mut conn = Conn::new(options).await?;
    let version: Option<String> = conn.query_first("SELECT VERSION()").await?;
    conn.disconnect().await?;
    Ok(format!(
        "MySQL {}",
        version.filter(|v| !v.trim().is_empty()).ok_or("无版本")?
    ))
}
async fn sqlserver(t: &Target, password: &str) -> DriverResult<String> {
    use tiberius::{AuthMethod, Client, Config, EncryptionLevel};
    use tokio_util::compat::TokioAsyncWriteCompatExt;
    let mut config = Config::new();
    config.host(&t.host);
    config.port(t.port);
    config.encryption(EncryptionLevel::Required);
    if !t.database.is_empty() {
        config.database(&t.database);
    }
    config.authentication(AuthMethod::sql_server(&t.user, password));
    let stream = tokio::net::TcpStream::connect((t.host.as_str(), t.port)).await?;
    let mut client = Client::connect(config, stream.compat_write()).await?;
    let row = client
        .simple_query("SELECT @@VERSION")
        .await?
        .into_row()
        .await?
        .ok_or("无结果")?;
    Ok(row.try_get::<&str, _>(0)?.ok_or("无版本")?.to_owned())
}
