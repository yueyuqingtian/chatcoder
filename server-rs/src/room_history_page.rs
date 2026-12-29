//! 普通协作历史分页的可选归属见证。独立于只读冷观察、发送和工作台入口。
use super::{LegacyHistory, dispatch};
use crate::{
    App,
    input::Input,
    session_life::{EntityKey, Phase, SessionLife},
    store::*,
};
use std::{collections::HashMap, sync::Arc};

const VERSION: &str = "history_page_v";
const PROJECT: &str = "history_project_id";
const GENERATION: &str = "history_generation";
const EPOCH: &str = "history_epoch";
const FIELDS: [&str; 6] = [VERSION, PROJECT, GENERATION, EPOCH, "before", "limit"];

pub(crate) fn requested(query: &HashMap<String, String>) -> bool {
    [VERSION, PROJECT, GENERATION, EPOCH]
        .iter()
        .any(|key| query.contains_key(*key))
}

fn malformed() -> Fault {
    fail(422, "普通协作历史分页参数无效")
}
fn missing_room() -> Fault {
    fail(404, "找不到当前项目的可用协作")
}
fn stale() -> Fault {
    fail(409, "协作历史位置已失效，请重新打开当前会话")
}
fn positive_id(n: i64) -> bool {
    (1..=crate::sessions::MAX_UI_ID).contains(&n)
}
fn valid_generation(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

struct PageRequest {
    project: i64,
    before: Option<i64>,
    expected: Option<(String, u64)>,
}

impl PageRequest {
    fn parse(i: &Input) -> Result<Self> {
        if i.query.get(VERSION).map(String::as_str) != Some("1")
            || i.query.keys().any(|key| !FIELDS.contains(&key.as_str()))
        {
            return Err(malformed());
        }
        let project = i.int(PROJECT)?.filter(|n| positive_id(*n)).ok_or_else(malformed)?;
        let before = i.int("before")?;
        if before.is_some_and(|n| !positive_id(n)) {
            return Err(malformed());
        }
        // 首屏不承接旧回执。旧页必须同时绑定实体代次和点时 Store 世代。
        let expected = match (before, i.query.get(GENERATION), i.query.get(EPOCH)) {
            (None, None, None) => None,
            (Some(_), Some(generation), Some(raw)) if valid_generation(generation) => {
                let epoch: u64 = raw.parse().map_err(|_| malformed())?;
                if epoch.to_string() != *raw {
                    return Err(malformed());
                }
                Some((generation.clone(), epoch))
            }
            _ => return Err(malformed()),
        };
        i.inclusive("limit", 1, 50)?;
        Ok(Self {
            project,
            before,
            expected,
        })
    }
}

#[derive(Clone)]
struct Witness {
    room: i64,
    project: i64,
    before: Option<i64>,
    life: Arc<SessionLife>,
    generation: String,
    epoch: u64,
}

impl Witness {
    fn capture(app: &App, room: i64, request: PageRequest) -> Result<Self> {
        let book = app.db.session_book();
        if !book.tracked() {
            return Err(stale());
        }
        let epoch = app.db.write_epoch();
        let life = book.get(EntityKey::Room(room)).ok_or_else(missing_room)?;
        if life.phase() != Phase::Live {
            return Err(stale());
        }
        let generation = life.observation_generation().ok_or_else(stale)?.to_owned();
        if request
            .expected
            .is_some_and(|(old, before_epoch)| old != generation || before_epoch != epoch)
        {
            return Err(stale());
        }
        Ok(Self {
            room,
            project: request.project,
            before: request.before,
            life,
            generation,
            epoch,
        })
    }

    // 同一只读事务内先核房/项目和游标所有者，再使用现有普通分页和历史描述。
    fn verify_snapshot(&self, c: &Connection) -> Result<()> {
        if self.life.phase() != Phase::Live {
            return Err(stale());
        }
        if !c.query_row(
            "SELECT EXISTS(SELECT 1 FROM collaboration_rooms r JOIN projects p ON p.id=r.project_id \
             WHERE r.id=?1 AND p.id=?2 AND r.archived=0 AND p.archived=0)",
            params![self.room, self.project],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(missing_room());
        }
        if let Some(anchor) = self.before
            && !c.query_row(
                "SELECT EXISTS(SELECT 1 FROM collaboration_rounds WHERE id=?1 AND room_id=?2)",
                params![anchor, self.room],
                |r| r.get::<_, bool>(0),
            )?
        {
            // 不区分被删除与属于另房，避免把另房行是否存在反射给调用者。
            return Err(stale());
        }
        Ok(())
    }

    fn still_current(&self, app: &App) -> Result<()> {
        if app.db.write_epoch() != self.epoch
            || self.life.phase() != Phase::Live
            || !app
                .db
                .session_book()
                .get(EntityKey::Room(self.room))
                .is_some_and(|life| Arc::ptr_eq(&self.life, &life))
        {
            return Err(stale());
        }
        Ok(())
    }

    fn dto(&self, value: &V, limit: usize) -> Result<V> {
        let more = value["more"].as_bool().ok_or_else(stale)?;
        let rows = value["rounds"].as_array().ok_or_else(stale)?;
        if rows.len() > limit || more && rows.len() != limit {
            return Err(stale());
        }
        let mut prior = None;
        let mut first = None;
        for row in rows {
            let id = row["id"].as_i64().filter(|n| positive_id(*n)).ok_or_else(stale)?;
            if prior.is_some_and(|p| p >= id) || self.before.is_some_and(|b| id >= b) {
                return Err(stale());
            }
            first.get_or_insert(id);
            prior = Some(id);
        }
        // 仅为本次普通历史页提供位置证明，不便携、不授予其他路由权限。
        Ok(json!({
            "v": 1,
            "room_id": self.room,
            "project_id": self.project,
            "generation": self.generation,
            "epoch": self.epoch.to_string(),
            "before": self.before,
            "next_before": if more { first } else { None },
        }))
    }
}

/// 只能由真实 GET 且已安装 Desktop Guard 的直连 HTTP 分发调用。
pub(crate) async fn handle(app: &App, i: Input) -> Result {
    let room = i.id("room_id")?;
    if !positive_id(room) {
        return Err(malformed());
    }
    let request = PageRequest::parse(&i)?;
    let limit = i.inclusive("limit", 1, 50)?.unwrap_or(20) as usize;
    let _gate = app.rooms.guard(room).await;
    let witness = Witness::capture(app, room, request)?;
    let check = witness.clone();
    let legacy = LegacyHistory {
        active_round: app.rooms.get(room).map(|active| active.row),
    };
    let mut value = app
        .db
        .run_sessions(false, move |c, _, delta| {
            check.verify_snapshot(c)?;
            dispatch(c, &i, delta, Some(legacy))
        })
        .await?;
    // 保持普通响应现有队列/活轮叠加；回执不让旧页覆盖客户端的实时状态。
    app.rooms.show(Some(room), &mut value);
    let receipt = witness.dto(&value, limit)?;
    witness.still_current(app)?;
    value["room_history_page"] = receipt;
    Ok(value)
}

