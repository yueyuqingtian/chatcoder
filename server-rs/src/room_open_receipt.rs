//! 协作只读观察回执。复用受管 Store 的房间生命周期，不给调用者任何新权限。
use crate::{App, input::Input, session_life::{EntityKey, Phase, SessionLife}, store::*};
use std::{collections::HashMap, sync::Arc};

pub(super) enum Request {
    Preview(i64),
    Open { project: i64, generation: String, epoch: Option<u64> },
}

fn stale() -> Fault { fail(409, "协作位置已变化，请重新选择") }
fn valid_generation(g: &str) -> bool {
    g.len() == 32 && g.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn request(i: &Input) -> Result<Option<Request>> {
    if i.query.contains_key("open_project_id") || i.query.contains_key("open_generation") || i.query.contains_key("open_epoch") {
        if i.query.contains_key("restore_project_id") || i.query.contains_key("generation_receipt") {
            return Err(fail(422, "协作打开和恢复请求不得混用"));
        }
        let project = i.bounds("open_project_id", 1, crate::sessions::MAX_UI_ID)?
            .ok_or_else(|| fail(422, "缺少协作项目"))?;
        let generation = i.query.get("open_generation").filter(|g| valid_generation(g))
            .ok_or_else(|| fail(422, "缺少协作实体代次"))?.clone();
        let epoch = i.query.get("open_epoch").map(|raw| raw.parse::<u64>()
            .map_err(|_| fail(422, "协作观察回执无效"))).transpose()?;
        return Ok(Some(Request::Open { project, generation, epoch }));
    }
    if i.query.contains_key("generation_receipt") {
        if i.query["generation_receipt"] != "1" { return Err(fail(422, "协作观察回执无效")); }
        let project = i.bounds("restore_project_id", 1, crate::sessions::MAX_UI_ID)?
            .ok_or_else(|| fail(422, "缺少协作项目"))?;
        return Ok(Some(Request::Preview(project)));
    }
    Ok(None)
}

#[derive(Clone)]
pub(crate) struct Proof {
    room: i64,
    project: i64,
    life: Arc<SessionLife>,
    epoch: u64,
    generation: String,
}

impl Proof {
    pub(crate) fn verify_current(&self, app: &App) -> Result<()> {
        if app.db.write_epoch() != self.epoch || self.life.phase() != Phase::Live ||
            !app.db.session_book().get(EntityKey::Room(self.room)).is_some_and(|x| Arc::ptr_eq(&x, &self.life)) {
            return Err(stale());
        }
        Ok(())
    }

    pub(super) fn verify_db(&self, c: &Connection) -> Result<()> {
        if self.life.phase() != Phase::Live { return Err(stale()); }
        if !c.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_rooms r JOIN projects p ON p.id=r.project_id
                WHERE r.id=?1 AND p.id=?2 AND r.archived=0 AND p.archived=0)",
                params![self.room, self.project], |r| r.get::<_, bool>(0))? {
            return Err(fail(404, "找不到当前项目的可用协作"));
        }
        Ok(())
    }

    fn dto(&self) -> V {
        json!({"room_id":self.room,"project_id":self.project,
            "archived":false,"generation":self.generation,"epoch":self.epoch.to_string()})
    }

    pub(super) fn attach(&self, value: &mut V) { value["room_observation"] = self.dto(); }

    pub(crate) fn frame(&self, event: &str) -> String {
        json!({"event":event,"payload":self.dto()}).to_string()
    }
}

pub(super) fn capture(app: &App, room: i64, request: Request) -> Result<Option<Proof>> {
    let (project, expected) = match request {
        Request::Preview(project) => (project, None),
        Request::Open { project, generation, epoch } => (project, Some((generation, epoch))),
    };
    let epoch = app.db.write_epoch();
    // 未受管理、无法生成代次的旧库只按 D33 返回预览文字，不打开实时流。
    let life = app.db.session_book().get(EntityKey::Room(room));
    let generation = life.as_ref().and_then(|l| l.observation_generation());
    let Some((life, generation)) = life.clone().zip(generation) else {
        return if expected.is_some() { Err(stale()) } else { Ok(None) };
    };
    if life.phase() != Phase::Live ||
        expected.is_some_and(|(g, e)| g != generation || e.is_some_and(|e| e != epoch)) {
        return Err(stale());
    }
    Ok(Some(Proof { room, project, life, epoch, generation: generation.to_owned() }))
}

// 带回执的观察连接必须接到已经选出的同一个生命周期；不能在升级竞态里重绑到同号新实体。
pub(crate) async fn socket(app: &App, key: Option<EntityKey>, q: &HashMap<String, String>,
    socket_life: Option<Arc<SessionLife>>) -> Result<Option<Proof>> {
    if !q.contains_key("open_project_id") && !q.contains_key("open_generation") { return Ok(None); }
    let Some(EntityKey::Room(room)) = key else { return Err(fail(422, "非协作连接")); };
    let project = q.get("open_project_id").and_then(|s| s.parse::<i64>().ok())
        .filter(|id| (1..=crate::sessions::MAX_UI_ID).contains(id)).ok_or_else(|| fail(422, "缺少协作项目"))?;
    let generation = q.get("open_generation").filter(|v| valid_generation(v)).cloned()
        .ok_or_else(|| fail(422, "缺少协作实体代次"))?;
    let epoch = q.get("open_epoch").and_then(|v| v.parse::<u64>().ok())
        .ok_or_else(|| fail(422, "缺少协作观察回执代次"))?;
    let proof = capture(app, room, Request::Open { project, generation, epoch: Some(epoch) })?.ok_or_else(stale)?;
    if !socket_life.is_some_and(|life| Arc::ptr_eq(&life, &proof.life)) { return Err(stale()); }
    let check = proof.clone();
    app.db.run(false, move |db| check.verify_db(db)).await?;
    Ok(Some(proof))
}
