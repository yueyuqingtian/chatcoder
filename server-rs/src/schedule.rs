//! 任务配置与预览。试跑不重排下次触发点。
use crate::{
    App,
    cron::Spec,
    generation,
    input::{Input, invalid},
    store::*,
};
use chrono::{DateTime, Local, SecondsFormat, Utc};
use std::sync::atomic::{AtomicBool, Ordering};

static SCHEDULER_ACTIVE: AtomicBool = AtomicBool::new(false);

#[path = "schedule_missed.rs"]
mod missed;

const SELECT: &str = r#"SELECT id,session_id,name,cron,prompt,enabled AS "enabled#bool",last_run_at,next_run_at,
 last_status,last_error,missed_policy FROM scheduled_tasks"#;
fn load(c: &Connection, id: i64) -> Result {
    single(
        rows(c, &format!("{SELECT} WHERE id=?"), [id])?,
        "定时任务不存在",
    )
}
fn parse(text: &str) -> Result<Spec> {
    Spec::parse(text).map_err(|message| fail(422, format!("非法 cron 表达式: {message}")))
}
fn preview_task(c:&Connection,id:i64,i:&Input)->Result {
    // A preview never sees the task's input text or last outbound payload.
    let advisory=i.query.get("include_missed").is_some_and(|s| s=="1");
    let reconciliation=advisory && i.query.get("include_reconciliation").is_some_and(|s| s=="1");
    let sql=if reconciliation {
        // The shared JSON row decoder rejects BLOBs. Older corrupt owner values
        // are unproven, not a reason to lose the existing advisory preview.
        "SELECT cron,enabled,next_run_at,missed_policy,
            CASE WHEN typeof(id)='integer' THEN id END AS id,
            CASE WHEN typeof(session_id)='integer' THEN session_id END AS session_id
         FROM scheduled_tasks WHERE id=?"
    } else if advisory {
        "SELECT cron,enabled,next_run_at,missed_policy FROM scheduled_tasks WHERE id=?"
    } else {
        "SELECT cron FROM scheduled_tasks WHERE id=?"
    };
    let data=single(rows(c,sql,[id])?,"定时任务不存在")?;
    let spec=parse(data["cron"].as_str().unwrap_or_default())?;
    let count=i.int("count")?.unwrap_or(5);
    let now=Utc::now();
    let runs=preview_times(&spec,now.with_timezone(&Local),count);
    let mut result=json!({"cron":data["cron"],"next_runs":runs});
    if advisory {
        let plan=missed::preview(&data,now);
        result["missed_schedule"]=plan.missed();
        if reconciliation {
            let mut review=plan.reconciliation();
            // A numeric task ID may be reused. Echo only the same row's advisory
            // owner tuple, not an incarnation token or a grant to run the task.
            const MAX_SAFE_ID:i64=(1_i64<<53)-1;
            if let (Some(out),Some(task_id),Some(session_id))=(
                review.as_object_mut(),data["id"].as_i64(),data["session_id"].as_i64(),
            ) {
                if task_id==id && (1..=MAX_SAFE_ID).contains(&task_id) && (1..=MAX_SAFE_ID).contains(&session_id) {
                    out.insert("task_id".into(),json!(task_id));
                    out.insert("session_id".into(),json!(session_id));
                }
            }
            result["automatic_reconciliation"]=review;
        }
    }
    Ok(result)
}

fn normalize(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn preview_times(spec: &Spec, mut cursor: DateTime<Local>, count: i64) -> Vec<String> {
    let mut runs = vec![];
    for _ in 0..count.clamp(1, 20) {
        // Spec::next is exclusive. Adding another minute skipped valid adjacent slots.
        let Some(next) = spec.next(cursor) else { break };
        runs.push(next.to_rfc3339_opts(SecondsFormat::Secs, false));
        cursor = next;
    }
    runs
}

pub fn handle(c: &Connection, i: &Input) -> Result {
    if i.route.ends_with("/validate") {
        let raw = i
            .query
            .get("cron")
            .ok_or_else(|| invalid("query", "cron", "missing", V::Null))?;
        return Ok(Spec::validate(raw));
    }
    if i.route.ends_with("/preview") {
        return preview_task(c,i.id("task_id")?,i);
    }
    match i.method.as_str() {
        "GET" => {
            let items = rows(c, &format!("{SELECT} ORDER BY id"), [])?;
            // Opt-in readback only: existing clients still receive their original array.
            Ok(list_response(items, i.query.get("include_dispatch").map(String::as_str)))
        }
        "POST" => {
            let sid = i
                .number("session_id")?
                .ok_or_else(|| invalid("body", "session_id", "missing", i.body.clone()))?;
            let name = i.required("name")?;
            let prompt = i.required("prompt")?;
            let cron = normalize(i.required("cron")?);
            let next = parse(&cron)?.utc();
            c.execute("INSERT INTO scheduled_tasks(session_id,name,cron,prompt,enabled,next_run_at,missed_policy)
     VALUES (?,?,?,?,1,?,?)",params![sid,name,cron,prompt,next,i.text("missed_policy")?.filter(|p|!p.is_empty()).unwrap_or("skip")])?;
            load(c, c.last_insert_rowid())
        }
        "PATCH" => {
            let id = i.id("task_id")?;
            let previous = load(c, id)?;
            crate::schema_copy::migration_intent::review(c,"schedule",id,&i.body)?;
            let enabled = i.boolean("enabled")?;
            let cron = i.text("cron")?.map(normalize);
            let next = if cron.is_some() || (enabled == Some(true) && previous["enabled"] == false)
            {
                parse(
                    cron.as_deref()
                        .or(previous["cron"].as_str())
                        .unwrap_or_default(),
                )?
                .utc()
            } else {
                previous["next_run_at"].as_str().map(ToOwned::to_owned)
            };
            c.execute("UPDATE scheduled_tasks SET name=coalesce(?,name),cron=coalesce(?,cron),prompt=coalesce(?,prompt),
     enabled=coalesce(?,enabled),missed_policy=coalesce(?,missed_policy),next_run_at=? WHERE id=?",
     params![i.text("name")?,cron,i.text("prompt")?,enabled,i.text("missed_policy")?,next,id])?;
            let saved=load(c,id)?;
            if enabled==Some(true) && saved["enabled"]==true{
                crate::schema_copy::migration_intent::resolved(c,"schedule",id)?;
            }
            Ok(saved)
        }
        "DELETE" => {
            if c.execute("DELETE FROM scheduled_tasks WHERE id=?", [i.id("task_id")?])? == 0 {
                return Err(fail(404, "定时任务不存在"));
            }
            Ok(json!({"ok":true}))
        }
        _ => Err(fail(405, "Method Not Allowed")),
    }
}
fn list_response(items: Vec<V>, include_dispatch: Option<&str>) -> V {
    if include_dispatch == Some("1") {
        let state = if SCHEDULER_ACTIVE.load(Ordering::Relaxed) { "available" } else { "unavailable" };
        json!({"items":items,"automatic_dispatch":state})
    } else {
        V::Array(items)
    }
}

#[cfg(feature="concentrated-session-stop-preview")]
#[path="schedule_native_stop.rs"]
pub(crate) mod native_stop;

/// 后台定时任务调度循环：按 30s 周期扫描到期任务，CAS 推进 next_run_at 避免并发/重启重复触发。
pub fn start_scheduler(app: App) -> tokio::task::AbortHandle {
    SCHEDULER_ACTIVE.store(true, Ordering::Relaxed);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tick.tick().await;
        let mut checkin_counter: u64 = 0;
        loop {
            tick.tick().await;
            // plan-align23-2：D03 WorkBuddy 每日自动签到（启动首次与每 15 分钟检查一次，按日去重）。
            if app.isolated && cfg!(windows) && (checkin_counter == 0 || checkin_counter % 30 == 0) {
                let wb = app.workbuddy.clone();
                let db = app.db.clone();
                tokio::spawn(async move { wb.auto_checkin_due(&db).await });
            }
            checkin_counter = checkin_counter.wrapping_add(1);
            let now = Utc::now();
            #[cfg(feature="concentrated-session-stop-preview")]
            let protected=native_stop::enabled(&app);
            let due = app.db.run(false, move |c| {
                let mut stmt = c.prepare(
                    "SELECT id,session_id,name,cron,prompt,next_run_at,missed_policy FROM scheduled_tasks WHERE enabled=1 AND next_run_at IS NOT NULL"
                )?;
                let list = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                    ))
                })?.collect::<rusqlite::Result<Vec<_>>>()?;
                #[cfg(feature="concentrated-session-stop-preview")]
                if protected {
                    let claims=list.into_iter().map(|row| { let before=native_stop::marker(c,row.1)?; Ok((row,before)) })
                      .collect::<Result<Vec<_>>>()?;
                    return Ok(claims)
                }
                #[cfg(feature="concentrated-session-stop-preview")]
                { Ok(list.into_iter().map(|row|(row,None)).collect()) }
                #[cfg(not(feature="concentrated-session-stop-preview"))]
                { Ok(list) }
            }).await;
            let Ok(list) = due else { continue };
            for item in list {
                #[cfg(feature="concentrated-session-stop-preview")]
                let ((id,sid,name,cron,prompt,next_str,policy),_stamp)=item;
                #[cfg(not(feature="concentrated-session-stop-preview"))]
                let (id,sid,name,cron,prompt,next_str,policy)=item;
                let Ok(planned) = DateTime::parse_from_rfc3339(&next_str).map(|d| d.with_timezone(&Utc)) else {
                    continue;
                };
                if planned > now {
                    continue;
                }
                let Ok(spec) = parse(&cron) else { continue };
                let upcoming = spec.utc();
                let overdue_secs = (now - planned).num_seconds();
                let should_fire = matches!(policy.as_str(), "run_once" | "run_all" | "catch_up")
                    || overdue_secs <= 300;
                let next_val = upcoming.clone();
                // Keep the same private gate from claim through actual ordinary
                // registration; an already scanned row cannot wake after Stop.
                #[cfg(feature="concentrated-session-stop-preview")]
                let _schedule=if protected {Some(app.native_schedule_serial.lock().await)} else {None};
                #[cfg(feature="concentrated-session-stop-preview")]
                let launch_stamp=_stamp.clone();
                let claimed = app.db.run(true, move |c| {
                    #[cfg(feature="concentrated-session-stop-preview")]
                    if protected { return native_stop::claim_due(c,id,sid,&next_str,next_val.as_deref(),&_stamp); }
                    let changed = c.execute(
                        "UPDATE scheduled_tasks SET next_run_at=? WHERE id=? AND enabled=1 AND next_run_at=?",
                        params![next_val, id, next_str],
                    )?;
                    Ok(changed == 1)
                }).await.unwrap_or(false);
                if !claimed || !should_fire {
                    continue;
                }
                let body = json!({
                    "session_id": sid,
                    "content": prompt.trim(),
                    "scheduled_task_id": id,
                    "scheduled_task_name": name,
                    "next_run_at": upcoming,
                });
                #[cfg(feature="concentrated-session-stop-preview")]
                let body=if protected {
                    let mut internal=body;
                    internal["_native_stop_due_witness"]=json!(launch_stamp);
                    internal
                }else{body};
                let input = Input {
                    route: "/internal/schedule",
                    method: "POST".into(),
                    ids: Default::default(),
                    query: Default::default(),
                    body,
                };
                if let Err(err) = generation::handle(&app, input).await {
                    let msg = err.1.as_str().map(str::to_owned).unwrap_or_else(|| err.1.to_string());
                    let _ = app.db.run(true, move |c| {
                        c.execute(
                            "UPDATE scheduled_tasks SET last_status='error',last_error=? WHERE id=?",
                            params![msg.chars().take(280).collect::<String>(), id],
                        )?;
                        Ok(())
                    }).await;
                }
            }
        }
    }).abort_handle()
}

pub fn stop_scheduler(handle: Option<tokio::task::AbortHandle>) {
    SCHEDULER_ACTIVE.store(false, Ordering::Relaxed);
    if let Some(h) = handle {
        h.abort();
    }
}

#[cfg(test)]
mod dispatch_contract {
    use super::*;
    #[test]
    fn preview_does_not_skip_consecutive_due_minutes() {
        use chrono::TimeZone;
        let start=Local.with_ymd_and_hms(2025,1,15,12,58,20).earliest().unwrap();
        let slots=preview_times(&parse("* * * * *").unwrap(),start,3);
        assert_eq!(slots.iter().map(|s|&s[11..16]).collect::<Vec<_>>(),["12:59","13:00","13:01"]);
    }

    #[test]
    fn preview_wire_is_opt_in_and_has_no_prompt_dependency() {
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE scheduled_tasks(id INTEGER PRIMARY KEY,session_id INTEGER,cron TEXT,enabled INTEGER,next_run_at TEXT,missed_policy TEXT);
            INSERT INTO scheduled_tasks VALUES(1,19,'* * * * *',0,NULL,'skip');").unwrap();
        let mut i=Input{route:"/api/scheduled-tasks/{task_id}/preview",method:"GET".into(),
            ids:[("task_id".into(),"1".into())].into(),query:[("count".into(),"1".into())].into(),body:V::Null};
        i.query.insert("include_reconciliation".into(),"1".into());
        let old=handle(&c,&i).unwrap();
        assert_eq!(old.as_object().unwrap().len(),2);
        assert_eq!(old["next_runs"].as_array().unwrap().len(),1);
        i.query.insert("include_missed".into(),"true".into());
        assert!(handle(&c,&i).unwrap().get("missed_schedule").is_none());
        i.query.insert("include_missed".into(),"1".into());
        i.query.remove("include_reconciliation");
        let new=handle(&c,&i).unwrap();
        assert_eq!(new.as_object().unwrap().len(),3);
        assert_eq!(new["missed_schedule"],json!({"advisory":true,"status":"disabled","grace_seconds":300}));
        i.query.insert("include_reconciliation".into(),"1".into());
        let reconciled=handle(&c,&i).unwrap();
        assert_eq!(reconciled.as_object().unwrap().len(),4);
        assert_eq!(reconciled["automatic_reconciliation"],json!({
            "version":1,"advisory":true,"due_utc":null,"scenario":"none",
            "authorization":"unavailable","claim_evidence":"unavailable","action":"observe_only",
            "task_id":1,"session_id":19
        }));
        assert_eq!(c.query_row("SELECT enabled FROM scheduled_tasks",[],|r|r.get::<_,i64>(0)).unwrap(),0);

        // The same numeric ID and cron may refer to a replacement in a different session.
        c.execute_batch("DELETE FROM scheduled_tasks WHERE id=1;
            INSERT INTO scheduled_tasks VALUES(1,20,'* * * * *',0,NULL,'skip');").unwrap();
        let replacement=handle(&c,&i).unwrap();
        assert_eq!(replacement["cron"],reconciled["cron"]);
        assert_eq!(replacement["automatic_reconciliation"]["task_id"],json!(1));
        assert_eq!(replacement["automatic_reconciliation"]["session_id"],json!(20));
        for (unproven,storage) in [
            ("NULL","null"),("0","integer"),("9007199254740992","integer"),
            ("23.5","real"),("'legacy'","text"),("x'80ff'","blob"),
        ] {
            c.execute_batch(&format!("UPDATE scheduled_tasks SET session_id={unproven} WHERE id=1;")).unwrap();
            let stored=c.query_row("SELECT typeof(session_id) FROM scheduled_tasks WHERE id=1",[],|r|r.get::<_,String>(0)).unwrap();
            assert_eq!(stored,storage);
            let unbound=handle(&c,&i).unwrap();
            assert_eq!(unbound["automatic_reconciliation"],json!({
                "version":1,"advisory":true,"due_utc":null,"scenario":"none",
                "authorization":"unavailable","claim_evidence":"unavailable","action":"observe_only"
            }));
        }
    }

    #[test]
    fn list_mode_is_explicit_and_never_inferred_from_enabled() {
        let row = json!({"enabled":true,"id":1});
        assert_eq!(list_response(vec![row.clone()], None), json!([row]));
        assert_eq!(list_response(vec![], Some("true")), json!([]));
        assert_eq!(list_response(vec![row.clone()], Some("1")),
            json!({"items":[row],"automatic_dispatch":"unavailable"}));
        assert_eq!(list_response(vec![], Some("1"))["automatic_dispatch"], "unavailable");
    }
}

pub async fn manual(app: &App, id: i64) -> Result {
    let data = app.db.run(false, move |c| load(c, id)).await?;
    let body = json!({"session_id":data["session_id"],"content":data["prompt"].as_str().unwrap_or_default().trim(),
     "scheduled_task_id":id,"scheduled_task_name":data["name"],"next_run_at":data["next_run_at"]});
    let input = Input {
        route: "/internal/schedule",
        method: "POST".into(),
        ids: Default::default(),
        query: Default::default(),
        body,
    };
    generation::handle(app, input).await?;
    Ok(json!({"ok":true,"task_id":id,"triggered_at":chrono::Utc::now().to_rfc3339()}))
}
