#[cfg(test)]
mod generation_writer_ownership_tests {
    use super::*;

    fn fixture(plan_status: Option<&str>) -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch(r#"
          INSERT INTO sessions(id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
          VALUES(1,'synthetic','active',0,'read',0,'none',0),(2,'neighbor','active',0,'read',0,'none',0);
          INSERT INTO turns(id,session_id,status,token_usage) VALUES(3,1,'running',0),(4,2,'running',0);
          INSERT INTO agents(id,session_id,turn_id,kind,name,status)
          VALUES(5,1,3,'main','Synthetic main','running'),
                (6,1,3,'sub','Synthetic sibling','running'),
                (7,2,4,'main','Synthetic neighbor','running');
          INSERT INTO tasks(id,session_id,turn_id,agent_id,kind,title,status,is_hidden,priority,token_usage)
          VALUES(8,1,3,5,'request','Synthetic request','running',0,0,0),
                (9,1,3,6,'step','Synthetic sibling step','running',0,0,0);
        "#).unwrap();
        if let Some(plan_status) = plan_status {
            c.execute("UPDATE turns SET plan_status=? WHERE id=3", [plan_status]).unwrap();
        }
        c
    }

    fn job(purpose: plan::Purpose) -> Job {
        // No catalog row is needed for ownership. Usage may still record the
        // chosen model after its catalog entry has changed or been removed.
        Job {
            sid: 1, tid: 3, aid: 5, mid: 101, format: Format::Chat, binding: None, ta3: None, external: None,
            model: "fixture-text".into(), provider: "offline".into(),
            scheduled: None, purpose, plan_dir: None, agent_ctx: None, capture_view_order: false, history_rows:0, history_ids: Vec::new(),
        }
    }

    fn tx<T>(c: &Connection, act: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let tx = c.unchecked_transaction()?;
        let result = act(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    fn state(c: &Connection) -> V {
        json!({
            "turns": rows(c, "SELECT * FROM turns ORDER BY id", []).unwrap(),
            "agents": rows(c, "SELECT * FROM agents ORDER BY id", []).unwrap(),
            "tasks": rows(c, "SELECT * FROM tasks ORDER BY id", []).unwrap(),
            "sessions": rows(c, "SELECT * FROM sessions ORDER BY id", []).unwrap(),
            "messages": rows(c, "SELECT * FROM messages ORDER BY id", []).unwrap(),
            "usage": rows(c, "SELECT * FROM usage_records ORDER BY id", []).unwrap(),
            "audit": rows(c, "SELECT * FROM audit_logs ORDER BY id", []).unwrap(),
        })
    }

    #[test]
    fn incomplete_intake_never_falls_through_to_an_old_rowid() {
        let c = fixture(None);
        c.execute_batch("INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(14,2,4,'user','text','{}',0,0);").unwrap();
        let initial = state(&c);
        for (table, op, when) in [
            ("messages", "INSERT", "NEW.session_id=1"),
            ("turns", "INSERT", "NEW.session_id=1"),
            ("messages", "UPDATE", "NEW.session_id=1"),
            ("agents", "UPDATE", "NEW.session_id=1"),
        ] {
            let err = tx(&c, |c| {
                c.execute_batch(&format!("CREATE TEMP TRIGGER fixture_ignore BEFORE {op} ON main.{table}
                    WHEN {when} BEGIN SELECT RAISE(IGNORE); END;"))?;
                let (tid,user) = claim_user_turn(c, 1, &json!({"text":"new text only"}))?;
                claim_main(c,1,tid,99)?;
                intake_user(c,1,tid,user,true)
            }).unwrap_err();
            assert_eq!(err.0.as_u16(), 409);
            assert_eq!(state(&c), initial);
        }
    }

    fn content() -> Reply {
        let mut r = Reply::start(Format::Chat);
        r.text = "synthetic output; no provider called".into();
        r.thinking = "synthetic reasoning".into();
        r.usage = json!({"prompt_tokens":3, "completion_tokens":7});
        r
    }

    #[test]
    fn interleaved_steps_are_saved_once_in_stream_order(){
        let c=fixture(None);
        let mut r=content();
        r.text="查找🛠结果".into();
        r.thinking="第一步第二步".into();
        for (kind,body) in [("thinking",json!({"text":"第一步"})),("text",json!({"text":"查找🛠"})),
            ("tool_call",json!({"tool":"fs_read","call_key":"k"})),("tool_result",json!({"tool":"fs_read","call_key":"k","ok":true}))]{
            r.dialogue.notes.push(crate::questions::Note{kind,body});
        }
        tx(&c,|db|save(db,&job(plan::Purpose::Chat),&r,"completed",None,5,None)).unwrap();
        let lines=rows(&c,"SELECT msg_type,json_extract(content,'$.text') AS body FROM messages WHERE turn_id=3 ORDER BY id",[]).unwrap();
        assert_eq!(lines.len(),6);
        assert_eq!(lines[1]["body"],"查找🛠");
        assert_eq!(lines[2]["msg_type"],"tool_call");
        assert_eq!(lines[3]["msg_type"],"tool_result");
        assert_eq!(lines[4]["body"],"第二步");
        assert_eq!(lines[5]["body"],"结果");
    }

    #[test]
    fn in_turn_archive_survives_cancelled_ack_and_never_replays_original_tools(){
        use crate::agent_compact::{live,llm::{Archive,persist_checkpoint}};
        let c=fixture(None);
        let mut r=witnessed_reply();
        let mut map=Vec::new();
        live::track_step(&mut map,&r.dialogue.notes,0,1,0);
        let pending=live::Pending::prepare(Some(&mut r),true);
        tx(&c,|db|{
            assert_eq!(pending.flush(db,1,3,5,&mut map)?.len(),4);
            let ids:Vec<_>=map.into_iter().flatten().collect();
            let archive=Archive{count:pending.len(),batch:pending.batch,..Default::default()};
            let checkpoint=persist_checkpoint(db,1,3,"pressure","本轮摘要",&ids,9000,7400,1600,true,&archive)?.unwrap();
            assert_eq!(checkpoint["content"]["shadowed_ids"],json!([1,2,3,4]));
            Ok(())
        }).unwrap();
        assert_eq!(r.compact_note_count,0);
        let saved=tx(&c,|db|save(db,&job(plan::Purpose::Chat),&r,"cancelled",None,5,None)).unwrap();
        assert_eq!(saved.len(),2);
        assert_eq!(saved[0]["content"]["text"],"后想");
        assert_eq!(saved[1]["content"]["text"],"终🦉末");
        let replay=agent_history::load_with_ids(&c,1,100000,None).unwrap();
        assert_eq!(replay.len(),2);
        assert_eq!(replay[0].0["content"],"本轮摘要");
        assert_eq!(replay[1].0["content"],"终🦉末");
        assert_eq!(c.query_row("SELECT count(*) FROM compaction_entries",[],|r|r.get::<_,i64>(0)).unwrap(),4);
    }

    fn witnessed_reply() -> Reply {
        let mut reply = Reply::start(Format::Chat);
        reply.enable_view_order();
        let feed = crate::wire::Feed {
            room: None, hub: crate::ws::Hub::default(), session: 1, agent: 5, started: Instant::now(),
        };
        let add = |reply: &mut Reply, key: &str, text: &str| {
            reply.apply_decoded_value(json!({"choices":[{"delta":{(key):text}}]}), &feed).unwrap();
        };
        add(&mut reply, "content", "甲🧪");
        add(&mut reply, "reasoning_content", "前想");
        add(&mut reply, "content", "乙");
        reply.seal_view_step(0, 0);
        for (kind,body) in [("thinking",json!({"text":"前想"})),("text",json!({"text":"甲🧪乙"})),
            ("tool_call",json!({"tool":"fs_read","call_key":"k"})),("tool_result",json!({"tool":"fs_read","call_key":"k","ok":true}))]
        {
            reply.dialogue.notes.push(crate::questions::Note{kind,body});
        }
        add(&mut reply, "content", "终🦉");
        add(&mut reply, "reasoning_content", "后想");
        add(&mut reply, "content", "末");
        reply.usage = json!({"prompt_tokens":3, "completion_tokens":7});
        reply
    }

    #[test]
    fn witnessed_step_and_failure_tail_keep_canonical_rows_and_exact_thought_ids() {
        let c = fixture(None);
        let mut j = job(plan::Purpose::Chat);
        j.capture_view_order = true;
        let saved = tx(&c, |db| save(db, &j, &witnessed_reply(), "failed", Some("synthetic failure"), 5, None)).unwrap();
        assert_eq!(saved.iter().map(|m|m["msg_type"].as_str().unwrap()).collect::<Vec<_>>(),
            ["thinking","text","tool_call","tool_result","thinking","text","error"]);
        let expected = json!([["text",3],["thinking",2],["text",4]]);
        for (thought,text,raw_h,raw_t) in [(0,1,"前想","甲🧪乙"),(4,5,"后想","终🦉末")] {
            assert_eq!(saved[thought]["content"],json!({"text":raw_h}));
            assert_eq!(saved[text]["content"]["text"],raw_t);
            assert_eq!(saved[text]["content"]["view_order"]["thinking_message_id"],saved[thought]["id"]);
            assert_eq!(saved[text]["content"]["view_order"]["runs"],expected);
            assert_eq!(saved[text]["content"]["view_order"]["v"],1);
            assert_eq!(saved[text]["session_id"],1);
            assert_eq!(saved[text]["turn_id"],3);
            assert_eq!(saved[text]["sender_id"],5);
            assert_eq!(saved[text]["thread_id"],V::Null);
        }
        assert_eq!(saved[1]["token_usage"],0);
        assert_eq!(saved[5]["token_usage"],7);
        assert_eq!(saved[6]["content"],json!({"text":"synthetic failure"}));
        // plan-align23-2 历史错误卡仅归本轮主代理，不能混入正文、别的线程或重复计费。
        assert_eq!(saved[6]["sender_type"], "agent");
        assert_eq!(saved[6]["sender_id"], j.aid);
        assert_eq!(saved[6]["session_id"], j.sid);
        assert_eq!(saved[6]["turn_id"], j.tid);
        assert!(saved[6]["thread_id"].is_null());
        assert_eq!(saved[6]["token_usage"], 0);
        assert_eq!(state(&c)["turns"][0]["status"], "failed");
        assert_eq!(saved[2]["content"]["call_key"],saved[3]["content"]["call_key"]);
    }

    #[test]
    fn refused_witnessed_pair_leaves_no_archive_before_owned_fallback() {
        let c = fixture(None);
        let prior = state(&c);
        let mut j = job(plan::Purpose::Chat);
        j.capture_view_order = true;
        let reply = witnessed_reply();
        let rejected = tx(&c, |db| {
            db.execute_batch("CREATE TEMP TRIGGER fixture_ignore_view BEFORE INSERT ON main.messages
                WHEN NEW.session_id=1 AND json_extract(NEW.content,'$.text')='终🦉末'
                BEGIN SELECT RAISE(IGNORE); END;")?;
            save(db, &j, &reply, "failed", Some("synthetic failure"), 5, None)
        }).unwrap_err();
        assert_eq!(rejected.0.as_u16(),409);
        assert_eq!(state(&c),prior);
        tx(&c, |db| SaveOwner::from_job(&j).fallback(db)).unwrap();
        let fallback = state(&c);
        assert_eq!(fallback["turns"][0]["status"],"interrupted");
        assert_eq!(fallback["messages"],json!([]));
    }

    #[test]
    fn primary_chat_and_plan_keep_the_owned_terminal_and_normal_payload() {
        let chat = fixture(None);
        chat.execute("UPDATE sessions SET status='archived' WHERE id=1", []).unwrap();
        let messages = tx(&chat, |c| save(c, &job(plan::Purpose::Chat), &content(), "completed", None, 5, None)).unwrap();
        assert_eq!(messages.len(), 2);
        let view = state(&chat);
        assert_eq!(view["turns"][0]["status"], "completed");
        assert_eq!(view["agents"][0]["status"], "idle");
        assert_eq!(view["agents"][1]["status"], "running");
        assert_eq!(view["agents"][2]["status"], "running");
        assert_eq!(view["usage"][0]["model_id"], 101);
        assert_eq!(view["sessions"][0]["status"], "archived");

        for (purpose, before, status, marker, task) in [
            (plan::Purpose::Draft(8), None, "awaiting_confirmation", "proposed", "awaiting_confirmation"),
            (plan::Purpose::Execute(8), Some("confirmed"), "completed", "done", "done"),
        ] {
            let c = fixture(before);
            tx(&c, |c| save(c, &job(purpose), &content(), status, None, 5, Some("fixture-digest"))).unwrap();
            let view = state(&c);
            assert_eq!(view["turns"][0]["status"], status);
            assert_eq!(view["turns"][0]["plan_status"], marker);
            assert_eq!(view["tasks"][0]["status"], task);
            assert_eq!(view["tasks"][1]["status"], "running");
        }
    }

    #[test]
    fn fallback_commits_only_its_own_turn_main_and_optional_request() {
        for (purpose, marker, status, task) in [
            (plan::Purpose::Chat, None, "interrupted", "running"),
            (plan::Purpose::Draft(8), None, "failed", "failed"),
            (plan::Purpose::Execute(8), Some("confirmed"), "failed", "failed"),
        ] {
            let c = fixture(marker);
            tx(&c, |c| SaveOwner::from_job(&job(purpose)).fallback(c)).unwrap();
            let view = state(&c);
            assert_eq!(view["turns"][0]["status"], status);
            assert_eq!(view["turns"][1]["status"], "running");
            assert_eq!(view["agents"][0]["status"], "idle");
            assert_eq!(view["agents"][1]["status"], "running");
            assert_eq!(view["agents"][2]["status"], "running");
            assert_eq!(view["tasks"][0]["status"], task);
            assert_eq!(view["tasks"][1]["status"], "running");
            assert_eq!(view["messages"].as_array().unwrap().len(), 0);
        }
    }

    #[test]
    fn wrong_or_retired_owner_never_writes_primary_or_fallback() {
        for corruption in [
            "UPDATE turns SET session_id=2 WHERE id=3",
            "UPDATE turns SET inherited=1 WHERE id=3",
            "UPDATE turns SET status='completed' WHERE id=3",
            "UPDATE agents SET session_id=2 WHERE id=5",
            "UPDATE agents SET turn_id=4 WHERE id=5",
            "UPDATE agents SET kind='sub' WHERE id=5",
            "UPDATE agents SET status='idle' WHERE id=5",
            "UPDATE tasks SET session_id=2 WHERE id=8",
            "UPDATE tasks SET turn_id=4 WHERE id=8",
            "UPDATE tasks SET agent_id=6 WHERE id=8",
            "UPDATE tasks SET kind='step' WHERE id=8",
            "UPDATE tasks SET status='done' WHERE id=8",
        ] {
            let c = fixture(Some("confirmed"));
            c.execute(corruption, []).unwrap();
            let before = state(&c);
            let j = job(plan::Purpose::Execute(8));
            assert_eq!(tx(&c, |conn| save(conn, &j, &content(), "completed", None, 5, None)).unwrap_err().0.as_u16(), 409);
            assert_eq!(tx(&c, |conn| SaveOwner::from_job(&j).fallback(conn)).unwrap_err().0.as_u16(), 409);
            assert_eq!(state(&c), before, "{corruption}");
        }
    }

    #[test]
    fn draft_and_execute_do_not_borrow_the_same_running_tuple_of_a_different_phase() {
        for (actual, stale_purpose) in [
            (Some("confirmed"), plan::Purpose::Draft(8)),
            (None, plan::Purpose::Execute(8)),
        ] {
            let c = fixture(actual);
            let before = state(&c);
            let j = job(stale_purpose);
            assert!(tx(&c, |c| save(c, &j, &content(), "completed", None, 5, None)).is_err());
            assert!(tx(&c, |c| SaveOwner::from_job(&j).fallback(c)).is_err());
            assert_eq!(state(&c), before);
        }
        // Same live Chat identity must remain valid even with historical marker.
        let chat = fixture(Some("uninterpreted-history"));
        tx(&chat, |c| SaveOwner::from_job(&job(plan::Purpose::Chat)).fallback(c)).unwrap();
        assert_eq!(state(&chat)["turns"][0]["status"], "interrupted");
    }

    #[test]
    fn ignored_mandatory_inserts_never_return_an_earlier_messages_rowid() {
        use crate::questions::Note;
        for (table, predicate, purpose, terminal, error) in [
            ("messages", "NEW.msg_type='fixture_note'", plan::Purpose::Chat, "completed", None),
            ("messages", "NEW.msg_type='thinking'", plan::Purpose::Chat, "completed", None),
            ("messages", "NEW.msg_type='text' AND NEW.sender_type='agent'", plan::Purpose::Chat, "completed", None),
            ("messages", "NEW.msg_type='error' AND NEW.sender_type='agent' AND NEW.sender_id=5 AND NEW.session_id=1 AND NEW.turn_id=3", plan::Purpose::Chat, "failed", Some("fixture")),
            ("usage_records", "1", plan::Purpose::Chat, "completed", None),
            ("audit_logs", "NEW.action='native.plan.proposed'", plan::Purpose::Draft(8), "awaiting_confirmation", None),
            ("messages", "NEW.msg_type='plan'", plan::Purpose::Draft(8), "awaiting_confirmation", None),
        ] {
            let c = fixture(None);
            c.execute(
                "INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
                 VALUES(99,2,4,'user','text','{}',0,0)", [],
            ).unwrap();
            c.execute_batch(&format!(
                "CREATE TRIGGER fixture_ignore BEFORE INSERT ON {table} WHEN {predicate}
                 BEGIN SELECT RAISE(IGNORE); END;"
            )).unwrap();
            let before = state(&c);
            let mut reply = content();
            reply.dialogue.notes.push(Note { kind: "fixture_note", body: json!({"fixture":true}) });
            let result = tx(&c, |conn| save(conn, &job(purpose), &reply, terminal, error, 5, Some("fixture-digest")));
            assert!(result.is_err(), "{table} {predicate}");
            assert_eq!(state(&c), before, "{table} {predicate}");
        }
    }

    #[test]
    fn new_message_readback_must_still_belong_to_the_writer_session_and_turn() {
        for assignment in ["session_id=2,turn_id=4", "turn_id=4"] {
            let c = fixture(None);
            c.execute_batch(&format!(
                "CREATE TRIGGER fixture_redirect AFTER INSERT ON messages WHEN NEW.msg_type='thinking'
                 BEGIN UPDATE messages SET {assignment} WHERE id=NEW.id; END;"
            )).unwrap();
            let before = state(&c);
            assert!(tx(&c, |conn| save(conn, &job(plan::Purpose::Chat), &content(), "completed", None, 5, None)).is_err());
            assert_eq!(state(&c), before);
        }
    }

    #[test]
    fn zero_row_or_sql_error_rolls_back_all_prior_result_writes() {
        for lexeme in ["IGNORE", "ABORT,'fixture write refused'"] {
            let c = fixture(Some("confirmed"));
            c.execute_batch(&format!(
                "CREATE TRIGGER fixture_fail BEFORE UPDATE OF status ON agents
                 WHEN OLD.id=5 AND NEW.status='idle' BEGIN SELECT RAISE({lexeme}); END;"
            )).unwrap();
            let before = state(&c);
            let j = job(plan::Purpose::Execute(8));
            assert!(tx(&c, |conn| save(conn, &j, &content(), "completed", None, 5, None)).is_err());
            assert_eq!(state(&c), before);
            assert!(tx(&c, |conn| SaveOwner::from_job(&j).fallback(conn)).is_err());
            assert_eq!(state(&c), before);
        }
    }
}
