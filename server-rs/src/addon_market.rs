//! plan-fix21-1 桌面端查询公开扩展目录，离线模式沿用本地缓存。
use super::{disk, extras, local, root};
use crate::{input::Input, market, microapps::read, microvalidate::text, plugins, store::*};
use std::collections::{HashMap, HashSet};

struct Key {
    kind: String,
    page: i64,
    size: i64,
    keyword: String,
    category: String,
    sort: String,
}
impl Key {
    fn parse(i: &Input) -> Result<Self> {
        let get = |k: &str| i.query.get(k).map(String::as_str).unwrap_or("");
        let kind = if i.query.contains_key("kind") {
            get("kind")
        } else {
            "plugin"
        };
        if !matches!(kind, "skill" | "plugin" | "connector") {
            return Err(fail(400, "kind 必须为 plugin / skill / connector"));
        }
        let page = i.int("page")?.unwrap_or(1).max(1);
        let size = i
            .int("page_size")?
            .filter(|v| *v != 0)
            .unwrap_or(40)
            .clamp(1, 60);
        let keyword = get("keyword").trim();
        let category = match get("category").trim() {
            "全部" | "精选" => "",
            s => s,
        };
        let sort = if get("sort") == "new" { "new" } else { "hot" };
        Ok(Self {
            kind: kind.into(),
            page,
            size,
            keyword: keyword.into(),
            category: category.into(),
            sort: sort.into(),
        })
    }
    fn cache_path(&self) -> Result<(std::path::PathBuf,String)> {
        let folder = root("CHATCODER_MARKET_DIR")?;
        // Compatibility key only, never used for authentication or package integrity.
        let raw = format!(
            "{}|{}|{}|{}|{}|{}",
            self.kind, self.page, self.size, self.keyword, self.category, self.sort
        );
        let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, raw.as_bytes());
        let id = digest.as_ref()[..8]
            .iter()
            .map(|n| format!("{n:02x}"))
            .collect::<String>();
        let name = format!("{}-{id}.json", self.kind);
        local(&folder.join(&name))?;
        Ok((folder,name))
    }
    fn cache(&self) -> Result<Option<V>> {
        let (folder,name)=self.cache_path()?;
        let Some((mut doc, _)) = read(&folder, &name) else {
            return Ok(None);
        };
        if doc["kind"] != self.kind || !doc["items"].is_array() {
            return Ok(None);
        }
        let then = doc
            .as_object_mut()
            .and_then(|m| m.remove("_cached_at"))
            .and_then(|v| v.as_f64())
            .unwrap_or_default();
        if chrono::Utc::now().timestamp_millis() as f64 / 1000. - then > 600. {
            doc["degraded"] = json!(true)
        }
        doc["cached"] = json!(true);
        Ok(Some(doc))
    }
}

fn label(name: &str) -> &str {
    match name {
        "Productivity" => "办公效率",
        "Content Creation" => "内容创作",
        "Marketing & Sales" => "市场与销售",
        "E-commerce & Retail" => "电商零售",
        "Finance" => "金融财务",
        "Legal" => "法律",
        "HR & Recruiting" => "人力资源",
        "Coding" => "代码开发",
        "Code Review" => "代码评审",
        "Security & Testing" => "安全与测试",
        "Database & Analytics" => "数据库与分析",
        "DevOps" => "运维部署",
        "Developer Tools" => "开发者工具",
        "Design" => "设计",
        "Product Management" => "产品管理",
        "Knowledge" => "知识研究",
        "Workflow" => "工作流",
        "Agent Evolution" => "智能体进化",
        "IM" => "即时通讯",
        "Other" => "其他",
        other => other,
    }
}

async fn installed(db: &Db, kind: &str) -> Result<Vec<V>> {
    if kind == "plugin" {
        return disk(|| {
            extras::plugin_root()?;
            let mut all = plugins::installed()?;
            for item in &mut all {
                item["source"] = item["marketplaceName"].clone();
                item["iconUrl"] = item["logo"].clone();
                if !text(&item["descriptionZh"]).is_empty() {
                    item["description"] = item["descriptionZh"].clone()
                }
            }
            Ok(all)
        })
        .await;
    }
    // Market state must reflect model visibility, not only the stored activation bit.
    let (table, enabled) = if kind == "skill" {
        ("skills", crate::market::ENABLED_SKILL)
    } else {
        ("mcp_servers", "is_active")
    };
    db.run(false,move|c|{
        let result=rows(c,&format!(r#"SELECT id AS localId,name,coalesce(nullif(display_name,''),name) AS displayName,
             coalesce(description,'') AS description,coalesce(nullif(source,''),'local') AS source,
             {enabled} AS "enabled#bool",CASE WHEN json_valid(meta) THEN json_extract(meta,'$.market_id') END AS marketId,
             coalesce(CASE WHEN json_valid(meta) THEN json_extract(meta,'$.market_icon_url') END,'') AS iconUrl
             FROM {table} ORDER BY id LIMIT 10001"#),[])?;
        if result.len()>10000{return Err(fail(413,"本地目录过大"))}
        Ok(result)
    }).await
}
fn prepend(page: &mut V, query: &Key, mut rows: Vec<V>) {
    if query.page != 1 || !query.keyword.is_empty() || !query.category.is_empty() {
        return;
    }
    let kind = query.kind.as_str();
    if kind == "skill" {
        rows.sort_by(|a, b| {
            text(&a["marketId"])
                .is_empty()
                .cmp(&text(&b["marketId"]).is_empty())
                .then(text(&a["name"]).cmp(text(&b["name"])))
        })
    } else if kind == "connector" {
        rows.sort_by(|a, b| {
            text(&a["source"])
                .cmp(text(&b["source"]))
                .then(text(&a["name"]).cmp(text(&b["name"])))
        })
    }
    let Some(items) = page["items"].as_array_mut() else {
        return;
    };
    let present = items
        .iter()
        .filter(|v| v["localConflict"] != true)
        .flat_map(|v| [text(&v["name"]), text(&v["localName"])])
        .filter(|name| !name.is_empty())
        .collect::<HashSet<_>>();
    let mut local = vec![];
    for v in rows {
        let name = text(&v["name"]);
        if present.contains(name) || name.is_empty() {
            continue;
        }
        let source = text(&v["source"]);
        let group = if kind == "connector" && source == "builtin" {
            "builtin"
        } else {
            "local"
        };
        let id = if kind == "plugin" {
            name.to_owned()
        } else {
            v["localId"].to_string()
        };
        let mut item = json!({"id":format!("{kind}:local:{id}"),"kind":kind,"name":name,"displayName":v["displayName"],
            "description":v["description"],"category":"","tags":[],"featured":false,"installKind":"installed",
            "installed":true,"enabled":v["enabled"],"source":source,"group":group,"iconUrl":v["iconUrl"]});
        if kind == "plugin" {
            item["path"] = v["path"].clone()
        } else {
            item["localId"] = v["localId"].clone()
        }
        local.push(item);
        if local.len() == 40 {
            break;
        }
    }
    local.append(items);
    *items = local;
}
fn refresh(page: &mut V, rows: &[V]) -> Result<()> {
    // An alias can map to multiple local rows. None means ambiguous, not a fallback
    // to the last installed row. A name that matches its own id is still unique.
    let mut index: HashMap<&str, Option<usize>> = HashMap::new();
    for (position, record) in rows.iter().enumerate() {
        for key in ["name", "marketId"] {
            let value = text(&record[key]);
            if !value.is_empty() {
                index
                    .entry(value)
                    .and_modify(|slot| {
                        if *slot != Some(position) {
                            *slot = None;
                        }
                    })
                    .or_insert(Some(position));
            }
        }
    }
    let mut count = 0;
    for item in page["items"].as_array_mut().into_iter().flatten() {
        let obj = item
            .as_object_mut()
            .ok_or_else(|| fail(422, "市场缓存条目格式错误"))?;
        // Local targets are never authoritative in a stored catalog page.
        obj.remove("localName");
        obj.remove("localConflict");
        let id = text(&item["id"])
            .split_once(':')
            .map(|(_, k)| k)
            .unwrap_or("");
        let mut selected = None;
        let mut conflict = false;
        for key in [text(&item["name"]), id, text(&item["marketId"])] {
            match index.get(key).copied() {
                None => {}
                Some(Some(pos)) if selected.is_none() || selected == Some(pos) => {
                    selected = Some(pos);
                }
                _ => {
                    conflict = true;
                    break;
                }
            }
        }
        let hit = selected.filter(|_| !conflict).map(|pos| &rows[pos]);
        let matched = conflict || hit.is_some();
        item["installed"] = json!(matched);
        item["enabled"] = json!(hit.is_some_and(|r| r["enabled"] == true));
        item["installKind"] = json!(if matched { "installed" } else { "remote" });
        item["localId"] = hit.map(|r| r["localId"].clone()).unwrap_or(V::Null);
        if matched {
            count += 1;
        }
        if conflict {
            item["localConflict"] = json!(true);
            item["localName"] = V::Null;
        }
        if let Some(hit) = hit {
            item["localName"] = hit["name"].clone();
            if text(&item["iconUrl"]).is_empty() {
                item["iconUrl"] = hit["iconUrl"].clone()
            }
        }
    }
    page["installedCount"] = json!(count);
    let mut categories = vec![];
    for c in page["categories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v.is_object())
    {
        let name = if text(&c["label"]).is_empty() {
            text(&c["code"])
        } else {
            text(&c["label"])
        };
        let mut item = c.clone();
        item["label"] = json!(label(name));
        categories.push(item)
    }
    page["categories"] = V::Array(categories);
    Ok(())
}

pub(super) async fn browse(db: &Db, mut i: Input) -> Result {
    let key = Key::parse(&i)?;
    let (key, cached) = disk(move || {
        let page = key.cache()?;
        Ok((key, page))
    })
    .await?;
    let rows = installed(db, &key.kind).await?;
    let live = if std::env::var("CHATCODER_MARKET_ONLINE").as_deref()==Ok("1") {
        remote_page(&key).await
    } else {None};
    // plan-fix21-1 只缓存公开目录，不把当前机器的安装状态写入目录。
    if let Some(page) = live.as_ref() {
        let mut doc = page.clone();
        doc["_cached_at"] = json!(chrono::Utc::now().timestamp());
        if let Ok((folder, name)) = key.cache_path() {
            let _ = disk(move || {
                let file = folder.join(name);
                local(&file)?;
                crate::config::save(&file, &doc)
            }).await;
        }
    }
    if let Some(mut page) = live.or(cached) {
        refresh(&mut page, &rows)?;
        prepend(&mut page, &key, rows);
        return Ok(page);
    }
    if key.kind == "plugin" && std::env::var("CHATCODER_DISCOVER_PLUGIN_DIRS").as_deref() == Ok("1")
    {
        return Err(fail(403, "离线目录不扫描其他应用目录"));
    }
    i.route = "/api/market/catalog";
    let mut fallback = market::handle(db, i).await?;
    fallback["degraded"] = json!(true);
    if let Some(items)=fallback["items"].as_array_mut() {
        let term=key.keyword.to_lowercase();
        items.retain(|item| (key.category.is_empty() || item["category"]==key.category) &&
            (term.is_empty() || ["name","displayName","descriptionZh"].iter().any(|k|text(&item[*k]).to_lowercase().contains(&term))));
    }
    fallback["page"] = json!(1);
    fallback["pageSize"] = json!(key.size);
    fallback["lastPage"] = json!(1);
    prepend(&mut fallback, &key, rows);
    if let Some(all) = fallback["items"].as_array() {
        let (total, n) = (
            all.len(),
            all.iter().filter(|v| v["installed"] == true).count(),
        );
        fallback["total"] = json!(total);
        fallback["installedCount"] = json!(n)
    }
    fallback["categories"] = V::Array(
        fallback["categories"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(V::as_str)
            .filter(|c| !matches!(*c, "全部" | "精选"))
            .map(|c| json!({"code":c,"label":c,"count":0}))
            .collect(),
    );
    Ok(fallback)
}

pub(super) async fn public_json(url: reqwest::Url) -> Option<V> {
    if url.scheme()!="https" || url.host_str()!=Some("qoder.com.cn") ||
        !url.path().starts_with("/apphub/api/v1/marketplace/") {return None;}
    let mut builder=reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
    if let Some(raw)=crate::global::http_proxy() {
        builder=builder.proxy(reqwest::Proxy::all(raw.trim()).ok()?);
    }
    let mut response=builder.timeout(std::time::Duration::from_secs(9)).build().ok()?
        .get(url).header("Accept","application/json").send().await.ok()?.error_for_status().ok()?;
    let mut bytes=Vec::new();
    while let Some(chunk)=response.chunk().await.ok()? {
        if bytes.len()+chunk.len()>4*1024*1024 {return None;}
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).ok()
}
fn safe_icon_url(raw: &V) -> String {
    for key in ["icon_url", "iconUrl", "logo", "icon"] {
        let s = text(&raw[key]).trim();
        if s.is_empty() || s.len() > 2048 || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
            continue;
        }
        if let Ok(u) = reqwest::Url::parse(s)
            && u.scheme() == "https"
            && u.has_host()
            && u.username().is_empty()
            && u.password().is_none()
        {
            return u.to_string();
        }
    }
    String::new()
}
async fn remote_page(key:&Key)->Option<V>{
    let kind=key.kind.as_str();
    let mut url=reqwest::Url::parse("https://qoder.com.cn/apphub/api/v1/marketplace/catalog/extensions").ok()?;
    url.query_pairs_mut().append_pair("extension_types",kind)
        .append_pair("sort",if key.sort=="new"{"latest"}else{"hot"})
        .append_pair("include_facets","true")
        .append_pair("pagination.current_page",&key.page.to_string())
        .append_pair("pagination.page_size",&key.size.to_string());
    if !key.keyword.is_empty(){url.query_pairs_mut().append_pair("keyword",&key.keyword);}
    if !key.category.is_empty(){url.query_pairs_mut().append_pair("category",&key.category);}
    let data=public_json(url).await?;
    let block=&data[format!("{kind}s")];
    let mut items=vec![];
    for raw in block["items"].as_array()?.iter().take(60){
        let pick=|keys:&[&str]|keys.iter().map(|k|text(&raw[*k])).find(|s|!s.is_empty()).unwrap_or_default();
        let name=pick(&[&format!("{kind}_name"),"name"]);
        if name.is_empty(){continue;}
        let remote=raw.get(format!("{kind}_id")).or_else(||raw.get("id"));
        let id=match remote{Some(V::Number(n))=>n.to_string(),Some(V::String(s)) if !s.is_empty()=>s.clone(),_=>name.into()};
        let display=pick(&["display_name_cn",&format!("{kind}_name_cn"),"display_name"]);
        let category=text(&raw["category"]);
        let count=raw["install_count"].as_i64().unwrap_or_default();
        items.push(json!({"id":format!("{kind}:{id}"),"kind":kind,"marketId":id,"name":name,
            "displayName":if display.is_empty(){name}else{display},"description":pick(&["description_cn","description"]),
            "category":label(category),"categoryCode":category,"version":text(&raw["version"]),
            "author":pick(&["author_name","author"]),"source":"qoder","installCount":count,"downloads":count,
            "tags":raw["industries"].as_array().into_iter().flatten().filter_map(V::as_str).take(4).collect::<Vec<_>>(),
            "featured":raw["featured"]==true,"iconUrl":safe_icon_url(raw)}));
    }
    let pages=&block["pages"];
    Some(json!({"kind":kind,"ok":true,"page":key.page,"pageSize":key.size,"lastPage":pages["last_page"].as_i64().unwrap_or(1),
        "total":pages["total_size"].as_u64().unwrap_or(items.len() as u64),"items":items,
        "categories":block["facets"]["categories"],"marketUrl":"https://qoder.com.cn/marketplace","cached":false}))
}
