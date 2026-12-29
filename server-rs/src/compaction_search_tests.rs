use super::*;

fn fixture(c:&Connection){
    c.execute_batch(r#"CREATE TABLE sessions(id INTEGER PRIMARY KEY,shared_context TEXT);
        CREATE TABLE turns(id INTEGER PRIMARY KEY,status TEXT);
        CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,thread_id INTEGER,sender_type TEXT,msg_type TEXT,content TEXT,deleted INTEGER);
        INSERT INTO sessions VALUES(1,'{"compactions":[{"compaction_id":"a","index":1,"merged":true,"merged_into":"b","shadowed_ids":[1,2,3,4,5]},
        {"compaction_id":"b","index":2,"shadowed_ids":[6,7,8,10]}]}'),(2,'{"compactions":[{"compaction_id":"a","index":1,"shadowed_ids":[3,9]}]}');
        INSERT INTO turns VALUES(1,'completed'),(2,'completed'),(3,'rolled_back');
        INSERT INTO messages VALUES(1,1,1,NULL,'user','text','{"text":"核对中文检索能力"}',0),
        (2,1,1,NULL,'agent','tool_call','{"tool":"fs_read","call_key":"x","args":{"path":"src/核心.rs"}}',0),
        (3,1,1,NULL,'agent','tool_result','{"tool":"fs_read","call_key":"x","output":"读取完成，中文检索处出错：Render_Buffer"}',0),
        (4,1,1,NULL,'agent','text','{"text":"中文检索已删除"}',1),
        (5,1,3,NULL,'agent','text','{"text":"中文检索已撤销"}',0),
        (6,1,2,NULL,'user','text','{"text":"继续检查中文检索与原文"}',0),
        (7,1,2,NULL,'agent','text','{"text":"修复 render_buffer；中文检索结果"}',0),
        (8,1,2,3,'agent','text','{"text":"中文检索子线程"}',0),
        (9,2,1,NULL,'user','text','{"text":"中文检索外部"}',0);"#).unwrap();
    c.execute("INSERT INTO messages VALUES(10,1,2,NULL,'agent','text',?,0)",[json!({"text":"正文🧭".repeat(16000)})]).unwrap();
}

#[test]
fn fts_cross_block_literal_chinese_filters_and_around(){
    let c=Connection::open_in_memory().unwrap();
    fixture(&c);
    index::sync(&c,1,&index::context(&c,1).unwrap()).unwrap();
    let search=|args:V| select(&c,1,Read::Search,&args).unwrap();
    let hits=search(json!({"query":"中文检索","page_size":2,"page":2}));
    assert_eq!(hits["total_matches"],4);
    assert_eq!(hits["total_pages"],2);
    assert_eq!(hits["matches"][0]["message_id"],6);
    assert_eq!(hits["has_more"],false);
    assert_eq!(search(json!({"query":"中文"}))["total"],4);
    assert_eq!(search(json!({"tool":"fs_read","file":"核心.rs","query":"RENDER_BUFFER"}))["total"],1);
    assert_eq!(search(json!({"sender_type":"user","turn_start":2,"query":"检索"}))["total"],1);
    assert_eq!(search(json!({"query":"\"OR*"}))["total"],0);
    let nearby=select(&c,1,Read::View,&json!({"around_id":3,"context_radius":1})).unwrap();
    assert_eq!(nearby["messages"].as_array().unwrap().iter().map(|m|m["id"].as_i64().unwrap()).collect::<Vec<_>>(),[2,3,6]);
    let page=query(&c,1,true,&json!({"message_id":10,"full":true,"char_offset":5,"char_limit":3})).unwrap();
    assert_eq!(page["messages"][0]["text"],"🧭正文");
    assert_eq!(page["messages"][0]["next_char_offset"],8);
    let list=query(&c,1,false,&json!({"include_merged":false})).unwrap();
    assert_eq!(list["total_blocks"],1);
    assert_eq!(list["items"][0]["parent_compaction_id"],"a");
    assert_eq!(query(&c,2,true,&json!({"compaction_id":"a"})).unwrap()["count"],1);
    assert!(query(&c,2,true,&json!({"message_id":3})).is_err());
    c.execute("UPDATE messages SET deleted=1 WHERE id=3",[]).unwrap();
    assert_eq!(search(json!({"query":"render_buffer"}))["total"],1);
    c.execute("UPDATE turns SET status='rolled_back' WHERE id=2",[]).unwrap();
    assert_eq!(search(json!({"query":"render_buffer"}))["total"],0);
}
#[test]
fn readonly_backfill_uses_only_temporary_tables(){
    let tmp=tempfile::NamedTempFile::new().unwrap();
    fixture(&Connection::open(tmp.path()).unwrap());
    let c=Connection::open_with_flags(tmp.path(),rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(query(&c,1,true,&json!({"index":1,"keyword":"中文检索"})).unwrap()["total"],2);
    assert!(!index::exists(&c).unwrap());
}

#[test]
fn offsets_never_expose_redacted_lines_and_removal_updates_the_directory(){
    let c=Connection::open_in_memory().unwrap();
    fixture(&c);
    c.execute("UPDATE messages SET content=? WHERE id=10",[json!({"text":format!(
        "第一行\nAuthorization: Bearer {}查找这个标记\n-----BEGIN PRIVATE KEY-----\n隐藏正文\n-----END PRIVATE KEY-----\n末行","x".repeat(300))})]).unwrap();
    let view=query(&c,1,true,&json!({"message_id":10,"char_offset":30})).unwrap();
    assert!(!view.to_string().contains("隐藏正文"));
    assert_eq!(select(&c,1,Read::Search,&json!({"query":"查找这个标记"})).unwrap()["total"],0);
    let http=select(&c,1,Read::Http,&json!({"message_id":10,"char_offset":250})).unwrap();
    assert!(http["items"][0]["text"].as_str().unwrap().contains("查找这个标记"));
    let ctx=index::context(&c,1).unwrap();
    assert!(index::warm(&c,1,&ctx).unwrap());
    c.execute("UPDATE messages SET deleted=1 WHERE id IN (1,2,3)",[]).unwrap();
    assert!(!index::warm(&c,1,&ctx).unwrap());
    let list=query(&c,1,false,&json!({})).unwrap();
    assert_eq!(list["items"][0]["message_count"],0);
    assert_eq!(list["items"][0]["files_touched"],json!([]));
    assert_eq!(list["items"][0]["topics"],json!([]));
}

#[test]
fn readonly_stale_catalog_rebuilds_only_the_local_view(){
    let tmp=tempfile::NamedTempFile::new().unwrap();
    {
        let c=Connection::open(tmp.path()).unwrap();
        fixture(&c);
        assert_eq!(query(&c,1,true,&json!({"index":1,"keyword":"中文检索"})).unwrap()["total"],2);
        c.execute("UPDATE messages SET deleted=1 WHERE id=3",[]).unwrap();
    }
    let before=std::fs::read(tmp.path()).unwrap();
    let c=Connection::open_with_flags(tmp.path(),rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let ctx=index::context(&c,1).unwrap();
    assert!(!index::warm(&c,1,&ctx).unwrap());
    assert_eq!(query(&c,1,true,&json!({"index":1,"keyword":"中文检索"})).unwrap()["total"],1);
    assert!(index::warm(&c,1,&ctx).unwrap());
    assert_eq!(query(&c,2,true,&json!({"compaction_id":"a"})).unwrap()["count"],1);
    assert_eq!(c.query_row("SELECT count(*) FROM main.compaction_entries WHERE message_id=3",[],|row|row.get::<_,i64>(0)).unwrap(),1);
    assert_eq!(std::fs::read(tmp.path()).unwrap(),before);
}
