//! plan-20261217-kernel：同一登记表负责启动校验、旧协议核差和实际挂载，避免三份路径表漂移。
#[path = "retry_contract.rs"]
mod retry_contract;
use crate::{addon_tasks, merge_preview, native_routes, store::*};
use std::{collections::{BTreeMap, BTreeSet}, future::Future, pin::Pin};

pub type Routes = &'static [(&'static str, &'static str)];
pub const MERGE: &str = "/api/projects/worktrees/{worktree_project_id}/merge/apply";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Group {
    Control,
    Interactive,
    Analytics,
    Transfer,
    Index,
    Probe,
    Stream,
}

impl Group {
    pub const ALL: [Self; 7] = [
        Self::Control,
        Self::Interactive,
        Self::Analytics,
        Self::Transfer,
        Self::Index,
        Self::Probe,
        Self::Stream,
    ];
    pub fn name(self) -> &'static str {
        match self {
            Self::Control => "control",
            Self::Interactive => "interactive",
            Self::Analytics => "analytics",
            Self::Transfer => "transfer",
            Self::Index => "index",
            Self::Probe => "probe",
            Self::Stream => "stream",
        }
    }
    pub fn capacity(self) -> usize {
        match self {
            Self::Control => 32,
            Self::Interactive => 128,
            // The reader pool has four slots; heavy reports cannot monopolize them.
            Self::Analytics => 2,
            Self::Transfer => 8,
            Self::Index => 12,
            Self::Probe => 4,
            Self::Stream => 128,
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum WorkflowCommand {
    Gate(crate::workflow_gate::Handler),
    Resume(crate::workflow_entry::ResumeHandler),
    Start(crate::workflow_entry::StartHandler),
    Note(crate::workflow_entry::NoteHandler),
    Retry(crate::workflow_entry::RetryHandler),
    Pause(crate::workflow_ctrl::ControlHandler),
    Cancel(crate::workflow_ctrl::ControlHandler),
    SessionStop(crate::workflow_ctrl::StopHandler),
    ReplaceDraftFlow(crate::drafts::ReplaceHandler),
}

#[derive(Clone, Copy)]
pub struct Route {
    pub methods: &'static str,
    pub path: &'static str,
    pub plugin: &'static str,
    pub extension: bool,
    pub sql: Option<SqlEntry>,
    pub async_entry: Option<AsyncHandler>,
    pub(crate) turn_control: Option<crate::turn_control::Handler>,
    pub(crate) workflow_command: Option<WorkflowCommand>,
    pub group: Group,
    pub body: usize,
}
impl Route {
    pub fn new(
        plugin: &'static str,
        methods: &'static str,
        path: &'static str,
        extension: bool,
    ) -> Self {
        let archive = addon_tasks::accepts_upload(path);
        let transfer = archive
            || path == MERGE
            || path.starts_with("/api/upload")
            || path.starts_with("/api/preview/");
        let group = if methods == "WS" {
            Group::Stream
        } else if plugin == "probes" || (plugin == "kiro" && (path.ends_with("/start") || path.ends_with("/quota")))
            || (matches!(plugin,"workbuddy"|"ta3"|"antigravity"|"trae") && (!path.ends_with("/cancel") && (!path.ends_with("/logout")||plugin=="trae"))) {
            Group::Probe
        } else if transfer {
            Group::Transfer
        } else if path.starts_with("/api/symbol-index/") {
            Group::Index
        } else if matches!(path, "/api/health" | "/api/diagnostics/performance")
            || path.ends_with("/stop")
            || path.ends_with("/cancel")
            || path.starts_with("/api/approvals/")
        {
            Group::Control
        } else {
            Group::Interactive
        };
        let body = if matches!(plugin,"workbuddy"|"ta3"|"trae") { 4096 } else if matches!(plugin,"kiro"|"antigravity") { 32 * 1024 } else if archive {
            100 * 1024 * 1024 + 128 * 1024
        } else if path == MERGE {
            merge_preview::confirm::BODY_LIMIT
        } else if path == crate::worktree_file_read::ROUTE {
            crate::worktree_file_read::BODY_LIMIT
        } else if path == crate::batch_endpoint::BATCH_ROUTE {
            crate::batch_endpoint::BATCH_BODY_LIMIT
        } else if transfer {
            11 * 1024 * 1024
        } else if methods == "WS" {
            1024 * 1024
        } else {
            2 * 1024 * 1024
        };
        Self {
            methods,
            path,
            plugin,
            extension,
            sql: None,
            async_entry: None,
            turn_control: None,
            workflow_command: None,
            group,
            body,
        }
    }
    pub fn read_deadline_ms(self) -> Option<u64> {
        // 会启动桌面交互或外部进程的 GET 仍沿用领域超时，不中途伪造未提交回执。
        if let Some(deadline) = self.sql.and_then(|s| s.read_timeout_ms) { return Some(deadline); }
        match self.path {
            "/api/health" | "/api/diagnostics/performance" => Some(5_000),
            crate::reviews_saved_call::ROUTE => Some(5_000),
            "/api/sessions"
            | "/api/sessions/{session_id}"
            | "/api/turns/sessions/{session_id}/messages/page"
            | "/api/turns/sessions/{session_id}/messages/search" => Some(30_000),
            _ => None,
        }
    }
}

pub trait HostPlugin {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]);
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String>;
}
struct Domain {
    id: &'static str,
    requires: &'static [&'static str],
    routes: Routes,
    extension: bool,
}
impl HostPlugin for Domain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        (self.id, self.requires)
    }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(verbs, path) in self.routes {
            registry.add(Route::new(self.id, verbs, path, self.extension))?;
        }
        Ok(())
    }
}

// The same workspace plugin owns both manifests. Its install stages them
// together, so an extension conflict cannot publish a partial workspace.
struct WorkspaceDomain;
impl HostPlugin for WorkspaceDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workspace", &["monitor"])
    }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        let (id, _) = self.descriptor();
        for (routes, extension) in [(native_routes::ROUTES, false), (native_routes::EXTENSIONS, true)] {
            for &(verbs, path) in routes {
                registry.add(Route::new(id, verbs, path, extension))?;
            }
        }
        Ok(())
    }
}


/// Built-in adapters are trusted in-process code. This is not a sandbox, and
/// Db is the shared database handle, not an isolated or read-only repository.
/// Expose only this host view, never the application, execution, or engine state.
#[derive(Clone, Copy)]
pub(crate) struct AsyncHost<'a> {
    pub db: &'a Db,
    pub hub: &'a crate::ws::Hub,
    pub isolated: bool,
}
pub(crate) type AsyncHandler =
    for<'a> fn(AsyncHost<'a>, crate::input::Input) -> Pin<Box<dyn Future<Output = Result> + Send + 'a>>;

pub(crate) struct AsyncDomain {
    pub id: &'static str,
    pub requires: &'static [&'static str],
    pub routes: Routes,
    pub handle: AsyncHandler,
}
impl HostPlugin for AsyncDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        (self.id, self.requires)
    }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(methods, path) in self.routes {
            if methods.split_ascii_whitespace().any(|m| m == "WS") {
                return Err(format!("async HTTP adapter cannot register WebSocket {path}"));
            }
            let mut route = Route::new(self.id, methods, path, false);
            route.async_entry = Some(self.handle);
            registry.add(route)?;
        }
        Ok(())
    }
}

/// Required built-in command manifest. The internal owner is independent of the stable
/// public workspace attribution; preserving that attribution also preserves host routing policy.
struct TurnControlDomain {
    entries: &'static [(&'static str, &'static str, crate::turn_control::Handler)],
}
impl HostPlugin for TurnControlDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("turn_control", &["workspace"])
    }

    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(methods, path, handler) in self.entries {
            if methods != "POST" {
                return Err(format!("turn control requires POST {path}"));
            }
            let mut route = Route::new("workspace", methods, path, false);
            route.turn_control = Some(handler);
            registry.add(route)?;
        }
        Ok(())
    }
}

/// A fixed workflow gate carries a narrow transactional host port, not AsyncHost or App.
struct WorkflowGateDomain;
impl HostPlugin for WorkflowGateDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_gate", &["workspace"])
    }

    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(method, path) in crate::workflow_gate::ROUTES {
            let mut route = Route::new("workspace", method, path, false);
            route.workflow_command = Some(WorkflowCommand::Gate(crate::workflow_gate::handle));
            registry.add(route)?;
        }
        Ok(())
    }
}

struct WorkflowResumeDomain;
impl HostPlugin for WorkflowResumeDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_resume", &["workspace"])
    }

    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(method, path) in crate::workflow_resume::ROUTES {
            let mut route = Route::new("workspace", method, path, false);
            route.workflow_command = Some(WorkflowCommand::Resume(crate::workflow_entry::resume_http));
            registry.add(route)?;
        }
        Ok(())
    }
}

struct WorkflowStartDomain;
impl HostPlugin for WorkflowStartDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_start", &["workspace"])
    }

    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(method, path) in crate::workflow_start::ROUTES {
            let mut route = Route::new("workspace", method, path, false);
            route.workflow_command = Some(WorkflowCommand::Start(crate::workflow_entry::start_http));
            registry.add(route)?;
        }
        Ok(())
    }
}

struct WorkflowNoteDomain;
impl HostPlugin for WorkflowNoteDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_note", &["workspace"])
    }

    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(method, path) in crate::workflow_note::ROUTES {
            let mut route = Route::new("workspace", method, path, false);
            route.workflow_command = Some(WorkflowCommand::Note(crate::workflow_entry::note_http));
            registry.add(route)?;
        }
        Ok(())
    }
}

struct WorkflowRetryDomain;
impl HostPlugin for WorkflowRetryDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_retry", &["workspace"])
    }

    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(method, path) in crate::workflow_retry::ROUTES {
            let mut route = Route::new("workspace", method, path, false);
            route.workflow_command = Some(WorkflowCommand::Retry(crate::workflow_entry::retry_http));
            registry.add(route)?;
        }
        Ok(())
    }
}

struct WorkflowPauseDomain;
impl HostPlugin for WorkflowPauseDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_pause", &["workspace"])
    }

    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(method, path) in crate::workflow_pause::ROUTES {
            let mut route = Route::new("workspace", method, path, false);
            route.workflow_command = Some(WorkflowCommand::Pause(crate::workflow_ctrl::pause_http));
            registry.add(route)?;
        }
        Ok(())
    }
}

struct WorkflowStopDomain;
impl HostPlugin for WorkflowStopDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_stop", &["workspace"])
    }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        use crate::workflow_ctrl::{CANCEL_ROUTE, SESSION_STOP_ROUTE, cancel_http, stop_http};
        for (path, handler) in [
            (CANCEL_ROUTE, WorkflowCommand::Cancel(cancel_http)),
            (SESSION_STOP_ROUTE, WorkflowCommand::SessionStop(stop_http)),
        ] {
            let mut matches = registry.routes.iter_mut().filter(|route| route.path == path);
            let route = matches.next().ok_or_else(|| format!("missing workflow stop route {path}"))?;
            if matches.next().is_some() || route.plugin != "workspace" || route.methods != "POST"
                || route.group != Group::Control || route.extension || route.sql.is_some()
                || route.async_entry.is_some() || route.turn_control.is_some() || route.workflow_command.is_some()
            {
                return Err(format!("conflicting workflow stop route {path}"));
            }
            route.workflow_command = Some(handler);
        }
        Ok(())
    }
}

/// Only host-side adapters take a connection; application domains receive narrow repositories.
pub type SqlHandler = fn(&Connection, &crate::input::Input) -> Result;
#[derive(Clone, Copy)]
pub struct SqlEntry {
    pub read: Option<SqlHandler>,
    pub write: Option<SqlHandler>,
    read_timeout_ms: Option<u64>,
}
pub struct SqlDomain {
    pub id: &'static str,
    pub routes: Routes,
    pub read: Option<SqlHandler>,
    pub write: Option<SqlHandler>,
    pub group: Group,
    pub read_timeout_ms: Option<u64>,
}
impl HostPlugin for SqlDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) { (self.id, &["workspace"]) }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        self.register_routes(registry, self.routes, false)
    }
}
impl SqlDomain {
    // Only invoked by a manifest inside Registry::install's staged clone.
    pub(crate) fn register_routes(&self, registry: &mut Registry, routes: Routes, extension: bool)
        -> std::result::Result<(), String> {
        for &(methods,path) in routes {
            let has_read = methods.split_ascii_whitespace().any(|m| m == "GET");
            let has_write = methods.split_ascii_whitespace().any(|m| matches!(m,"POST"|"PATCH"|"PUT"|"DELETE"));
            if (has_read && self.read.is_none()) || (has_write && self.write.is_none())
                || methods.split_ascii_whitespace().any(|m| m == "WS") {
                return Err(format!("missing or unsupported SQL handler {methods} {path}"));
            }
            let mut route=Route::new(self.id,methods,path,extension);
            route.group=self.group;
            route.sql=Some(SqlEntry {
                read: self.read.filter(|_| has_read),
                write: self.write.filter(|_| has_write),
                read_timeout_ms: self.read_timeout_ms.filter(|_| has_read),
            });
            registry.add(route)?;
        }
        Ok(())
    }
}

// Bind the existing public entry in place. The command receives only the
// database, serial guard and event publisher, never execution capabilities.
struct WorkflowDraftDomain;
impl HostPlugin for WorkflowDraftDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("workflow_draft_flow", &["workspace"])
    }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        let path = crate::drafts::REPLACE_FLOW_ROUTE;
        let mut matches = registry.routes.iter_mut().filter(|r| r.path == path);
        let route = matches.next().ok_or_else(|| format!("missing draft flow route {path}"))?;
        if matches.next().is_some() || route.plugin != "workspace" || route.methods != "POST"
            || route.extension || route.sql.is_some() || route.async_entry.is_some()
            || route.turn_control.is_some() || route.workflow_command.is_some()
        {
            return Err(format!("conflicting draft flow route {path}"));
        }
        route.workflow_command = Some(WorkflowCommand::ReplaceDraftFlow(crate::drafts::replace_http));
        Ok(())
    }
}

// Required SQL adapters over the existing read lane. Bind in place: the
// public workspace route, its position, body limit, group and timeout stay
// unchanged. No write callback, App, Hub or task manager enters these reads.
const HISTORY_READS: &[(&str, SqlHandler)] = &[
    ("/api/turns/sessions/{session_id}", crate::turns::history_list),
    ("/api/turns/sessions/{session_id}/outline", crate::messages::history_outline),
    ("/api/turns/sessions/{session_id}/usage", crate::messages::history_usage),
];

struct SessionHistoryDomain;
impl HostPlugin for SessionHistoryDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) {
        ("session_history", &["workspace"])
    }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        for &(path, read) in HISTORY_READS {
            let mut matches = registry.routes.iter_mut().filter(|r| r.path == path);
            let r = matches.next().ok_or_else(|| format!("missing history route {path}"))?;
            if matches.next().is_some() || r.plugin != "workspace" || r.methods != "GET"
                || r.extension || r.group != Group::Interactive || r.sql.is_some()
                || r.turn_control.is_some() || r.async_entry.is_some() || r.workflow_command.is_some()
            {
                return Err(format!("conflicting history read route {path}"));
            }
            r.sql = Some(SqlEntry { read: Some(read), write: None, read_timeout_ms: None });
        }
        // 新子历史单列为只读插件扩展，不向旧会话或写入口增加兼容分支。
        let mut route = Route::new("session_history", "GET", crate::messages::subsession_history::ROUTE, true);
        route.sql = Some(SqlEntry {
            read: Some(crate::messages::subsession_history::read),
            write: None,
            read_timeout_ms: Some(5_000),
        });
        registry.add(route)?;
        Ok(())
    }
}

pub(crate) fn usage_query(c: &Connection, i: &crate::input::Input) -> Result {
    crate::usage_plugin::handle(c, i)
}
/// Read-only report manifests cannot install a mutation handler.
pub struct ReadDomain {
    pub id: &'static str,
    pub routes: Routes,
    pub handle: SqlHandler,
}
impl HostPlugin for ReadDomain {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) { (self.id, &["workspace"]) }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        SqlDomain { id:self.id, routes:self.routes, read:Some(self.handle), write:None,
            group:Group::Analytics, read_timeout_ms:Some(30_000) }.register(registry)
    }
}

#[derive(Clone, Default)]
pub struct Registry {
    plugins: BTreeSet<&'static str>,
    keys: BTreeSet<(&'static str, &'static str)>,
    pub routes: Vec<Route>,
}
impl Registry {
    fn add(&mut self, route: Route) -> std::result::Result<(), String> {
        let path = route.path;
        if route.methods.trim().is_empty()
            || !path.starts_with(if route.methods == "WS" {
                "/ws/"
            } else {
                "/api/"
            })
        {
            return Err(format!("路由格式错误 {path}"));
        }
        for verb in route.methods.split_ascii_whitespace() {
            if !matches!(verb, "GET" | "PUT" | "POST" | "PATCH" | "DELETE" | "WS") {
                return Err(format!("不支持的方法 {verb} {path}"));
            }
            if !self.keys.insert((verb, path)) {
                return Err(format!("重复路由 {verb} {path}"));
            }
        }
        self.routes.push(route);
        Ok(())
    }
    fn install(&mut self, plugin: &dyn HostPlugin) -> std::result::Result<(), String> {
        let (id, deps) = plugin.descriptor();
        if self.plugins.contains(id) || deps.iter().any(|dep| !self.plugins.contains(dep)) {
            return Err(format!("插件重复或前置服务未装配 {id}"));
        }
        // Publish complete manifests only. A later conflict must not leak the valid prefix.
        let mut staged = self.clone();
        plugin.register(&mut staged)?;
        staged.plugins.insert(id);
        *self = staged;
        Ok(())
    }
    pub fn builtin() -> std::result::Result<Self, String> {
        Self::with_domains(true, true)
    }
    pub fn with_domains(usage_enabled: bool, browser_enabled: bool) -> std::result::Result<Self, String> {
        Self::with_async_domains(usage_enabled, browser_enabled, true)
    }
    pub fn with_async_domains(
        usage_enabled: bool, browser_enabled: bool, symbol_index_enabled: bool,
    ) -> std::result::Result<Self, String> {
        Self::with_domain_options(usage_enabled, browser_enabled, symbol_index_enabled, true)
    }
    pub fn with_domain_options(
        usage_enabled: bool, browser_enabled: bool, symbol_index_enabled: bool, memory_enabled: bool,
    ) -> std::result::Result<Self, String> {
        let mut registry = Self::default();
        registry.install(&Domain {
            id: "monitor",
            requires: &[],
            routes: crate::monitor::ROUTES,
            extension: false,
        })?;
        registry.install(&WorkspaceDomain)?;
        for plugin in [
            Domain {
                id: "credentials",
                requires: &["workspace"],
                routes: crate::credentials::ROUTES,
                extension: false,
            },
            Domain {
                id: "kiro",
                requires: &["workspace", "credentials"],
                routes: crate::kiro::ROUTES,
                extension: false,
            },
            Domain {
                id:"ta3",
                requires:&["workspace","credentials"],
                routes:crate::ta3::ROUTES,
                extension:false,
            },
            Domain {
                id:"trae",
                requires:&["workspace","credentials"],
                routes:crate::trae::ROUTES,
                extension:false,
            },
            Domain {
                id:"antigravity",
                requires:&["workspace","credentials"],
                routes:crate::antigravity::ROUTES,
                extension:false,
            },
            Domain {
                id:"workbuddy",
                requires:&["workspace","credentials"],
                routes:crate::workbuddy::ROUTES,
                extension:false,
            },
            Domain {
                id:"desktop-accounts",
                requires:&["workspace","credentials"],
                routes:crate::desktop_accounts::ROUTES,
                extension:false,
            },
            Domain {
                id: "probes",
                requires: &["workspace", "credentials"],
                routes: crate::probes::ROUTES,
                extension: false,
            },
            Domain {
                id: "addons",
                requires: &["workspace"],
                routes: addon_tasks::ROUTES,
                extension: false,
            },
        ] {
            registry.install(&plugin)?;
        }
        registry.install(&TurnControlDomain { entries: crate::turn_control::ENTRIES })?;
        registry.install(&WorkflowGateDomain)?;
        registry.install(&WorkflowResumeDomain)?;
        registry.install(&WorkflowStartDomain)?;
        registry.install(&WorkflowNoteDomain)?;
        registry.install(&WorkflowRetryDomain)?;
        registry.install(&WorkflowPauseDomain)?;
        registry.install(&WorkflowStopDomain)?;
        registry.install(&SessionHistoryDomain)?;
        registry.install(&WorkflowDraftDomain)?;
        registry.install(&crate::exec_policy_meta_store::PLUGIN)?;
        if usage_enabled { registry.install(&crate::usage_plugin::PLUGIN)?; }
        if browser_enabled { registry.install(&crate::browser_meta_store::PLUGIN)?; }
        if symbol_index_enabled { registry.install(&crate::symbols::PLUGIN)?; }
        if memory_enabled { registry.install(&crate::memory_metadata_store::PLUGIN)?; }
        Ok(registry)
    }
    pub fn installed(&self, plugin: &str) -> bool {
        self.plugins.contains(plugin)
    }
    pub fn report(&self, detailed: bool) -> V {
        let mut entries = vec![];
        let mut extensions = vec![];
        let mut matrix = vec![];
        let reference = include_str!("../contracts.tsv")
            .lines()
            .skip(1)
            .map(|line| {
                let mut fields = line.split('\t');
                (
                    (fields.next().unwrap(), fields.next().unwrap()),
                    fields.next().unwrap(),
                )
            })
            .collect::<BTreeMap<_, _>>();
        for route in &self.routes {
            for method in route.methods.split_ascii_whitespace() {
                let row = json!({"method":method,"path":route.path});
                if route.extension {
                    extensions.push(row)
                } else {
                    entries.push(row)
                }
                if detailed {
                    matrix.push(json!({"method":method,"path":route.path,"plugin":route.plugin,
                        "domain":reference.get(&(method,route.path)), "version":1,"body_limit":route.body,
                        "group":route.group.name(),"capacity":route.group.capacity(),
                        "read_timeout_ms":if method=="GET"{route.read_deadline_ms()}else{None},
                        "retry":retry_contract::label(method,route.path)}));
                }
            }
        }
        let mut out = json!({"engine":"rust","reference":reference.len(),"registered":entries.len(),"routes":entries,"extensions":extensions});
        if detailed {
            out["contracts"] = V::Array(matrix);
            out["missing"]=V::Array(reference.iter().filter(|(k,_)|!self.keys.contains(k)).map(|((m,p),group)|
                json!({"method":m,"path":p,"domain":group,"retired":p.starts_with("/api/debug/")})).collect());
        }
        out
    }
}

#[cfg(test)]
#[path = "browser_meta_registry_tests.rs"]
mod browser_meta_registry_tests;

#[cfg(test)]
#[path = "symbol_index_registry_tests.rs"]
mod symbol_index_registry_tests;

include!("kernel_tests.rs");
