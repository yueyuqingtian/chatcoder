//! 微应用清单检查。不访问第三方服务，不启动子进程，不处理执行代码。
use crate::store::*;
use regex::Regex;
use std::{path::Path, sync::LazyLock};
pub const ID: &str = r"^[a-z0-9][a-z0-9._-]{1,62}$";
pub static IDENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(ID).unwrap());
pub static VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$").unwrap());
static EXT_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d+\.\d+\.\d+").unwrap());
static METHOD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]{0,63}$").unwrap());
pub fn text(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn empty(v: &V) -> bool {
    text(v).trim().is_empty()
}
fn repr(v: &V) -> String {
    match v {
        V::String(s) => format!("'{s}'"),
        V::Null => "None".into(),
        _ => v.to_string(),
    }
}
pub fn internal(m: &V, id: &str, dir: &Path) -> Vec<String> {
    let mut errors = vec![];
    let version = dir.file_name().unwrap().to_string_lossy();
    let key = text(&m["appId"]);
    if key.is_empty() {
        errors.push("manifest.appId 缺失或不是字符串".into())
    } else if key != id {
        errors.push(format!("manifest.appId（{key}）与安装目录名（{id}）不一致"))
    }
    if empty(&m["name"]) {
        errors.push("manifest.name 缺失或为空".into())
    }
    if !m["description"].is_string() {
        errors.push("manifest.description 缺失或不是字符串".into())
    }
    let number = text(&m["version"]);
    if !VERSION.is_match(number) {
        errors.push(format!(
            "manifest.version 不是合法版本号（期望 1.2.3 形式）：{}",
            repr(&m["version"])
        ))
    } else if number != version {
        errors.push(format!(
            "manifest.version（{number}）与版本目录名（{version}）不一致"
        ))
    }
    let entry = text(&m["entry"]);
    if entry.trim().is_empty() {
        errors.push("manifest.entry 缺失或为空".into())
    } else if Path::new(entry).is_absolute()
        || entry
            .split(['/', '\\'])
            .any(|s| s == ".." || s.contains(':'))
    {
        errors.push(format!("manifest.entry 越出应用目录：{entry}"))
    } else {
        let mut path = dir.to_owned();
        for part in Path::new(entry).components() {
            path.push(part);
            if crate::microapps::blocked(&path) {
                errors.push(format!("manifest.entry 越出应用目录：{entry}"));
                break;
            }
        }
        if !path.is_file() {
            errors.push(format!("manifest.entry 指向的文件不存在：{entry}"))
        }
    }
    if m["methods"].as_array().is_none_or(Vec::is_empty) {
        errors.push("manifest.methods 必须是非空数组".into())
    }
    let mut seen = std::collections::HashSet::new();
    for (index, item) in m["methods"].as_array().into_iter().flatten().enumerate() {
        if !item.is_object() {
            errors.push(format!("methods[{index}] 必须是对象"));
            continue;
        }
        let name = text(&item["name"]);
        if !METHOD.is_match(name) {
            errors.push(format!(
                "methods[{index}].name 不是合法方法名：{}",
                repr(&item["name"])
            ));
            continue;
        }
        if !seen.insert(name) {
            errors.push(format!("methods 存在重复方法名：{name}"))
        }
        if item.get("description").is_some_and(|v| !v.is_string()) {
            errors.push(format!("methods[{index}].description 必须是字符串"))
        }
    }
    if m["permissions"]
        .as_array()
        .is_none_or(|v| v.iter().any(|s| !s.is_string()))
    {
        errors.push("manifest.permissions 必须是字符串数组".into())
    }
    if !m["runtime"].is_object() {
        errors.push("manifest.runtime 缺失或不是对象".into())
    } else if let Some(vendors) = m["runtime"].get("vendors") {
        if !vendors.is_array() {
            errors.push("runtime.vendors 必须是数组".into())
        }
        for (index, item) in vendors.as_array().into_iter().flatten().enumerate() {
            if !item.is_object() {
                errors.push(format!("runtime.vendors[{index}] 必须是对象"));
                continue;
            }
            for key in ["name", "version"] {
                if empty(&item[key]) {
                    errors.push(format!("runtime.vendors[{index}].{key} 缺失或不是字符串"))
                }
            }
        }
    }
    errors
}
pub fn external(m: &V, id: &str) -> Vec<String> {
    let mut errors = vec![];
    let key = text(&m["id"]);
    if key.is_empty() {
        errors.push("manifest.id 缺失或不是字符串".into())
    } else if !IDENT.is_match(key) {
        errors.push(format!("manifest.id 不符合正则 {ID}：{key}"))
    } else if key != id {
        errors.push(format!("manifest.id（{key}）与目录名（{id}）不一致"))
    }
    if !EXT_VERSION.is_match(text(&m["version"])) {
        errors.push(format!(
            "manifest.version 不是合法版本号（期望 1.2.3 形式）：{}",
            repr(&m["version"])
        ))
    }
    let f = &m["frontend"];
    if !f.is_object() {
        errors.push("manifest.frontend 缺失或不是对象".into())
    } else {
        if empty(&f["url"]) {
            errors.push("manifest.frontend.url 缺失或不是字符串".into())
        } else if !reqwest::Url::parse(text(&f["url"])).is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.has_host()
                && u.username().is_empty()
                && u.password().is_none()
        }) {
            errors.push(format!(
                "manifest.frontend.url 不是合法地址：{}",
                repr(&f["url"])
            ))
        }
        if !f["devUrl"].is_null() && !f["devUrl"].is_string() {
            errors.push("manifest.frontend.devUrl 必须是字符串".into())
        }
    }
    if !m["server"].is_null() {
        if !m["server"].is_object() {
            errors.push("manifest.server 必须是对象（没有该段就省略，不要给 null）".into())
        } else if empty(&m["server"]["command"]) {
            errors.push("manifest.server.command 缺失或不是字符串（有 server 段时必填）".into())
        }
    }
    let cap = &m["capabilities"];
    if !cap.is_null() {
        if !cap.is_object() {
            errors.push("manifest.capabilities 必须是对象".into())
        } else {
            if !cap["path"].is_null() && !text(&cap["path"]).starts_with('/') {
                errors.push(format!(
                    "manifest.capabilities.path 必须以 / 开头：{}",
                    repr(&cap["path"])
                ))
            }
            if !cap["methods"].is_null() && !cap["methods"].is_array() {
                errors.push("manifest.capabilities.methods 必须是数组".into())
            }
            for (i, v) in cap["methods"].as_array().into_iter().flatten().enumerate() {
                if v.is_string() {
                    if empty(v) {
                        errors.push(format!("capabilities.methods[{i}] 是空方法名"))
                    }
                } else if !v.is_object() {
                    errors.push(format!("capabilities.methods[{i}] 必须是对象或字符串"))
                } else if empty(&v["name"]) {
                    errors.push(format!("capabilities.methods[{i}].name 缺失或不是字符串"))
                }
            }
        }
    }
    errors
}
