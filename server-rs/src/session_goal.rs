//! User-directed goal metadata writes. A receipt is not authorization to continue a model turn.
use crate::{
    App,
    input::Input,
    session_life::{EntityKey, Phase, SessionLife},
    store::*,
    ws::Hub,
};
use axum::response::{IntoResponse, Response};
use std::sync::Arc;

pub(crate) const PATH: &str = "/api/sessions/{session_id}/goal";

fn missing() -> Fault {
    fail(404, "会话不存在")
}

fn read(c: &Connection, sid: i64) -> Result {
    let mut answer = single(
        rows(
            c,
            "SELECT goal_text AS text,goal_status AS status,goal_turns_used AS turns_used,goal_created_at AS created_at FROM sessions WHERE id=?",
            [sid],
        )?,
        "会话不存在",
    )?;
    answer["max_turns"] = json!(max_turns());
    Ok(answer)
}

fn write(c: &Connection, i: &Input, sid: i64) -> Result<(V, bool)> {
    let changed = match i.method.as_str() {
        "POST" => {
            let text = i.required("text")?.trim();
            if text.is_empty() {
                return Err(fail(400, "目标文本不能为空"));
            }
            // An explicit restart still resets turn count/timestamp, even for identical text.
            // SQLite's wall clock is millisecond-resolution. Give even two same-text
            // restarts within one tick distinct epochs without changing the stored format.
            c.execute("UPDATE sessions SET goal_text=?1,goal_status='active',goal_turns_used=0,
                goal_created_at=CASE WHEN julianday(goal_created_at)>=julianday(?2)
                    THEN strftime('%Y-%m-%dT%H:%M:%f',goal_created_at,'+0.001 seconds')||'+00:00' ELSE ?2 END,
                updated_at=CURRENT_TIMESTAMP WHERE id=?3",params![text.chars().take(2000).collect::<String>(),now(c)?,sid])?
        }
        "DELETE" => {
            let status = if i.flag("complete")? { "completed" } else { "cancelled" };
            c.execute("UPDATE sessions SET goal_status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND goal_status='active'",params![status,sid])?
        }
        _ => 0,
    };
    Ok((read(c,sid)?,changed>0))
}

fn payload(answer: &V) -> V {
    json!({"text":answer["text"],"status":answer["status"],"turns_used":answer["turns_used"]})
}

async fn commit_bound(
    db:&Db, hub:Hub, sid:i64, life:Arc<SessionLife>,
    action:impl FnOnce(&Connection)->Result<(V,bool)>+Send+'static,
) -> Result {
    let key=EntityKey::Session(sid);
    db.run_owned_write_then(
        move |c,book,_| {
            // The unique writer prevents concurrent retirement after this exact admission.
            if life.phase()!=Phase::Live || !book.get(key).is_some_and(|v|Arc::ptr_eq(&v,&life)) {
                return Err(missing());
            }
            let (answer,changed)=action(c)?;
            let receipt=changed.then(||(life,payload(&answer)));
            Ok((answer,receipt))
        },
        move |(_,receipt)| {
            if let Some((life,body))=receipt.take() {
                hub.publish_goal_change(sid,life,body);
            }
        },
        |(answer,_)| answer,
    ).await
}

pub(crate) async fn complete_from_tool(
    app: &App, sid: i64, tid: i64, project: i64, workspace: &std::path::Path,
) -> Result {
    fn stale() -> Fault { fail(409, "当前主轮次没有可确认完成的活跃目标") }
    let book=app.db.session_book();
    if !app.db.writable() || !book.tracked() || sid <= 0 || tid <= 0 || project <= 0 ||
        app.supervisor.is_closing() {
        return Err(stale());
    }
    let life=book.get(EntityKey::Session(sid)).ok_or_else(stale)?;
    let workspace=workspace.to_str().filter(|p|!p.is_empty()).ok_or_else(stale)?.to_owned();
    let supervisor=app.supervisor.clone();
    commit_bound(&app.db,app.hub.clone(),sid,life,move |c| {
        if supervisor.is_closing(){return Err(stale());}
        // The model may finish after the user starts a different goal or turn.
        // Require a goal known to predate the exact running main turn; equality
        // at the clock's resolution is not evidence of the required ordering.
        let changed=c.execute("UPDATE sessions AS s SET goal_status='completed',updated_at=CURRENT_TIMESTAMP
            WHERE s.id=?1 AND s.project_id=?3 AND s.status='active' AND s.permission_mode='agent'
              AND s.side_parent_id IS NULL AND s.side_kind IS NULL AND s.goal_status='active'
              AND trim(coalesce(s.goal_text,''))!=''
              AND EXISTS(SELECT 1 FROM projects p JOIN turns t ON t.id=?2 AND t.session_id=s.id
                JOIN messages m ON m.id=t.user_message_id AND m.session_id=s.id
                JOIN agents a ON a.session_id=s.id AND a.turn_id=t.id AND a.kind='main'
                WHERE p.id=s.project_id AND NOT p.archived AND coalesce(nullif(s.worktree_path,''),p.path)=?4
                  AND t.status='running' AND NOT t.inherited AND a.status='running' AND a.model_id=s.model_id
                  AND m.sender_type='user' AND m.msg_type='text' AND NOT m.deleted
                  AND CASE WHEN json_valid(m.content) THEN json_type(m.content,'$.scheduled_task_id') IS NULL ELSE 0 END
                  AND julianday(s.goal_created_at) < julianday(t.started_at)
                  AND NOT EXISTS(SELECT 1 FROM turns newer WHERE newer.session_id=s.id AND newer.id>t.id AND NOT newer.inherited))",
            params![sid,tid,project,workspace])?;
        if changed!=1{return Err(stale());}
        let answer=read(c,sid)?;
        if answer["status"]!="completed"{return Err(stale());}
        Ok((answer,true))
    }).await
}

fn max_turns() -> i64 {
    std::env::var("GOAL_MAX_CONTINUATION_TURNS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(10)
        .clamp(1, 50)
}

// Eligibility is read twice: first to queue work, then in the writer which inserts
// the new turn. The queue entry itself does not spend a turn or authorize a send.
#[derive(PartialEq)]
struct GoalState {
    text: String,
    created: String,
    used: i64,
    project: Option<i64>,
    model: Option<i64>,
    workspace: String,
}

fn eligible(c: &Connection, sid: i64, tid: i64) -> Result<Option<GoalState>> {
    Ok(c.query_row(
        "SELECT s.goal_text,s.goal_created_at,s.goal_turns_used,s.project_id,s.model_id,
                coalesce(nullif(s.worktree_path,''),p.path,'')
         FROM sessions s JOIN turns t ON t.session_id=s.id AND t.id=?2
         LEFT JOIN projects p ON p.id=s.project_id
         WHERE s.id=?1 AND s.status='active' AND s.permission_mode='agent'
           AND s.side_parent_id IS NULL AND s.side_kind IS NULL AND s.goal_status='active'
           AND trim(s.goal_text)!='' AND s.goal_created_at IS NOT NULL AND s.goal_turns_used>=0
           AND (s.project_id IS NULL OR (p.id IS NOT NULL AND NOT p.archived))
           AND t.status='completed' AND NOT t.inherited
           AND julianday(s.goal_created_at)<julianday(t.completed_at)
           AND NOT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND
               (id>?2 OR status IN ('running','pending','awaiting_confirmation')))
           AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='turn.cancel')
           AND NOT EXISTS(SELECT 1 FROM agents WHERE session_id=?1 AND kind='sub' AND status='running')",
        params![sid,tid], |r| Ok(GoalState {
            text:r.get(0)?,created:r.get(1)?,used:r.get(2)?,project:r.get(3)?,model:r.get(4)?,workspace:r.get(5)?,
        })
    ).optional()?)
}

pub(crate) struct Continuation {
    pub(crate) sid: i64,
    tid: i64,
    cap: i64,
    goal: GoalState,
    life: Option<Arc<SessionLife>>,
}

fn same_life(book:&crate::session_life::SessionBook,sid:i64,life:&Option<Arc<SessionLife>>)->bool {
    match life {
        Some(wanted) => wanted.phase()==Phase::Live &&
            book.get(EntityKey::Session(sid)).is_some_and(|current|Arc::ptr_eq(&current,wanted)),
        None => !book.tracked(),
    }
}

impl Continuation {
    pub(crate) fn prompt(&self) -> String {
        let (next,cap,text)=(self.goal.used+1,self.cap,&self.goal.text);
        format!("[持续目标自动续跑 {next}/{cap}]\n当前目标：{text}\n请根据上一轮执行结果与当前项目状态继续推进；若目标已全部完成，请调用 goal_complete 标记完成。")
    }

    // Never pause a replacement goal, an admitted continuation, or a newer user turn.
    // If state cannot be reconciled, leave it alone rather than resending.
    pub(crate) async fn pause_if_unclaimed(self:Arc<Self>,app:&App) {
        if app.supervisor.is_closing(){return;}
        let hub=app.hub.clone();
        let _=app.db.run_owned_write_then(move |c,book,_| {
            let sid=self.sid;
            if !same_life(book,sid,&self.life) || eligible(c,sid,self.tid)?.as_ref()!=Some(&self.goal) {
                return Ok(None);
            }
            let changed=c.execute("UPDATE sessions SET goal_status='paused',updated_at=CURRENT_TIMESTAMP
                WHERE id=?1 AND goal_status='active' AND goal_turns_used=?2",params![sid,self.goal.used])?;
            if changed!=1{return Ok(None);}
            let current=read(c,sid)?;
            if current["status"]!="paused"{return Err(fail(409,"续跑暂停状态未确认"));}
            let mut body=payload(&current);
            body["reason"]=json!("continuation_not_started");
            Ok(Some(GoalReceipt(sid,self.life.clone(),body)))
        },move |r|{if let Some(receipt)=r.take(){receipt.publish(&hub);}},|_|()).await;
    }

    // Called only inside the same SQLite writer transaction as create()/finalize().
    pub(crate) fn claim(&self,c:&Connection,book:&crate::session_life::SessionBook,sid:i64)->Result<GoalReceipt> {
        let stale=||fail(409,"持续目标、会话或前序轮次已变化，未自动续跑");
        if self.sid!=sid || self.goal.used>=self.cap || self.cap!=max_turns() ||
            !same_life(book,sid,&self.life) || eligible(c,sid,self.tid)?.as_ref()!=Some(&self.goal) {
            return Err(stale());
        }
        if c.execute("UPDATE sessions SET goal_turns_used=goal_turns_used+1,updated_at=CURRENT_TIMESTAMP
            WHERE id=?1 AND goal_status='active' AND goal_turns_used=?2",
            params![sid,self.goal.used])?!=1 {return Err(stale());}
        let answer=read(c,sid)?;
        if answer["turns_used"].as_i64()!=Some(self.goal.used+1) || answer["status"]!="active" {return Err(stale());}
        Ok(GoalReceipt(sid,self.life.clone(),payload(&answer)))
    }
}

pub(crate) struct GoalReceipt(i64,Option<Arc<SessionLife>>,V);
impl GoalReceipt {
    pub(crate) fn publish(self,hub:&Hub) {
        if let Some(life)=self.1 {hub.publish_goal_change(self.0,life,self.2);}
        else {hub.publish(self.0,"goal.updated",self.2);}
    }
}

pub(crate) async fn maybe_continue(app: &App, sid: i64, completed_tid: i64) {
    if !app.db.writable() || app.supervisor.is_closing() || sid<=0 || completed_tid<=0 {return;}
    let cap=max_turns();
    let life=app.db.session_book().get(EntityKey::Session(sid));
    let hub=app.hub.clone();
    let decision=app.db.run_owned_write_then(move |c,book,_| {
        if !same_life(book,sid,&life) {return Ok((None,None));}
        let Some(goal)=eligible(c,sid,completed_tid)? else {return Ok((None,None));};
        if goal.used>=cap {
            let changed=c.execute("UPDATE sessions SET goal_status='paused',updated_at=CURRENT_TIMESTAMP
                WHERE id=?1 AND goal_status='active' AND goal_turns_used=?2",params![sid,goal.used])?;
            if changed!=1 {return Ok((None,None));}
            let current=read(c,sid)?;
            if current["status"]!="paused" {return Err(fail(409,"持续目标暂停状态未确认"));}
            return Ok((None,Some(GoalReceipt(sid,life,payload(&current)))));
        }
        Ok((Some(Continuation{sid,tid:completed_tid,cap,goal,life}),None))
    },move |(_,exhausted)| {
        if let Some(receipt)=exhausted.take(){
            let info=json!({"session_id":sid,"max_turns":cap,"goal":receipt.2});
            receipt.publish(&hub);
            hub.publish(sid,"goal.exhausted",info);
        }
    },|(decision,_)|decision).await;
    if let Ok(Some(ticket))=decision {crate::generation::spawn_goal(app.clone(),ticket);}
}

pub(crate) async fn response(app: &App, input: Input, writable: bool) -> Result<Response> {
    if !writable {
        return app.db.run_then(false,move |c| read(c,input.id("session_id")?),
            |answer| axum::Json(answer).into_response()).await;
    }
    let book=app.db.session_book();
    if !book.tracked() {
        // Unverified legacy catalogs retain post-waiter, numeric-ID notification behavior.
        let (response,event)=app.db.run_then(true,move |c| {
            let sid=input.id("session_id")?;
            let (answer,changed)=write(c,&input,sid)?;
            let event=changed.then(||(sid,payload(&answer)));
            Ok((answer,event))
        }, |(answer,event)|(axum::Json(answer).into_response(),event)).await?;
        if let Some((sid,body))=event {
            app.hub.publish(sid,"goal.updated",body);
        }
        return Ok(response);
    }
    // Capture the exact lifetime at admission, before waiting for the writer.
    let sid=input.id("session_id")?;
    let life=book.get(EntityKey::Session(sid)).ok_or_else(missing)?;
    let answer=commit_bound(&app.db,app.hub.clone(),sid,life,move |c|write(c,&input,sid)).await?;
    Ok(axum::Json(answer).into_response())
}

#[cfg(test)]
#[path = "session_goal_tests.rs"]
mod tests;
