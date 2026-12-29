//! plan-r0108-14：审批解释、语音错字校对等单次纯文本辅助模型统一解析与静默发送构建器。
//! 统一覆盖 BYOK（含专用模型与切模后的会话模型）、Ta+3、外部登录账号（WorkBuddy/Antigravity/Kiro/TRAE）及本机测试端点，
//! 并使用独立虚拟 Hub 隔离流事件，确保辅助模型输出绝不串流污染主聊天消息流。
use crate::{
    App,
    external_dispatch::ExternalBinding,
    protocol::Format,
    provider_transport::Binding as ByokBinding,
    store::*,
    ta3::SendBinding as Ta3Binding,
    wire::{Feed, Reply},
};
use std::time::Instant;

#[derive(Clone)]
pub(crate) struct ResolvedAux {
    pub context_window: usize,
    pub model_name: String,
    pub api_format: String,
    pub format: Format,
    pub binding: Option<ByokBinding>,
    pub ta3: Option<Ta3Binding>,
    pub external: Option<ExternalBinding>,
}

fn collect_candidate_ids(c: &Connection, sid: i64, preferred_id: i64, detail_id: i64) -> Vec<i64> {
    let mut ids = Vec::with_capacity(6);
    let mut push = |id: i64| {
        if id > 0 && !ids.contains(&id) {
            ids.push(id);
        }
    };
    push(preferred_id);
    push(detail_id);
    if sid > 0 {
        // 当前运行中的主代理优先，其次会话当前选定模型，再次最近一次主代理模型。
        if let Ok(id) = c.query_row(
            "SELECT model_id FROM agents WHERE session_id=?1 AND kind='main' AND status='running' AND model_id IS NOT NULL ORDER BY id DESC LIMIT 1",
            [sid],
            |r| r.get::<_, i64>(0),
        ) {
            push(id);
        }
        if let Ok(id) = c.query_row(
            "SELECT model_id FROM sessions WHERE id=?1 AND model_id IS NOT NULL",
            [sid],
            |r| r.get::<_, i64>(0),
        ) {
            push(id);
        }
        if let Ok(mut stmt) = c.prepare(
            "SELECT model_id FROM agents WHERE session_id=?1 AND kind='main' AND model_id IS NOT NULL ORDER BY id DESC LIMIT 4",
        ) {
            if let Ok(rows) = stmt.query_map([sid], |r| r.get::<_, i64>(0)) {
                for id in rows.flatten() {
                    push(id);
                }
            }
        }
    }
    if let Ok(id) = c.query_row(
        "SELECT id FROM models WHERE is_active=1 ORDER BY id DESC LIMIT 1",
        [],
        |r| r.get::<_, i64>(0),
    ) {
        push(id);
    }
    ids
}

fn resolve_from_conn(
    c: &Connection,
    wire: &crate::wire::Transport,
    sid:i64,
    candidates: Vec<i64>,
) -> Option<ResolvedAux> {
    for mid in candidates {
        let row = c
            .query_row(
                "SELECT m.name, coalesce(nullif(m.api_format,''), p.api_format, ''), coalesce(nullif(m.base_url,''), p.base_url, ''),m.context_window
                 FROM models m LEFT JOIN providers p ON p.id=m.provider_id
                 WHERE m.id=?1 AND m.is_active=1 AND (p.id IS NULL OR p.is_active=1)",
                [mid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<i64>>(3)?)),
            )
            .optional()
            .ok()
            .flatten();
        let Some((model_name, api_format, base_url, window)) = row else {
            continue;
        };
        let fmt_low = api_format.trim().to_ascii_lowercase();
        if matches!(fmt_low.as_str(), "workbuddy" | "antigravity" | "kiro" | "trae") {
            if let Ok(Some(ext)) = crate::external_dispatch::select(c, mid) {
                return Some(ResolvedAux {
                context_window: crate::agent_compact::budget::window(window),
                    model_name,
                    api_format,
                    format: ext.format(),
                    binding: None,
                    ta3: None,
                    external: Some(ext),
                });
            }
            continue;
        }
        if fmt_low == "ta3" {
            if let Ok(Some(tb)) = crate::ta3::select_aux(c, sid, mid) {
                return Some(ResolvedAux {
                context_window: crate::agent_compact::budget::window(window),
                    model_name,
                    api_format,
                    format: tb.format,
                    binding: None,
                    ta3: Some(tb),
                    external: None,
                });
            }
            continue;
        }
        let binding = crate::provider_transport::select(c, mid)
            .ok()
            .flatten()
            .and_then(|b| b.attach_aux(c, sid).ok());
        if let Some(format) = binding
            .as_ref()
            .map(|b| b.format)
            .or_else(|| wire.select(&api_format, &base_url))
        {
            return Some(ResolvedAux {
                context_window: crate::agent_compact::budget::window(window),
                model_name,
                api_format,
                format,
                binding,
                ta3: None,
                external: None,
            });
        }
    }
    None
}

pub(crate) async fn resolve(
    app: &App,
    sid: i64,
    preferred_id: i64,
    detail_id: i64,
) -> Option<ResolvedAux> {
    let wire = app.engine.wire.clone();
    app.db
        .run(false, move |c| Ok(resolve_from_conn(c, &wire, sid, collect_candidate_ids(c, sid, preferred_id, detail_id))))
        .await
        .ok()
        .flatten()
}

// plan-core4-1228：压缩请求携带完整历史，不能在会话模型失效时改发其他供应商。
pub(crate) async fn resolve_compactor(app:&App,sid:i64,model_id:i64)->Option<ResolvedAux>{
    let wire=app.engine.wire.clone();
    app.db.run(false,move|c|Ok(resolve_from_conn(c,&wire,sid,vec![model_id]))).await.ok().flatten()
}

pub(crate) fn build_reply(app: &App, sid: i64, resolved: &ResolvedAux) -> (Reply, Feed) {
    let mut reply = Reply::start(resolved.format);
    reply.binding = resolved.binding.clone().map(|b| (b, app.db.clone(), 0));
    reply.ta3 = resolved.ta3.clone().map(|b| (b, app.db.clone(), 0));
    reply.external = resolved.external.clone();
    // 使用独立隔离 Hub，避免辅助调用的 token.delta/thinking.delta 误推送到主聊天流。
    let feed = Feed {
        room: None,
        hub: crate::ws::Hub::default(),
        session: sid,
        agent: 0,
        started: Instant::now(),
    };
    (reply, feed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidate_order_prefers_dedicated_then_detail_then_running_agent_then_session() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE sessions (id INTEGER PRIMARY KEY, model_id INTEGER, status TEXT);
             CREATE TABLE agents (id INTEGER PRIMARY KEY, session_id INTEGER, kind TEXT, status TEXT, model_id INTEGER);
             CREATE TABLE models (id INTEGER PRIMARY KEY, is_active INTEGER);
             INSERT INTO models VALUES (10,1),(20,1),(30,1),(40,1);
             INSERT INTO sessions VALUES (7, 20, 'active');
             INSERT INTO agents VALUES (1, 7, 'main', 'done', 10), (2, 7, 'main', 'running', 30);",
        )
        .unwrap();
        assert_eq!(collect_candidate_ids(&c, 7, 40, 20), vec![40, 20, 30, 10]);
        assert_eq!(collect_candidate_ids(&c, 7, 0, 0), vec![30, 20, 10, 40]);
    }
}
