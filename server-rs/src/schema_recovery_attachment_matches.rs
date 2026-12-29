//! Pure evidence reducer for the curated, hash-verified recovery sidecar.
//! This module neither resolves attachments nor certifies historical bytes.
//! Until wired to the pinned SQLite snapshot, no endpoint uses this reducer.
use std::collections::HashMap;

const MAX_CURATED_FILES: usize = 512;
const MAX_OBSERVATIONS: u32 = 100_000;
// The old ordinary uploader accepted empty files, but no file over 10 MiB.
const OLD_UPLOAD_LIMIT: u64 = 10 * 1024 * 1024;
// Upper UTF-8 bound for a name already admitted as <=255 UTF-16 units by V106.
const MAX_NAME_BYTES: usize = 255 * 3;

/// An already authenticated and physically verified V106 manifest entry.
/// The manifest verifier, not this matcher, determines filename admissibility.
pub(super) struct Curated<'a> {
    pub(super) file_id: &'a str,
    pub(super) filename: &'a str,
    pub(super) bytes: u64,
}

#[derive(Clone, Copy)]
pub(super) enum Scope {
    Messages,
    CollaborationRounds,
}
impl Scope {
    fn index(self) -> usize {
        match self {
            Self::Messages => 0,
            Self::CollaborationRounds => 1,
        }
    }
}

/// Narrow borrowed projection from the two fixed-column scans. No body, path,
/// URL, ID of an unrelated record, or inline bytes are passed to the reducer.
pub(super) enum Evidence<'a> {
    /// Only for one strictly typed candidate with no duplicate relevant keys
    /// or inline fallback. The fixed query compares the stored raw path
    /// byte-for-byte to file_id + "/" + filename; it never opens that path.
    External { file_id: &'a str, filename: &'a str, bytes: u64, path_exact: bool },
    /// A recognized nonphysical marker, not a candidate filename.
    NonPhysical,
    /// Corrupt, ambiguous or unsupported evidence. Only supply a candidate
    /// ID if its source key was uniquely present and strictly identified.
    Unproven { unique_id: Option<&'a str> },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ScanOutcome {
    CompleteObservation,
    Incomplete,
    NotInSourceLayout,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CuratedError {
    Count,
    InvalidIdentity,
    DuplicateId,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub(super) struct ScopeCounts {
    pub(super) observations: u32,
    pub(super) exact_curated_entries: u32,
    pub(super) unselected_external_entries: u32,
    pub(super) nonphysical_entries: u32,
    pub(super) unproven_observations: u32,
    pub(super) conflicting_entries: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ScopeSummary {
    pub(super) outcome: ScanOutcome,
    pub(super) counts: ScopeCounts,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Summary {
    pub(super) curated_files: usize,
    // One or more observed exact tuples and no *observed* contradictory tuple.
    // An incomplete scan cannot prove absence of conflicts outside its bounds.
    pub(super) exact_without_observed_conflict: usize,
    pub(super) ambiguous_or_conflicting: usize,
    pub(super) unresolved: usize,
    pub(super) messages: ScopeSummary,
    pub(super) collaboration_rounds: ScopeSummary,
    pub(super) observation_budget_limited: bool,
}

struct Entry<'a> {
    filename: &'a str,
    bytes: u64,
    exact: bool,
    conflict: bool,
}

pub(super) struct Matcher<'a> {
    curated: HashMap<&'a str, Entry<'a>>,
    scopes: [ScopeCounts; 2],
    observations: u32,
    budget_limited: bool,
}

fn id_shape(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn bounded_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= MAX_NAME_BYTES
}

impl<'a> Matcher<'a> {
    pub(super) fn new(curated: &[Curated<'a>]) -> Result<Self, CuratedError> {
        if curated.is_empty() || curated.len() > MAX_CURATED_FILES {
            return Err(CuratedError::Count);
        }
        let mut entries = HashMap::with_capacity(curated.len());
        for entry in curated {
            if !id_shape(entry.file_id) || !bounded_name(entry.filename) {
                return Err(CuratedError::InvalidIdentity);
            }
            if entries.insert(entry.file_id, Entry {
                filename: entry.filename, bytes: entry.bytes, exact: false, conflict: false,
            }).is_some() {
                return Err(CuratedError::DuplicateId);
            }
        }
        Ok(Self {
            curated: entries,
            scopes: [ScopeCounts::default(); 2],
            observations: 0,
            budget_limited: false,
        })
    }

    /// False means the caller must stop and report a bounded observation.
    /// No database-supplied identifier or filename is retained.
    pub(super) fn observe(&mut self, scope: Scope, evidence: Evidence<'_>) -> bool {
        if self.observations >= MAX_OBSERVATIONS {
            self.budget_limited = true;
            return false;
        }
        self.observations += 1;
        let counts = &mut self.scopes[scope.index()];
        counts.observations += 1;
        match evidence {
            Evidence::External { file_id, filename, bytes, path_exact }
                if id_shape(file_id) && bounded_name(filename)
                    && bytes <= OLD_UPLOAD_LIMIT && path_exact =>
            {
                if let Some(entry) = self.curated.get_mut(file_id) {
                    if filename == entry.filename && bytes == entry.bytes {
                        entry.exact = true;
                        counts.exact_curated_entries += 1;
                    } else {
                        entry.conflict = true;
                        counts.conflicting_entries += 1;
                    }
                } else {
                    counts.unselected_external_entries += 1;
                }
            }
            Evidence::NonPhysical => counts.nonphysical_entries += 1,
            malformed => {
                counts.unproven_observations += 1;
                let id = match malformed {
                    Evidence::External { file_id, .. } => Some(file_id),
                    Evidence::Unproven { unique_id } => unique_id,
                    Evidence::NonPhysical => None,
                };
                if let Some(entry) = id.filter(|id| id_shape(id)).and_then(|id| self.curated.get_mut(id)) {
                    entry.conflict = true;
                }
            }
        }
        true
    }

    pub(super) fn finish(self, messages: ScanOutcome, collaboration_rounds: ScanOutcome) -> Summary {
        let summarize = |scope: Scope, requested| {
            let counts = self.scopes[scope.index()];
            let outcome = match requested {
                ScanOutcome::NotInSourceLayout if matches!(scope, Scope::CollaborationRounds)
                    && counts.observations == 0 => ScanOutcome::NotInSourceLayout,
                ScanOutcome::CompleteObservation if !self.budget_limited
                    && counts.unproven_observations == 0 => ScanOutcome::CompleteObservation,
                _ => ScanOutcome::Incomplete,
            };
            ScopeSummary { outcome, counts }
        };
        let mut exact_without_observed_conflict = 0;
        let mut ambiguous_or_conflicting = 0;
        let mut unresolved = 0;
        for entry in self.curated.values() {
            if entry.conflict {
                ambiguous_or_conflicting += 1;
            } else if entry.exact {
                exact_without_observed_conflict += 1;
            } else {
                unresolved += 1;
            }
        }
        Summary {
            curated_files: self.curated.len(),
            exact_without_observed_conflict,
            ambiguous_or_conflicting,
            unresolved,
            messages: summarize(Scope::Messages, messages),
            collaboration_rounds: summarize(Scope::CollaborationRounds, collaboration_rounds),
            observation_budget_limited: self.budget_limited,
        }
    }
}

/// Dedicated, still unlinked, snapshot scanner. The outer verifier controls
/// the lifetime and hash of the holding scratch; this function opens no files.
mod scanner {
    use super::{Evidence, Matcher, ScanOutcome, Scope, Summary, id_shape, MAX_NAME_BYTES, MAX_OBSERVATIONS, OLD_UPLOAD_LIMIT};
    use super::super::super::{Check, VALIDATION_TIMEOUT, Validation, db};
    use rusqlite::{Connection, Row, params, types::ValueRef};

    const MAX_ROW_BYTES: i64 = 2 * 1024 * 1024;
    const MAX_ALL_BYTES: u64 = 128 * 1024 * 1024;
    const MAX_ROWS: u32 = 100_000;
    const MAX_ROW_ENTRIES: u32 = 1_024;
    const UNKNOWN: i64 = -2;
    const SKIPPED: i64 = -3;
    const ABSENT: i64 = -1;
    const SHAPE: &str = "attachment_corroboration_projection_unavailable";

    struct Source {
        scope: Scope,
        table: &'static str,
        columns: &'static [&'static str],
        owner_table: &'static str,
        rows: &'static str,
        entries: &'static str,
    }

    // Only fixed schema identifiers enter SQLite. All JSON byte/array limits
    // precede json_each. Document, raw path, URL, inline and unrelated data
    // remain inside SQLite; the path is only compared as exact bytes.
    macro_rules! source {
        ($scope:ident, $table:literal, $json:literal, $owner_table:literal, $owner_id:literal, $deleted:literal) => {
            Source {
                scope: Scope::$scope,
                table: $table,
                columns: &["id", $owner_id, $json],
                owner_table: $owner_table,
                rows: concat!(
                    "SELECT t.id,CASE ", $deleted,
                    " WHEN typeof(t.", $owner_id, ")<>'integer' OR t.", $owner_id, "<=0",
                    " OR NOT EXISTS(SELECT 1 FROM main.", $owner_table, " p WHERE p.id=t.", $owner_id, ") THEN -2",
                    " WHEN typeof(t.", $json, ")='null' THEN -1",
                    " WHEN typeof(t.", $json, ")='text' THEN octet_length(t.", $json, ") ELSE -2 END",
                    " FROM main.", $table, " t ORDER BY t.id"
                ),
                entries: concat!(
                    "WITH doc(j) AS MATERIALIZED (SELECT CASE WHEN typeof(", $json,
                    ")='text' AND octet_length(", $json, ")<=?2 THEN CASE WHEN json_valid(",
                    $json, ") THEN ", $json, " END END FROM main.", $table, " WHERE id=?1),",
                    r#"
                    envelope AS MATERIALIZED (
                        SELECT CASE WHEN json_type(j)='object' THEN j ELSE '{}' END AS obj,
                               CASE WHEN json_type(j)='object' OR json_type(j)='null' THEN 0 ELSE 1 END AS bad
                        FROM doc
                    ),
                    fields AS MATERIALIZED (
                        SELECT p.value,p.type FROM envelope, json_each(envelope.obj) p
                        WHERE p.key='attachments' COLLATE BINARY
                    ),
                    shape AS MATERIALIZED (
                        SELECT (SELECT bad FROM envelope) OR count(*)>1
                                 OR (count(*)=1 AND min(type) NOT IN ('array','null')) AS bad,
                               CASE WHEN count(*)=1 AND min(type)='array' THEN min(value) ELSE '[]' END AS items
                        FROM fields
                    ),
                    sized AS MATERIALIZED (SELECT bad,items,json_array_length(items) AS n FROM shape),
                    facts AS (
                        SELECT a.key AS ordinal,a.type='object' AS object,
                               count(p.key)=count(DISTINCT p.key COLLATE BINARY) AS distinct_keys,
                               count(p.key) FILTER (WHERE p.key='file_id') AS id_keys,
                               max(CASE WHEN p.key='file_id' AND p.type='text' AND octet_length(p.atom)=16
                                        THEN p.atom END) AS id,
                               max(CASE WHEN p.key='filename' AND p.type='text' AND octet_length(p.atom) BETWEEN 1 AND ?4
                                        THEN p.atom END) AS name,
                               max(CASE WHEN p.key='path' AND p.type='text' AND octet_length(p.atom) BETWEEN 18 AND ?4+17
                                        THEN p.atom END) AS location,
                               max(CASE WHEN p.key='size' AND p.type='integer' AND typeof(p.atom)='integer'
                                            AND p.atom BETWEEN 0 AND ?5 THEN p.atom END) AS bytes,
                               count(p.key) FILTER (WHERE p.key='data_url' AND p.type<>'null') AS inline_values,
                               count(p.key) FILTER (WHERE p.type<>'null') AS nonnull_values,
                               max(CASE WHEN p.key='data_url' AND p.type='text'
                                            AND octet_length(p.atom)>5 AND substr(p.atom,1,5)='data:'
                                            AND instr(p.atom,char(0))=0 THEN 1 ELSE 0 END) AS inline_marker
                        FROM sized b, json_each(CASE WHEN b.bad=0 AND b.n<=?3 THEN b.items ELSE '[]' END) a
                        LEFT JOIN json_each(CASE WHEN a.type='object' THEN a.value ELSE '{}' END) p
                            ON p.key IN ('file_id','filename','path','size','data_url','url')
                        GROUP BY a.key
                    )
                    SELECT b.bad,b.n,f.ordinal,
                           CASE WHEN f.object AND f.distinct_keys THEN
                                CASE WHEN f.inline_values=1 AND f.nonnull_values=1 AND f.inline_marker=1 THEN 2
                                     WHEN f.inline_values=0 AND f.id_keys=1 AND f.name IS NOT NULL
                                          AND f.location IS NOT NULL AND f.bytes IS NOT NULL THEN 1
                                     ELSE 0 END ELSE 0 END AS kind,
                           CASE WHEN f.id_keys=1 THEN f.id END AS selected_id,
                           f.name,f.bytes,
                           CASE WHEN CAST(f.location AS BLOB)=CAST(f.id||'/'||f.name AS BLOB) THEN 1 ELSE 0 END
                    FROM sized b LEFT JOIN facts f ON 1 ORDER BY f.ordinal
                    "#
                ),
            }
        };
    }

    const MESSAGES: Source = source!(
        Messages,"messages","content","sessions","session_id",
        "WHEN typeof(t.deleted)='integer' AND t.deleted=1 THEN -3
         WHEN typeof(t.deleted)<>'integer' OR t.deleted<>0 THEN -2
         WHEN typeof(t.sender_type)<>'text' OR typeof(t.msg_type)<>'text' THEN -2
         WHEN t.sender_type<>'user' COLLATE BINARY OR t.msg_type<>'text' COLLATE BINARY THEN -3"
    );
    const ROUNDS: Source = source!(
        CollaborationRounds,"collaboration_rounds","resources","collaboration_rooms","room_id",""
    );

    #[derive(Default)]
    struct Budget { rows: u32, bytes: u64, stopped: bool }

    fn stored_columns(c: &Connection, table: &str, columns: &[&str]) -> Check<()> {
        let ordinary: bool = db(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_list(?1) WHERE schema='main' AND name=?1 AND type='table')",
            [table], |r| r.get(0),
        ))?;
        if !ordinary { return Err(SHAPE); }
        let mut stmt = db(c.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_xinfo(?1,'main') WHERE name=?2 AND hidden=0)",
        ))?;
        for col in columns {
            let stored: bool = db(stmt.query_row(params![table,col], |r| r.get(0)))?;
            if !stored { return Err(SHAPE); }
        }
        Ok(())
    }

    fn text<'r>(row: &'r Row<'_>, index: usize) -> Check<Option<&'r str>> {
        match db(row.get_ref(index))? {
            ValueRef::Text(bytes) => Ok(std::str::from_utf8(bytes).ok()),
            ValueRef::Null => Ok(None),
            _ => Err(SHAPE),
        }
    }

    fn parse<'r>(row: &'r Row<'_>, admitted_name: fn(&str) -> bool) -> Check<Evidence<'r>> {
        let id = text(row, 4)?.filter(|id| id_shape(id));
        match db(row.get::<_, i64>(3))? {
            2 => Ok(Evidence::NonPhysical),
            1 => {
                let name = text(row,5)?.filter(|name| admitted_name(name));
                let bytes = db(row.get::<_,Option<i64>>(6))?.and_then(|value| u64::try_from(value).ok());
                let path_exact = db(row.get(7))?;
                match (id, name, bytes) {
                    (Some(file_id), Some(filename), Some(bytes)) =>
                        Ok(Evidence::External { file_id, filename, bytes, path_exact }),
                    _ => Ok(Evidence::Unproven {unique_id:id}),
                }
            }
            0 => Ok(Evidence::Unproven {unique_id:id}),
            _ => Err(SHAPE),
        }
    }

    fn unproven(matcher: &mut Matcher<'_>, source: &Source) -> bool {
        matcher.observe(source.scope, Evidence::Unproven {unique_id:None})
    }

    fn scan_one(
        c: &Connection, phase: &Validation, source: &Source, matcher: &mut Matcher<'_>,
        budget: &mut Budget, admitted_name: fn(&str) -> bool,
    ) -> Check<ScanOutcome> {
        if budget.stopped { return Ok(ScanOutcome::Incomplete); }
        stored_columns(c, source.table, source.columns)?;
        stored_columns(c, source.owner_table, &["id"])?;
        if matches!(source.scope, Scope::Messages) {
            stored_columns(c, source.table, &["deleted","sender_type","msg_type"])?;
        }
        let mut measure = db(c.prepare(source.rows))?;
        let mut query = db(c.prepare(source.entries))?;
        let mut rows = db(measure.query([]))?;
        let mut outcome = ScanOutcome::CompleteObservation;
        loop {
            if phase.poll() { return Err(VALIDATION_TIMEOUT); }
            let Some(row) = db(rows.next())? else { break; };
            let row_id: i64 = db(row.get(0))?;
            let bytes: i64 = db(row.get(1))?;
            // Count all measured rows, not just eligible hits. A large set
            // of deleted/orphan rows must not defeat the observation bound.
            if budget.rows == MAX_ROWS
                || ((0..=MAX_ROW_BYTES).contains(&bytes) && budget.bytes + bytes as u64 > MAX_ALL_BYTES)
            {
                matcher.budget_limited = true;
                budget.stopped = true;
                outcome = ScanOutcome::Incomplete;
                break;
            }
            budget.rows += 1;
            match bytes {
                SKIPPED | ABSENT => continue,
                UNKNOWN => {
                    if !unproven(matcher,source) { budget.stopped = true; break; }
                    continue;
                }
                value if !(0..=MAX_ROW_BYTES).contains(&value) => {
                    if !unproven(matcher,source) { budget.stopped = true; break; }
                    continue;
                }
                _ => budget.bytes += bytes as u64,
            }
            if row_id <= 0 {
                if !unproven(matcher,source) { budget.stopped = true; break; }
                continue;
            }

            let remaining = MAX_OBSERVATIONS - matcher.observations;
            let allowed = remaining.min(MAX_ROW_ENTRIES);
            let mut items = db(query.query(params![row_id,MAX_ROW_BYTES,allowed,MAX_NAME_BYTES as i64,OLD_UPLOAD_LIMIT as i64]))?;
            let mut count = 0;
            let mut expected = None;
            while let Some(item) = db(items.next())? {
                if phase.poll() { return Err(VALIDATION_TIMEOUT); }
                let bad: bool = db(item.get(0))?;
                let n = db(item.get::<_,u32>(1))?;
                if bad || n > MAX_ROW_ENTRIES {
                    if !unproven(matcher,source) { budget.stopped = true; }
                    expected = Some(0);
                    break;
                }
                if n > remaining {
                    matcher.budget_limited = true;
                    budget.stopped = true;
                    expected = Some(0);
                    break;
                }
                if expected.replace(n).is_some_and(|previous| previous != n) { return Err(SHAPE); }
                let ordinal: Option<u32> = db(item.get(2))?;
                if ordinal == Some(count) && count < n {
                    if !matcher.observe(source.scope, parse(item,admitted_name)?) { return Err(SHAPE); }
                    count += 1;
                } else if ordinal.is_some() || n != 0 {
                    return Err(SHAPE);
                }
            }
            if expected != Some(count) { return Err(SHAPE); }
            if budget.stopped { break; }
        }
        if budget.stopped { outcome = ScanOutcome::Incomplete; }
        Ok(outcome)
    }

    pub(in super::super) fn scan(
        c: &Connection, phase: &Validation, mut matcher: Matcher<'_>,
        missing_resources: bool, admitted_name: fn(&str) -> bool,
    ) -> Check<Summary> {
        let mut budget = Budget::default();
        let messages = scan_one(c,phase,&MESSAGES,&mut matcher,&mut budget,admitted_name)?;
        let collaboration = if missing_resources {
            ScanOutcome::NotInSourceLayout
        } else {
            scan_one(c,phase,&ROUNDS,&mut matcher,&mut budget,admitted_name)?
        };
        Ok(matcher.finish(messages,collaboration))
    }

    #[cfg(test)]
    mod fixtures {
        use super::*;
        use super::super::Curated;
        use std::time::{Duration, Instant};

        const A: &str = "0123456789abcdef";
        const B: &str = "1123456789abcdef";

        fn layout() -> Connection {
            let c = Connection::open_in_memory().unwrap();
            c.execute_batch(
                "CREATE TABLE sessions(id INTEGER PRIMARY KEY);
                CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,deleted INTEGER,content TEXT,
                    sender_type TEXT DEFAULT 'user',msg_type TEXT DEFAULT 'text');
                CREATE TABLE collaboration_rooms(id INTEGER PRIMARY KEY);
                CREATE TABLE collaboration_rounds(id INTEGER PRIMARY KEY,room_id INTEGER,resources TEXT);
                INSERT INTO sessions VALUES(1);
                INSERT INTO collaboration_rooms VALUES(1);",
            ).unwrap();
            c
        }

        fn text_name(name: &str) -> bool { name.ends_with(".txt") && !name.contains(['/','\\',':']) }

        fn row(c: &Connection, id: i64, sid: i64, deleted: i64, message: &str) {
            c.execute("INSERT INTO messages(id,session_id,deleted,content) VALUES(?1,?2,?3,?4)",params![id,sid,deleted,message]).unwrap();
        }

        #[test]
        fn scoped_scan_does_not_read_paths_or_assert_hidden_or_unknown_fields() {
            let c = layout();
            let good = r#"{"attachments":[{"file_id":"0123456789abcdef","filename":"a.txt","path":"0123456789abcdef/a.txt","size":0}]}"#;
            let hidden = r#"{"attachments":[{"file_id":"1123456789abcdef","filename":"b.txt","path":"1123456789abcdef/b.txt","size":0}]}"#;
            let invalid = r#"{"attachments":[{"file_id":"1123456789abcdef","filename":"b.txt","path":"1123456789abcdef/b.txt","path":"external","size":0}]}"#;
            row(&c,1,1,0,good);
            row(&c,2,1,1,hidden);
            row(&c,3,99,0,hidden);
            row(&c,4,1,0,invalid);
            row(&c,5,1,0,hidden);
            c.execute("UPDATE messages SET sender_type='assistant' WHERE id=5",[]).unwrap();
            c.execute("INSERT INTO collaboration_rounds VALUES(1,1,?1)",[good]).unwrap();
            let evidence = [Curated {file_id:A,filename:"a.txt",bytes:0},Curated {file_id:B,filename:"b.txt",bytes:0}];
            let phase = Validation::new(Instant::now() + Duration::from_secs(10));
            let report = scan(&c,&phase,Matcher::new(&evidence).unwrap(),false,text_name).unwrap();
            assert_eq!(report.exact_without_observed_conflict,1);
            assert_eq!(report.ambiguous_or_conflicting,1);
            assert_eq!(report.messages.counts.exact_curated_entries,1);
            assert_eq!(report.messages.counts.unproven_observations,2);
            assert_eq!(report.collaboration_rounds.counts.exact_curated_entries,1);
        }

        #[test]
        fn duplicate_root_real_size_and_noncanonical_path_are_never_matches() {
            let c = layout();
            row(&c,1,1,0,r#"{"attachments":[],"attachments":[{"file_id":"0123456789abcdef","filename":"a.txt","path":"0123456789abcdef/a.txt","size":1}]}"#);
            row(&c,2,1,0,r#"{"attachments":[{"file_id":"0123456789abcdef","filename":"a.txt","path":"0123456789abcdef/a.txt","size":1.0}]}"#);
            row(&c,3,1,0,r#"{"attachments":[{"file_id":"0123456789abcdef","filename":"a.txt","path":"0123456789abcdef/./a.txt","size":1}]}"#);
            let evidence = [Curated {file_id:A,filename:"a.txt",bytes:1}];
            let phase = Validation::new(Instant::now() + Duration::from_secs(10));
            let report = scan(&c,&phase,Matcher::new(&evidence).unwrap(),true,text_name).unwrap();
            assert_eq!(report.exact_without_observed_conflict,0);
            assert_eq!(report.ambiguous_or_conflicting,1);
            assert_eq!(report.messages.counts.unproven_observations,3);
            assert_eq!(report.collaboration_rounds.outcome,ScanOutcome::NotInSourceLayout);
        }
    }
}

pub(super) use scanner::scan;

pub(super) fn report(summary: Summary) -> serde_json::Value {
    use serde_json::json;
    fn group(value: ScopeSummary) -> serde_json::Value {
        let status = match value.outcome {
            ScanOutcome::CompleteObservation => "complete_observation",
            ScanOutcome::Incomplete => "incomplete",
            ScanOutcome::NotInSourceLayout => "not_in_source_layout",
        };
        if value.outcome == ScanOutcome::NotInSourceLayout { return json!({"status":status}); }
        let n=value.counts;
        json!({
            "status":status,
            "observations":n.observations,
            "exact_curated_entries":n.exact_curated_entries,
            "unselected_external_entries":n.unselected_external_entries,
            "nonphysical_entries":n.nonphysical_entries,
            "unproven_observations":n.unproven_observations,
            "conflicting_entries":n.conflicting_entries
        })
    }
    json!({
        "version":1,
        "scope":"curated_current_record_metadata",
        "historical_byte_identity":"not_proven",
        "complete_legacy_coverage":false,
        "curated_files":summary.curated_files,
        "exact_without_observed_conflict":summary.exact_without_observed_conflict,
        "ambiguous_or_conflicting":summary.ambiguous_or_conflicting,
        "unresolved":summary.unresolved,
        "observation_budget_limited":summary.observation_budget_limited,
        "messages":group(summary.messages),
        "collaboration_rounds":group(summary.collaboration_rounds)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0123456789abcdef";
    const B: &str = "1123456789abcdef";
    const C: &str = "2123456789abcdef";
    const OTHER: &str = "3123456789abcdef";

    fn file<'a>(file_id: &'a str, filename: &'a str, bytes: u64) -> Curated<'a> {
        Curated { file_id, filename, bytes }
    }

    fn exact<'a>(file_id: &'a str, filename: &'a str, bytes: u64) -> Evidence<'a> {
        Evidence::External { file_id, filename, bytes, path_exact: true }
    }

    #[test]
    fn same_object_referenced_from_two_domains_is_counted_once() {
        let mut matcher = Matcher::new(&[file(A, "Notes.txt", 0), file(B, "Plan.pdf", OLD_UPLOAD_LIMIT)]).unwrap();
        assert!(matcher.observe(Scope::Messages, exact(A, "Notes.txt", 0)));
        assert!(matcher.observe(Scope::Messages, exact(OTHER, "Unselected.txt", 1)));
        assert!(matcher.observe(Scope::CollaborationRounds, exact(A, "Notes.txt", 0)));
        assert!(matcher.observe(Scope::CollaborationRounds, exact(B, "Plan.pdf", OLD_UPLOAD_LIMIT)));
        let report = matcher.finish(ScanOutcome::CompleteObservation, ScanOutcome::CompleteObservation);
        assert_eq!(report.exact_without_observed_conflict, 2);
        assert_eq!(report.ambiguous_or_conflicting, 0);
        assert_eq!(report.unresolved, 0);
        assert_eq!(report.messages.counts.exact_curated_entries, 1);
        assert_eq!(report.messages.counts.unselected_external_entries, 1);
        assert_eq!(report.collaboration_rounds.counts.exact_curated_entries, 2);
    }

    #[test]
    fn later_mismatch_cannot_be_erased_by_a_fresh_exact_tuple() {
        let mut matcher = Matcher::new(&[file(A, "Notes.txt", 3), file(B, "Plan.pdf", 0), file(C, "empty.txt", 0)]).unwrap();
        assert!(matcher.observe(Scope::Messages, exact(A, "notes.txt", 3)));
        assert!(matcher.observe(Scope::Messages, exact(A, "Notes.txt", 3)));
        assert!(matcher.observe(Scope::Messages, exact(B, "Plan.pdf", 1)));
        assert!(matcher.observe(Scope::Messages, Evidence::External {
            file_id: C, filename: "empty.txt", bytes: 0, path_exact: false,
        }));
        let report = matcher.finish(ScanOutcome::CompleteObservation, ScanOutcome::NotInSourceLayout);
        assert_eq!(report.ambiguous_or_conflicting, 3);
        assert_eq!(report.exact_without_observed_conflict, 0);
        assert_eq!(report.messages.outcome, ScanOutcome::Incomplete);
        assert_eq!(report.collaboration_rounds.outcome, ScanOutcome::NotInSourceLayout);
    }

    #[test]
    fn malformed_evidence_has_no_default_owner_and_no_legacy_size_substitution() {
        let mut matcher = Matcher::new(&[
            file(A, "Large.pdf", OLD_UPLOAD_LIMIT + 1), file(B, "note.txt", 2), file(C, "note.txt", 2),
        ]).unwrap();
        assert!(matcher.observe(Scope::Messages, exact(A, "Large.pdf", OLD_UPLOAD_LIMIT + 1)));
        assert!(matcher.observe(Scope::Messages, Evidence::Unproven { unique_id: Some(B) }));
        assert!(matcher.observe(Scope::Messages, Evidence::Unproven { unique_id: None }));
        assert!(matcher.observe(Scope::Messages, Evidence::NonPhysical));
        let report = matcher.finish(ScanOutcome::CompleteObservation, ScanOutcome::NotInSourceLayout);
        assert_eq!(report.ambiguous_or_conflicting, 2);
        assert_eq!(report.unresolved, 1);
        assert_eq!(report.messages.counts.unproven_observations, 3);
        assert_eq!(report.messages.counts.nonphysical_entries, 1);
        assert_eq!(report.messages.outcome, ScanOutcome::Incomplete);
    }

    #[test]
    fn duplicate_manifest_identity_and_global_budget_fail_closed() {
        assert_eq!(Matcher::new(&[file(A, "a.txt", 1), file(A, "b.txt", 1)]).err(), Some(CuratedError::DuplicateId));
        let mut matcher = Matcher::new(&[file(A, "a.txt", 1)]).unwrap();
        for _ in 0..MAX_OBSERVATIONS {
            assert!(matcher.observe(Scope::Messages, Evidence::NonPhysical));
        }
        assert!(!matcher.observe(Scope::CollaborationRounds, exact(A, "a.txt", 1)));
        let report = matcher.finish(ScanOutcome::CompleteObservation, ScanOutcome::CompleteObservation);
        assert!(report.observation_budget_limited);
        assert_eq!(report.messages.outcome, ScanOutcome::Incomplete);
        assert_eq!(report.collaboration_rounds.outcome, ScanOutcome::Incomplete);
        assert_eq!(report.unresolved, 1);
    }
}
