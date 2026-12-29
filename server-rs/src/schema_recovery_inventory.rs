//! Offline inventory of stored attachment markers, not portable files or grants.
//! Only fixed integer classifications leave SQLite. The input is the same
//! read-only, hash-pinned scratch and transaction as the schema qualification.
use super::super::{Check, VALIDATION_TIMEOUT, Validation, db};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

const MAX_ROW_BYTES: i64 = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ROWS: u64 = 100_000;
const MAX_ENTRIES_PER_ROW: i64 = 1_024;
const MAX_ENTRIES: u64 = 100_000;

struct Source {
    table: &'static str,
    column: &'static str,
    rows: &'static str,
    marks: &'static str,
}

// All table and column names are compiled in. No filename, path, URL, raw
// payload, secret, or value of an attachment field is projected to Rust.
macro_rules! source {
    ($table:literal, $column:literal) => {
        Source {
            table: $table,
            column: $column,
            rows: concat!(
                "SELECT id,CASE typeof(", $column, ") WHEN 'null' THEN -1 WHEN 'text' THEN octet_length(",
                $column, ") ELSE -2 END FROM main.", $table, " ORDER BY id"
            ),
            marks: concat!(
                "WITH doc(j) AS MATERIALIZED (SELECT CASE WHEN typeof(", $column,
                ")='text' AND octet_length(", $column, ")<=?2 THEN CASE WHEN json_valid(",
                $column, ") THEN ", $column, " END END FROM main.", $table, " WHERE id=?1),",
                r#"
                envelope AS MATERIALIZED (
                  SELECT CASE WHEN json_type(j)='object' THEN j ELSE '{}' END AS obj,
                         CASE WHEN json_type(j) IN ('object','null') THEN 0 ELSE 1 END AS bad
                  FROM doc
                ),
                attachment_fields AS MATERIALIZED (
                  SELECT p.value,p.type FROM envelope, json_each(envelope.obj) p
                  WHERE p.key='attachments' COLLATE BINARY
                ),
                shape AS MATERIALIZED (
                  SELECT (SELECT bad FROM envelope) OR count(*)>1
                         OR (count(*)=1 AND min(type) NOT IN ('array','null')) AS bad,
                         CASE WHEN count(*)=1 AND min(type)='array' THEN min(value) ELSE '[]' END AS items
                  FROM attachment_fields
                ),
                sized AS MATERIALIZED (SELECT bad,items,json_array_length(items) AS n FROM shape),
                classes AS (
                  SELECT CASE WHEN a.type<>'object' THEN 0 ELSE (
                    SELECT CASE
                      WHEN count(*)<>count(DISTINCT p.key)
                        OR max(p.type NOT IN ('text','null'))
                        OR max(CASE WHEN p.type='text' THEN instr(p.atom,char(0))>0
                                  OR octet_length(trim(p.atom,char(9,10,11,12,13,32,133,160,5760,
                                     8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,
                                     8232,8233,8239,8287,12288)))=0 ELSE 0 END)
                        THEN 0
                      WHEN max(p.key='data_url' AND p.type='text')
                        AND max(p.key<>'data_url' AND p.type='text') THEN 4
                      WHEN max(p.key='data_url' AND p.type='text') THEN 3
                      WHEN max(p.key='file_id' AND p.type='text')
                        AND max(p.key='filename' AND p.type='text')
                        AND max(p.key IN ('path','url') AND p.type='text') THEN 1
                      WHEN max(p.key IN ('path','url') AND p.type='text') THEN 2
                      ELSE 0 END
                    FROM json_each(CASE WHEN a.type='object' THEN a.value ELSE '{}' END) p
                    WHERE p.key IN ('file_id','filename','path','url','data_url')
                  ) END AS kind
                  FROM sized b, json_each(CASE WHEN b.n<=?3 THEN b.items ELSE '[]' END) a
                )
                SELECT b.bad,b.n,
                       count(c.kind) FILTER (WHERE c.kind=1),
                       count(c.kind) FILTER (WHERE c.kind=2),
                       count(c.kind) FILTER (WHERE c.kind=3),
                       count(c.kind) FILTER (WHERE c.kind=4),
                       count(c.kind) FILTER (WHERE c.kind=0)
                FROM sized b LEFT JOIN classes c ON 1 GROUP BY b.bad,b.n
                "#
            ),
        }
    };
}

const MESSAGES: Source = source!("messages", "content");
const COLLABORATION: Source = source!("collaboration_rounds", "resources");

#[derive(Default)]
struct Budget {
    rows: u64,
    bytes: u64,
    entries: u64,
    stopped: bool,
}

#[derive(Default)]
struct Group {
    scanned_rows: u64,
    malformed_rows: u64,
    oversize_rows: u64,
    oversize_arrays: u64,
    external_markers: u64,
    locator_only_markers: u64,
    inline_field_markers: u64,
    mixed_markers: u64,
    unknown_entries: u64,
    budget_limited: bool,
}

impl Group {
    fn report(&self) -> Value {
        let incomplete = self.budget_limited || self.malformed_rows != 0
            || self.oversize_rows != 0 || self.oversize_arrays != 0
            || self.locator_only_markers != 0 || self.mixed_markers != 0 || self.unknown_entries != 0;
        json!({
            "status":if incomplete {"incomplete"} else {"complete"},
            "scanned_rows":self.scanned_rows,
            "malformed_rows":self.malformed_rows,
            "oversize_rows":self.oversize_rows,
            "oversize_arrays":self.oversize_arrays,
            "external_markers":self.external_markers,
            "locator_only_markers":self.locator_only_markers,
            "inline_field_markers":self.inline_field_markers,
            "mixed_markers":self.mixed_markers,
            "unknown_entries":self.unknown_entries,
            "budget_limited":self.budget_limited,
        })
    }
}

fn check_catalog(c: &Connection, source: &Source) -> Check<()> {
    // The structural validator already checked the complete supported layout.
    // Reassert this exact scan target is a main ordinary table and stored column.
    let ordinary: bool = db(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_list(?1) WHERE schema='main' AND name=?1 AND type='table')
            AND EXISTS(SELECT 1 FROM pragma_table_xinfo(?1,'main') WHERE name=?2 AND hidden=0)",
        params![source.table, source.column],
        |row| row.get(0)
    ))?;
    if ordinary { Ok(()) } else { Err("attachment_inventory_layout_unavailable") }
}

fn scan(c: &Connection, phase: &Validation, source: &Source, budget: &mut Budget) -> Check<Value> {
    check_catalog(c, source)?;
    let mut group = Group::default();
    if budget.stopped {
        group.budget_limited = true;
        return Ok(group.report());
    }
    let mut measured = db(c.prepare(source.rows))?;
    let mut marks = db(c.prepare(source.marks))?;
    let mut rows = db(measured.query([]))?;
    loop {
        if phase.poll() {
            return Err(VALIDATION_TIMEOUT);
        }
        let Some(row) = db(rows.next())? else { break };
        let id: i64 = db(row.get(0))?;
        let bytes: i64 = db(row.get(1))?;
        if budget.rows >= MAX_ROWS || (
            (0..=MAX_ROW_BYTES).contains(&bytes) && budget.bytes + bytes as u64 > MAX_TOTAL_BYTES
        ) {
            budget.stopped = true;
            group.budget_limited = true;
            break;
        }
        budget.rows += 1;
        group.scanned_rows += 1;
        if bytes == -1 { continue; } // ordinary SQL NULL, e.g. a room without resources
        if bytes < 0 { group.malformed_rows += 1; continue; }
        if bytes > MAX_ROW_BYTES { group.oversize_rows += 1; continue; }
        budget.bytes += bytes as u64;

        let remaining = (MAX_ENTRIES - budget.entries) as i64;
        let row_limit = remaining.min(MAX_ENTRIES_PER_ROW);
        let (bad, n, external, locator, inline, mixed, unknown): (bool, i64, u32, u32, u32, u32, u32) =
            db(marks.query_row(params![id, MAX_ROW_BYTES, row_limit], |r| {
                Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?))
            }))?;
        if bad { group.malformed_rows += 1; continue; }
        if n > MAX_ENTRIES_PER_ROW { group.oversize_arrays += 1; continue; }
        if n > remaining {
            budget.stopped = true;
            group.budget_limited = true;
            break;
        }
        let [external, locator, inline, mixed, unknown] = [external, locator, inline, mixed, unknown].map(u64::from);
        if u64::try_from(n).ok() != Some(external + locator + inline + mixed + unknown) {
            return Err("attachment_inventory_unavailable");
        }
        budget.entries += n as u64;
        group.external_markers += external;
        group.locator_only_markers += locator;
        group.inline_field_markers += inline;
        group.mixed_markers += mixed;
        group.unknown_entries += unknown;
    }
    Ok(group.report())
}

pub(super) fn collect(c: &Connection, phase: &Validation, missing_resources: bool) -> Check<Value> {
    let mut budget = Budget::default(); // shared by both groups
    let messages = scan(c, phase, &MESSAGES, &mut budget)?;
    let collaboration = if missing_resources {
        json!({"status":"not_in_source_layout"})
    } else {
        scan(c, phase, &COLLABORATION, &mut budget)?
    };
    Ok(json!({
        "version":1,
        "scope":"persisted_attachment_metadata",
        "count_unit":"stored_entries_not_unique_files",
        "external_files_checked":false,
        "inline_payloads_checked":false,
        "messages":messages,
        "collaboration_rounds":collaboration
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn fixture() -> (Connection, Validation) {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE messages(id INTEGER PRIMARY KEY, content JSON);
            CREATE TABLE collaboration_rounds(id INTEGER PRIMARY KEY, resources JSON)").unwrap();
        (c, Validation::new(Instant::now() + Duration::from_secs(120)))
    }

    #[test]
    fn same_marker_twice_counts_entries_not_files_and_outputs_no_values() {
        let (c, phase) = fixture();
        c.execute("INSERT INTO messages VALUES (1,?1),(2,?1),(3,'{}')", [r#"{"attachments":[
            {"file_id":"synthetic","filename":"PRIVATE-NAME","path":"PRIVATE-PATH"},
            {"data_url":"PRIVATE-DECODER-INPUT"}
        ]}"#]).unwrap();
        c.execute("INSERT INTO collaboration_rounds VALUES(1,NULL)", []).unwrap();
        let report = collect(&c,&phase,false).unwrap();
        assert_eq!(report["messages"]["status"],"complete");
        assert_eq!(report["messages"]["external_markers"],2);
        assert_eq!(report["messages"]["inline_field_markers"],2);
        assert_eq!(report["collaboration_rounds"]["external_markers"],0);
        assert!(!report.to_string().contains("PRIVATE"));
    }

    #[test]
    fn duplicate_fields_bad_json_and_large_rows_are_not_zero_or_complete() {
        let (c, phase) = fixture();
        let insert = "INSERT INTO messages(content) VALUES(?1)";
        c.execute(insert,[r#"{"attachments":[],"attachments":[{"data_url":"duplicate"}]}"#]).unwrap();
        c.execute(insert,[r#"{"attachments":[{"filename":"a","filename":"b","path":"c"},
            {"url":"d"},{"data_url":"e","file_id":"f"}]}"#]).unwrap();
        c.execute(insert, ["{broken"]).unwrap();
        c.execute(insert, ["x".repeat(MAX_ROW_BYTES as usize+1)]).unwrap();
        let report = collect(&c,&phase,true).unwrap();
        assert_eq!(report["messages"]["status"],"incomplete");
        assert_eq!(report["messages"]["malformed_rows"],2);
        assert_eq!(report["messages"]["oversize_rows"],1);
        assert_eq!(report["messages"]["unknown_entries"],1);
        assert_eq!(report["messages"]["locator_only_markers"],1);
        assert_eq!(report["messages"]["mixed_markers"],1);
        assert_eq!(report["collaboration_rounds"],json!({"status":"not_in_source_layout"}));
    }

    #[test]
    fn an_empty_or_whitespace_locator_or_inline_field_is_not_a_marker() {
        let (c, phase) = fixture();
        c.execute("INSERT INTO messages(content) VALUES(?1)", [r#"{"attachments":[
            {"file_id":"","filename":"present","path":"present"},
            {"file_id":"present","filename":"\u3000\u00a0","path":"present"},
            {"file_id":"present","filename":"present","path":" \t\r\n"},
            {"data_url":""},
            {"data_url":"\u0000tail"}
        ]}"#]).unwrap();
        let result=collect(&c,&phase,false).unwrap();
        assert_eq!(result["messages"]["status"],"incomplete");
        assert_eq!(result["messages"]["unknown_entries"],5);
        assert_eq!(result["messages"]["external_markers"],0);
        assert_eq!(result["messages"]["inline_field_markers"],0);
    }

    #[test]
    fn cumulative_bound_marks_later_group_incomplete_without_inventing_coverage() {
        let (c, phase) = fixture();
        c.execute("INSERT INTO messages(content) VALUES('{}')", []).unwrap();
        c.execute("INSERT INTO collaboration_rounds(resources) VALUES('{}')", []).unwrap();
        let mut budget = Budget {rows:MAX_ROWS,..Budget::default()};
        let first = scan(&c,&phase,&MESSAGES,&mut budget).unwrap();
        let later = scan(&c,&phase,&COLLABORATION,&mut budget).unwrap();
        for report in [first,later] {
            assert_eq!(report["status"],"incomplete");
            assert_eq!(report["budget_limited"],true);
            assert_eq!(report["scanned_rows"],0);
        }
    }
}
