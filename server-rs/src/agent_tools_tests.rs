use super::*;
#[test]
fn readonly_mode_denies_write_tools() {
    let dir = tempfile::tempdir().unwrap();
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions(id INTEGER PRIMARY KEY,permission_mode TEXT,approval_mode TEXT);
         CREATE TABLE exec_policy_rules(id INTEGER PRIMARY KEY,session_id INTEGER,command_pattern TEXT,decision TEXT,justification TEXT,tool_name TEXT);
         INSERT INTO sessions VALUES(1,'readonly','full');",
    )
    .unwrap();
    let ro = ToolContext {
        sid: 1,
        tid: 1,
        project_id: 1,
        workspace: dir.path().to_path_buf(),
        mode: "readonly".into(),
    };
    assert_eq!(evaluate_policy(&conn,&ro,"fs_read",&json!({"path":"src/.env"})).unwrap(),PolicyVerdict::Deny);
    assert_eq!(evaluate_policy(&conn, &ro, "fs_read", &json!({"path":"a"})).unwrap(), PolicyVerdict::Allow);
    assert_eq!(evaluate_policy(&conn, &ro, "fs_write", &json!({"path":"a"})).unwrap(), PolicyVerdict::Deny);
    assert_eq!(evaluate_policy(&conn, &ro, "terminal_exec", &json!({"command":"ls"})).unwrap(), PolicyVerdict::Deny);
}
#[test]
fn remember_rule_persists_and_allows_subsequent_calls() {
    let dir = tempfile::tempdir().unwrap();
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions(id INTEGER PRIMARY KEY,permission_mode TEXT,approval_mode TEXT);
         CREATE TABLE exec_policy_rules(id INTEGER PRIMARY KEY,session_id INTEGER,command_pattern TEXT,decision TEXT,justification TEXT,tool_name TEXT);
         INSERT INTO sessions VALUES(1,'agent','ask');",
    )
    .unwrap();
    let ctx = ToolContext {
        sid: 1,
        tid: 1,
        project_id: 1,
        workspace: dir.path().to_path_buf(),
        mode: "agent".into(),
    };
    assert_eq!(evaluate_policy(&conn, &ctx, "terminal_exec", &json!({"command":"echo hi"})).unwrap(), PolicyVerdict::Ask);
    conn.execute("UPDATE sessions SET approval_mode='full' WHERE id=1", []).unwrap();
    assert_eq!(evaluate_policy(&conn, &ctx, "terminal_exec", &json!({"command":"echo hi"})).unwrap(), PolicyVerdict::Allow);
    conn.execute("UPDATE sessions SET approval_mode='ask' WHERE id=1", []).unwrap();
    conn.execute_batch("CREATE TRIGGER skip_rule BEFORE INSERT ON exec_policy_rules BEGIN SELECT RAISE(IGNORE); END;").unwrap();
    assert!(remember_rule(&conn, 1, "terminal_exec", "echo *", "allow", false).is_err());
    conn.execute_batch("DROP TRIGGER skip_rule").unwrap();
    remember_rule(&conn, 1, "terminal_exec", "echo *", "allow", false).unwrap();
    assert_eq!(evaluate_policy(&conn, &ctx, "terminal_exec", &json!({"command":"echo hi"})).unwrap(), PolicyVerdict::Allow);
}
#[test]
fn workflow_mode_allows_start_and_full_access_without_readonly_block() {
    let dir = tempfile::tempdir().unwrap();
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions(id INTEGER PRIMARY KEY,permission_mode TEXT,approval_mode TEXT);
         CREATE TABLE exec_policy_rules(id INTEGER PRIMARY KEY,session_id INTEGER,command_pattern TEXT,decision TEXT,justification TEXT,tool_name TEXT);
         INSERT INTO sessions VALUES(1,'workflow','full');",
    )
    .unwrap();
    let wf = ToolContext {
        sid: 1, tid: 1, project_id: 1, workspace: dir.path().to_path_buf(), mode: "workflow".into(),
    };
    assert_eq!(evaluate_policy(&conn, &wf, "start_workflow", &json!({"run_id": 66})).unwrap(), PolicyVerdict::Allow);
    assert_eq!(evaluate_policy(&conn, &wf, "resume_workflow", &json!({"run_id": 66})).unwrap(), PolicyVerdict::Allow);
    assert_eq!(evaluate_policy(&conn, &wf, "fs_write", &json!({"path": "a.md"})).unwrap(), PolicyVerdict::Allow);
    conn.execute("UPDATE sessions SET approval_mode='ask' WHERE id=1", []).unwrap();
    assert_eq!(evaluate_policy(&conn, &wf, "start_workflow", &json!({"run_id": 66})).unwrap(), PolicyVerdict::Ask);
    let ro = ToolContext { mode: "readonly".into(), ..wf };
    assert_eq!(evaluate_policy(&conn, &ro, "start_workflow", &json!({"run_id": 66})).unwrap(), PolicyVerdict::Deny);
}
