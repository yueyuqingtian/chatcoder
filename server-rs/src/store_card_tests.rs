//! Storage projection contract, using only isolated in-memory SQLite.
use super::*;

#[test]
fn projections_keep_numeric_json_and_duplicate_column_semantics() {
    let db = Connection::open_in_memory().unwrap();
    let result = rows(
        &db,
        r#"SELECT -7 AS "enabled#bool", NULL AS "missing#json",
        0 AS "disabled#bool",1.5 AS weight, '{"note":"雪"}' AS "body#json",
        '1' AS "t#bool", 11 AS "q#json", 'ignored' AS x,
        CAST(X'80' AS TEXT) AS label, 23 AS "y#unknown", 'final' AS x"#,
        [],
    )
    .unwrap();
    let expected = json!({"enabled":true,"missing":null,"disabled":false,"weight":1.5,"body":{"note":"雪"},
        "t":"1","q":11,"x":"final","label":"�","y":23});
    assert_eq!(
        serde_json::to_vec(&result[0]).unwrap(),
        serde_json::to_vec(&expected).unwrap()
    );
}
#[test]
fn malformed_data_and_empty_pages_are_not_confused() {
    let c = Connection::open_in_memory().unwrap();
    let stmt = r#"SELECT ?1 AS "doc#json" WHERE ?2"#;
    assert!(
        rows(&c, stmt, params!["missing", false])
            .unwrap()
            .is_empty()
    );
    let bad = rows(&c, stmt, params!["{", true]).unwrap_err();
    assert_eq!(bad.0, 500);
    assert_eq!(bad.1["message"], "历史记录格式异常");
    let blob = rows(&c, "SELECT X'42' AS raw", []).unwrap_err();
    assert_eq!(blob.0, 500);
    assert_eq!(blob.1["message"], "响应不支持二进制字段");
    for value in ["true", "[]", "123", r#"{"a":"b"}"#] {
        assert_eq!(
            rows(&c, stmt, params![value, true]).unwrap()[0]["doc"],
            serde_json::from_str::<V>(value).unwrap()
        );
    }
}
#[test]
fn dynamic_sqlite_types_do_not_leak_between_rows() {
    let c = Connection::open_in_memory().unwrap();
    let data=rows(&c,r#"SELECT 0 AS "value#bool" UNION ALL SELECT 1 UNION ALL SELECT 0.5 UNION ALL SELECT NULL UNION ALL SELECT 'text'"#,[]).unwrap();
    assert_eq!(
        data,
        vec![
            json!({"value":false}),
            json!({"value":true}),
            json!({"value":0.5}),
            json!({"value":null}),
            json!({"value":"text"})
        ]
    );
}
