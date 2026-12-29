//! Unmounted candidate: receipt and exact cold-CAS for fresh native room relay rows.
//! The caller must keep the dedicated profile lock, prove the actual main writer,
//! and call only from that SAME existing write transaction. Use the opaque
//! startup identity and recheck its writer here, never a path or request claim.
//! Never recover from a model request, a context prefix alone, or process state.

use crate::{
    roles, room_relay_owner::WriterIdentity,
    store::{Connection, OptionalExtension, Result, V, fail, json, params},
};
use ring::digest::{Context, SHA256, digest};
use rusqlite::{MAIN_DB, TransactionState};

const ACTION: &str = "native.room.relay.cold.v1";
const MODE: &str = "relay";
const AUDIT_WINDOW: usize = 2048;
const MAX_RECEIPTS: usize = 16;
const ROOM_WINDOW: usize = 128;
const MAX_ROOM_BYTES: usize = 512 * 1024;
const MAX_DETAIL: i64 = 512;
const MAX_JOBS: i64 = 64 * 1024;
const MAX_PROMPT: i64 = 256 * 1024;
const MAX_CONTEXTS: i64 = 16 * 1024;

#[derive(Clone, PartialEq, Eq)]
struct Mark {
    writer: String,
    room: i64,
    round: i64,
    started: i64,
    nonce: String,
    snapshot: String,
}

impl Mark {
    fn encode(&self) -> String {
        json!({"v":1,"writer":self.writer,"room":self.room,"round":self.round,
            "started":self.started,"mode":MODE,"nonce":self.nonce,"snapshot":self.snapshot})
        .to_string()
    }

    fn decode(raw: &str) -> Option<Self> {
        let v: V = serde_json::from_str(raw).ok()?;
        let mark = Self {
            writer: checked_hash(v["writer"].as_str()?)?,
            room: positive(v["room"].as_i64()?)?,
            round: positive(v["round"].as_i64()?)?,
            started: positive(v["started"].as_i64()?)?,
            nonce: checked_hash(v["nonce"].as_str()?)?,
            snapshot: checked_hash(v["snapshot"].as_str()?)?,
        };
        // Reject extra/duplicate keys, whitespace, reordered or alternate JSON spellings.
        // The exact spelling is the private receipt format written by this module only.
        (mark.encode() == raw).then_some(mark)
    }
}

struct Candidate {
    audit_id: i64,
    raw: String,
    mark: Mark,
}

struct CandidateSet {
    null_rows: usize,
    entries: Vec<Candidate>,
}

/// An in-process token for ordinary terminal consumption, not a public audit ID.
pub(crate) struct Receipt {
    entry: Candidate,
    original_jobs: String,
}

pub(crate) struct FreshStart<'a> {
    pub room: i64,
    pub round: i64,
    pub started: i64,
    /// Exact newly generated context from the real existing.is_none() arm of prepare().
    /// This is not supplied by the request, nor reconstructed from saved shape.
    pub new_context: &'a str,
    pub prompt: &'a str,
    pub jobs: &'a V,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ColdBatch {
    /// No right connection/index evidence. No mutation was attempted.
    Unavailable,
    /// Too many rows/candidates, or an undecodable receipt inside the namespace.
    Unconfirmed,
    /// Proposed writes inside the caller's transaction, not a commit/result receipt.
    Scanned { considered: usize, staged_stopped: usize },
}

struct Round {
    room: i64,
    started: i64,
    running: i64,
    jobs: String,
    prompt: String,
}

fn positive(value: i64) -> Option<i64> {
    (value > 0).then_some(value)
}

fn lower_hex(value: &str, count: usize) -> bool {
    value.len() == count
        && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn checked_hash(value: &str) -> Option<String> {
    lower_hex(value, 64).then(|| value.to_owned())
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    const DIGITS: &[u8] = b"0123456789abcdef";
    for b in bytes {
        out.push(DIGITS[usize::from(*b >> 4)] as char);
        out.push(DIGITS[usize::from(*b & 15)] as char);
    }
    out
}

fn nonce_digest(nonce: &str) -> String {
    hex(digest(&SHA256, nonce.as_bytes()).as_ref())
}

fn snapshot(jobs: &str, prompt: &str) -> String {
    let mut hash = Context::new(&SHA256);
    hash.update(b"chatcoder/native-room-relay/cold/v1\0");
    // Raw persisted UTF-8, not reserialized JSON; length-prefix each input.
    for data in [jobs.as_bytes(), prompt.as_bytes()] {
        hash.update(&(data.len() as u64).to_be_bytes());
        hash.update(data);
    }
    hex(hash.finish().as_ref())
}

fn exact_nonce<'a>(room: i64, job: &'a V) -> Option<&'a str> {
    let model = job["model"].as_str()?.parse::<i64>().ok()?;
    positive(model)?;
    let prefix = format!("local:{room}:{model}:");
    let suffix = job["context_id"].as_str()?.strip_prefix(&prefix)?;
    lower_hex(suffix, 32).then_some(suffix)
}

fn one_native_job(jobs: &V) -> Option<&V> {
    let [job] = jobs.as_array()?.as_slice() else { return None };
    (job["agent"] == "chatcoder"
        && job["continued"] == false
        && job["shared"] == false
        && job["compacted"] == false)
        .then_some(job)
}

fn fresh_nonce(room: i64, jobs: &V) -> Option<&str> {
    let job = one_native_job(jobs)?;
    if job["state"] != "queued" || job["stage"] != "" || job["text"] != ""
        || job["thinking"] != "" || job.get("ended").is_some() || job.get("error").is_some()
        || ["tools", "plan", "files"].iter().any(|k| {
            !job[*k].as_array().is_some_and(Vec::is_empty)
        })
    {
        return None;
    }
    exact_nonce(room, job)
}

fn writer_fingerprint(db: &Connection, identity: &WriterIdentity) -> Result<Option<String>> {
    if db.is_autocommit()
        || db.transaction_state(Some(MAIN_DB))? != TransactionState::Write
        || !identity.matches_current(db)
    {
        return Ok(None);
    }
    Ok(Some(hex(identity.as_bytes())))
}

fn has_scan_indexes(db: &Connection) -> Result<bool> {
    // Runtime assembly additionally validates the actual dedicated Profile/schema.
    Ok(db.query_row(
        "SELECT count(*)=2 FROM main.sqlite_schema WHERE type='index' AND
          ((name='idx_rs_audit_session' AND tbl_name='audit_logs') OR
           (name='idx_collaboration_history' AND tbl_name='collaboration_rounds'))",
        [], |r| r.get(0)
    )?)
}

fn read_round(db: &Connection, id: i64) -> Result<Option<Round>> {
    let raw = db.query_row(
        "SELECT room_id,started,running,
           CASE WHEN typeof(jobs)='text' AND length(CAST(jobs AS BLOB))<=?2 THEN CAST(jobs AS BLOB) END,
           CASE WHEN typeof(prompt)='text' AND length(CAST(prompt AS BLOB))<=?3 THEN CAST(prompt AS BLOB) END
         FROM main.collaboration_rounds
         WHERE id=?1 AND mode='relay' AND resources IS NULL AND \"plan\" IS NULL
           AND typeof(room_id)='integer' AND typeof(started)='integer' AND typeof(running)='integer'",
        params![id, MAX_JOBS, MAX_PROMPT],
        |r| Ok((r.get::<_,i64>(0)?, r.get::<_,i64>(1)?, r.get::<_,i64>(2)?,
                r.get::<_,Option<Vec<u8>>>(3)?, r.get::<_,Option<Vec<u8>>>(4)?)),
    ).optional()?;
    Ok(raw.and_then(|(room, started, running, jobs, prompt)| Some(Round {
        room: positive(room)?, started: positive(started)?, running,
        jobs: String::from_utf8(jobs?).ok()?, prompt: String::from_utf8(prompt?).ok()?,
    })))
}

fn candidates(db: &Connection, writer: &str) -> Result<Option<CandidateSet>> {
    // First witness the ENTIRE NULL-session namespace within a bounded index walk.
    // Filtering action before LIMIT would permit an unbounded walk and could hide duplicates.
    let scanned: i64 = db.query_row(
        "SELECT count(*) FROM (
           SELECT id FROM main.audit_logs INDEXED BY idx_rs_audit_session
           WHERE session_id IS NULL ORDER BY id DESC LIMIT ?1
         )",
        [(AUDIT_WINDOW + 1) as i64], |r| r.get(0),
    )?;
    if scanned > AUDIT_WINDOW as i64 {
        return Ok(None);
    }
    let mut by_action = db.prepare_cached(
        "SELECT id,turn_id IS NULL,
           CASE WHEN typeof(detail)='text' AND length(CAST(detail AS BLOB))<=?2 THEN CAST(detail AS BLOB) END
         FROM main.audit_logs INDEXED BY idx_rs_audit_session
         WHERE session_id IS NULL AND action=?1 ORDER BY id DESC LIMIT ?3",
    )?;
    // The whole namespace is now known to fit AUDIT_WINDOW. Parse each private
    // receipt before using its writer; do not let another writer's valid history
    // consume this writer's cap or hide a duplicate among its own candidates.
    let mut rows = by_action.query(params![ACTION, MAX_DETAIL, (AUDIT_WINDOW + 1) as i64])?;
    let mut found = Vec::new();
    while let Some(row) = rows.next()? {
        if !row.get::<_,bool>(1)? {
            return Ok(None);
        }
        let Some(audit_id) = positive(row.get(0)?) else { return Ok(None) };
        let detail: Option<Vec<u8>> = row.get(2)?;
        let Some(raw) = detail.and_then(|v| String::from_utf8(v).ok()) else { return Ok(None) };
        let Some(mark) = Mark::decode(&raw) else { return Ok(None) };
        if mark.writer != writer {
            continue;
        }
        if found.len() == MAX_RECEIPTS {
            return Ok(None);
        }
        found.push(Candidate { audit_id, raw, mark });
    }
    Ok(Some(CandidateSet { null_rows: scanned as usize, entries: found }))
}

fn overlaps(a: &Mark, b: &Mark) -> bool {
    // Round IDs are unique over the table, even if they can be reused after deletion.
    a.round == b.round || a.nonce == b.nonce
}

/// Produces only an in-process receipt. The future caller MUST use the actual
/// fresh-context arm and invoke immediately after inserting this exact row, before
/// any other insert. None must preserve the old start and schedule no recovery.
pub(crate) fn mint_fresh(
    db: &Connection,
    writer: &WriterIdentity,
    issued: FreshStart<'_>,
) -> Result<Option<Receipt>> {
    let Some(writer) = writer_fingerprint(db, writer)? else { return Ok(None) };
    if db.last_insert_rowid() != issued.round || !has_scan_indexes(db)? {
        return Ok(None);
    }
    let Some(row) = read_round(db, issued.round)? else { return Ok(None) };
    if row.room != issued.room || row.started != issued.started || row.running != 1
        || row.prompt != issued.prompt || row.jobs != issued.jobs.to_string()
        || issued.jobs[0]["context_id"].as_str() != Some(issued.new_context)
    {
        return Ok(None);
    }
    let Some(nonce) = fresh_nonce(issued.room, issued.jobs) else { return Ok(None) };
    let mark = Mark {
        writer, room: issued.room, round: issued.round, started: issued.started,
        nonce: nonce_digest(nonce), snapshot: snapshot(&row.jobs, &row.prompt),
    };
    let Some(others) = candidates(db, &mark.writer)? else { return Ok(None) };
    // Do not issue a marker that immediately makes its own full audit proof exceed the cap.
    if others.null_rows >= AUDIT_WINDOW || others.entries.len() >= MAX_RECEIPTS
        || others.entries.iter().any(|other| overlaps(&other.mark, &mark))
    {
        return Ok(None);
    }
    let raw = mark.encode();
    if raw.len() > MAX_DETAIL as usize {
        return Ok(None);
    }
    let count = db.execute(
        "INSERT INTO main.audit_logs(session_id,turn_id,action,detail) VALUES(NULL,NULL,?1,?2)",
        params![ACTION, raw],
    )?;
    let audit_id = db.last_insert_rowid();
    if count != 1 || audit_id <= 0 {
        return Err(fail(500, "协作回执未能绑定原事务"));
    }
    Ok(Some(Receipt { entry: Candidate { audit_id, raw, mark }, original_jobs: row.jobs }))
}

fn exact_delete(db: &Connection, entry: &Candidate) -> Result<bool> {
    Ok(db.execute(
        "DELETE FROM main.audit_logs WHERE id=?1 AND action=?2 COLLATE BINARY
         AND session_id IS NULL AND turn_id IS NULL AND typeof(detail)='text'
         AND detail=?3 COLLATE BINARY",
        params![entry.audit_id, ACTION, entry.raw],
    )? == 1)
}

/// Call after the existing successful terminal row update, in that SAME write
/// transaction, with the exact jobs value just written. A false result does not
/// change normal terminal semantics. The retained process token names the only
/// audit row this may delete. Never pass a receipt between process lifetimes.
pub(crate) fn consume_after_terminal(
    db: &Connection,
    writer: &WriterIdentity,
    receipt: &Receipt,
    terminal_jobs: &V,
) -> Result<bool> {
    let Some(writer) = writer_fingerprint(db, writer)? else { return Ok(false) };
    let mark = &receipt.entry.mark;
    if mark.writer != writer {
        return Ok(false);
    }
    let Some(terminal) = one_native_job(terminal_jobs) else { return Ok(false) };
    if !matches!(terminal["state"].as_str(), Some("stopped" | "done" | "failed"))
        || terminal["stage"] != ""
        || !terminal["ended"].as_i64().is_some_and(|value| value > 0)
        || !exact_nonce(mark.room, terminal).is_some_and(|n| nonce_digest(n) == mark.nonce)
    {
        return Ok(false);
    }
    // Compare the same Value -> TEXT binding as the existing terminal save.
    // Do not fetch, deserialize or impose an initial-job size cap on final jobs.
    let prompt = db.query_row(
        "SELECT CAST(prompt AS BLOB) FROM main.collaboration_rounds
         WHERE id=?1 AND room_id=?2 AND started=?3 AND running=0 AND mode='relay'
           AND typeof(room_id)='integer' AND typeof(started)='integer' AND typeof(running)='integer'
           AND resources IS NULL AND \"plan\" IS NULL
           AND typeof(jobs)='text' AND jobs COLLATE BINARY=?4
           AND typeof(prompt)='text' AND length(CAST(prompt AS BLOB))<=?5",
        params![mark.round, mark.room, mark.started, terminal_jobs, MAX_PROMPT],
        |r| r.get::<_,Vec<u8>>(0),
    ).optional()?.and_then(|bytes| String::from_utf8(bytes).ok());
    let Some(prompt) = prompt else { return Ok(false) };
    if snapshot(&receipt.original_jobs, &prompt) != mark.snapshot {
        return Ok(false);
    }
    exact_delete(db, &receipt.entry)
}

fn same_nonce(context: &str, expected: &str) -> bool {
    // Even a sibling using the same nonce under another model/prefix invalidates proof.
    let suffix = context.rsplit(':').next().unwrap_or_default();
    lower_hex(suffix, 32) && nonce_digest(suffix) == expected
}

fn room_clear(db: &Connection, mark: &Mark) -> Result<bool> {
    let contexts = db.query_row(
        "SELECT CASE WHEN typeof(contexts)='text' AND length(CAST(contexts AS BLOB))<=?2
            THEN CAST(contexts AS BLOB) END FROM main.collaboration_rooms
         WHERE id=?1 AND archived=0",
        params![mark.room, MAX_CONTEXTS], |r| r.get::<_,Option<Vec<u8>>>(0),
    ).optional()?.flatten();
    let Some(contexts) = contexts.and_then(|v| serde_json::from_slice::<V>(&v).ok()) else {
        return Ok(false)
    };
    let Some(contexts) = contexts.as_object() else { return Ok(false) };
    if contexts.values().any(|v| !v.is_null() && !v.as_str().is_some_and(|s| !same_nonce(s, &mark.nonce))) {
        return Ok(false);
    }

    let mut statement = db.prepare_cached(
        "SELECT id,CASE WHEN typeof(started)='integer' THEN started END,
           CASE WHEN typeof(jobs)='text' AND length(CAST(jobs AS BLOB))<=?2 THEN CAST(jobs AS BLOB) END
         FROM main.collaboration_rounds INDEXED BY idx_collaboration_history
         WHERE room_id=?1 ORDER BY id DESC LIMIT ?3",
    )?;
    let mut rows = statement.query(params![mark.room, MAX_JOBS, (ROOM_WINDOW + 1) as i64])?;
    let mut count = 0;
    let mut bytes = 0usize;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let started: Option<i64> = row.get(1)?;
        if count == ROOM_WINDOW
            || (count == 0 && id != mark.round)
            || started.is_none_or(|value| value > mark.started)
        {
            return Ok(false);
        }
        count += 1;
        if id == mark.round {
            continue;
        }
        let Some(raw) = row.get::<_,Option<Vec<u8>>>(2)? else { return Ok(false) };
        bytes += raw.len();
        if bytes > MAX_ROOM_BYTES {
            return Ok(false);
        }
        let Ok(sibling) = serde_json::from_slice::<V>(&raw) else { return Ok(false) };
        let Some(jobs) = sibling.as_array() else { return Ok(false) };
        for job in jobs {
            if !job.is_object() {
                return Ok(false);
            }
            let ctx = &job["context_id"];
            if !ctx.is_null() && !ctx.as_str().is_some_and(|s| !same_nonce(s, &mark.nonce)) {
                return Ok(false);
            }
        }
    }
    Ok(count > 0)
}

fn recover_exact(db: &Connection, entry: &Candidate) -> Result<bool> {
    let mark = &entry.mark;
    let Some(row) = read_round(db, mark.round)? else { return Ok(false) };
    if row.room != mark.room || row.started != mark.started || row.running != 1
        || snapshot(&row.jobs, &row.prompt) != mark.snapshot
    {
        return Ok(false);
    }
    let Ok(mut jobs) = serde_json::from_str::<V>(&row.jobs) else { return Ok(false) };
    if !fresh_nonce(mark.room, &jobs).is_some_and(|n| nonce_digest(n) == mark.nonce)
        || !room_clear(db, mark)?
    {
        return Ok(false);
    }

    // Same persisted shape as Active::finish("stopped", None). It does not say
    // that an upstream request stopped, never started or had no side effects.
    jobs[0]["stage"] = json!("");
    jobs[0]["state"] = json!("stopped");
    jobs[0]["ended"] = json!(roles::stamp());
    let changed = db.execute(
        "UPDATE main.collaboration_rounds SET jobs=?1,running=0
         WHERE id=?2 AND room_id=?3 AND started=?4 AND running=1 AND mode='relay'
           AND resources IS NULL AND \"plan\" IS NULL AND prompt=?5 COLLATE BINARY AND jobs=?6 COLLATE BINARY
           AND EXISTS(SELECT 1 FROM main.audit_logs WHERE id=?7 AND action=?8 COLLATE BINARY
             AND session_id IS NULL AND turn_id IS NULL AND typeof(detail)='text' AND detail=?9 COLLATE BINARY)",
        params![jobs, mark.round, mark.room, mark.started, row.prompt, row.jobs,
                entry.audit_id, ACTION, entry.raw],
    )?;
    if changed == 0 {
        return Ok(false);
    }
    if changed != 1 || !exact_delete(db, entry)? {
        // The caller MUST propagate Err out of Db::run so the ENTIRE batch rolls back.
        return Err(fail(500, "协作冷收口未能消费同一份回执"));
    }
    Ok(true)
}

/// Future startup-only bridge: keep the dedicated profile lock, obtain writer
/// identity via owned startup proof and recheck THIS connection. Propagate Err
/// out of the caller's write transaction. No paths, accounts, models, events or replay.
/// The return counts only staged writes. Publish only after DB success, if ever.
pub(crate) fn stage_cold_stops(db: &Connection, writer: &WriterIdentity) -> Result<ColdBatch> {
    let Some(writer) = writer_fingerprint(db, writer)? else {
        return Ok(ColdBatch::Unavailable)
    };
    if !has_scan_indexes(db)? {
        return Ok(ColdBatch::Unavailable);
    }
    let Some(scan) = candidates(db, &writer)? else { return Ok(ColdBatch::Unconfirmed) };
    let entries = scan.entries;
    let mut staged_stopped = 0;
    for entry in &entries {
        if entries.iter().any(|other| {
            entry.audit_id != other.audit_id && overlaps(&entry.mark, &other.mark)
        }) {
            continue;
        }
        staged_stopped += usize::from(recover_exact(db, entry)?);
    }
    Ok(ColdBatch::Scanned { considered: entries.len(), staged_stopped })
}
