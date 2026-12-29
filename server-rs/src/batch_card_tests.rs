//! Synthetic JSON byte-equivalence; never reads a user profile or upload.
use super::*;
fn local() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    c.execute_batch(crate::store::BASE).unwrap();
    c.execute_batch(crate::store::INDEXES).unwrap();
    c.execute_batch("INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(1,'idle',0,'default',0,'none',0)").unwrap();
    c
}
fn entry(c: &Connection, raw: &str) {
    c.execute(
        "INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
               VALUES(1,'user','text',?,0,0)",
        [raw],
    )
    .unwrap();
}
#[test]
fn direct_strings_and_fallbacks_match_safe_encoding() {
    let c = local();
    let root = Path::new("synthetic-root");
    let mut expected = Vec::new();
    for (input, plain) in [
        (r#"{"text":"简单🙂"}"#, true),
        (r#"{"text": ""}"#, true),
        (r#"{"text":"quote\"and\\slashes"}"#, false),
        (r#"{"text":"\u00a0"}"#, false),
        (r#"{"text":"\n \r \t"}"#, false),
        (r#"{"text":"one","text":"two"}"#, false),
        (r#"{"text":123}"#, false),
        (r#"{"text":null}"#, false),
        (
            r#"{"text":"end","attachments":[{"path":"doc/foo"}]}"#,
            false,
        ),
        (r#"{"extra":{"text":"nested"},"text":"a"}"#, false),
        (r#"{"text":"a","refs":[{"label":"x"}]}"#, false),
        (r#"{"text":"a","turn_id":1,"status":"cancelled"}"#, false),
        (r#"{"text":["a"]}"#, false),
        ("[]", false),
        ("null", false),
    ] {
        assert_eq!(plain_message(input.as_bytes()).is_some(), plain, "{input}");
        entry(&c, input);
        let mut value = serde_json::from_str::<V>(input).unwrap();
        enrich(&mut value, root);
        expected.push(value);
    }
    let bytes = Batch::capture(&c, 1, None)
        .unwrap()
        .encode(Some(root))
        .unwrap();
    let rows = serde_json::from_slice::<Vec<V>>(&bytes).unwrap();
    assert_eq!(rows.len(), expected.len());
    for (index, (row, value)) in rows.iter().zip(expected).enumerate() {
        assert_eq!(row["id"], index as i64 + 1);
        assert_eq!(row["content"], value);
    }
}
#[test]
fn invalid_or_untrusted_fragments_do_not_escape_the_encoder() {
    for value in [
        r#"{"text":"x","missing":}"#,
        r#"{"text":"x""z"}"#,
        r#"{"text":bad}"#,
        r#"{"text":"x"} {"text":"y"}"#,
        "{\"text\":\"a\u{0001}\"}",
    ] {
        assert_eq!(plain_message(value.as_bytes()), None);
        let c = local();
        entry(&c, value);
        assert_eq!(
            Batch::capture(&c, 1, None)
                .unwrap()
                .encode(None)
                .unwrap_err()
                .0,
            500
        );
    }
    assert_eq!(plain_message(b"{\"text\":\"\xff\"}"), None);
}
