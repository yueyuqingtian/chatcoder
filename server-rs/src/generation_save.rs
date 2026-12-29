/// Ownership captured from the Job created in the existing claim transaction.
/// An immutable model selection used by the request is not a database owner
/// mark: changing/deleting models while an accepted request is live is legal.
#[derive(Clone, Copy)]
struct SaveOwner {
    sid: i64,
    tid: i64,
    aid: i64,
    purpose: plan::Purpose,
}
impl SaveOwner {
    fn from_job(job: &Job) -> Self {
        Self { sid: job.sid, tid: job.tid, aid: job.aid, purpose: job.purpose }
    }

    fn stale() -> Fault {
        fail(409, "轮次已由其他操作关闭")
    }

    fn one(changed: usize) -> Result<()> {
        if changed != 1 {
            return Err(Self::stale());
        }
        Ok(())
    }

    fn plan_phase(self) -> &'static str {
        match self.purpose {
            plan::Purpose::Chat => "chat",
            // Draft is only newly created: its nullable marker is unset until
            // after its result commits. Confirmed Execute can run on the very
            // same sid/tid/aid/task, so it must not accept a stale Draft save.
            plan::Purpose::Draft(_) => "draft",
            plan::Purpose::Execute(_) => "confirmed",
        }
    }

    fn require_running(self, c: &Connection) -> Result<()> {
        if c.is_autocommit() {
            return Err(fail(500, "轮次终态必须在写事务内保存"));
        }
        let owns = c.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM turns t JOIN sessions s ON s.id=t.session_id
                 JOIN agents a ON a.id=?3 AND a.session_id=t.session_id AND a.turn_id=t.id
                 WHERE t.id=?2 AND t.session_id=?1 AND t.status='running' AND NOT t.inherited
                   AND a.kind='main' AND a.status='running'
                   AND (?5='chat' OR (?5='draft' AND t.plan_status IS NULL)
                        OR (?5='confirmed' AND t.plan_status='confirmed'))
                   AND (?4 IS NULL OR EXISTS(
                       SELECT 1 FROM tasks k WHERE k.id=?4 AND k.session_id=t.session_id
                         AND k.turn_id=t.id AND k.agent_id=a.id AND k.kind='request' AND k.status='running'
                   ))
             )",
            params![self.sid, self.tid, self.aid, self.purpose.task(), self.plan_phase()],
            |r| r.get::<_, bool>(0),
        )?;
        if !owns {
            return Err(Self::stale());
        }
        Ok(())
    }

    fn idle_main(self, c: &Connection) -> Result<()> {
        Self::one(c.execute(
            "UPDATE agents SET status='idle'
             WHERE id=?1 AND session_id=?2 AND turn_id=?3 AND kind='main' AND status='running'",
            [self.aid, self.sid, self.tid],
        )?)
    }

    fn settle_request(self, c: &Connection, status: &str) -> Result<()> {
        let Some(task) = self.purpose.task() else {
            return Ok(());
        };
        Self::one(c.execute(
            "UPDATE tasks SET status=?1,updated_at=CURRENT_TIMESTAMP
             WHERE id=?2 AND session_id=?3 AND turn_id=?4 AND agent_id=?5
               AND kind='request' AND status='running'",
            params![status, task, self.sid, self.tid, self.aid],
        )?)
    }

    fn fallback(self, c: &Connection) -> Result<()> {
        self.require_running(c)?;
        let status = if self.purpose.task().is_some() { "failed" } else { "interrupted" };
        Self::one(c.execute(
            "UPDATE turns SET status=?1,completed_at=?2
             WHERE id=?3 AND session_id=?4 AND status='running' AND NOT inherited",
            params![status, now(c)?, self.tid, self.sid],
        )?)?;
        self.settle_request(c, "failed")?;
        // A lost expected row or any SQL fault stays Err and rolls back all
        // prior writes in this fallback. A sibling agent is never idled here.
        self.idle_main(c)
    }
}

/// Read back a mandatory message only after verifying this INSERT produced
/// its own row; RAISE(IGNORE) can otherwise leave a previous rowid in place.
fn saved_owned_message(c: &Connection, added: usize, sid: i64, tid: i64) -> Result {
    SaveOwner::one(added)?;
    let mut scoped = rows(
        c,
        &format!("SELECT {} FROM messages WHERE id=?1 AND session_id=?2 AND turn_id=?3 LIMIT 2", crate::messages::FIELDS),
        [c.last_insert_rowid(), sid, tid],
    )?;
    SaveOwner::one(scoped.len())?;
    scoped.pop().ok_or_else(SaveOwner::stale)
}

fn witnessed_thinking_id(msg: &V, owner: SaveOwner, body: &str) -> Option<i64> {
    if msg["session_id"] != owner.sid || msg["turn_id"] != owner.tid || !msg["thread_id"].is_null()
        || msg["sender_type"] != "agent" || msg["sender_id"] != owner.aid || msg["msg_type"] != "thinking"
        || msg["content"].get("text").and_then(V::as_str) != Some(body)
    {
        return None;
    }
    msg["id"].as_i64().filter(|id| *id > 0)
}

fn save(
    c: &Connection,
    j: &Job,
    reply: &Reply,
    status: &str,
    error: Option<&str>,
    elapsed: i64,
    checksum: Option<&str>,
) -> Result<Vec<V>> {
    let owner = SaveOwner::from_job(j);
    owner.require_running(c)?;
    let mut saved = vec![];
    let usage = |k: &str| {
        reply.usage[k]
            .as_i64()
            .unwrap_or_default()
            .clamp(0, i32::MAX as i64)
    };
    let prompt = usage("prompt_tokens");
    let completion = usage("completion_tokens");
    let completion_time = reply.first.map(|t| (elapsed - t).max(1));
    let summary = error
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| reply.text.chars().take(240).collect());
    SaveOwner::one(c.execute(
        "UPDATE turns SET status=?1,summary=?2,token_usage=?3,completed_at=?4
         WHERE id=?5 AND session_id=?6 AND status='running' AND NOT inherited",
        params![status, summary, prompt+completion, now(c)?, owner.tid, owner.sid],
    )?)?;
    // plan-mid1-1 已写进中间步骤的前缀不在终态重复写。仅消费逐字匹配的前缀，保留失败时的未完成尾段。
    let mut text = reply.text.as_str();
    let mut thinking = reply.thinking.as_str();
    let mut exact_view = j.capture_view_order;
    let mut previous_thought: Option<(i64, &str)> = None;
    let committed=crate::agent_compact::live::committed(c,j.sid,reply)?;
    for (index, row) in reply.dialogue.notes.iter().enumerate() {
        if index<committed {
            if matches!(row.kind,"text"|"thinking"){
                let rest=if row.kind=="thinking"{&mut thinking}else{&mut text};
                let part=row.body["text"].as_str().unwrap_or("");
                *rest=rest.strip_prefix(part).ok_or_else(||fail(409,"已归档消息无法与本轮正文对齐"))?;
            }
            continue;
        }
        if row.kind == "injected_user" {
            // plan-r0108-3：将轮中注入的用户消息重排至实际发生时的单调 ID 位置，确保落库历史与实时视图保持严格时序。
            if let Some(old_id) = row.body["id"].as_i64().filter(|&id| id > 0)
                && let Ok(Some((content, created_at))) = c
                    .query_row(
                        "SELECT content, created_at FROM messages
                         WHERE id=?1 AND session_id=?2 AND turn_id=?3 AND sender_type='user' AND msg_type='text' AND deleted IS 0
                           AND id != COALESCE((SELECT user_message_id FROM turns WHERE id=?3), 0)",
                        params![old_id, j.sid, j.tid],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()
            {
                let _ = c.execute(
                    "DELETE FROM messages WHERE id=?1 AND session_id=?2 AND turn_id=?3 AND sender_type='user'",
                    params![old_id, j.sid, j.tid],
                );
                let added = c.execute(
                    "INSERT INTO messages(session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted,created_at)
                     VALUES(?,?,NULL,'user','text',?,0,0,?)",
                    params![j.sid, j.tid, content, created_at],
                )?;
                if let Ok(mut moved) = saved_owned_message(c, added, j.sid, j.tid) {
                    moved["_replaces_id"] = json!(old_id);
                    saved.push(moved);
                }
            }
            continue;
        }
        if row.kind == "subagent_notice" {
            // plan-1223-parity-fixes-1：运行中子代理汇报按实际发生位置落库为 system/text（带 mailbox），保持时序。
            let added = c.execute(
                "INSERT INTO messages(session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted)
                 VALUES(?,?,NULL,'system','text',?,0,0)",
                params![j.sid, j.tid, &row.body],
            )?;
            saved.push(saved_owned_message(c, added, j.sid, j.tid)?);
            continue;
        }
        let previous = previous_thought.take();
        let part = row.body["text"].as_str();
        if matches!(row.kind, "thinking" | "text") {
            let rest = if row.kind == "thinking" { &mut thinking } else { &mut text };
            if let Some(tail) = part.and_then(|p| rest.strip_prefix(p)) {
                *rest = tail;
            } else {
                // Preserve the old best-effort archive, but never certify mismatched offsets.
                exact_view = false;
            }
        }
        let mut body = std::borrow::Cow::Borrowed(&row.body);
        if exact_view && row.kind == "text"
            && let (Some((id, thought)), Some(part)) = (previous, part)
            && let Some(order) = reply.note_view_order(index, id, part, thought)
        {
            body.to_mut()["view_order"] = order;
        }
        let added = c.execute("INSERT INTO messages(session_id,turn_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
           VALUES(?,?,'agent',?,?,?,0,0)",params![j.sid,j.tid,j.aid,row.kind,body.as_ref()])?;
        let msg = saved_owned_message(c, added, j.sid, j.tid)?;
        if exact_view && row.kind == "thinking" && let Some(thought) = part {
            previous_thought = witnessed_thinking_id(&msg, owner, thought).map(|id| (id, thought));
        }
        saved.push(msg);
    }
    let mut append = |kind: &str, src: &str, value: &str, tokens: i64, order: Option<V>| -> Result<Option<i64>> {
        if value.is_empty() {
            return Ok(None);
        }
        let mut body = json!({"text":value});
        if let Some(order) = order {
            body["view_order"] = order;
        }
        let added = c.execute("INSERT INTO messages(session_id,turn_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
       VALUES(?,?,?,?,?,?,?,0)",params![j.sid,j.tid,src,(src=="agent").then_some(j.aid),kind,body,tokens])?;
        let msg = saved_owned_message(c, added, j.sid, j.tid)?;
        let id = if exact_view && kind == "thinking" {
            witnessed_thinking_id(&msg, owner, value)
        } else {
            None
        };
        saved.push(msg);
        Ok(id)
    };
    let thinking_id = append("thinking", "agent", thinking, 0, None)?;
    let tail_order = if exact_view {
        thinking_id.and_then(|id| reply.tail_view_order(id, text, thinking))
    } else { None };
    append("text", "agent", text, completion, tail_order)?;
    // plan-retry-ui-23：错误以 msg_type='error' 落库，避免被前端当作居中系统分隔线与末尾错误卡双显，且刷新历史后仍可渲染红底错误卡。
    if let Some(msg) = error {
        append("error", "agent", msg, 0, None)?;
    }
    plan::settled(c, j, status, checksum, &mut saved)?;
    if let Some(meter)=&reply.meter {meter.flush(c)?;}
    else if reply.usage.is_object() {
        let extra = |key: &str| {
            reply
                .usage
                .pointer(key)
                .and_then(V::as_i64)
                .unwrap_or_default()
                .max(0)
        };
        SaveOwner::one(c.execute("INSERT INTO usage_records(session_id,turn_id,agent_id,model_id,model_name,provider_name,
    prompt_tokens,completion_tokens,reasoning_tokens,cached_tokens,usage_source,first_token_ms,gen_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,'api',?,?)",
    params![j.sid,j.tid,j.aid,j.mid,j.model,j.provider,prompt,completion,extra("/completion_tokens_details/reasoning_tokens"),
      extra("/prompt_tokens_details/cached_tokens").max(usage("prompt_cache_hit_tokens")),reply.first,completion_time])?)?;
    }
    owner.idle_main(c)?;
    let last = if reply.compact_reset {0} else if reply.usage.get("last_prompt_tokens").is_some() { usage("last_prompt_tokens") } else { prompt };
    SaveOwner::one(c.execute(
        "UPDATE sessions SET updated_at=CURRENT_TIMESTAMP,message_revision=message_revision+1,
   last_prompt_tokens=CASE WHEN ?1>0 OR ?4 THEN ?1 ELSE last_prompt_tokens END,
   last_usage_at=CASE WHEN ?1>0 THEN ?2 ELSE last_usage_at END,
   shared_context=CASE WHEN ?1>0 THEN json_set(json_remove(CASE WHEN json_valid(shared_context) THEN shared_context ELSE '{}' END,
      '$.last_usage_source'),'$.last_est_raw_tokens',?5) ELSE shared_context END
   WHERE id=?3",
        params![last, now(c)?, owner.sid, status == "completed"&&!reply.compact_reset,reply.last_est_raw_tokens as i64],
    )?)?;
    // plan-compact-ai-1226：智能体轮次已改为轮内阈值前真实 AI 摘要压缩，不再在轮后静默写纯本地截断摘录并清零 last_prompt_tokens。
    if status == "completed" && j.scheduled.is_none() && j.agent_ctx.is_none() {
        c.execute_batch("SAVEPOINT native_compact")?;
        match crate::agent_compact::checkpoint(c, j.sid, j.tid, j.mid, last) {
            Ok(Some(msg)) => saved.push(msg),
            Ok(None) => {}
            Err(_) => c.execute_batch("ROLLBACK TO native_compact")?,
        }
        c.execute_batch("RELEASE native_compact")?;
    }
    if let Some((id, stamp)) = &j.scheduled {
        c.execute(
            "UPDATE scheduled_tasks SET last_status=?,last_error=? WHERE id=? AND last_run_at=? AND session_id=?",
            params![
                if status == "completed" { "ok" } else { status },
                error,
                id,
                stamp,
                owner.sid
            ],
        )?;
    }
    Ok(saved)
}
