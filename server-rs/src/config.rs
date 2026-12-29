//! 原生候选的独立用户配置。默认跟随显式指定的库，不自动探测真实用户配置。
//! 通过同目录独占临时文件原子替换；配置 I/O 不借用数据库连接。
use crate::{
    files,
    input::{Input, invalid},
    rule_scan,
    store::*,
};
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::sync::Semaphore;

const SOURCES: [(&str, &str); 10] = [
    ("claude", "Claude Code"),
    ("codex", "Codex / AGENTS.md"),
    ("codebuddy", "CodeBuddy"),
    ("trae", "Trae"),
    ("qoder", "Qoder"),
    ("cursor", "Cursor"),
    ("gemini", "Gemini CLI"),
    ("windsurf", "Windsurf"),
    ("github", "GitHub Copilot"),
    ("generic", "通用工程约定（CONTRIBUTING.md）"),
];
fn classify(rel: &str) -> Option<(&'static str, &'static str)> {
    let src = match rel {
        "CLAUDE.md" | ".claude/CLAUDE.md" => 0,
        "AGENTS.md" | ".codex/AGENTS.md" => 1,
        "CODEBUDDY.md" | ".codebuddy/AGENTS.md" => 2,
        "rules.md" => 3,
        "QODER.md" | ".qoder/AGENTS.md" => 4,
        ".cursorrules" => 5,
        "GEMINI.md" => 6,
        ".windsurfrules" => 7,
        "CONTRIBUTING.md" => 9,
        p if p.starts_with(".codebuddy/rules/") => 2,
        p if p.starts_with(".trae/rules/") => 3,
        p if p.starts_with(".qoder/rules/") => 4,
        p if p.starts_with(".cursor/rules/") => 5,
        p if p.starts_with(".github/instructions/") => 8,
        _ => return None,
    };
    Some(SOURCES[src])
}
fn scan(path: &Path, legacy: bool) -> Result {
    let Ok(root) = path.canonicalize() else {
        return Ok(json!([]));
    };
    if !root.is_dir() {
        return Ok(json!([]));
    }
    if legacy {
        let mut dirs = vec![root.clone()];
        if let Ok(list) = fs::read_dir(&root) {
            dirs.extend(
                list.flatten()
                    .filter(|d| {
                        d.file_type().is_ok_and(|kind| kind.is_dir())
                            && !d.file_name().to_string_lossy().starts_with('.')
                    })
                    .take(8)
                    .map(|e| e.path()),
            )
        }
        let mut out = vec![];
        for d in dirs {
            for name in ["AGENTS.md", ".cursorrules", "CLAUDE.md"] {
                let p = d.join(name);
                if p.symlink_metadata().is_ok_and(|m| m.is_file())
                    && let Ok(rel) = p.strip_prefix(&root)
                {
                    out.push(files::plain(rel))
                }
            }
        }
        return Ok(json!(out));
    }
    let found = rule_scan::project(&root)?;
    let mut items = vec![];
    for path in found.as_array().into_iter().flatten().filter_map(V::as_str) {
        if let Some((source, label)) =
            classify(path).or_else(|| path.split_once('/').and_then(|(_, q)| classify(q)))
        {
            items.push(
                json!({"source":source,"label":label,"path":path,"exists":true,"kind":"file"}),
            )
        }
    }
    Ok(V::Array(items))
}
fn shells() -> V {
    fn locate(name: &str) -> Option<PathBuf> {
        env::split_paths(&env::var_os("PATH")?)
            .filter(|p| p.is_absolute())
            .map(|p| p.join(name))
            .find(|p| p.is_file())
    }
    let sys = env::var_os("SYSTEMROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32");
    let available = |name: &str| locate(name).is_some() || sys.join(name).is_file();
    let git = ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
        .into_iter()
        .any(|key| {
            env::var_os(key).is_some_and(|v| {
                PathBuf::from(v)
                    .join(if key == "LOCALAPPDATA" {
                        "Programs/Git/bin/bash.exe"
                    } else {
                        "Git/bin/bash.exe"
                    })
                    .is_file()
            })
        })
        || locate("git.exe").is_some_and(|p| {
            p.parent()
                .and_then(Path::parent)
                .is_some_and(|p| p.join("bin/bash.exe").is_file())
        });
    json!({"shells":[
       {"value":"auto","label":"自动（按平台默认）","available":true},
       {"value":"pwsh","label":"PowerShell 7 (pwsh)","available":available("pwsh.exe")},
       {"value":"powershell","label":"Windows PowerShell","available":locate("powershell.exe").is_some()||sys.join("WindowsPowerShell/v1.0/powershell.exe").is_file()},
       {"value":"cmd","label":"命令提示符 (cmd)","available":available("cmd.exe")},
       {"value":"git-bash","label":"Git Bash","available":git}
    ]})
}
fn rules(v: &V) -> V {
    if v.is_string() {
        v.clone()
    } else {
        V::from(v["rules"].as_str().unwrap_or(""))
    }
}
fn scoped(data: &mut V, i: &Input, base: &Path) -> Result {
    let (scope, key) = if i.route.ends_with("/workdir") {
        (
            "workdir",
            key_of(base, i.query.get("project_path").map(String::as_str))?,
        )
    } else {
        (i.ids["scope"].as_str(), i.ids["key"].clone())
    };
    let name = format!("rules_{scope}_{key}");
    if i.method == "PUT" {
        let text = if i.body.get("rules").is_some() {
            i.required("rules")?
        } else {
            ""
        };
        data[&name] = json!({"scope":scope,"key":key,"rules":text})
    }
    Ok(json!({"scope":scope,"key":key,"rules":rules(&data[&name])}))
}
fn key_of(base: &Path, path: Option<&str>) -> Result<String> {
    let raw = path
        .filter(|x| !x.is_empty())
        .map(Path::new)
        .unwrap_or(base);
    let abs = raw
        .canonicalize()
        .or_else(|_| std::path::absolute(raw))
        .map_err(|_| fail(400, "项目目录无效"))?;
    Ok(files::plain(&abs))
}
fn ai(data: &mut V, i: &Input, base: &Path) -> Result {
    let update = i.method == "PUT";
    let path = if update {
        i.text("project_path")?
    } else {
        i.query.get("project_path").map(String::as_str)
    };
    let key = key_of(base, path)?;
    let name = format!("rules_workdir_{key}");
    if update {
        if !i.body["enabled_sources"].is_null() {
            let list = i.body["enabled_sources"].as_array().ok_or_else(|| {
                invalid(
                    "body",
                    "enabled_sources",
                    "list_type",
                    i.body["enabled_sources"].clone(),
                )
            })?;
            let mut distinct = vec![];
            for v in list {
                let key = v
                    .as_str()
                    .ok_or_else(|| invalid("body", "enabled_sources", "string_type", v.clone()))?;
                if !distinct.contains(&key) {
                    distinct.push(key)
                }
            }
            data["ai_rules_enabled"] = json!(distinct)
        }
        if let Some(t) = i.text("global_rules")? {
            data["global_rules"] = json!(t)
        }
        if let Some(t) = i.text("workdir_rules")? {
            data[&name] = json!({"scope":"workdir","key":key,"rules":t})
        }
    }
    let enabled = data["ai_rules_enabled"].as_array();
    let sources = SOURCES
        .iter()
        .map(|&(source, label)| {
            json!({"source":source,"label":label,
       "enabled":enabled.is_none_or(|a|a.iter().any(|v|v==source))})
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"sources":sources,"global_rules":data["global_rules"].as_str().unwrap_or(""),
      "workdir_rules":rules(&data[&name]),"project_path":key}),
    )
}

const SIZE: u64 = 4 * 1024 * 1024;
pub(crate) fn read(p: &Path) -> Result {
    let info = match p.symlink_metadata() {
        Ok(info) => info,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(_) => return Err(fail(503, "无法访问配置")),
    };
    if !info.is_file() || info.len() > SIZE {
        return Err(fail(409, "配置不是常规小型文件"));
    }
    let f = fs::File::open(p).map_err(|_| fail(503, "无法读取配置"))?;
    // 无缓冲 File + from_reader 会把 JSON 解析退化为逐字节系统调用。
    // 每次仍观察外部编辑；读取过程中增长到上限以外的文件也拒绝。
    let mut bytes = Vec::with_capacity(info.len() as usize);
    f.take(SIZE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| fail(503, "无法读取配置"))?;
    if bytes.len() as u64 > SIZE {
        return Err(fail(409, "配置不是常规小型文件"));
    }
    let value: V =
        serde_json::from_slice(&bytes).map_err(|_| fail(409, "配置格式损坏，已保留原文件"))?;
    if !value.is_object() {
        return Err(fail(409, "配置必须为 JSON 对象"));
    }
    Ok(value)
}
pub(crate) fn save(p: &Path, config: &V) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(config).map_err(|_| fail(400, "配置格式不合法"))?;
    if bytes.len() as u64 > SIZE {
        return Err(fail(413, "配置文件过大"));
    }
    let dir = p.parent().ok_or_else(|| fail(400, "配置目录无效"))?;
    fs::create_dir_all(dir).map_err(|_| fail(503, "无法创建配置目录"))?;
    let tmp = dir.join(format!(
        ".chatcoder-{}-{}.tmp",
        std::process::id(),
        chrono::Utc::now().timestamp_micros()
    ));
    let mut f = fs::File::create_new(&tmp).map_err(|_| fail(503, "无法创建临时配置"))?;
    let update = f.write_all(&bytes).and_then(|_| f.sync_all());
    drop(f);
    if update.and_then(|_| fs::rename(&tmp, p)).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(fail(503, "无法保存配置，已保留原文件"));
    }
    Ok(())
}
const READERS: u32 = 4;
#[derive(Clone)]
pub struct Config {
    file: PathBuf,
    default_root: PathBuf,
    writable: bool,
    slot: Arc<Semaphore>,
}
impl Config {
    pub async fn http_proxy(&self)->Result<String>{
        let path=self.file.clone();
        tokio::task::spawn_blocking(move||read(&path).map(|data|data["http_proxy"].as_str().unwrap_or_default().to_string()))
            .await.map_err(|_|fail(503,"代理设置读取未完成"))?
    }
    pub fn new(db: &Path, writable: bool) -> Self {
        let file = env::var_os("CHATCODER_USER_CONFIG")
            .map(PathBuf::from)
            .unwrap_or_else(|| db.with_extension("settings.json"));
        if let Ok(mut initial) = read(&file) {
            crate::global::collaboration::legacy(&mut initial, file.exists());
            crate::global::publish(&initial)
        }
        let default_root = env::var_os("WORKSPACE_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| db.parent().unwrap_or(Path::new(".")).join("workspace"));
        Self {
            file,
            default_root,
            writable,
            slot: Arc::new(Semaphore::new(READERS as usize)),
        }
    }
    // 在读取和最终刊入时分别核对一次本机注册项。中间网络等待不占用配置锁。
    pub(crate) async fn with_repo<T: Send + 'static>(
        &self,
        id: String,
        action: impl FnOnce(V) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        if !self.writable {
            return Err(fail(403, "当前数据库为只读"));
        }
        let slot = tokio::time::timeout(
            Duration::from_millis(1200),
            self.slot.clone().acquire_many_owned(READERS),
        )
        .await
        .map_err(|_| fail(503, "配置操作排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
        let file = self.file.clone();
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            let data = read(&file)?;
            let mut matches = data["skill_repos"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|v| v["id"] == id);
            let item = matches.next().ok_or_else(|| fail(404, "仓库不存在"))?;
            if matches.next().is_some() {
                return Err(fail(409, "仓库登记不唯一"));
            }
            action(item.clone())
        })
        .await
        .map_err(|_| fail(503, "技能仓登记读取失败"))?
    }
    pub async fn handle(&self, i: Input) -> Result {
        let reading=i.method=="GET";
        if !reading && !self.writable {
            return Err(fail(403, "当前数据库为只读"));
        }
        // 同一 FIFO 许可池。读操作最多四个；写操作一次获取全部许可，避免并发更新互相覆盖。
        let slots = if reading { 1 } else { READERS };
        let select = tokio::time::timeout(
            Duration::from_millis(1200),
            self.slot.clone().acquire_many_owned(slots),
        )
        .await
        .map_err(|_| fail(503, "配置操作排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
        let cfg = self.clone();
        tokio::task::spawn_blocking(move || {
            let _slot = select;
            cfg.apply(i)
        })
        .await
        .map_err(|_| fail(500, "配置操作中断"))?
    }
    fn apply(&self, i: Input) -> Result {
        if i.route.ends_with("/terminal/options") {
            return Ok(shells());
        }
        if i.route == "/api/utils/scan-rules-docs" {
            return scan(Path::new(files::required(&i, "path")?), true);
        }
        let mut data = read(&self.file)?;
        crate::global::collaboration::legacy(&mut data,self.file.exists());
        let workspace = data["workspace_root"]
            .as_str()
            .map(PathBuf::from)
            .unwrap_or_else(|| self.default_root.clone());
        let output = match i.route {
            p if p.starts_with("/api/permission-profiles")
                || p.starts_with("/api/skills/repos") =>
            {
                crate::panels::config(&mut data, &i, &self.file)?
            }
            "/api/settings/workspace" if i.method == "GET" => {
                json!({"workspace_root":files::plain(&std::path::absolute(&workspace).map_err(|_|fail(400,"工作区无效"))?),"exists":workspace.exists()})
            }
            "/api/settings/workspace" => {
                let user = i.required("workspace_root")?;
                let p = PathBuf::from(user);
                // 独立候选只对明确配置的工作区内建目录；已存在的项目可以直接选择。
                if !p.is_absolute() {
                    return Err(fail(400, "请使用工作区绝对路径"));
                }
                if !p.exists() {
                    let rel = p
                        .strip_prefix(&self.default_root)
                        .map_err(|_| fail(403, "请先建立工作区目录"))?;
                    let mut parent = self.default_root.clone();
                    for step in rel.components() {
                        if !matches!(step, std::path::Component::Normal(_)) {
                            return Err(fail(400, "工作区无效"));
                        }
                        parent.push(step.as_os_str());
                        if parent
                            .symlink_metadata()
                            .is_ok_and(|m| !m.is_dir() || m.is_symlink())
                        {
                            return Err(fail(403, "请选择常规目录"));
                        }
                    }
                    fs::create_dir_all(&parent).map_err(|_| fail(403, "不能创建工作区目录"))?;
                }
                if !p.is_dir() {
                    return Err(fail(400, "工作区不是目录"));
                }
                let resolved = key_of(&p, None)?;
                data["workspace_root"] = V::from(files::plain(&p));
                json!({"workspace_root":resolved,"exists":true})
            }
            "/api/settings/ai-rules/scan" => {
                let target = i
                    .query
                    .get("path")
                    .filter(|p| !p.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or(workspace);
                scan(&target, false)?
            }
            "/api/settings/collaboration-cli" => crate::global::collaboration::set_cli(&mut data,&i.body)?,
            "/api/settings/global" => crate::global::handle(&mut data, &i)?,
            "/api/settings/ai-rules" => ai(&mut data, &i, &workspace)?,
            "/api/settings/rules/workdir" | "/api/settings/rules/{scope}/{key}" => {
                scoped(&mut data, &i, &workspace)?
            }
            _ => return Err(fail(404, "Not Found")),
        };
        if i.method != "GET" {
            save(&self.file, &data)?;
            crate::global::publish(&data);
        }
        Ok(output)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip_preserves_other_keys() {
        let tmp = env::temp_dir().join(format!(
            "chatcoder-offline-config-{}.json",
            std::process::id()
        ));
        let mut f = fs::File::create_new(&tmp).unwrap();
        f.write_all(br#"{"unknown":{"priority":5}}"#).unwrap();
        drop(f);
        let mut val = read(&tmp).unwrap();
        val["ai_rules_enabled"] = json!([]);
        save(&tmp, &val).unwrap();
        assert_eq!(
            read(&tmp).unwrap(),
            json!({"unknown":{"priority":5},"ai_rules_enabled":[]})
        );
        fs::write(&tmp, b"[]").unwrap();
        assert!(read(&tmp).is_err());
        fs::File::create(&tmp).unwrap().set_len(SIZE + 1).unwrap();
        assert!(read(&tmp).is_err());
        fs::write(&tmp, "{").unwrap();
        assert!(read(&tmp).is_err());
        assert_eq!(fs::read_to_string(&tmp).unwrap(), "{");
        fs::remove_file(tmp).unwrap();
    }
}
