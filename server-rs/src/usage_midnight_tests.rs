//! Half-open usage ranges for the two canonical SQLite timestamp widths.
use super::*;
use chrono::Duration;

const DAY: &str = "2026-12-17";
const SECONDS: &str = "%Y-%m-%d %H:%M:%S";
const MICROS: &str = "%Y-%m-%d %H:%M:%S%.6f";

fn query(route: &'static str, filter: &str, page: &str, size: &str) -> Input {
    Input {
        route,
        method: "GET".into(),
        ids: Default::default(),
        body: V::Null,
        query: [
            ("start", DAY),
            ("end", DAY),
            ("provider", filter),
            ("page", page),
            ("page_size", size),
        ]
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect(),
    }
}

fn fixture(lo: NaiveDateTime, hi: NaiveDateTime) -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    for ddl in [crate::store::BASE, crate::store::INDEXES, crate::store::HOT] {
        c.execute_batch(ddl).unwrap();
    }
    c.execute_batch("
        INSERT INTO providers(id,name,api_format,is_active,proxy_mode,credential_strategy)
        VALUES(1,'picked','offline',1,'none','single'),(2,'other','offline',1,'none','single');
        INSERT INTO models(id,name,provider_id,intelligence_level,source_type,is_active,is_multimodal,api_format)
        VALUES(1,'fallback',1,0,'offline',1,0,'offline'),(2,'override',2,0,'offline',1,0,'offline');"
    ).unwrap();
    let micro = Duration::microseconds(1);
    for (id, instant, format, model, provider) in [
        (1, lo, SECONDS, Some(1), None),
        (2, lo, MICROS, Some(1), Some("")),
        (3, lo + micro, MICROS, Some(2), Some("picked")),
        (4, hi - micro, MICROS, Some(1), Some("other")),
        (5, hi, SECONDS, Some(1), Some("picked")),
        (6, hi, MICROS, Some(1), Some("picked")),
        (7, lo + Duration::hours(12), SECONDS, None, Some("picked")),
        (8, lo - micro, MICROS, Some(1), Some("picked")),
        (9, hi + micro, MICROS, Some(1), Some("picked")),
    ] {
        let text = instant.format(format).to_string();
        assert_eq!(text.len(), if format == SECONDS { 19 } else { 26 });
        c.execute(
            "INSERT INTO usage_records(id,model_id,provider_name,prompt_tokens,completion_tokens,first_token_ms,gen_ms,created_at)
             VALUES (?1,?2,?3,?1*10,100+?1*7,?1*11,100+?1*150,?4)",
            params![id, model, provider, text],
        ).unwrap();
    }
    c
}

fn ids(result: &V) -> Vec<i64> {
    result["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_i64().unwrap())
        .collect()
}

fn all_summary() -> V {
    // 619 tokens / 3.05 s = 203.0; avg_first_token_ms 保留一位小数 (187 / 5 = 37.4)。
    json!({"avg_first_token_ms":37.4,"avg_speed":203.0,"speed_calls":5})
}

#[test]
fn real_local_bounds_apply_to_records_aggregate_and_stats_perf() {
    let ask = query("/api/usage/records", "", "1", "20");
    let day = parse_date(DAY).unwrap();
    let local_utc = |d: NaiveDate| {
        Local
            .from_local_datetime(&d.and_time(chrono::NaiveTime::MIN))
            .earliest()
            .unwrap()
            .naive_utc()
    };
    let (lo, hi) = (local_utc(day), local_utc(day.succ_opt().unwrap()));
    let r = Range::parse(&ask).unwrap();
    assert_eq!(
        (r.lo.as_str(), r.hi.as_str()),
        (lo.to_string().as_str(), hi.to_string().as_str())
    );
    assert_eq!((r.lo.len(), r.hi.len()), (19, 19));
    let c = fixture(lo, hi);
    let unfiltered = handle(&c, &ask).unwrap();
    assert_eq!(ids(&unfiltered), [4, 7, 3, 2, 1]);
    assert_eq!(unfiltered["total"], 5);
    assert_eq!(unfiltered["summary"], all_summary());
    let v = handle(&c, &query("/api/usage/stats", "", "1", "20")).unwrap();
    assert_eq!(
        v["total"],
        json!({"calls":5,"prompt":170,"completion":619,"total":789,"reasoning":0,"cached":0})
    );
    assert_eq!(v["perf"], all_summary());
    assert_eq!(v["daily"], json!([{"date":DAY,"calls":5,"tokens":789}]));
    assert_eq!(v["hourly"].as_array().unwrap().len(), 24);
    let second = handle(&c, &query("/api/usage/records", "", "2", "2")).unwrap();
    assert_eq!(ids(&second), [3, 2]);
    assert_eq!(second["summary"], all_summary());

    // Stored names beat catalogue names; empty/NULL fall back to model id.
    for catalogue_large in [false, true] {
        if catalogue_large {
            c.execute_batch("WITH RECURSIVE n(id) AS (VALUES(3) UNION ALL SELECT id+1 FROM n WHERE id<257)
                INSERT INTO models(id,name,provider_id,intelligence_level,source_type,is_active,is_multimodal,api_format)
                SELECT id, 'filler-'||id, 2, 0, 'offline', 0, 0, 'offline' FROM n;").unwrap();
        }
        assert_eq!(
            provider_predicate(&c, true).unwrap(),
            if catalogue_large {
                PROVIDER_BY_ID
            } else {
                PROVIDER
            }
        );
        let filtered = handle(&c, &query("/api/usage/records", "picked", "1", "20")).unwrap();
        let stat = handle(&c, &query("/api/usage/stats", "picked", "1", "20")).unwrap();
        assert_eq!(ids(&filtered), [7, 3, 2, 1]);
        assert_eq!(filtered["total"], 4);
        assert_eq!(
            filtered["summary"],
            json!({"avg_first_token_ms":35.8,"avg_speed":208.9,"speed_calls":4})
        );
        assert_eq!(stat["total"]["calls"], 4);
        assert_eq!(stat["total"]["total"], 621);
        assert_eq!(stat["perf"], filtered["summary"]);
    }
}

#[test]
fn fixed_offset_oracle_for_utc_utc_plus_eight_and_dst_length_windows() {
    // Independently supplied endpoints, not a change to host zone or its tzdata.
    for (start, end, hours) in [
        ("2026-12-17T00:00:00+00:00", "2026-12-18T00:00:00+00:00", 24),
        ("2026-12-17T00:00:00+08:00", "2026-12-18T00:00:00+08:00", 24),
        ("2026-03-08T00:00:00-05:00", "2026-03-09T00:00:00-04:00", 23),
        ("2026-11-01T00:00:00-04:00", "2026-11-02T00:00:00-05:00", 25),
    ] {
        let a = chrono::DateTime::parse_from_rfc3339(start).unwrap();
        let b = chrono::DateTime::parse_from_rfc3339(end).unwrap();
        assert_eq!(a.date_naive().succ_opt().unwrap(), b.date_naive());
        let (lo, hi) = (a.naive_utc(), b.naive_utc());
        assert_eq!(hi - lo, Duration::hours(hours));
        let c = fixture(lo, hi);
        let r = Range {
            first: a.date_naive(),
            last: a.date_naive(),
            today: b.date_naive(),
            lo: lo.format(SECONDS).to_string(),
            hi: hi.format(SECONDS).to_string(),
            provider: None,
        };
        let v = records(&c, &query("/api/usage/records", "", "1", "20"), &r).unwrap();
        assert_eq!(ids(&v), [4, 7, 3, 2, 1], "{start} .. {end}");
        assert_eq!(v["total"], 5);
        assert_eq!(v["summary"], all_summary());
    }
}

#[test]
fn both_records_reads_keep_the_created_at_index_range() {
    let r = Range::parse(&query("/api/usage/records", "", "1", "20")).unwrap();
    let c = fixture(stamp(&r.lo).unwrap(), stamp(&r.hi).unwrap());
    for (projection, order) in [
        ("count(*),sum(u.completion_tokens)", ""),
        (
            "u.id",
            "ORDER BY u.created_at DESC,u.id DESC LIMIT 20 OFFSET 0",
        ),
    ] {
        let sql =
            format!("EXPLAIN QUERY PLAN SELECT {projection} FROM usage_records u {PERIOD} {order}");
        let plan: Vec<String> = c
            .prepare(&sql)
            .unwrap()
            .query_map(params![r.lo, r.hi], |row| row.get(3))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(
            plan.iter().any(|detail| detail.starts_with("SEARCH")
                && detail.contains("ix_usage_records_created_at")
                && detail.contains("created_at>? AND created_at<?")),
            "{plan:?}"
        );
    }
}
