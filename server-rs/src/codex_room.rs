//! plan-20261217-kernel：只在用户明确选择的协作账号下发送。等待第三方时不占用房间锁与数据库事务。
use crate::{
    App,
    codex_account::{RoomTurnPoll, admit_room_work, member::{self, RoomTurnEnd}},
    desktop_accounts::{self, Stored},
    external_member_lifecycle::{Admission, Terminal, TerminalCommit},
    input::Input,
    prefix::list,
    resume_card, roles,
    room_live::{self, Active},
    rooms,
    store::*,
    supervisor::Supervisor,
};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::time::timeout;

#[derive(PartialEq)]
struct Plan {
    room: V,
    latest: i64,
    spec: V,
    account: Stored,
    current: Option<i64>,
    prompt: String,
    cwd: String,
    old: Option<String>,
    strategy: Option<String>,
}
fn changed() -> Fault {
    fail(409, "房间、账号或任务已变化，请刷新后核对")
}
fn read(c: &Connection, rid: i64, i: &Input) -> Result<Plan> {
    let room = rooms::room(c, rid)?;
    if room["archived"] != false {
        return Err(fail(404, "协作已归档"));
    }
    let spec = list(&room["members"])
        .iter()
        .find(|m| m["agent"] == "codex")
        .ok_or_else(|| fail(422, "房间中没有 Codex 成员"))?
        .clone();
    let cwd = c
        .query_row(
            "SELECT path FROM projects WHERE id=? AND NOT archived",
            [room["project"].as_i64()],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(changed)?;
    if !crate::desktop_profile::ordinary(Path::new(&cwd)) || !Path::new(&cwd).is_dir() {
        return Err(fail(409, "项目目录不可用"));
    }
    let (latest,running)=c.query_row("SELECT coalesce(max(id),0),coalesce(max(running),0) FROM collaboration_rounds WHERE room_id=?",[rid],
        |r|Ok((r.get::<_,i64>(0)?,r.get::<_,bool>(1)?)))?;
    if running {
        return Err(fail(409, "请先等待本轮结束"));
    }
    let current = c
        .query_row(
            "SELECT id FROM collaboration_accounts WHERE provider='codex' AND is_active",
            [],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    let old = room["contexts"]["codex"].as_str().map(str::to_owned);
    let (account, strategy, prompt) = if i.route.ends_with("/switch-resume") {
        if i.required("agent")? != "codex" {
            return Err(fail(422, "此入口只支持托管 Codex 成员"));
        }
        let id = i
            .number("account_id")?
            .ok_or_else(|| fail(422, "请选择账号"))?;
        if spec["account_id"] == id {
            return Err(fail(409, "成员已使用这个账号，请刷新房间"));
        }
        let account = desktop_accounts::load(c, id)?;
        let strategy = i.text("strategy")?.unwrap_or("new_session_summary");
        if !matches!(strategy, "new_session_summary" | "resume_original") {
            return Err(fail(422, "不支持的续接方式"));
        }
        let original = strategy == "resume_original";
        if original && old.is_none() {
            return Err(fail(409, "当前成员没有可恢复的原线程"));
        }
        let wanted = i.number("round_id")?;
        if latest == 0 || wanted.is_some_and(|v| v != latest) {
            return Err(changed());
        }
        let info = resume_card::preview_for(c, rid, "codex", wanted)?;
        if info["round_id"] != latest {
            return Err(changed());
        }
        let fallback = if original { "resume_prompt" } else { "summary" };
        let prompt = roles::field(i, "prompt_override", 0, 40000)?
            .filter(|s| !s.is_empty())
            .unwrap_or(info[fallback].as_str().ok_or_else(changed)?);
        (account, Some(strategy.to_owned()), prompt.to_owned())
    } else {
        if i.body["targets"] != json!(["codex"])
            || !matches!(i.text("mode")?, None | Some("relay" | "parallel"))
        {
            return Err(fail(422, "请单独选择 Codex 文本成员"));
        }
        if ["extensions", "attachments", "project_paths", "session_refs"]
            .iter()
            .any(|k| !i.body[*k].is_null() && !i.body[*k].as_array().is_some_and(|a| a.is_empty()))
        {
            return Err(fail(422, "只读文本成员不接收附加资源"));
        }
        let account = desktop_accounts::active(c)?;
        if spec["account_id"] != account.id || i.body["account_id"] != account.id {
            return Err(fail(409, "房间账号与当前账号不一致，请明确切换并续接"));
        }
        let prompt = roles::field(i, "prompt", 1, 40000)?.ok_or_else(|| fail(422, "请输入任务"))?;
        (account, None, prompt.to_owned())
    };
    if prompt.chars().count() > 40000 {
        return Err(fail(413, "请缩短续接内容"));
    }
    Ok(Plan {
        room,
        latest,
        spec,
        account,
        current,
        prompt,
        cwd,
        old,
        strategy,
    })
}
impl Plan {
    fn prior(&self) -> Option<&str> {
        if self.strategy.as_deref() == Some("new_session_summary") {
            None
        } else {
            self.old.as_deref()
        }
    }
}
fn closing() -> Fault {
    fail(503, "工作台正在关闭")
}

fn admit_first_write(admission: &mut Admission, host: &Supervisor) -> Result<()> {
    if !admission.writing(host)? {
        return Err(closing());
    }
    Ok(())
}

fn submit(c: &Connection, rid: i64, plan: &Plan, host: &Supervisor, admission: &mut Admission) -> Result {
    let stamp = roles::stamp();
    let mut room = plan.room.clone();
    let account = if plan.strategy.is_some() {
        let member = room["members"]
            .as_array_mut()
            .and_then(|m| m.iter_mut().find(|v| v["agent"] == "codex"))
            .ok_or_else(changed)?;
        member["account_id"] = json!(plan.account.id);
        if plan.prior().is_none() {
            room["contexts"]
                .as_object_mut()
                .ok_or_else(changed)?
                .remove("codex");
        }
        desktop_accounts::activate_account_before_write(
            c, plan.account.id, stamp, || admit_first_write(admission, host),
        )?;
        crate::collab::account_snapshot::one(c, plan.account.id)?
    } else {
        V::Null
    };
    let jobs = json!([{"agent":"codex","account_id":plan.account.id,"model":plan.spec["model"],
        "model_name":plan.spec["name"],"effort":plan.spec["effort"],"state":"queued","stage":"","text":"",
        "thinking":"","tools":[],"plan":[],"files":[],"continued":plan.prior().is_some(),"context_id":plan.prior(),
        "compacted":false,"shared":false}]);
    if plan.strategy.is_none() {
        admit_first_write(admission, host)?;
    }
    // The switch branch already admitted its first UPDATE. Do not recheck
    // between writes or replace the original commit/rollback boundary.
    c.execute("UPDATE collaboration_rooms SET updated=?1,members=?2,contexts=?3,title=CASE WHEN title='' THEN substr(?4,1,36) ELSE title END WHERE id=?5",
        params![stamp,room["members"],room["contexts"],plan.prompt,rid])?;
    c.execute("INSERT INTO collaboration_rounds(room_id,prompt,jobs,started,running,mode) VALUES(?,?,?,?,1,'relay')",
        params![rid,plan.prompt,jobs,stamp])?;
    let row = c.last_insert_rowid();
    Ok(
        json!({"account":account,"room":rooms::room(c,rid)?,"strategy":plan.strategy,
        "round":{"id":row,"started":stamp,"prompt":plan.prompt,"jobs":jobs,"resources":null,"running":true,"mode":"relay","plan":null}}),
    )
}
enum RoomWorkerEnd {
    Reply(Result<Option<String>>),
    ManualStop,
    HostClosedBeforePipePoll,
    HostClosedAfterPollDeliveryUnknown,
}
impl RoomWorkerEnd {
    fn host_close(witness: &RoomTurnPoll) -> Self {
        if witness.was_polled() {
            Self::HostClosedAfterPollDeliveryUnknown
        } else {
            Self::HostClosedBeforePipePoll
        }
    }

    fn original_outcome(self) -> Option<Result<Option<String>>> {
        match self {
            Self::Reply(reply) => Some(reply),
            // Keep the old stopped state; neither host-close case represents
            // a user stop, provider cancellation, or a storage receipt.
            Self::ManualStop | Self::HostClosedBeforePipePoll | Self::HostClosedAfterPollDeliveryUnknown => None,
        }
    }
}

async fn run(
    app: App,
    active: Arc<Active>,
    session: member::Session,
    plan: Plan,
    _permit: tokio::sync::OwnedSemaphorePermit,
    terminal: Terminal,
) {
    let (rid, row) = (active.rid, active.row);
    let mut stop = active.running();
    let mut closing = app.supervisor.subscribe();
    let witness = RoomTurnPoll::with_terminal(terminal.clone());
    let end = if *stop.borrow() {
        RoomWorkerEnd::ManualStop
    } else if app.supervisor.is_closing() {
        // Prepare has returned; dropping this unstarted session follows the
        // existing process owner and makes no physical-exit claim.
        drop(session);
        RoomWorkerEnd::HostClosedBeforePipePoll
    } else {
        tokio::select! {biased;
            _=stop.changed()=>RoomWorkerEnd::ManualStop,
            _=closing.wait_for(|v|*v)=>RoomWorkerEnd::host_close(&witness),
            v=timeout(Duration::from_secs(900),session.send(&active,&plan.spec,&plan.prompt,&app.supervisor,&witness))=>match v {
                Ok(Ok(RoomTurnEnd::Completed(ctx))) => RoomWorkerEnd::Reply(Ok(ctx)),
                Ok(Ok(RoomTurnEnd::HostClosedBeforePipePoll)) => RoomWorkerEnd::HostClosedBeforePipePoll,
                Ok(Err(fault)) => RoomWorkerEnd::Reply(Err(fault)),
                Err(_) => RoomWorkerEnd::Reply(Err(fail(504,"协作成员等待超时"))),
            },
        }
    };
    let outcome = end.original_outcome();
    let _gate = app.rooms.guard(rid).await;
    let success = matches!(&outcome, Some(Ok(_))) && !*stop.borrow();
    let ctx = outcome
        .as_ref()
        .and_then(|v| v.as_ref().ok())
        .and_then(|ctx| ctx.clone());
    let jobs = if success {
        active.set_context(ctx.as_deref());
        active.finish("done", None)
    } else if let Some(Err(e)) = outcome {
        active.finish("failed", e.1["message"].as_str())
    } else {
        active.finish("stopped", None)
    };
    let primary = terminal.clone();
    let save=app.db.run_then(true,move|c|{
        if c.execute("UPDATE collaboration_rounds SET jobs=?,running=0 WHERE room_id=? AND id=? AND running",params![jobs,rid,row])?!=1{return Err(changed())}
        if success{
            c.execute("UPDATE collaboration_rooms SET contexts=json_set(coalesce(contexts,'{}'),'$.codex',?),updated=? WHERE id=?",
                params![jobs[0]["context_id"].as_str(),roles::stamp(),rid])?;
        }
        Ok(())
    }, move |()| primary.committed(TerminalCommit::Primary)).await;
    if save.is_err() {
        active.set_context(plan.prior());
        let failed = active.finish("failed", Some("保存协作结果失败，请核对后再继续"));
        let _=app.db.run_then(true,move|c|{
            Ok(c.execute("UPDATE collaboration_rounds SET jobs=?,running=0 WHERE room_id=? AND id=? AND running",params![failed,rid,row])? == 1)
        }, move |confirmed| {
            if confirmed {
                terminal.committed(TerminalCommit::Fallback);
            }
        }).await;
    }
    if let Some(root) = app.db.path.parent() {
        if (success && save.is_ok() || plan.prior().is_none())
            && let Some(id) = plan.old.as_deref()
        {
            member::discard(root, rid, id)
        }
        if (!success || save.is_err())
            && let Some(id) = ctx
        {
            member::discard(root, rid, &id)
        }
    }
    app.rooms.remove(rid);
    active.final_event();
}
async fn start(
    app: App,
    i: Input,
    rid: i64,
    plan: Plan,
    session: member::Session,
    permit: tokio::sync::OwnedSemaphorePermit,
    mut admission: Admission,
) -> Result {
    let _gate = app.rooms.guard(rid).await;
    if app.rooms.get(rid).is_some() || !app.rooms.list(rid).is_empty() {
        return Err(changed());
    }
    admit_room_work(&app.supervisor)?;
    let queue = i.route.ends_with("/queue");
    let host = app.supervisor.clone();
    let (plan, mut result, committed) = app
        .db
        .run_then(true, move |c| {
            if read(c, rid, &i)? != plan {
                return Err(changed());
            }
            let result = submit(c, rid, &plan, &host, &mut admission)?;
            Ok((plan, result, admission))
        }, |(plan, result, admission)| (plan, result, admission.committed()))
        .await?;
    let active = Active::new(app.hub.clone(), rid, result["round"].take());
    app.rooms.launch(active.clone());
    let snap = active.current();
    app.hub.notify(&format!("r{rid}"), "round.snapshot", &snap);
    room_live::notify(&app.hub, rid);
    let switching = plan.strategy.is_some();
    let running_app = app.clone();
    // A committed row must reach its existing worker even after sealing.
    committed.spawn(move |terminal| run(running_app, active, session, plan, permit, terminal));
    if switching {
        result["round"] = snap;
        app.hub
            .notify(&format!("r{rid}"), "room.updated", &result["room"]);
        Ok(result)
    } else if queue {
        Ok(json!({"queued":false,"round":snap,"queue":[]}))
    } else {
        Ok(snap)
    }
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.isolated || !app.db.writable() || !crate::codex_account::available() {
        return Err(fail(409, "需要独立桌面和可信 Codex CLI"));
    }
    let rid = i.id("room_id")?;
    let permit = app.rooms.slot()?;
    let (i, plan) = app
        .db
        .run(false, move |c| {
            let plan = read(c, rid, &i)?;
            Ok((i, plan))
        })
        .await?;
    let _slot = desktop_accounts::reserve()?;
    let root = app.db.path.parent().ok_or_else(changed)?;
    admit_room_work(&app.supervisor)?;
    let (admission, child) = app.external_member.reserve(&app.supervisor)?.ok_or_else(closing)?;
    let session = timeout(
        Duration::from_secs(45),
        member::prepare(
            root,
            &plan.account,
            rid,
            &plan.spec,
            &plan.cwd,
            plan.prior(),
            &app.supervisor,
            child,
        ),
    )
    .await
    .map_err(|_| fail(504, "协作成员初始化超时"))??;
    // 断开 HTTP 后也必须把已提交的轮次交给运行任务，不能自动重发。
    tokio::spawn(start(app.clone(), i, rid, plan, session, permit, admission))
        .await
        .map_err(|_| fail(500, "协作启动失败"))?
}

pub async fn recover(app: &App) -> Result<()> {
    if !app.isolated {
        return Ok(());
    }
    app.db.run(true,|c|{
        // plan-ui07-1 仅收尾本执行器独立标记的轮次，保留已完成步骤，重启绝不重发。
        let pending=rows(c,r#"SELECT id,jobs AS "jobs#json",plan AS "plan#json"
            FROM collaboration_rounds WHERE running AND CASE WHEN json_valid(jobs,10)
            THEN json_extract(jobs,'$[0].dispatch')='team-v1' ELSE 0 END"#,[])?;
        for mut row in pending{
            if let Some(jobs)=row["jobs"].as_array_mut(){
                for job in jobs{
                    if matches!(job["state"].as_str(),Some("queued"|"running")){
                        job["state"]=json!("failed");job["stage"]=json!("");job["ended"]=json!(roles::stamp());
                        job["error"]=json!("上次运行中断，请核对进度后再继续");
                    }
                }
            }
            if let Some(steps)=row.get_mut("plan").and_then(|p|p.get_mut("steps")).and_then(V::as_array_mut){
                for step in steps{
                    if matches!(step["status"].as_str(),Some("running"|"pending")){step["status"]=json!("stopped");}
                }
            }
            c.execute("UPDATE collaboration_rounds SET jobs=?,plan=?,running=0 WHERE id=? AND running",
                params![row["jobs"],row["plan"],row["id"]])?;
        }
        // plan-20261217-kernel：独立资料库持有独占锁。重启时只结算本服务所有的遗留任务，不重发。
        // Match the parser's JSON/JSON5 text and strict JSONB before inspecting the old job shape.
        c.execute("UPDATE collaboration_rounds SET running=0,jobs=json_set(jobs,'$[0].state','failed',
          '$[0].stage','','$[0].ended',?1,'$[0].error','上次运行中断，请核对已提交的任务后再继续')
          WHERE running AND CASE WHEN json_valid(jobs,10) THEN
            json_array_length(jobs)=1 AND json_extract(jobs,'$[0].agent')='codex'
            AND json_type(jobs,'$[0].account_id')='integer'
          ELSE 0 END",[roles::stamp()])?;
        Ok(())
    }).await
}
