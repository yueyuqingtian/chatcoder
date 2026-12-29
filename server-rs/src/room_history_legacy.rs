//! Legacy Python room history. This only orders reply bytes and tool refs already in the saved card.
use crate::{sessions::MAX_UI_ID, store::*};
use std::collections::{HashMap, HashSet};

const MAX_JOBS: usize = 12;
const MAX_SCANNED_JOBS: usize = 256;
const MAX_SESSIONS: usize = 4;
const MAX_TOOLS: usize = 64;
const MAX_CALLS: i64 = 384;
const MAX_ROWS: i64 = 128;
const MAX_CALL_BYTES: i64 = 2 * 1024 * 1024;
const MAX_TURN_BYTES: i64 = 512 * 1024;
const MAX_CONTENT_BYTES: i64 = 256 * 1024;
const MAX_TEXT: usize = 64 * 1024;
const MAX_THINKING: usize = 24_000;
const MAX_THINKING_BYTES: usize = MAX_THINKING * 4;

type Mark = (i64, String);
type Turn = (i64, i64);
type Patch = (usize, usize, V);

fn ui_id(id: i64) -> bool {
    (1..=MAX_UI_ID).contains(&id)
}

fn call_key(key: &str) -> bool {
    key.as_bytes().len() == 15 && key.starts_with("tc_")
        && key.as_bytes()[3..].iter().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

fn marker(job: &V) -> Option<Mark> {
    if job["agent"] != "chatcoder" { return None; }
    // Python Job writes str(context); Rust relay IDs are deliberately not numeric.
    let context = job["context_id"].as_str()?;
    let sid = context.parse::<i64>().ok().filter(|&n| ui_id(n))?;
    if context != sid.to_string() { return None; }
    let key = job["tools"].as_array()?.first()?["key"].as_str().filter(|key| call_key(key))?;
    Some((sid, key.to_owned()))
}

fn tool_refs(job: &V) -> Option<HashMap<&str, (usize, &str)>> {
    let tools = job["tools"].as_array()?;
    if tools.is_empty() || tools.len() > MAX_TOOLS { return None; }
    let mut refs = HashMap::new();
    for (index, tool) in tools.iter().enumerate() {
        let key = tool["key"].as_str().filter(|v| call_key(v))?;
        let name = tool["name"].as_str()
            .filter(|v| !v.is_empty() && v.len() <= 128 && !v.chars().any(char::is_control))?;
        if refs.insert(key, (index, name)).is_some() { return None; }
    }
    Some(refs)
}

fn eligible(job: &V) -> bool {
    job["state"] == "done"
        && (job["timeline"].is_null() || job["timeline"].as_array().is_some_and(Vec::is_empty))
}

fn already_visible(job: &V) -> Option<(&str, &str)> {
    let answer = job["text"].as_str().filter(|v| !v.trim().is_empty() && v.len() <= MAX_TEXT)?;
    let thought = if job["thinking"].is_null() { "" } else { job["thinking"].as_str()? };
    (thought.len() <= MAX_THINKING_BYTES && thought.chars().count() <= MAX_THINKING)
        .then_some((answer, thought))
}

// No open-ended historical scan. The indexed inner query fails the entire source
// session closed when it reaches the extra row or any source bytes exceed budget.
// Do not replace a missing legacy index with a table scan; the repair is optional.
// A duplicate legacy call key is ambiguous even when only one referenced turn is completed.
const ANCHORS: &str = r#"
WITH owned AS MATERIALIZED (
 SELECT s.id sid FROM json_each(?1) j
 JOIN sessions s ON s.id = j.value AND s.side_kind='bot'
    AND s.side_parent_id=-?2 AND s.project_id=?3 AND s.fork_parent_id IS NULL
 JOIN collaboration_rooms r ON r.id=?2 AND r.project_id=s.project_id
 JOIN projects p ON p.id=s.project_id
), samples AS MATERIALIZED (
 SELECT o.sid,m.id,CASE WHEN m.sender_type='agent' AND typeof(m.content)='text'
      THEN octet_length(m.content) ELSE 0 END bytes
 FROM owned o JOIN messages m ON m.id IN (
   SELECT a.id FROM messages a INDEXED BY ix_messages_tool_calls
   WHERE a.session_id=o.sid AND a.thread_id IS NULL AND a.deleted IS 0 AND a.msg_type='tool_call'
   LIMIT (?4+1)
 )
), within_budget AS MATERIALIZED (
 SELECT sid FROM samples GROUP BY sid
 HAVING count(*)<=?4 AND min(bytes)>0 AND max(bytes)<=?5 AND sum(bytes)<=?6
), decoded AS MATERIALIZED (
 SELECT x.sid,m.turn_id, CASE WHEN json_valid(m.content) THEN m.content END doc
 FROM samples x JOIN within_budget b ON b.sid=x.sid JOIN messages m ON m.id=x.id
)
SELECT sid,turn_id,
 CASE WHEN json_type(doc,'$.call_key')='text' AND length(json_extract(doc,'$.call_key'))=15
      THEN json_extract(doc,'$.call_key') END,
 coalesce(json_type(doc)='object',0)
FROM decoded"#;

// All potentially visible blocks in the exact original turn must fit. Only
// text/thinking and tool name/key are projected; results/args are never projected.
const BLOCKS: &str = r#"
WITH exact_turns AS MATERIALIZED (
 SELECT t.session_id sid,t.id tid FROM json_each(?1) j
 JOIN turns t ON t.session_id=json_extract(j.value,'$[0]') AND t.id=json_extract(j.value,'$[1]')
   AND t.inherited IS 0 AND t.status='completed'
   AND typeof(t.completed_at)='text' AND length(trim(t.completed_at)) BETWEEN 1 AND 64
 JOIN messages origin ON origin.id=t.user_message_id AND origin.session_id=t.session_id
   AND origin.turn_id=t.id AND origin.thread_id IS NULL AND origin.deleted IS 0
   AND origin.sender_type='user' AND origin.msg_type='text'
 WHERE NOT EXISTS (SELECT 1 FROM turn_snapshots s WHERE s.turn_id=t.id
   AND (s.session_id IS NOT t.session_id OR s.rolled_back IS NOT 0))
), samples AS MATERIALIZED (
 SELECT x.sid,x.tid,m.id,CASE WHEN m.thread_id IS NULL AND m.deleted IS 0 AND m.sender_type='agent'
       AND m.msg_type IN ('text','thinking','tool_call')
       THEN CASE WHEN typeof(m.content)='text' AND octet_length(m.content)>0
                 THEN octet_length(m.content) ELSE -1 END ELSE 0 END bytes
 FROM exact_turns x JOIN messages m ON m.id IN (
   SELECT a.id FROM messages a INDEXED BY idx_messages_session_turn
   WHERE a.session_id=x.sid AND a.turn_id=x.tid LIMIT (?2+1)
 )
), within_budget AS MATERIALIZED (
 SELECT sid,tid FROM samples GROUP BY sid,tid
 HAVING count(*)<=?2 AND min(bytes)>=0 AND max(bytes) BETWEEN 1 AND ?3 AND sum(bytes)<=?4
), decoded AS MATERIALIZED (
 SELECT x.sid,x.tid,x.id,m.msg_type kind,CASE WHEN json_valid(m.content) THEN m.content END doc
 FROM samples x JOIN within_budget b ON b.sid=x.sid AND b.tid=x.tid JOIN messages m ON m.id=x.id
 WHERE x.bytes>0
)
SELECT sid,tid,kind,
 CASE WHEN kind IN ('text','thinking') AND json_type(doc,'$.text')='text'
      AND octet_length(json_extract(doc,'$.text'))<=?3 THEN json_extract(doc,'$.text') END,
 CASE WHEN kind='tool_call' AND json_type(doc,'$.call_key')='text'
      AND length(json_extract(doc,'$.call_key'))=15 THEN json_extract(doc,'$.call_key') END,
 CASE WHEN kind='tool_call' AND json_type(doc,'$.tool')='text'
      AND octet_length(json_extract(doc,'$.tool'))<=128 THEN json_extract(doc,'$.tool') END,
 coalesce(json_type(doc)='object'
    AND coalesce(json_type(doc,'$.hidden'),'null') IN ('null','false')
    AND coalesce(json_type(doc,'$.is_hidden'),'null') IN ('null','false'),0)
FROM decoded ORDER BY sid,tid,id"#;

struct Block {
    kind: String,
    text: Option<String>,
    key: Option<String>,
    tool: Option<String>,
    visible: bool,
}

fn timeline(job: &V, blocks: &[Block]) -> Option<V> {
    let (public_answer, public_thinking) = already_visible(job)?;
    let refs = tool_refs(job)?;
    let mut seen = HashSet::new();
    let mut answer = String::new();
    let mut thought = String::new();
    let mut joined = String::new();
    let mut segments = Vec::new();
    for block in blocks {
        if !block.visible { return None; }
        match block.kind.as_str() {
            "tool_call" => {
                let key = block.key.as_deref()?;
                let &(index, name) = refs.get(key)?;
                if block.tool.as_deref() != Some(name) || !seen.insert(key) { return None; }
                segments.push(json!({"kind":"tool","index":index,"key":key}));
            }
            kind @ ("text" | "thinking") => {
                let text = block.text.as_deref()?;
                if text.trim().is_empty() { continue; }
                let dest = if kind == "text" { &mut answer } else { &mut joined };
                if !dest.is_empty() { dest.push_str("\n\n"); }
                dest.push_str(text);
                if kind == "thinking" { thought.push_str(text); }
                if answer.len() > MAX_TEXT || thought.len() > MAX_THINKING_BYTES
                    || joined.len() > MAX_THINKING_BYTES { return None; }
                segments.push(json!({"kind":kind,"text":text}));
            }
            _ => return None,
        }
    }
    (seen.len() == refs.len() && answer == public_answer
        && thought.chars().count() <= MAX_THINKING
        && (thought == public_thinking || joined == public_thinking))
        .then_some(V::Array(segments))
}

fn patches(c: &Connection, room: i64, project: i64, rounds: &[V], active: Option<i64>) -> Result<Vec<Patch>> {
    let mut markers = HashMap::<Mark, Option<(usize, usize)>>::new();
    let mut scanned = 0usize;
    for (ri, round) in rounds.iter().enumerate() {
        let Some(rid) = round["id"].as_i64().filter(|&id| ui_id(id)) else { continue; };
        if round["running"] != false || active == Some(rid) { continue; }
        let Some(jobs) = round["jobs"].as_array() else { continue; };
        scanned = scanned.saturating_add(jobs.len());
        if scanned > MAX_SCANNED_JOBS { return Ok(vec![]); }
        for (ji, job) in jobs.iter().enumerate() {
            let Some(mark) = marker(job) else { continue; };
            markers.entry(mark).and_modify(|slot| *slot = None).or_insert(Some((ri, ji)));
        }
    }
    let candidates: HashMap<Mark, (usize, usize)> = markers.into_iter().filter_map(|(mark, pos)| {
        let (r, j) = pos?;
        let job = &rounds[r]["jobs"][j];
        (eligible(job) && already_visible(job).is_some() && tool_refs(job).is_some())
            .then_some((mark, (r, j)))
    }).collect();
    if candidates.is_empty() || candidates.len() > MAX_JOBS { return Ok(vec![]); }
    let sessions: std::collections::BTreeSet<i64> = candidates.keys().map(|(sid, _)| *sid).collect();
    if sessions.len() > MAX_SESSIONS { return Ok(vec![]); }
    let mut hits = HashMap::<Mark, Option<i64>>::new();
    let mut bad_sessions = HashSet::<i64>::new();
    {
        let mut query = c.prepare_cached(ANCHORS)?;
        let mut records = query.query(params![json!(sessions),room,project,MAX_CALLS,MAX_CONTENT_BYTES,MAX_CALL_BYTES])?;
        while let Some(record) = records.next()? {
            let sid = record.get(0)?;
            if !record.get::<_, bool>(3)? { bad_sessions.insert(sid); }
            if let Some(key) = record.get::<_, Option<String>>(2)? {
                let mark = (sid, key);
                if candidates.contains_key(&mark) {
                    let tid = record.get::<_, Option<i64>>(1)?.filter(|&id| ui_id(id));
                    hits.entry(mark).and_modify(|slot| *slot = None).or_insert(tid);
                }
            }
        }
    }
    let mut turns = HashMap::<Turn, Option<(usize, usize)>>::new();
    for (mark, tid) in hits {
        let Some(tid) = tid else { continue; };
        if bad_sessions.contains(&mark.0) { continue; }
        turns.entry((mark.0,tid)).and_modify(|slot| *slot=None).or_insert(Some(candidates[&mark]));
    }
    turns.retain(|_,pos| pos.is_some());
    if turns.is_empty() { return Ok(vec![]); }
    let targets: Vec<Turn> = turns.keys().copied().collect();
    let mut groups = HashMap::<Turn, Vec<Block>>::new();
    {
        let mut query = c.prepare_cached(BLOCKS)?;
        let mut records = query.query(params![json!(targets),MAX_ROWS,MAX_CONTENT_BYTES,MAX_TURN_BYTES])?;
        while let Some(record) = records.next()? {
            groups.entry((record.get(0)?,record.get(1)?)).or_default().push(Block {
                kind:record.get(2)?, text:record.get(3)?, key:record.get(4)?, tool:record.get(5)?, visible:record.get(6)?,
            });
        }
    }
    Ok(groups.into_iter().filter_map(|(key, blocks)| {
        let (r, j) = turns.get(&key).copied().flatten()?;
        let job = &rounds[r]["jobs"][j];
        if !job["native_turn_id"].is_null() && job["native_turn_id"].as_i64() != Some(key.1) {
            return None;
        }
        timeline(job, &blocks).map(|value| (r,j,value))
    }).collect())
}

pub(super) fn add(c: &Connection, room: i64, project: i64, rounds: &mut [V], active: Option<i64>) {
    if !ui_id(room) || !ui_id(project) { return; }
    // The optional historical projection cannot replace or break a legitimate
    // base page. Only completed, fully verified, explicitly loaded rows change.
    if let Ok(found) = patches(c, room, project, rounds, active) {
        for (r,j,value) in found { rounds[r]["jobs"][j]["timeline"] = value; }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(sid: &str) -> Vec<V> {
        vec![json!({"id":51,"running":false,"jobs":[{
            "agent":"chatcoder","state":"done","context_id":sid,"text":"before\n\nafter",
            "thinking":"public","tools":[{"key":"tc_a0123456789b","name":"fs_read","args":"saved-only"}]
        }]})]
    }

    #[test]
    fn only_exact_public_same_room_complete_order_is_added() {
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch(r#"
          CREATE TABLE projects(id INTEGER PRIMARY KEY);
          CREATE TABLE collaboration_rooms(id INTEGER PRIMARY KEY,project_id INTEGER);
          CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER,side_parent_id INTEGER,side_kind TEXT,fork_parent_id INTEGER);
          CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,inherited INTEGER,status TEXT,completed_at TEXT,user_message_id INTEGER);
          CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,thread_id INTEGER,deleted INTEGER,msg_type TEXT,sender_type TEXT,content TEXT);
          CREATE TABLE turn_snapshots(turn_id INTEGER UNIQUE,session_id INTEGER,rolled_back INTEGER);
          CREATE INDEX ix_messages_tool_calls ON messages(session_id,thread_id,deleted,msg_type,turn_id)
             WHERE msg_type='tool_call' AND deleted IS 0;
          CREATE INDEX idx_messages_session_turn ON messages(session_id,turn_id);
          INSERT INTO projects VALUES(3),(4);
          INSERT INTO collaboration_rooms VALUES(1,3),(2,3);
          INSERT INTO sessions VALUES(11,3,-1,'bot',NULL),(12,3,-2,'bot',NULL),
            (13,4,-1,'bot',NULL),(14,3,NULL,NULL,NULL);
          INSERT INTO turns VALUES(21,11,0,'completed','2026-12-17 10:00:00',1);
          INSERT INTO messages VALUES
            (1,11,21,NULL,0,'text','user','{"text":"user-origin"}'),
            (2,11,21,NULL,0,'text','agent','{"text":"before"}'),
            (3,11,21,NULL,0,'tool_call','agent','{"tool":"fs_read","call_key":"tc_a0123456789b","args":{"internal":"must not copy"}}'),
            (4,11,21,NULL,0,'thinking','agent','{"text":"public"}'),
            (5,11,21,NULL,0,'tool_result','agent','{"output":"must not copy"}'),
            (6,11,21,NULL,0,'text','agent','{"text":"after"}'),
            (7,11,21,100,0,'text','agent','{"text":"different thread"}'),
            (8,11,21,NULL,1,'thinking','agent','{"text":"deleted"}'),
            (9,12,99,NULL,0,'tool_call','agent','{"tool":"fs_read","call_key":"tc_a0123456789b"}');
        "#).unwrap();
        c.execute_batch("PRAGMA query_only=ON").unwrap();
        let expected=json!([{"kind":"text","text":"before"},{"kind":"tool","index":0,"key":"tc_a0123456789b"},
            {"kind":"thinking","text":"public"},{"kind":"text","text":"after"}]);
        let mut original=page("11");
        add(&c,1,3,&mut original,None);
        assert_eq!(original[0]["jobs"][0]["timeline"],expected);
        assert_eq!(original[0]["jobs"][0]["tools"][0]["args"],"saved-only");
        for (room, project, active, sid) in [(2,3,None,"11"),(1,4,None,"11"),
            (1,3,Some(51),"11"),(1,3,None,"12"),(1,3,None,"13"),(1,3,None,"14"),(1,3,None,"011")] {
            let mut page=page(sid); let before=page.clone();
            add(&c,room,project,&mut page,active);
            assert_eq!(page,before);
        }
        for (field,value) in [("native_turn_id",json!(22)),("thinking",json!("withheld")),
            ("text",json!("partial")),("state",json!("stopped")),("timeline",json!([{"kind":"text","text":"owned"}]))] {
            let mut page=page("11");
            page[0]["jobs"][0][field]=value;
            let before=page.clone();
            add(&c,1,3,&mut page,None);
            assert_eq!(page,before);
        }
        c.execute_batch(r#"PRAGMA query_only=OFF;
          INSERT INTO messages VALUES(10,11,22,NULL,0,'tool_call','agent','{"tool":"fs_read","call_key":"tc_a0123456789b"}');
          PRAGMA query_only=ON;"#).unwrap();
        let mut duplicate=page("11"); let before=duplicate.clone();
        add(&c,1,3,&mut duplicate,None);
        assert_eq!(duplicate,before);
        c.execute_batch("PRAGMA query_only=OFF;DELETE FROM messages WHERE id=10;
            DROP INDEX idx_messages_session_turn;PRAGMA query_only=ON;").unwrap();
        let mut no_index=page("11"); let before=no_index.clone();
        add(&c,1,3,&mut no_index,None);
        assert_eq!(no_index,before);
    }
}
