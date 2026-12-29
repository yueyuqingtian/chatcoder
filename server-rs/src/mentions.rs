//! @ 会话引用选择器。分页游标绑定原始检索条件，仅捎带分页偏移；不会读取消息正文。
use crate::{
    input::{Input, validation},
    store::*,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{hmac, rand::SystemRandom};
use std::{fmt::Write, sync::OnceLock};

#[path="reference_context.rs"]
pub(crate) mod context;

fn signing_key() -> Result<&'static hmac::Key> {
    // 专用于翻页的一次启动期随机值，不借用用户账户材料。重启后重新检索。
    static KEY: OnceLock<Option<hmac::Key>> = OnceLock::new();
    KEY.get_or_init(|| hmac::Key::generate(hmac::HMAC_SHA256, &SystemRandom::new()).ok())
        .as_ref()
        .ok_or_else(|| fail(503, "暂时无法创建翻页游标"))
}
fn make(scope: &V, offset: i64) -> Result<String> {
    let data = json!({"kind":"candidates","scope":scope,"offset":offset});
    let mut s = URL_SAFE_NO_PAD.encode(data.to_string());
    let tag = hmac::sign(signing_key()?, s.as_bytes());
    s.push('.');
    for b in tag.as_ref() {
        let _ = write!(s, "{b:02x}");
    }
    Ok(s)
}
fn offset(cursor: Option<&String>, scope: &V) -> Result<i64> {
    let Some(cursor) = cursor.filter(|v| !v.is_empty()) else {
        return Ok(0);
    };
    let bad = || fail(400, "分页游标无效，请重新发起查询");
    if cursor.len() > 4096 {
        return Err(bad());
    }
    let (data, hex) = cursor.split_once('.').ok_or_else(bad)?;
    if hex.len() != 64 || !hex.is_ascii() {
        return Err(bad());
    }
    let mut tag = [0u8; 32];
    for (j, v) in tag.iter_mut().enumerate() {
        *v = u8::from_str_radix(&hex[j * 2..j * 2 + 2], 16).map_err(|_| bad())?
    }
    hmac::verify(signing_key()?, data.as_bytes(), &tag).map_err(|_| bad())?;
    let payload = URL_SAFE_NO_PAD.decode(data).map_err(|_| bad())?;
    let page: V = serde_json::from_slice(&payload).map_err(|_| bad())?;
    if page["kind"] != "candidates" || page["scope"] != *scope {
        return Err(fail(400, "分页条件已变化，请重新搜索"));
    }
    page["offset"].as_i64().filter(|n| *n >= 0).ok_or_else(bad)
}

// 跨项目、超大项目和未升级的旧库沿用原查询。
const ORIGINAL:&str="SELECT s.id,s.title,s.project_id,p.name AS project_name,coalesce(p.archived,0) AS \"project_archived#bool\",s.status,s.side_kind,s.side_parent_id,
          parent.title AS parent_title,coalesce((SELECT max(m.created_at) FROM messages m WHERE m.session_id=s.id AND m.deleted IS 0),
          s.updated_at,s.created_at) AS last_activity_at FROM sessions s LEFT JOIN projects p ON p.id=s.project_id
          LEFT JOIN sessions parent ON parent.id=s.side_parent_id WHERE (s.side_kind IS NULL OR s.side_kind!='bot')
          AND (?1 IS NULL OR s.id!=?1) AND (?2 OR s.project_id IS ?3)
          AND (?4 OR (s.status!='archived' AND (p.archived IS 0 OR p.id IS NULL)))
          AND (?5='' OR instr(lower(s.title),?5)>0 OR s.id=?6)
          ORDER BY last_activity_at DESC,s.id DESC LIMIT ?7 OFFSET ?8";

// 仅对有两条对应索引的库按项目试探至多 1024 项；索引不完整不进行探测。
const SMALL_PROJECT: &str = r#"SELECT CASE WHEN
    (SELECT count(*) FROM pragma_index_list('messages') AS idx
       JOIN pragma_index_xinfo(idx.name) AS x ON x."key"=1 AND x.seqno BETWEEN 0 AND 2
       WHERE idx.name='idx_rs_sessions_activity' AND idx.partial=0 AND x.coll='BINARY'
       AND x.name=CASE x.seqno WHEN 0 THEN 'session_id' WHEN 1 THEN 'deleted' ELSE 'created_at' END)=3
    AND EXISTS(SELECT 1 FROM pragma_index_list('sessions') AS idx
       JOIN pragma_index_xinfo(idx.name) AS x ON x."key"=1 AND x.seqno=0
       WHERE idx.name='ix_sessions_project_status' AND idx.partial=0 AND x.coll='BINARY' AND x.name='project_id')
    THEN NOT EXISTS(SELECT 1 FROM sessions WHERE project_id IS ?1 LIMIT 1 OFFSET 1023)
    ELSE 0 END"#;

// ?3 可以是 NULL。与 LEFT JOIN 一致，空项目和缺失项目不视为归档。
// 父标题按主键读取，项目名和归档只按项目常量读取；不访问消息正文。
const PROJECT:&str="SELECT s.id,s.title,s.project_id,(SELECT name FROM projects WHERE id=?3) AS project_name,
          coalesce((SELECT archived FROM projects WHERE id=?3),0) AS \"project_archived#bool\",
          s.status,s.side_kind,s.side_parent_id,(SELECT title FROM sessions WHERE id=s.side_parent_id) AS parent_title,
          coalesce((SELECT m.created_at FROM messages m WHERE m.session_id=s.id AND m.deleted IS 0
                    ORDER BY m.created_at DESC LIMIT 1),s.updated_at,s.created_at) AS last_activity_at FROM sessions s
          WHERE (s.side_kind IS NULL OR s.side_kind!='bot') AND (?1 IS NULL OR s.id!=?1) AND s.project_id IS ?3
          AND (?4 OR (s.status!='archived' AND NOT EXISTS(SELECT 1 FROM projects WHERE id=?3 AND archived IS NOT 0)))
          AND (?5='' OR instr(lower(s.title),?5)>0 OR s.id=?6)
          ORDER BY last_activity_at DESC,s.id DESC LIMIT ?7 OFFSET ?8";
fn selector(c: &Connection, all: bool, project: Option<i64>) -> Result<&'static str> {
    if all {
        return Ok(ORIGINAL);
    }
    let small: bool = c
        .prepare_cached(SMALL_PROJECT)?
        .query_row([project], |r| r.get(0))?;
    Ok(if small { PROJECT } else { ORIGINAL })
}

pub fn candidates(c: &Connection, i: &Input) -> Result {
    let current = i.int("current_session_id")?;
    let project = i.int("project_id")?;
    let all = i.flag("all_projects")?;
    let archived = i.flag("include_archived")?;
    let q = i.query.get("query").map_or("", String::as_str);
    if q.chars().take(501).count() > 500 {
        return Err(validation(
            "query",
            "query",
            json!(q),
            "string_too_long",
            "String should have at most 500 characters".into(),
            Some(json!({"max_length":500})),
        ));
    }
    let limit = i.int("limit")?.unwrap_or(20);
    if !(1..=50).contains(&limit) {
        let (kind, msg, ctx) = if limit < 1 {
            (
                "greater_than_equal",
                "Input should be greater than or equal to 1",
                json!({"ge":1}),
            )
        } else {
            (
                "less_than_equal",
                "Input should be less than or equal to 50",
                json!({"le":50}),
            )
        };
        return Err(validation(
            "query",
            "limit",
            json!(i.query["limit"]),
            kind,
            msg.into(),
            Some(ctx),
        ));
    }
    let scope = json!([current, project, all, q, archived]);
    let start = offset(i.query.get("cursor"), &scope)?;
    let number = if q.len() < 19 && q.as_bytes().iter().all(u8::is_ascii_digit) {
        q.parse::<i64>().ok()
    } else {
        None
    };
    // 按活动索引仅取最新未删除时间，倒序首项与 MAX 同义，无消息仍回退会话时间。
    let mut entries = rows(
        c,
        selector(c, all, project)?,
        params![
            current,
            all,
            project,
            archived,
            q.to_lowercase(),
            number,
            limit + 1,
            start
        ],
    )?;
    let next = if entries.len() > limit as usize {
        entries.pop();
        Some(make(&scope, start + limit)?)
    } else {
        None
    };
    let mut page = serde_json::Map::with_capacity(2);
    page.insert("items".into(), V::Array(entries));
    page.insert("next_cursor".into(), next.map(V::String).unwrap_or(V::Null));
    Ok(V::Object(page))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn page_scope() {
        let scope = json!([3, 4, false, "中文", false]);
        let c = make(&scope, 40).unwrap();
        assert_eq!(offset(Some(&c), &scope).unwrap(), 40);
        assert!(offset(Some(&c), &json!([3, 4, false, "英文", false])).is_err());
    }
}

#[cfg(test)]
#[path = "mention_card_tests.rs"]
mod card_tests;
