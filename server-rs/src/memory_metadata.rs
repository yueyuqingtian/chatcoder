//! Manual management of existing memory entries only. No file export or auto-memory work.
use crate::{
    input::Input,
    store::{Result, fail, json},
};

pub(crate) const ID: &str = "memory_metadata";
const LIST: &str = "/api/memories";
const COUNTS: &str = "/api/memories/counts";
const ENTRY: &str = "/api/memories/{memory_id}";
const PROMOTE: &str = "/api/memories/{memory_id}/promote";

pub(crate) const ROUTES: crate::kernel::Routes = &[
    ("GET", LIST),
    ("GET", COUNTS),
    ("PATCH DELETE", ENTRY),
    ("POST", PROMOTE),
];

pub(crate) struct Filter<'a> {
    pub(crate) include_candidate: bool,
    pub(crate) session_id: Option<i64>,
    pub(crate) scope: Option<&'a str>,
    pub(crate) project_id: Option<i64>,
    pub(crate) query: Option<&'a str>,
}

#[derive(Clone, Copy)]
pub(crate) enum Kind {
    Fact,
    Convention,
    Pitfall,
    Decision,
}
impl Kind {
    fn from_text(raw: &str) -> Option<Self> {
        match raw {
            "fact" => Some(Self::Fact),
            "convention" => Some(Self::Convention),
            "pitfall" => Some(Self::Pitfall),
            "decision" => Some(Self::Decision),
            _ => None,
        }
    }
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Fact => "fact",
            Self::Convention => "convention",
            Self::Pitfall => "pitfall",
            Self::Decision => "decision",
        }
    }
}

pub(crate) struct Edit {
    pub(crate) text: Option<String>,
    pub(crate) kind: Option<Kind>,
}
pub(crate) enum Destination {
    Session,
    Project(i64),
    Global,
}

pub(crate) trait Reader {
    fn list(&self, filter: Filter<'_>) -> Result;
    fn counts(&self, include_candidate: bool) -> Result;
}
pub(crate) trait Writer {
    // A narrow lookup only for the submitted entry, on the write transaction.
    fn project_of_origin(&self, id: i64) -> Result<Option<i64>>;
    fn edit(&self, id: i64, edit: Edit) -> Result<bool>;
    fn move_to(&self, id: i64, destination: Destination) -> Result<bool>;
    fn delete(&self, id: i64) -> Result<bool>;
}

pub(crate) fn read(repo: &dyn Reader, i: &Input) -> Result {
    let include_candidate = !i.query.contains_key("include_candidate") || i.flag("include_candidate")?;
    match (i.method.as_str(), i.route) {
        ("GET", COUNTS) => repo.counts(include_candidate),
        ("GET", LIST) => repo.list(Filter {
            include_candidate,
            session_id: i.int("session_id")?,
            scope: i.query.get("scope").filter(|s| !s.is_empty()).map(String::as_str),
            project_id: i.int("project_id")?,
            query: i.query.get("q").map(|q| q.trim()).filter(|q| !q.is_empty()),
        }),
        _ => Err(fail(405, "Method Not Allowed")),
    }
}

pub(crate) fn write(repo: &dyn Writer, i: &Input) -> Result {
    let id = i.id("memory_id")?;
    let changed = match (i.method.as_str(), i.route) {
        ("DELETE", ENTRY) => repo.delete(id)?,
        ("PATCH", ENTRY) => {
            let text = i.text("text")?.map(|s| s.trim().chars().take(500).collect::<String>());
            if text.as_deref() == Some("") {
                return Err(fail(400, "记忆内容不能为空"));
            }
            let kind = i.text("kind")?.and_then(Kind::from_text);
            repo.edit(id, Edit { text, kind })?
        }
        ("POST", PROMOTE) => {
            let destination = match i.required("target_scope")? {
                "session" => Destination::Session,
                "global" => Destination::Global,
                "project" => Destination::Project(match i.number("project_id")? {
                    Some(explicit) => explicit,
                    None => repo.project_of_origin(id)?.ok_or_else(|| fail(400,
                        "该记忆来源会话未绑定项目，无法提升为项目记忆，请在项目内的会话中提升或先绑定项目"))?,
                }),
                _ => return Err(fail(400, "target_scope 必须为 session/project/global")),
            };
            repo.move_to(id, destination)?
        }
        _ => return Err(fail(405, "Method Not Allowed")),
    };
    if !changed {
        return Err(fail(404, "记忆不存在"));
    }
    Ok(json!({"ok":true}))
}
