//! 协作目录只读本地模型元数据；不探测其他程序、不拉起工具、不返回任何登录配置。
use crate::{
    input::{Input, invalid, validation},
    prefix::{id, list},
    roles,
    store::*,
};
use std::collections::HashSet;
#[path = "account_snapshot.rs"]
pub(crate) mod account_snapshot;
pub(crate) const DISCOVERY_ROUTE: &str = "/api/collaboration/agents/{agent}";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum DiscoveryAgent {
    Codex,
    Antigravity,
    ChatCoder,
}

pub(crate) fn discovery_input(i: &Input) -> Result<(DiscoveryAgent, bool)> {
    let agent = match i.ids.get("agent").map(String::as_str) {
        Some("codex") => Ok(DiscoveryAgent::Codex),
        Some("antigravity") => Ok(DiscoveryAgent::Antigravity),
        Some("chatcoder") => Ok(DiscoveryAgent::ChatCoder),
        Some(got) => {
            let expected = "'codex', 'antigravity' or 'chatcoder'";
            Err(validation(
                "path", "agent", json!(got), "literal_error",
                format!("Input should be {expected}"), Some(json!({"expected":expected})),
            ))
        }
        None => Err(invalid("path", "agent", "missing", V::Null)),
    };
    match (agent, i.flag("refresh")) {
        (Ok(agent), Ok(refresh)) => Ok((agent, refresh)),
        (Err(mut path), Err(query)) => {
            if let (Some(details), Some(query_details)) =
                (path.1["detail"].as_array_mut(), query.1["detail"].as_array())
            {
                details.extend(query_details.iter().cloned());
            }
            Err(path)
        }
        (Err(fault), _) | (_, Err(fault)) => Err(fault),
    }
}

pub fn models(c: &Connection) -> Result {
    let models = rows(
        c,
        r#"SELECT CAST(m.id AS TEXT) AS id, m.name AS model_name, m.provider_id,coalesce(p.name,m.provider,'') AS provider_name,
          m.context_window AS window,
          CASE typeof(m.reasoning_efforts)
             WHEN 'null' THEN 'null' WHEN 'text' THEN m.reasoning_efforts ELSE '' END AS efforts_raw
          FROM models m LEFT JOIN providers p ON p.id=m.provider_id
          WHERE m.is_active AND (m.provider_id IS NULL OR p.is_active)
          AND (NOT EXISTS (SELECT 1 FROM provider_credentials k WHERE k.provider_id=p.id)
               OR EXISTS (SELECT 1 FROM provider_credentials k WHERE k.provider_id=p.id AND k.is_active AND k.status!='disabled'))
          AND CASE WHEN coalesce(m.api_format,'')!='trae' THEN 1
                   WHEN typeof(m.trae_meta)='text' AND json_valid(m.trae_meta)
                        THEN json_type(m.trae_meta,'$.is_available')='true'
                   ELSE 0 END
          ORDER BY p.sort_order,m.provider_id,m.id"#,
        [],
    )?;
    let mut items = Vec::with_capacity(models.len());
    for mut item in models {
        // Malformed optional storage must not poison unrelated entries or make
        // a corrupt candidate look verified. Only public, normalized levels leave.
        let efforts_raw = item.as_object_mut().unwrap().remove("efforts_raw");
        let decoded = efforts_raw.as_ref().and_then(V::as_str)
            .and_then(|raw| serde_json::from_str::<V>(raw).ok());
        let levels = match decoded.as_ref() {
            Some(V::Null) => &[][..],
            Some(V::Array(levels)) => levels,
            _ => continue,
        };
        let brand = item["provider_name"].as_str().unwrap_or_default();
        let model = item["model_name"].as_str().unwrap_or_default();
        item["name"] = if brand.is_empty() {
            json!(model)
        } else {
            json!(format!("{brand} / {model}"))
        };
        let levels = levels.iter()
            .filter_map(V::as_str)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let default = if levels.contains(&"medium") {
            "medium"
        } else {
            levels.first().copied().unwrap_or_default()
        };
        let efforts = json!(levels);
        item["default"] = json!(default);
        item["efforts"] = efforts;
        items.push(item);
    }
    let error = if items.is_empty() {
        "请在设置中启用供应商和模型"
    } else {
        ""
    };
    Ok(json!({"agent":"chatcoder","models":items,"error":error,"installed":true,"path":"内置引擎"}))
}
pub fn members(c: &Connection, v: &V) -> Result<Vec<V>> {
    let choices = list(v);
    if choices.is_empty() {
        return Ok(vec![]);
    }
    let mut ids = HashSet::new();
    for item in choices {
        if !ids.insert(item["agent"].as_str()) {
            return Err(fail(422, "每个软件只能选择一个模型"));
        }
    }
    let info = models(c)?;
    let mut out = vec![];
    for choice in choices {
        if choice["agent"] == "codex" {
            let account = crate::desktop_accounts::active(c)?;
            let mut member = json!({"agent":"codex","model":choice["model"],"name":choice["model"],
                "account_id":account.id,"effort":choice["effort"].as_str().unwrap_or("")});
            if !list(&choice["roles"]).is_empty() {
                member["roles"] = choice["roles"].clone();
            }
            out.push(member);
            continue;
        }
        if choice["agent"] == "antigravity" {
            crate::agy_cli::check_cached_model(choice)?;
            let effort = choice["effort"].as_str().unwrap_or("");
            let variant = choice["variant"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| choice["model"].as_str())
                .unwrap_or("");
            let mut member = json!({"agent":"antigravity","model":choice["model"],"variant":variant,
                "name":choice["name"].as_str().unwrap_or_else(||choice["model"].as_str().unwrap_or("")),
                "effort":effort});
            if !list(&choice["roles"]).is_empty() {
                member["roles"] = choice["roles"].clone();
            }
            out.push(member);
            continue;
        }
        if choice["agent"] != "chatcoder" {
            return Err(fail(409, "外部成员需先在兼容后端验证"));
        }
        let err = info["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("该模型已不可用，请重新扫描");
        let model = list(&info["models"])
            .iter()
            .find(|m| m["id"] == choice["model"])
            .ok_or_else(|| fail(422, err))?;
        let effort = choice["effort"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| model["default"].as_str().unwrap_or(""));
        if !effort.is_empty() && !list(&model["efforts"]).iter().any(|v| v == effort) {
            return Err(fail(422, "模型不支持这个思考深度"));
        }
        let mut v = json!({"agent":"chatcoder","model":model["id"],"variant":model["id"],"effort":effort,"window":model["window"],"name":model["name"]});
        if !list(&choice["roles"]).is_empty() {
            v["roles"] = choice["roles"].clone()
        }
        out.push(v)
    }
    Ok(out)
}
fn catalog(c: &Connection) -> Result {
    let mut out = vec![];
    let skills = rows(
        c,
        "SELECT name,coalesce(nullif(display_name,''),name) AS label,(coalesce(path,'')!='' OR length(trim(coalesce(content,'')))>0) AS available,
            CASE WHEN trim(coalesce(content,''))='' THEN lower(replace(coalesce(path,''),char(92),'/')) LIKE '%/skill.md' OR lower(path)='skill.md'
            WHEN length(trim(content))>12000 THEN 0 ELSE substr(trim(content),1,12000) END AS probe FROM skills WHERE is_active ORDER BY name",
        [],
    )?;
    for mut s in skills {
        let available = id(&s["available"]) != 0;
        s.as_object_mut().unwrap().remove("available");
        s["kind"] = json!("skill");
        let probe = s
            .as_object_mut()
            .unwrap()
            .remove("probe")
            .unwrap_or(V::Null);
        let portable = id(&probe) == 1
            || probe.as_str().is_some_and(|value| {
                // 只判断目录元数据的可选成员，正文不出函数；实际分发必须另行授权。
                let lower = value.to_ascii_lowercase();
                ![
                    "private key",
                    "api_key",
                    "api-key",
                    "apikey",
                    "secret",
                    "password",
                    "token",
                    "authorization",
                    "bearer ",
                    "sk-",
                ]
                .iter()
                .any(|marker| lower.contains(marker))
            });
        s["agents"] = if portable {
            json!(["chatcoder", "codex", "antigravity"])
        } else if available {
            json!(["chatcoder"])
        } else {
            json!([])
        };
        s["hint"] = json!(if portable {
            "向所选成员注入技能说明"
        } else {
            "仅限本机引用，正文缺失、过长或含敏感字段"
        });
        out.push(s)
    }
    for mut m in rows(
        c,
        &format!(
            "SELECT name,coalesce(nullif(display_name,''),name) AS label,coalesce(json_array_length(tools),0) AS n,
                coalesce(command,'') AS command,coalesce(args,'[]') AS args,coalesce(env,'{{}}') AS env,
                coalesce(url,'') AS url,coalesce(transport,'') AS transport,coalesce(meta,'{{}}') AS meta
             FROM mcp_servers WHERE is_active AND {} ORDER BY name",
            crate::extensions::AVAILABLE_MCP_ROW
        ),
        [],
    )? {
        let available = id(&m["n"]) != 0;
        let remote_safe = crate::room_resources::safe_mcp_endpoint(&m).is_some();
        if let Some(obj) = m.as_object_mut() {
            for k in ["n", "command", "args", "env", "url", "transport", "meta"] {
                obj.remove(k);
            }
        }
        m["kind"] = json!("mcp");
        m["agents"] = if remote_safe {
            json!(["chatcoder", "codex", "antigravity"])
        } else if available {
            json!(["chatcoder"])
        } else {
            json!([])
        };
        m["hint"] = json!(if remote_safe {
            "安全 HTTPS 远程 MCP，可分发给所选成员（不转发认证配置）"
        } else if available {
            "只引用本机工具，不转发程序、环境变量或认证配置"
        } else {
            "请先在扩展管理刷新工具清单"
        });
        out.push(m)
    }
    Ok(V::Array(out))
}
fn candidates(c: &Connection, i: &Input) -> Result {
    let cap = i.inclusive("limit", 1, 60)?.unwrap_or(30);
    let project = if i.flag("all_projects")? {
        None
    } else {
        i.int("project_id")?
    };
    let current = i.int("room_id")?;
    let include = i.flag("include_archived")?;
    let needle = i.query.get("query").map_or("", |v| v.trim()).to_lowercase();
    let like = format!("%{needle}%");
    let mut chat = rows(
        c,
        r#"SELECT 'chat' AS kind,s.id,coalesce(nullif(s.title,''),'会话 #'||s.id) AS title,s.project_id,coalesce(nullif(p.name,''),'无项目') AS project_name,
      s.status='archived' AS "archived#bool",coalesce((SELECT max(m.created_at) FROM messages m WHERE m.session_id=s.id AND m.deleted=0),s.updated_at,s.created_at) AS updated_at,
      CASE WHEN s.side_kind='side' THEN '子会话' ELSE '常规会话' END AS summary_hint
      FROM sessions s LEFT JOIN projects p ON p.id=s.project_id
      WHERE coalesce(s.side_kind,'')!='bot' AND (?1 IS NULL OR s.project_id=?1) AND (?2 OR (s.status!='archived' AND coalesce(p.archived,0)=0))
      AND (?3='%%' OR lower(s.title) LIKE ?3 OR lower(p.name) LIKE ?3) ORDER BY updated_at DESC,s.id DESC LIMIT ?4"#,
        params![project, include, like, cap],
    )?;
    let mut rooms = rows(
        c,
        r#"SELECT 'collaboration' AS kind,r.id,coalesce(nullif(r.title,''),'协作会话 #'||r.id) AS title,r.project_id,coalesce(nullif(p.name,''),'无项目') AS project_name,
      r.archived AS "archived#bool",r.updated AS updated_at,r.members AS "members#json"
      FROM collaboration_rooms r LEFT JOIN projects p ON p.id=r.project_id
      WHERE (?1 IS NULL OR r.project_id=?1) AND (?2 OR (r.archived=0 AND coalesce(p.archived,0)=0))
      AND (?3='%%' OR lower(r.title) LIKE ?3 OR lower(p.name) LIKE ?3) AND (?5 IS NULL OR r.id!=?5) ORDER BY r.updated DESC,r.id DESC LIMIT ?4"#,
        params![project, include, like, cap, current],
    )?;
    for v in &mut rooms {
        let labels = list(&v["members"])
            .iter()
            .filter_map(|m| m["agent"].as_str())
            .map(|s| {
                let mut name = s.to_ascii_lowercase();
                if let Some(t) = name.get_mut(..1) {
                    t.make_ascii_uppercase()
                }
                name
            })
            .collect::<Vec<_>>()
            .join(" / ");
        v["summary_hint"] = if labels.is_empty() {
            json!("协作会话")
        } else {
            json!(format!("协作 · {labels}"))
        };
        v.as_object_mut().unwrap().remove("members");
        let stamp = id(&v["updated_at"]);
        v["updated_at"] = if stamp == 0 {
            json!("")
        } else {
            json!(
                chrono::DateTime::from_timestamp_millis(stamp)
                    .map(|d| d.to_rfc3339_opts(
                        if stamp % 1000 == 0 {
                            chrono::SecondsFormat::Secs
                        } else {
                            chrono::SecondsFormat::Micros
                        },
                        true
                    ))
                    .unwrap_or_default()
            )
        };
    }
    for v in &mut chat {
        if let Some(s) = v["updated_at"].as_str() {
            let t = s.replace(' ', "T");
            v["updated_at"] = json!(if t.ends_with('Z') {
                t
            } else {
                format!("{}Z", t.trim_end_matches("+00:00"))
            })
        }
    }
    chat.extend(rooms);
    chat.sort_by_cached_key(|row| {
        std::cmp::Reverse(
            row["updated_at"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|v| v.timestamp_micros())
                .unwrap_or_default(),
        )
    });
    chat.truncate(cap as usize);
    Ok(V::Array(chat))
}
pub fn handle(c: &Connection, i: &Input) -> Result {
    match i.route {
        "/api/collaboration/accounts" | "/api/collaboration/accounts/{account_id}" => {
            account_snapshot::handle(c, i)
        }
        "/api/collaboration/session-candidates" => candidates(c, i),
        "/api/collaboration/resources" => catalog(c),
        _ => roles::handle(c, i),
    }
}

#[cfg(test)]
mod discovery_tests {
    use super::*;

    fn input(agent: &str, refresh: Option<&str>) -> Input {
        Input {
            route: DISCOVERY_ROUTE,
            method: "GET".into(),
            ids: [("agent".into(), agent.into())].into_iter().collect(),
            query: refresh.into_iter().map(|v| ("refresh".into(), v.into())).collect(),
            body: V::Null,
        }
    }

    #[test]
    fn literal_and_boolean_errors_are_independent_of_the_discovery_branch() {
        for (name, kind) in [
            ("codex", DiscoveryAgent::Codex),
            ("antigravity", DiscoveryAgent::Antigravity),
            ("chatcoder", DiscoveryAgent::ChatCoder),
        ] {
            for raw in ["1", "TrUe", "YES", "ON", "t", "Y"] {
                assert_eq!(discovery_input(&input(name, Some(raw))).unwrap(), (kind, true));
            }
            for raw in ["0", "FaLsE", "NO", "OFF", "f", "N"] {
                assert_eq!(discovery_input(&input(name, Some(raw))).unwrap(), (kind, false));
            }
            assert_eq!(discovery_input(&input(name, None)).unwrap(), (kind, false));
            for raw in ["", " true", "01", "please"] {
                let bad = discovery_input(&input(name, Some(raw))).unwrap_err();
                assert_eq!(bad.0.as_u16(), 422);
                assert_eq!(bad.1["detail"][0]["loc"], json!(["query","refresh"]));
                assert_eq!(bad.1["detail"][0]["type"], "bool_parsing");
            }
        }

        let bad = discovery_input(&input("ChatCoder", Some("maybe"))).unwrap_err();
        assert_eq!(bad.0.as_u16(), 422);
        assert_eq!(bad.1["detail"], json!([
            {"loc":["path","agent"],"input":"ChatCoder","type":"literal_error",
              "msg":"Input should be 'codex', 'antigravity' or 'chatcoder'",
              "ctx":{"expected":"'codex', 'antigravity' or 'chatcoder'"}},
            {"loc":["query","refresh"],"input":"maybe","type":"bool_parsing",
              "msg":"Input should be a valid boolean, unable to interpret input"}
        ]));
    }

    #[test]
    fn unusable_local_model_rows_do_not_poison_the_verified_directory() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"
            CREATE TABLE providers(id INTEGER,name TEXT,is_active INTEGER,sort_order INTEGER);
            CREATE TABLE provider_credentials(provider_id INTEGER,is_active INTEGER,status TEXT);
            CREATE TABLE models(id INTEGER,name TEXT,provider_id INTEGER,provider TEXT,context_window INTEGER,
                reasoning_efforts TEXT,is_active INTEGER,api_format TEXT,trae_meta TEXT);
            INSERT INTO providers VALUES(1,'Local',1,1),(2,'Paused',0,0),(3,'Disabled',1,2);
            INSERT INTO provider_credentials VALUES(3,1,'disabled');
            INSERT INTO models VALUES
                (1,'clean',1,NULL,100,'["low","medium",3,""]',1,'responses',NULL),
                (2,'bad-trae',1,NULL,100,'[]',1,'trae','{'),
                (3,'bad-levels',1,NULL,100,'[',1,'responses',NULL),
                (4,'verified-trae',1,NULL,100,'["high"]',1,'trae','{"is_available":true}'),
                (5,'paused',2,NULL,100,'[]',1,'responses',NULL),
                (6,'disabled-key',3,NULL,100,'[]',1,'responses',NULL),
                (7,'not-available',1,NULL,100,'[]',1,'trae','{"is_available":false}'),
                (8,'unverified-type',1,NULL,100,'[]',1,'trae','{"is_available":"1"}'),
                (9,'no-levels',NULL,'BuiltIn',100,NULL,1,'responses',NULL);
        "#).unwrap();
        let found = models(&c).unwrap();
        assert_eq!(found["agent"], "chatcoder");
        assert_eq!(found["error"], "");
        assert_eq!(found["path"], "内置引擎");
        assert_eq!(found["installed"], true);
        let items = found["models"].as_array().unwrap();
        assert_eq!(items.iter().map(|m| m["id"].as_str().unwrap()).collect::<Vec<_>>(), ["9","1","4"]);
        assert_eq!(items[0]["efforts"], json!([]));
        assert_eq!(items[1]["name"], "Local / clean");
        assert_eq!(items[1]["efforts"], json!(["low","medium"]));
        assert_eq!(items[1]["default"], "medium");
        assert_eq!(items[2]["default"], "high");
        assert!(items.iter().all(|m| m.get("efforts_raw").is_none() && m.get("trae_meta").is_none()));
    }
}
