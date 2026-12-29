//! plan-align23-1 使用独立临时项目核对磁盘状态、消息修订、冲突和数据库失败补偿。
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};

fn fixture() -> (tempfile::TempDir, Connection, Selection) {
    let dir = tempfile::tempdir().unwrap();
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch(BASE).unwrap();
    c.execute(
        "INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
        VALUES(1,'合成项目',?,0,0,0,0)",
        [dir.path().to_str().unwrap()],
    )
    .unwrap();
    c.execute_batch(r#"INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(1,1,'合成会话','active',0,'agent',123,'none',0);
      INSERT INTO turns(id,session_id,user_message_id,status,token_usage) VALUES(2,1,11,'completed',0),(3,1,12,'completed',0);
      INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
        VALUES(11,1,2,'user','text','{"text":"恢复我","refs":[{"kind":"file","value":"a.txt"}]}',0,0),
        (12,1,3,'user','text','{"text":"后续"}',0,0);
      INSERT INTO turn_snapshots(session_id,turn_id,user_message_id,file_list,new_files,rolled_back)
        VALUES(1,2,11,'["a.txt"]','[]',0),(1,3,12,'["a.txt"]','["b.txt"]',0);"#).unwrap();
    for (tid, path, old, new) in [
        (2, "a.txt", Some("原文"), "中间"),
        (3, "a.txt", Some("中间"), "最新"),
        (3, "b.txt", None, "新文件"),
    ] {
        c.execute("INSERT INTO rollback_writes(session_id,turn_id,tool,path,old_content,new_content,binary,op,before_hash,after_hash,diff_before,diff_after)
             VALUES(1,?,'fs_write',?,?,?,0,?,?,?,?,?)",params![tid,path,old,new,if old.is_some(){"modify"}else{"create"},
             old.map(|s|sha(s.as_bytes())),sha(new.as_bytes()),old.map(|s|format!("chatcoder:raw-preimage:v1:{}",STANDARD.encode(s.as_bytes()))),old.map(|_|"chatcoder:raw-preimage:v1")]).unwrap();
        fs::write(dir.path().join(path), new).unwrap();
    }
    let sel = select(undo::read(&c, 2).unwrap()).unwrap();
    (dir, c, sel)
}
fn stage(dir: &tempfile::TempDir, s: &Selection, allow: bool) -> Result<Batch> {
    prepare_at_root(
        s,
        allow,
        FirstWrite::new(Supervisor::default()),
        dir.path().canonicalize().unwrap(),
    )
    .map(|v| v.0)
}
#[test]
fn restores_chain_deletes_new_file_and_undoes_history_together() {
    let (dir, mut c, sel) = fixture();
    let mut batch = stage(&dir, &sel, false).unwrap();
    let tx = c.transaction().unwrap();
    let (_, reply) = commit(&tx, &sel, &batch, true, &Supervisor::default()).unwrap();
    tx.commit().unwrap();
    batch.observe_commit();
    assert!(batch.finish());
    assert_eq!(reply["user_message"], "恢复我");
    assert_eq!(reply["user_refs"][0]["value"], "a.txt");
    assert_eq!(reply["rolled_back_msgs"], 2);
    assert_eq!(reply["file_recovery"]["restored"], 1);
    assert_eq!(reply["file_recovery"]["deleted"], 1);
    assert_eq!(
        fs::read_to_string(dir.path().join("a.txt")).unwrap(),
        "原文"
    );
    assert!(!dir.path().join("b.txt").exists());
    assert!(undo::read(&c, 2).is_err());
    assert_eq!(
        c.query_row(
            "SELECT count(*) FROM turns WHERE status='rolled_back'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
    assert_eq!(
        c.query_row("SELECT message_revision FROM sessions", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}
#[test]
fn exact_byte_before_image_restores_encoding_and_mixed_newlines() {
    let (dir, c, _) = fixture();
    let original = b"\xef\xbb\xbfhello\r\nworld\n";
    c.execute("UPDATE rollback_writes SET old_content='hello\nworld\n',before_hash=?,diff_before=?,diff_after='chatcoder:raw-preimage:v1' WHERE turn_id=2 AND path='a.txt'",
        params![sha(original), format!("chatcoder:raw-preimage:v1:{}",STANDARD.encode(original))]).unwrap();
    let sel = select(undo::read(&c, 2).unwrap()).unwrap();
    let mut batch = stage(&dir, &sel, false).unwrap();
    batch.observe_commit();
    assert!(batch.finish());
    assert_eq!(fs::read(dir.path().join("a.txt")).unwrap(), original);
}
#[test]
fn legacy_text_only_preimage_is_never_guessed() {
    let (dir, c, _) = fixture();
    c.execute("UPDATE rollback_writes SET diff_before=NULL,diff_after=NULL WHERE turn_id=2 AND path='a.txt'", []).unwrap();
    let sel = select(undo::read(&c, 2).unwrap()).unwrap();
    assert!(stage(&dir, &sel, false).is_err());
    let prior = undo::preview(sel.plan.clone()).unwrap();
    assert!(prior["conflicts"].as_array().unwrap().iter().any(|x|x["path"]=="a.txt"));
    assert_eq!(fs::read_to_string(dir.path().join("a.txt")).unwrap(), "最新");
    assert!(dir.path().join("b.txt").exists());
}
#[test]
fn failed_history_commit_restores_all_files_and_messages() {
    let (dir, mut c, sel) = fixture();
    c.execute_batch("CREATE TRIGGER abort_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
    let mut batch = stage(&dir, &sel, false).unwrap();
    let tx = c.transaction().unwrap();
    assert!(commit(&tx, &sel, &batch, true, &Supervisor::default()).is_err());
    tx.rollback().unwrap();
    assert!(batch.finish());
    assert_eq!(
        fs::read_to_string(dir.path().join("a.txt")).unwrap(),
        "最新"
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("b.txt")).unwrap(),
        "新文件"
    );
    confirm(&c, &sel).unwrap();
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}
#[test]
fn manual_changes_are_preserved_even_when_partial_is_permitted() {
    let (dir, mut c, sel) = fixture();
    fs::write(dir.path().join("a.txt"), "手工编辑").unwrap();
    assert!(stage(&dir, &sel, false).is_err());
    assert!(dir.path().join("b.txt").exists());
    let mut batch = stage(&dir, &sel, true).unwrap();
    let tx = c.transaction().unwrap();
    let (_, reply) = commit(&tx, &sel, &batch, true, &Supervisor::default()).unwrap();
    tx.commit().unwrap();
    batch.observe_commit();
    assert!(batch.finish());
    assert_eq!(reply["file_recovery"]["conflicts"], json!(["a.txt"]));
    assert_eq!(
        fs::read_to_string(dir.path().join("a.txt")).unwrap(),
        "手工编辑"
    );
    assert!(!dir.path().join("b.txt").exists());
}
