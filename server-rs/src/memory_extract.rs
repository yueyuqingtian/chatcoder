//! plan-ui9fix23：D09 主动记忆异步候选提取（对齐老版 engine_memory 约束）。
//! 单会话单飞、幂等去重、跳过系统/定时/目标续跑轮次、绝不写入密钥或凭据，所有提取均以 candidate=1 入库待确认。
use crate::{App, store::*};
use std::{
    collections::HashSet,
    sync::{LazyLock, Mutex},
};

static IN_FLIGHT: LazyLock<Mutex<HashSet<i64>>> = LazyLock::new(Default::default);

struct FlightGuard(i64);
impl Drop for FlightGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = IN_FLIGHT.lock() {
            set.remove(&self.0);
        }
    }
}

const DURABLE_CUES: &[&str] = &[
    "以后", "默认", "记住", "必须", "禁止", "不要", "统一用", "一律", "约定", "偏好", "规范",
    "always", "never", "prefer", "remember",
];

const SECRET_MARKERS: &[&str] = &[
    "sk-", "api_key", "apikey", "access_token", "refresh_token", "bearer ",
    "password", "passwd", "secret", "private_key", "-----begin", "cookie:",
];

fn contains_secret(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    SECRET_MARKERS.iter().any(|m| low.contains(m))
}

fn is_global_scope(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    text.contains("全局") || text.contains("所有项目") || low.contains("global")
}

pub(crate) fn extract_candidates(user_text: &str) -> Vec<(String, &'static str, &'static str)> {
    let mut out = Vec::new();
    let mut seen = HashSet::<String>::new();
    for raw in user_text.split(['\n', '。', '！', '；', ';']) {
        let line = raw.trim().trim_start_matches(['-', '*', '•', ' ']).trim();
        let len = line.chars().count();
        if !(6..=220).contains(&len) || contains_secret(line) {
            continue;
        }
        let low = line.to_ascii_lowercase();
        if !DURABLE_CUES.iter().any(|c| line.contains(c) || low.contains(c)) {
            continue;
        }
        let norm = line.to_lowercase();
        if !seen.insert(norm) {
            continue;
        }
        let scope = if is_global_scope(line) { "global" } else { "project" };
        let kind = if line.contains("禁止") || line.contains("必须") || line.contains("不要") || low.contains("never") || low.contains("always") {
            "rule"
        } else {
            "preference"
        };
        out.push((line.to_owned(), kind, scope));
        if out.len() >= 3 {
            break;
        }
    }
    out
}

pub(crate) fn schedule(app: &App, sid: i64, tid: i64, user_seed: String) {
    if !app.db.writable() || !crate::global::limits().memory_enabled || sid <= 0 || tid <= 0 || user_seed.trim().is_empty() {
        return;
    }
    let acquired = IN_FLIGHT
        .lock()
        .map(|mut set| set.insert(sid))
        .unwrap_or(false);
    if !acquired {
        return;
    }
    let app = app.clone();
    tokio::spawn(async move {
        let _guard = FlightGuard(sid);
        let candidates = extract_candidates(&user_seed);
        if candidates.is_empty() {
            return;
        }
        let added = app
            .db
            .run(true, move |c| {
                let eligible: Option<Option<i64>> = c
                    .query_row(
                        "SELECT s.project_id FROM sessions s
                         JOIN turns t ON t.id=?2 AND t.session_id=s.id
                         LEFT JOIN messages m ON m.id=t.user_message_id AND m.session_id=s.id
                         WHERE s.id=?1 AND s.side_parent_id IS NULL AND s.side_kind IS NULL
                           AND t.status='completed' AND NOT t.inherited
                           AND NOT EXISTS(SELECT 1 FROM audit_logs a WHERE a.session_id=?1 AND a.turn_id=?2 AND a.action='native.memory.extracted')
                           AND (m.id IS NULL OR NOT json_valid(m.content) OR (
                             json_type(m.content,'$.scheduled_task_id') IS NULL
                             AND coalesce(json_extract(m.content,'$.goal_continuation'),0)=0
                           ))",
                        params![sid, tid],
                        |r| Ok(r.get::<_, Option<i64>>(0)?),
                    )
                    .optional()?;
                let Some(project_id) = eligible else {
                    return Ok(0usize);
                };
                let mut inserted = 0usize;
                for (text, kind, scope) in candidates {
                    let target_pid = if scope == "global" { None } else { project_id };
                    let exists: bool = c.query_row(
                        "SELECT EXISTS(SELECT 1 FROM memory_entries
                         WHERE lower(trim(text))=lower(trim(?1))
                           AND scope=?2 AND project_id IS ?3 AND superseded_by IS NULL)",
                        params![text, scope, target_pid],
                        |r| r.get(0),
                    )?;
                    if exists {
                        continue;
                    }
                    c.execute(
                        "INSERT INTO memory_entries(session_id,turn_id,text,kind,usage_count,scope,project_id,candidate,origin)
                         VALUES(?1,?2,?3,?4,0,?5,?6,1,'auto')",
                        params![sid, tid, text, kind, scope, target_pid],
                    )?;
                    inserted += 1;
                }
                c.execute(
                    "INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?1,?2,'native.memory.extracted',?3)",
                    params![sid, tid, json!({"inserted": inserted})],
                )?;
                Ok(inserted)
            })
            .await;
        if matches!(added, Ok(n) if n > 0) {
            app.hub.publish(sid, "memory.updated", json!({"session_id": sid, "turn_id": tid}));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_durable_preferences_and_skips_secrets() {
        let input = "你好帮我看一下报错。\n以后前端圆角必须使用令牌变量。\n默认所有项目使用简体中文回复。\n记住我的 api_key 是 sk-123456789。\n";
        let got = extract_candidates(input);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].1, "rule");
        assert_eq!(got[0].2, "project");
        assert_eq!(got[1].1, "preference");
        assert_eq!(got[1].2, "global");
    }
}
