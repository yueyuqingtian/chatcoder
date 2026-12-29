//! plan-20261216-86：设置页只读配置与本地文件元信息，不联网、不启动 Java、不运行诊断命令。
use crate::{files, input::Input, store::*, worktree_guard};
use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
};

const CONFIG: &str = "/api/debug/arthas/config";
pub(super) fn reading(i: &Input) -> bool {
    i.method == "GET" || (i.route == CONFIG && i.method == "POST")
}
fn text(data: &V, key: &str) -> String {
    match &data[key] {
        V::String(s) => s.trim().to_owned(),
        V::Number(n) if n.as_i64() != Some(0) => n.to_string(),
        _ => String::new(),
    }
}
fn option(key: &str) -> Option<String> {
    env::var(key).ok().filter(|v| !v.is_empty())
}
fn local(p: &Path) -> bool {
    worktree_guard::local(p, false)
}
fn jdk(preference: &str) -> (String, &'static str) {
    let candidates = [
        (Some(preference.to_string()), "配置 arthas_java_home"),
        (
            option("CHATCODER_ARTHAS_JAVA_HOME"),
            "环境变量 CHATCODER_ARTHAS_JAVA_HOME",
        ),
        (option("JAVA_HOME"), "环境变量 JAVA_HOME"),
    ];
    for (value, label) in candidates {
        if let Some(path) = value {
            let bin = Path::new(&path).join("bin");
            if local(&bin.join("java.exe")) || local(&bin.join("java")) {
                return (files::plain(Path::new(&path)), label);
            }
        }
    }
    if let Some(paths) = env::var_os("PATH") {
        for bin in env::split_paths(&paths).take(128) {
            let name = if cfg!(windows) { "java.exe" } else { "java" };
            if let Some(home) = bin.parent()
                && local(&bin.join(name))
            {
                return (files::plain(home), "PATH 中的 java");
            }
        }
    }
    (String::new(), "未找到")
}
fn cached(p: &Path) -> bool {
    if !local(p) {
        return false;
    }
    let mut head = [0u8; 2];
    fs::File::open(p).is_ok_and(|mut f| {
        f.metadata().is_ok_and(|m| m.len() > 50_000)
            && f.read_exact(&mut head).is_ok()
            && &head == b"PK"
    })
}

fn info(data: &V, file: &Path) -> V {
    let home = text(data, "arthas_java_home");
    let (resolved, source) = jdk(&home);
    let jar = option("CHATCODER_ARTHAS_JAR").unwrap_or_else(|| text(data, "arthas_boot_jar"));
    let dir = option("CHATCODER_ARTHAS_DIR").unwrap_or_else(|| text(data, "arthas_dir"));
    let dir = if dir.is_empty() {
        file.parent().unwrap_or(Path::new(".")).join("arthas")
    } else {
        PathBuf::from(dir)
    };
    let cache = dir.join("arthas-boot.jar");
    let (resolved_jar, jar_source) = if local(Path::new(&jar)) {
        (jar.clone(), "配置指定的本地 jar")
    } else if cached(&cache) {
        (files::plain(&cache), "本地缓存")
    } else {
        (String::new(), "首次 attach 时自动下载")
    };
    let mirror = text(data, "arthas_repo_mirror");
    let idle = text(data, "arthas_idle_timeout_sec")
        .parse::<i64>()
        .unwrap_or(900)
        .max(60);
    json!({"ok":true,"java_home":home,"java_home_resolved":resolved,"java_home_source":source,
        "boot_jar":jar,"boot_jar_resolved":resolved_jar,"boot_jar_source":jar_source,
        "cache_dir":files::plain(&dir),"repo_mirror":if mirror.is_empty(){"aliyun"}else{&mirror},
        "idle_timeout_sec":idle,"http_port":text(data,"arthas_http_port"),
        "disabled_commands":"redefine,retransform,dump,heapdump,classloader"})
}

pub(super) fn config(data: &mut V, i: &Input, file: &Path) -> Result {
    if reading(i) {
        return Ok(info(data, file));
    }
    if !i.body.is_object() {
        return Err(fail(422, "请提供配置对象"));
    }
    let mut values = vec![];
    for key in ["java_home", "boot_jar", "repo_mirror", "arthas_dir"] {
        if let Some(raw) = i.text(key)? {
            if raw.len() > 4096 || raw.contains('\0') {
                return Err(fail(422, "配置值过长或包含非法字符"));
            }
            let name = if key == "arthas_dir" {
                key.to_string()
            } else {
                format!("arthas_{key}")
            };
            values.push((name, raw.trim().to_string()));
        }
    }
    for key in ["http_port", "idle_timeout_sec"] {
        if let Some(n) = i.number(key)? {
            values.push((format!("arthas_{key}"), n.to_string()));
        }
    }
    for (name, value) in values {
        data[name] = V::String(value);
    }
    Ok(json!({"ok":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preferences_keep_other_keys_and_only_prefix_once() {
        let mut data = json!({"other":2,"arthas_http_port":"41"});
        let mut i = Input {
            route: CONFIG,
            method: "PUT".into(),
            ids: Default::default(),
            query: Default::default(),
            body: json!({"http_port":null,"java_home":"  test ","arthas_dir":" folder ","idle_timeout_sec":30}),
        };
        config(&mut data, &i, Path::new(".")).unwrap();
        assert_eq!(
            data,
            json!({"other":2,"arthas_http_port":"41","arthas_java_home":"test","arthas_dir":"folder","arthas_idle_timeout_sec":"30"})
        );
        let before = data.clone();
        i.body = json!({"repo_mirror":"new","idle_timeout_sec":"bad"});
        assert!(config(&mut data, &i, Path::new(".")).is_err());
        assert_eq!(data, before);
        i.method = "POST".into();
        assert!(reading(&i));
    }
}
