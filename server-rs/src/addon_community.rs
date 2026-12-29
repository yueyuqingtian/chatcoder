//! Local identity / blocklist, plus an offline view of the host's community cache.
//! No network or credentials. A forced refresh is explicitly marked stale.
use super::{library, local, random};
use crate::{
    config,
    input::{Input, invalid},
    microvalidate::{ID, IDENT, VERSION, text},
    store::*,
};
use regex::Regex;
use std::{
    collections::HashSet,
    env,
    path::Path,
    sync::{LazyLock, Mutex},
};
static WRITES: Mutex<()> = Mutex::new(());
static USER: LazyLock<Regex> = LazyLock::new(|| Regex::new("^usr_[0-9a-f]{12}$").unwrap());
static REPO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$").unwrap());

fn repo(settings: &Path) -> Result<String> {
    let val = if let Ok(repo) = env::var("CHATCODER_COMMUNITY_REPO") {
        repo
    } else {
        local(settings)?;
        text(&config::read(settings)?["community_repo"]).to_owned()
    };
    let mut val = val.trim().trim_matches('/');
    for prefix in ["https://github.com/", "http://github.com/", "github.com/"] {
        if val.to_ascii_lowercase().starts_with(prefix) {
            val = &val[prefix.len()..];
            break;
        }
    }
    if val.to_ascii_lowercase().ends_with(".git") {
        val = &val[..val.len() - 4]
    }
    val = val.trim_matches('/');
    Ok(if REPO.is_match(val) {
        val.to_owned()
    } else {
        String::new()
    })
}
fn identity(file: &Path, writable: bool) -> Result {
    let _lock = WRITES.lock().map_err(|_| fail(503, "社区本地数据繁忙"))?;
    let old = config::read(file).unwrap_or_default();
    if USER.is_match(text(&old["userId"])) {
        return Ok(json!({"userId":old["userId"],"createdAt":text(&old["createdAt"])}));
    }
    if !writable {
        return Err(fail(403, "当前数据库为只读"));
    }
    let result = json!({"userId":format!("usr_{}",&random()?[..12]),
                      "createdAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs,true)});
    config::save(file, &result)?;
    Ok(result)
}
fn clean(values: &V, apps: bool) -> V {
    let mut seen = HashSet::new();
    let values = values
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(V::as_str)
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && if apps {
                    IDENT.is_match(s)
                } else {
                    s.chars().count() <= 64
                }
        })
        .filter(|s| seen.insert(*s))
        .collect::<Vec<_>>();
    json!(values)
}
fn validate(body: &V) -> Result<()> {
    let mut issues = vec![];
    if !body.is_object() {
        let mut error = invalid("body", "", "missing", body.clone());
        let item = &mut error.1["detail"][0];
        item["loc"] = json!(["body"]);
        if !body.is_null() {
            item["type"] = json!("model_attributes_type");
            item["msg"] =
                json!("Input should be a valid dictionary or object to extract fields from");
        }
        return Err(error);
    }
    for k in ["users", "apps"] {
        let v = &body[k];
        if v.is_null() {
            continue;
        }
        let Some(items) = v.as_array() else {
            issues.push(invalid("body", k, "list_type", v.clone()).1["detail"][0].clone());
            continue;
        };
        for (idx, item) in items.iter().enumerate() {
            if !item.is_string() {
                let mut detail =
                    invalid("body", k, "string_type", item.clone()).1["detail"][0].clone();
                detail["loc"] = json!(["body", k, idx]);
                issues.push(detail)
            }
        }
    }
    if !issues.is_empty() {
        let mut error = invalid("body", "", "missing", V::Null);
        error.1["detail"] = V::Array(issues);
        return Err(error);
    }
    Ok(())
}
fn blocklist(dir: &Path, update: Option<&V>) -> Result {
    let file = dir.join("blocklist.json");
    local(&file)?;
    if let Some(body) = update {
        validate(body)?
    }
    let _lock = WRITES.lock().map_err(|_| fail(503, "社区本地数据繁忙"))?;
    let old = config::read(&file).unwrap_or_default();
    let get = |k: &str| {
        update
            .and_then(|v| v.get(k))
            .filter(|v| !v.is_null())
            .unwrap_or(&old[k])
    };
    let data = json!({"users":clean(get("users"),false),"apps":clean(get("apps"),true)});
    if update.is_some() {
        config::save(&file, &data)?
    }
    Ok(data)
}

fn catalog(i: Input, settings: &Path) -> Result {
    let listing = i.route.ends_with("/list");
    let forced = listing && i.flag("refresh")?;
    let repo = repo(settings)?;
    let get = |k: &str| i.query.get(k).map(|s| s.trim()).unwrap_or("");
    let q = get("q");
    if repo.is_empty() {
        return if listing {
            Ok(json!({"apps":[],"enabled":false,"stale":false,"repo":"","query":q,"count":0}))
        } else {
            Err(fail(
                503,
                "社区未配置仓库地址（设置 → 拓展 → 社区仓库留空即关闭社区）",
            ))
        };
    }
    let (id, ver) = (get("appId"), get("version"));
    if !listing {
        if !IDENT.is_match(id) {
            return Err(fail(404, format!("appId 非法：'{id}'（须匹配 {ID}）")));
        }
        if !VERSION.is_match(ver) {
            return Err(fail(
                404,
                format!("版本号非法：'{ver}'（期望 1.2.3 形式，§6.4）"),
            ));
        }
    }
    let root = library()?;
    let dir = root.join(".community");
    let path = dir.join("cache.json");
    local(&path)?;
    let offline = || fail(503, "无法连接社区：离线模式且没有可用的本地索引");
    let cache = config::read(&path).map_err(|_| offline())?;
    if cache["repo"].as_str().is_some_and(|s| s != repo) {
        return Err(offline());
    }
    let apps = cache["apps"].as_array().ok_or_else(offline)?;
    let then = cache["_cachedAt"]
        .as_f64()
        .or_else(|| text(&cache["_cachedAt"]).parse().ok())
        .unwrap_or_default();
    let age = (chrono::Utc::now().timestamp_millis() as f64 / 1000.0 - then).max(0.0);
    let stale = forced || age > 600.0;
    let list = blocklist(&dir, None)?;
    let keys = |k: &str| {
        list[k]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(V::as_str)
            .collect::<HashSet<_>>()
    };
    let users = keys("users");
    let appids = keys("apps");
    let hidden = |entry: &V| {
        users.contains(text(&entry["authorId"])) || appids.contains(text(&entry["appId"]))
    };
    if !listing {
        let app = apps
            .iter()
            .find(|a| a["appId"] == id && a["version"] == ver)
            .ok_or_else(|| {
                fail(
                    404,
                    format!("社区里没有 {id}@{ver}（可能已撤回，稍后刷新再看）"),
                )
            })?;
        if hidden(app) {
            return Err(fail(
                404,
                format!("{id}@{ver} 已被拉黑，先在设置里解除拉黑再查看"),
            ));
        }
        let path = root.join(id).join(ver);
        let installed = local(&path).is_ok() && path.is_dir();
        return Ok(
            json!({"app":app,"enabled":true,"stale":stale,"repo":repo,"installed":installed,
                         "installPath":if installed{json!(path)}else{json!("")}}),
        );
    }
    let query = q.to_lowercase();
    let visible: Vec<_> = apps
        .iter()
        .filter(|a| {
            a.is_object()
                && !hidden(a)
                && (query.is_empty()
                    || ["appId", "name", "desc"]
                        .iter()
                        .any(|k| text(&a[k]).to_lowercase().contains(&query)))
        })
        .collect();
    Ok(
        json!({"apps":visible,"enabled":true,"stale":stale,"source":"cache","repo":repo,
              "updatedAt":text(&cache["updatedAt"]),"staleSeconds":age as i64,"query":q,"count":visible.len()}),
    )
}

pub(super) fn handle(i: Input, writable: bool, settings: &Path) -> Result {
    match i.route {
        "/api/community/install" => {
            let mut query = std::collections::HashMap::new();
            for k in ["appId", "version"] {
                query.insert(k.to_owned(), i.required(k)?.to_owned());
            }
            let input = Input {
                route: "/api/community/detail",
                method: "GET".into(),
                ids: Default::default(),
                query,
                body: V::Null,
            };
            let state = catalog(input, settings).map_err(|mut e| {
                if let Some(s) = e.1["message"]
                    .as_str()
                    .filter(|s| s.ends_with("解除拉黑再查看"))
                {
                    e.1["message"] = json!(s.replace("解除拉黑再查看", "解除拉黑再安装"));
                }
                e
            })?;
            super::micro::cached(state)
        }
        "/api/community/identity" => {
            let path = library()?.join(".community").join("identity.json");
            local(&path)?;
            identity(&path, writable)
        }
        "/api/community/blocklist" => blocklist(
            &library()?.join(".community"),
            (i.method == "PUT").then_some(&i.body),
        ),
        _ => catalog(i, settings),
    }
}
