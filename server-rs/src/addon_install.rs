//! Install an offline *declaration*, never a URL, executable, or live session.
use super::{disk, local, random, root, valid_name};
use crate::{input::Input, microapps::read, microvalidate::text, store::*};
use std::{fs, io::Write, path::PathBuf, time::Duration};
static WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
fn invalid() -> Fault {
    fail(400, "仅支持宿主预置的离线资料或回环连接器声明")
}
fn conflict() -> Fault {
    fail(409, "本机存在同名资料，已保留原件")
}
fn io_error(_: std::io::Error) -> Fault {
    fail(503, "无法访问宿主预置资料")
}
fn get<'a>(m: &'a V, keys: &[&str]) -> &'a str {
    keys.iter()
        .find_map(|k| m[*k].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("")
}
fn detail(kind: &str, ident: &str) -> Result {
    if !valid_name(ident) || ident.starts_with('.') || ident.len() > 120 {
        return Err(invalid());
    }
    let dir = root("CHATCODER_MARKET_DIR")?.join("details").join(kind);
    let leaf = format!("{ident}.json");
    local(&dir.join(&leaf))?;
    let (item, _) = read(&dir, &leaf).ok_or_else(invalid)?;
    if item["kind"] != kind || item["ident"] != ident {
        return Err(invalid());
    }
    Ok(item)
}

fn transport(v: &V) -> &'static str {
    match text(&v["protocol"]) {
        "sse" => "sse",
        "websocket" => "websocket",
        "stdio" => "stdio",
        _ => "http",
    }
}
fn connectors(c: &Connection, ident: &str, data: &V) -> Result {
    let servers = data["config"]["servers"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| fail(400, "市场未提供该连接器的 MCP 配置"))?;
    if servers.len() > 64 {
        return Err(invalid());
    }
    let desc = get(data, &["description_cn", "description"]);
    let mut names = vec![];
    for row in servers {
        let name = row["name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text(&data["connector_name"]))
            .trim();
        let url = text(&row["url"]).trim();
        if name.is_empty() || url.is_empty() {
            continue;
        }
        if name.len() > 120
            || !valid_name(name)
            || !row.as_object().is_some_and(|v| {
                v.keys()
                    .all(|k| matches!(k.as_str(), "name" | "url" | "protocol"))
            })
        {
            return Err(invalid());
        }
        let proto = transport(row);
        let u = reqwest::Url::parse(url).map_err(|_| invalid())?;
        if proto == "stdio"
            || !matches!(u.scheme(), "http" | "ws")
            || !matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
            || u.port().is_none()
            || u.query().is_some()
            || u.fragment().is_some()
            || !u.username().is_empty()
            || u.password().is_some()
        {
            return Err(invalid());
        }
        let meta = json!({"market":"qoder","market_id":ident,"market_icon_url":"","protocol":text(&row["protocol"]),"qoder_url":""});
        let existing=c.query_row("SELECT id,source,is_active,CASE WHEN json_valid(meta) THEN json_extract(meta,'$.market_id') END
            FROM mcp_servers WHERE name=?1",[name],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?,r.get::<_,Option<String>>(3)?))).optional()?;
        match existing {
            Some((id, src, false, market_id))
                if src == "qoder" && market_id.as_deref() == Some(ident) =>
            {
                c.execute("UPDATE mcp_servers SET url=?1,transport=?2,description=coalesce(nullif(?3,''),description),meta=?4,
                    updated_at=CURRENT_TIMESTAMP WHERE id=?5",params![url,proto,desc,meta.to_string(),id])?;
            }
            Some(_) => return Err(conflict()),
            None => {
                c.execute("INSERT INTO mcp_servers(name,display_name,description,source,transport,url,is_active,meta)
                    VALUES(?1,?1,?2,'qoder',?3,?4,0,?5)",params![name,desc,proto,url,meta.to_string()])?;
            }
        }
        names.push(name)
    }
    if names.is_empty() {
        return Err(fail(400, "该连接器的配置缺少必要字段，无法安装"));
    }
    Ok(
        json!({"ok":true,"kind":"connector","name":names[0],"connectors":names,"transport":transport(&servers[0]),"enabled":false}),
    )
}

struct Pending {
    temp: PathBuf,
    dest: PathBuf,
    published: bool,
    committed: bool,
}
impl Drop for Pending {
    fn drop(&mut self) {
        if !self.committed {
            let dir = if self.published {
                &self.dest
            } else {
                &self.temp
            };
            if local(dir).is_ok() {
                let _ = fs::remove_file(dir.join("SKILL.md"));
                let _ = fs::remove_dir(dir);
            }
        }
    }
}
fn prepare(name: &str, doc: &str) -> Result<Pending> {
    if !valid_name(name) || name.starts_with('.') || name.contains("..") || name.len() > 120 {
        return Err(fail(400, "市场返回的技能名非法，无法安装"));
    }
    if doc.trim().is_empty() {
        return Err(invalid());
    }
    let folder = root("CHATCODER_SKILLS_DIR")?.join("qoder");
    let dest = folder.join(name);
    local(&dest)?;
    if dest.exists() {
        return Err(conflict());
    }
    fs::create_dir_all(&folder).map_err(io_error)?;
    let temp = folder.join(format!(".import-{}", random()?));
    fs::create_dir(&temp).map_err(io_error)?;
    let pending = Pending {
        temp,
        dest,
        published: false,
        committed: false,
    };
    let mut file = fs::File::create_new(pending.temp.join("SKILL.md")).map_err(io_error)?;
    let content = if cfg!(windows) {
        doc.replace('\n', "\r\n")
    } else {
        doc.to_owned()
    };
    file.write_all(content.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(io_error)?;
    Ok(pending)
}
async fn skill(db: &Db, data: V, ident: String, display: String, desc: String) -> Result {
    let name = get(&data, &["skill_name", "display_name"])
        .trim()
        .to_owned();
    let display = if display.is_empty() {
        get(
            &data,
            &[
                "skill_name_cn",
                "display_name_cn",
                "skill_name",
                "display_name",
            ],
        )
        .to_owned()
    } else {
        display
    };
    let desc = if desc.is_empty() {
        get(&data, &["description_cn", "description"]).to_owned()
    } else {
        desc
    };
    let (mut item, bytes, name) = disk(move || {
        let doc = text(&data["readme_content"]);
        Ok((prepare(&name, doc)?, doc.len(), name))
    })
    .await?;
    let (mut item,result)=db.run(true,move|c|{
        let source=c.query_row("SELECT source FROM skills WHERE name=?1",[&name],|r|r.get::<_,String>(0)).optional()?;
        let label=if source.as_ref().is_some_and(|s|s!="qoder"){format!("qoder:{name}")}else{name.clone()};
        let meta=json!({"market_id":ident,"market_icon_url":"","origin":"local-cache"});
        let inserted=c.execute("INSERT INTO skills(name,display_name,description,source,path,is_active,auto_load,meta)
            SELECT ?1,?2,?3,'qoder',?4,0,0,?5 WHERE NOT EXISTS(SELECT 1 FROM skills WHERE name=?1)",
            params![label,display,desc,item.dest.to_string_lossy(),meta.to_string()])?;
        if inserted!=1||item.dest.exists(){return Err(conflict())}
        local(&item.dest)?;
        fs::rename(&item.temp,&item.dest).map_err(io_error)?;
        item.published=true;
        let reply=json!({"ok":true,"kind":"skill","name":name,"path":item.dest,"skillId":c.last_insert_rowid(),"updated":false,"bytes":bytes});
        Ok((item,reply))
    }).await?;
    item.committed = true;
    Ok(result)
}

pub(super) async fn install(db: Db, i: Input) -> Result {
    let kind = i.required("kind")?.to_owned();
    let ident = i.required("ident")?.to_owned();
    let display = i.text("display_name")?.unwrap_or("").to_owned();
    let desc = i.text("description")?.unwrap_or("").to_owned();
    match kind.as_str() {
        "skill" | "connector" => {}
        "plugin" => return Err(fail(400, "离线插件请使用已授权的本机资料目录导入")),
        _ => return Err(fail(400, "kind 必须为 plugin / skill / connector")),
    }
    tokio::spawn(async move {
        let _lock = tokio::time::timeout(Duration::from_secs(3), WRITES.lock())
            .await
            .map_err(|_| fail(503, "离线目录正在更新"))?;
        let (kind, ident, cached) = disk(move || Ok((kind.clone(), ident.clone(), detail(&kind, &ident)))).await?;
        let data=match cached {
            Ok(data)=>data,
            Err(_) if std::env::var("CHATCODER_MARKET_ONLINE").as_deref()==Ok("1") &&
                valid_name(&ident) && !ident.starts_with('.') && ident.len()<=120 => {
                let mut url=reqwest::Url::parse("https://qoder.com.cn/apphub/api/v1/marketplace/").map_err(|_|invalid())?;
                url.path_segments_mut().map_err(|_|invalid())?.pop_if_empty().push(&format!("{kind}s")).push(&ident).push("detail");
                super::browse::public_json(url).await.ok_or_else(||fail(502,"未能读取市场详情，请稍后重试"))?
            }
            Err(e)=>return Err(e),
        };
        if kind == "connector" {
            db.run(true, move |c| connectors(c, &ident, &data)).await
        } else {
            skill(&db, data, ident, display, desc).await
        }
    })
    .await
    .map_err(|_| fail(503, "离线资料安装中断"))?
}
