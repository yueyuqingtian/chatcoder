//! 93：一个宿主只授权一个受管仓。同步状态随服务器实例持有，不把操作编号写入日志或数据库。
use crate::{
    App,
    input::{self, Input},
    store::*,
};
use std::sync::{Arc, Mutex};

#[path = "git_remote.rs"]
mod remote;

#[derive(Default, Clone)]
pub(crate) struct Registry(Arc<Mutex<Option<Current>>>);
struct Current {
    id: Option<String>,
    phase: &'static str,
    percent: Option<u8>,
    publishing: bool,
    cancelled: bool,
}
struct Ticket(Registry);
impl Registry {
    fn begin(&self, id: Option<&str>) -> Result<Ticket> {
        let mut slot = self.0.lock().unwrap();
        if slot.is_some() {
            return Err(fail(409, "此同步操作已在执行"));
        }
        *slot = Some(Current {
            id: id.map(str::to_owned),
            phase: "connecting",
            percent: None,
            publishing: false,
            cancelled: false,
        });
        Ok(Ticket(self.clone()))
    }
    fn progress(&self, id: &str) -> V {
        let slot = self.0.lock().unwrap();
        if let Some(current) = slot.as_ref().filter(|s| s.id.as_deref() == Some(id)) {
            json!({"phase":current.phase,"percent":current.percent})
        } else {
            json!({"phase":null,"percent":null})
        }
    }
    fn cancel(&self, id: &str) -> bool {
        let mut slot = self.0.lock().unwrap();
        let Some(s) = slot
            .as_mut()
            .filter(|s| s.id.as_deref() == Some(id) && !s.publishing)
        else {
            return false;
        };
        s.cancelled = true;
        s.phase = "cancelled";
        s.percent = None;
        true
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        self.0.0.lock().unwrap().take();
    }
}

impl Ticket {
    fn update(&self, phase: &'static str, percent: Option<u8>) {
        if let Some(s) = self
            .0
            .0
            .lock()
            .unwrap()
            .as_mut()
            .filter(|s| !s.cancelled && !s.publishing)
        {
            s.phase = phase;
            s.percent = percent;
        }
    }
    fn cancelled(&self) -> bool {
        self.0
            .0
            .lock()
            .unwrap()
            .as_ref()
            .is_none_or(|s| s.cancelled)
    }
    // 取消和进入短暂的本机原子发布区共用一把锁，不能在已经发布后回执「取消成功」。
    fn publish(&self) -> bool {
        if let Some(s) = self.0.0.lock().unwrap().as_mut().filter(|s| !s.cancelled) {
            s.publishing = true;
            s.phase = "writing";
            s.percent = None;
            true
        } else {
            false
        }
    }
}

fn op(i: &Input, query: bool, required: bool) -> Result<Option<&str>> {
    let loc = if query { "query" } else { "body" };
    let value = if query {
        i.query.get("op_id").map(String::as_str)
    } else if required {
        Some(i.required("op_id")?)
    } else {
        i.text("op_id")?
    };
    match value {
        None if required => Err(input::invalid(loc, "op_id", "missing", V::Null)),
        Some("") if required => Err(input::invalid(
            loc,
            "op_id",
            "string_too_short",
            V::from(""),
        )),
        Some(v) if v.chars().count() > 80 => Err(input::validation(
            loc,
            "op_id",
            V::from(v),
            "string_too_long",
            "String should have at most 80 characters".into(),
            Some(json!({"max_length":80})),
        )),
        _ => Ok(value.filter(|v| !v.is_empty())),
    }
}
pub(crate) async fn handle(app: &App, i: Input) -> Result {
    if i.route.ends_with("/progress") {
        let id = op(&i, true, true)?.ok_or_else(|| fail(422, "缺少操作编号"))?;
        return Ok(app.fetches.progress(id));
    }
    if !app.db.writable() {
        return Err(fail(403, "当前数据库为只读"));
    }
    if i.route.ends_with("/cancel") {
        let id = op(&i, false, true)?.ok_or_else(|| fail(422, "缺少操作编号"))?;
        return Ok(json!({"ok":true,"cancelled":app.fetches.cancel(id)}));
    }
    let pid = i
        .number("project_id")?
        .ok_or_else(|| input::invalid("body", "project_id", "missing", i.body.clone()))?;
    let sid = i.number("session_id")?;
    match i.required("action")? {
        "fetch" => {}
        "push" | "pull" => {
            return Err(fail(
                409,
                "本机候选仅抓取当前上游，不合并或推送；请使用原服务",
            ));
        }
        _ => return Err(fail(422, "未知 Git 同步操作")),
    }
    if i.text("repo")?.is_some_and(|v| !v.is_empty()) {
        return Err(fail(403, "仅允许受管的根仓库"));
    }
    let ticket = app.fetches.begin(op(&i, false, false)?)?;
    let app = app.clone();
    tokio::spawn(async move {
        let result = remote::fetch(&app.db, pid, sid, &ticket).await;
        app.disk.clear();
        if !ticket.publish() {
            Ok(json!({"ok":true,"cancelled":true}))
        } else {
            result?;
            Ok(json!({"ok":true,"output":"完成","state":"normal","conflict":false,"conflicts":[]}))
        }
    })
    .await
    .map_err(|_| fail(503, "本机同步线程已退出"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_cancel_after_publishing_or_cross_accounting() {
        let r = Registry::default();
        let first = r.begin(Some("a")).unwrap();
        assert!(r.begin(Some("a")).is_err());
        assert!(!r.cancel("b"));
        assert!(first.publish());
        assert!(!r.cancel("a"));
        drop(first);
        assert_eq!(r.progress("a")["phase"], V::Null);
        let second = r.begin(Some("a")).unwrap();
        second.update("counting", Some(57));
        assert_eq!(r.progress("a")["percent"], 57);
        assert!(r.cancel("a"));
        second.update("receiving", Some(100));
        assert_eq!(r.progress("a")["phase"], "cancelled");
        assert!(!second.publish());
    }
}
