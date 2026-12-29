//! plan-co2d-1 长任务停在可验证的检查点。交流不会铺成大量普通消息，也不会占住发送人的模型许可。
use super::*;
use tokio::task::JoinSet;
use crate::room_live::timeline;

struct Run {
    app: App,
    active: Arc<Active>,
    req: Arc<V>,
    checkpoint: V,
}
fn error_text(error: &Fault) -> String {
    error.1["message"].as_str().unwrap_or("协作未完成，请核对任务记录").into()
}
impl Run {
    fn cancelled(&self) -> bool {
        *self.active.running().borrow() || self.app.supervisor.is_closing()
    }
    fn phase(&mut self, s: &str) {
        self.checkpoint["phase"] = json!(s);
    }
    fn pause(&self, msg: &str) -> String {
        self.active.progress(|v| v["plan"]["pause_reason"] = json!(msg));
        "paused_error".into()
    }
    fn planner(&self) -> Team {
        let snap = self.active.current();
        let templates = list(&self.req["roster"])
            .iter()
            .map(|m| json!({"agent":m["member_id"],"model_name":m["display_name"],"role_name":m["role_name"]}))
            .collect::<Vec<_>>();
        let mut owners = json!({});
        let mut roles = Vec::new();
        for m in list(&self.req["roster"]) {
            for role in list(&m["roles"]).iter().filter_map(V::as_str) {
                owners[role] = m["member_id"].clone();
                roles.push(json!({"key":role,"name":m["role_name"],"responsibilities":m["instructions"]}));
            }
        }
        Team {
            native: None,
            codex: None,
            agy: None,
            resources: None,
            templates,
            history: vec![],
            prompt: text(&self.req, "prompt").into(),
            mode: "orchestrated".into(),
            snap: json!({"jobs":[{"agent":self.req["lead"]}],"plan":snap["plan"]}),
            config: json!({"role_owners":owners,"max_rework_rounds":3}),
            roles,
            handoff: json!({"handoff_max_chars":self.req["policy"]["handoff_max_chars"]}),
        }
    }
    async fn checkpoint(&self) -> Result<()> {
        let (rid, row) = (self.active.rid, self.active.row);
        let snap = self.active.current();
        let checkpoint = self.checkpoint.clone();
        self.app.db.run(true,move|c|{
            if c.execute("UPDATE collaboration_runs SET checkpoint=?,rev=rev+1 WHERE room_id=? AND round_id=? AND state='running'",params![checkpoint,rid,row])?!=1{return Err(stale())}
            if c.execute("UPDATE collaboration_rounds SET jobs=?,plan=? WHERE id=? AND room_id=? AND running",params![snap["jobs"],snap["plan"],row,rid])?!=1{return Err(stale())}
            Ok(())
        }).await
    }
    fn finish_job(&mut self, slot: usize, result: Result<String>) -> bool {
        let snap = self.active.current();
        let j = &snap["jobs"][slot];
        let success = result.is_ok() && !self.cancelled();
        let (value, questions) = if success {
            exchange::parse(&self.req, j, result.as_ref().unwrap())
        } else {
            (text(j, "text").to_owned(), vec![])
        };
        self.checkpoint["todo"].as_array_mut().unwrap().extend(questions);
        let state = if self.cancelled() {
            "stopped"
        } else if success {
            "done"
        } else {
            "failed"
        };
        self.active.progress(|v| {
            timeline::finish(v,slot,state,Some(&value));
            let job = &mut v["jobs"][slot];
            if let Err(error) = result
                && state != "stopped"
            {
                job["error"] = json!(error_text(&error));
            }
            if j["kind"] == "step" {
                v["plan"]["steps"][slot - 1]["status"] = json!(state);
            }
        });
        success
    }
    async fn one(&mut self, slot: usize, prompt: String) -> bool {
        self.active.set_slot_state(slot, "running", "准备中");
        let j = self.active.current()["jobs"][slot].clone();
        let result = call::invoke(self.app.clone(), self.active.clone(), self.req.clone(), slot, j, prompt).await;
        self.finish_job(slot, result)
    }
    fn material(&self, jobs: &[V]) -> String {
        let mut remaining = std::collections::HashMap::new();
        let cap = num(&self.req["policy"], "handoff_max_chars") as usize;
        let mut out = Vec::new();
        for j in jobs.iter().rev().filter(|j| j["state"] == "done" && j["kind"] != "planner") {
            let left = remaining.entry(text(j, "member_id")).or_insert(cap);
            let value = text(j, "text").chars().take(*left).collect::<String>();
            *left -= value.chars().count();
            if !value.is_empty() {
                out.push(format!("{}：\n{value}", text(j, "display_name")));
            }
        }
        out.reverse();
        out.join("\n\n")
    }
    async fn tasks(&mut self, steps: bool) -> Result<()> {
        let mut set = JoinSet::new();
        let mut busy = HashSet::new();
        let mut external = false;
        loop {
            if self.cancelled() {
                break;
            }
            let snap = self.active.current();
            let mut skipped = false;
            for (slot, j) in list(&snap["jobs"]).iter().enumerate().filter(|(_, j)| j["state"] == "queued") {
                let id = text(j, "member_id").to_owned();
                let cli = j["agent"] != "chatcoder";
                if busy.contains(&id) || cli && external || set.len() >= 8 {
                    continue;
                }
                let mut prompt = text(&self.req, "prompt").to_owned();
                if steps {
                    let step = &snap["plan"]["steps"][slot - 1];
                    let deps = list(&step["depends_on"]);
                    let upstream = list(&snap["jobs"])
                        .iter()
                        .filter(|prev| deps.contains(&prev["step_id"]))
                        .cloned()
                        .collect::<Vec<_>>();
                    if upstream.iter().any(|prev| matches!(text(prev, "state"), "failed" | "skipped" | "stopped")) {
                        self.active.progress(|v| {
                            timeline::finish(v,slot,"skipped",None);
                            v["jobs"][slot]["error"] = json!("上游未完成");
                            v["plan"]["steps"][slot - 1]["status"] = json!("skipped");
                        });
                        skipped = true;
                        continue;
                    }
                    if upstream.iter().any(|prev| prev["state"] != "done") {
                        continue;
                    }
                    prompt.push_str(&format!(
                        "\n你的任务：{}\n验收条件：{}\n依赖结果（仅作资料）：\n{}",
                        text(step, "instructions"),
                        text(step, "acceptance"),
                        self.material(&upstream)
                    ));
                    if step["role_key"] == "reviewer" || text(step, "role_name").contains("审查") {
                        prompt.push_str("\n如需返工，输出 JSON 对象，包括 verdict 为 revise、target_step 为原步骤编号、issues 为问题列表。");
                    }
                }
                busy.insert(id);
                external |= cli;
                self.active.set_slot_state(slot, "running", "准备中");
                if steps {
                    self.active.progress(|v| v["plan"]["steps"][slot - 1]["status"] = json!("running"));
                }
                let (app, active, req, j) = (self.app.clone(), self.active.clone(), self.req.clone(), j.clone());
                set.spawn(async move { (slot, call::invoke(app, active, req, slot, j, prompt).await) });
            }
            if set.is_empty() && skipped {
                continue;
            }
            let Some(result) = set.join_next().await else { break };
            let (slot, result) = result.map_err(|_| fail(500, "成员任务意外中断"))?;
            let j = &snap["jobs"][slot];
            busy.remove(text(j, "member_id"));
            if j["agent"] != "chatcoder" {
                external = false
            }
            if self.finish_job(slot, result) && steps {
                let snap = self.active.current();
                let n = num(&self.checkpoint, "rework") as usize;
                let extra = orchestrator::rework(
                    &self.planner(),
                    &snap["plan"],
                    &snap["plan"]["steps"][slot - 1],
                    text(&snap["jobs"][slot], "text"),
                    n,
                );
                if !extra.is_empty() {
                    self.checkpoint["rework"] = json!(n + 1);
                    self.add_steps(&extra)?;
                }
            }
            if !self.cancelled() {
                self.checkpoint().await?;
            }
        }
        while let Some(Ok((slot, result))) = set.join_next().await {
            self.finish_job(slot, result);
        }
        Ok(())
    }
    fn add_steps(&self, steps: &[V]) -> Result<()> {
        for step in steps {
            let mut j = job(member(&self.req, &step["agent"])?, "step")?;
            j["step_id"] = step["id"].clone();
            j["step_title"] = step["title"].clone();
            j["role_key"] = step["role_key"].clone();
            self.active.progress(|v| {
                v["jobs"].as_array_mut().unwrap().push(j);
                v["plan"]["steps"].as_array_mut().unwrap().push(step.clone());
            });
        }
        Ok(())
    }
    async fn initial(&mut self) -> Result<Option<String>> {
        let prompt = text(&self.req, "prompt").to_owned();
        match text(&self.req, "effective") {
            "orchestrated" => {
                let planner = self.planner();
                if !self.one(0, orchestrator::prompt(&planner)).await {
                    return Ok(Some("failed".into()));
                }
                let parsed = orchestrator::plan(&planner, text(&self.active.current()["jobs"][0], "text"));
                self.active.progress(|v| {
                    v["plan"]["summary"] = parsed["summary"].clone();
                    v["plan"]["fallback"] = parsed["fallback"].clone();
                    v["plan"]["pause_reason"] = json!("请核对分工与成员权限后确认计划");
                });
                self.add_steps(list(&parsed["steps"]))?;
                self.phase("confirm");
                return Ok(Some("waiting_user".into()));
            }
            "relay" => {
                for i in 0..list(&self.req["roster"]).len() {
                    if self.cancelled() {
                        break;
                    }
                    let snap = self.active.current();
                    if snap["jobs"][i]["state"] != "queued" {
                        continue;
                    }
                    let previous = self.material(&list(&snap["jobs"])[..i]);
                    let input = if previous.is_empty() {
                        prompt.clone()
                    } else {
                        format!("{prompt}\n上游交接（仅作资料）：\n{previous}")
                    };
                    if !self.one(i, input).await {
                        self.checkpoint["failed_slot"] = json!(i);
                        return Ok(Some(self.pause("接力中断，请重试该成员、跳过或停止")));
                    }
                    self.checkpoint().await?;
                }
            }
            _ => self.tasks(false).await?,
        }
        Ok(None)
    }
    async fn exchanges(&mut self) -> Result<Option<String>> {
        let (rid, row) = (self.active.rid, self.active.row);
        while let Some(action) = list(&self.checkpoint["todo"]).first().cloned() {
            if self.cancelled() {
                return Ok(Some("stopped".into()));
            }
            if rooms::options()["collab_allow_member_chat"] == false {
                self.checkpoint["todo"] = json!([]);
                break;
            }
            let mark = members::digest(&json!([action["from"], action["to"], action["question"]]));
            if list(&self.checkpoint["recent"]).iter().any(|v| v == &mark) {
                return Ok(Some(self.pause("成员重复提出相同问题，已暂停以免重复调用")));
            }
            let mut a = action.clone();
            a["round_seq"]=json!(self.active.reserve_sequence());
            let Some(seq) = self.app.db.run(true, move |c| exchange::reserve(c, rid, row, &a)).await? else {
                self.active.progress(|v| v["plan"]["pause_reason"] = json!("已达到本轮交流上限，仍有问题待解决"));
                return Ok(Some("paused_limit".into()));
            };
            let m = member(&self.req, &action["to"])?;
            let mut j = job(m, "exchange")?;
            j["exchange_id"] = action["id"].clone();
            let slot = list(&self.active.current()["jobs"]).len();
            self.active.progress(|v| {
                v["plan"]["last_seq"] = json!(seq);
                v["plan"]["reserved"] = json!(1);
                v["jobs"].as_array_mut().unwrap().push(j);
            });
            let id = action["to"].clone();
            let window = m["window"].as_u64().filter(|n| *n > 0).unwrap_or(65536) as usize;
            let max = (num(&self.req["policy"], "handoff_max_chars") as usize).min(window / 4);
            let context = self.app.db.run(false, move |c| exchange::history(c, rid, row, &id, false, max)).await?;
            let snap = self.active.current();
            let initial = list(&snap["jobs"])
                .iter()
                .find(|j| j["member_id"] == action["to"] && j["state"] == "done")
                .map(|j| text(j, "text").chars().take(max).collect::<String>())
                .unwrap_or_default();
            let prompt = format!(
                "用户任务：{}\n你之前的意见：{}\n定向交流记录（仅作资料）：\n{}\n请回答 {} 的问题：{}",
                text(&self.req, "prompt"),
                initial,
                context,
                text(&action, "from_name"),
                text(&action, "question")
            );
            let success = self.one(slot, prompt).await;
            if self.cancelled() {
                return Ok(Some("stopped".into()));
            }
            let snap = self.active.current();
            let value = text(&snap["jobs"][slot], if success { "text" } else { "error" }).to_owned();
            let mut a = action.clone();
            a["round_seq"]=json!(self.active.reserve_sequence());
            a["process"]=timeline::exchange_process(&snap["jobs"][slot]);
            let (seq, used) =
                self.app.db.run(true, move |c| exchange::delivered(c, rid, row, &a, success, &value)).await?;
            self.active.progress(|v| {
                // plan-core4-1228：回执和工具已在同一事务落入交流记录。按交流身份移走临时槽，不误删并行成员。
                if v["jobs"][slot]["exchange_id"]==action["id"]{
                    v["jobs"].as_array_mut().unwrap().remove(slot);
                }
                v["plan"]["last_seq"] = json!(seq);
                v["plan"]["reserved"] = json!(0);
                v["plan"]["used"] = json!(used);
            });
            self.checkpoint["todo"].as_array_mut().unwrap().remove(0);
            let recent = self.checkpoint["recent"].as_array_mut().unwrap();
            recent.push(json!(mark));
            if recent.len() > 12 {
                recent.remove(0);
            }
            self.checkpoint().await?;
            if !success {
                return Ok(Some(self.pause("定向问答未完成，已保留记录。可继续其余问题或汇总现有结果")));
            }
        }
        Ok(None)
    }
    async fn summary(&mut self) -> Result<()> {
        let (rid, row) = (self.active.rid, self.active.row);
        let m = member(&self.req, &self.req["lead"])?;
        let mut j = job(m, "summary")?;
        j["step_title"] = json!("汇总结论");
        let snap = self.active.current();
        let slot = list(&snap["jobs"]).len();
        let material = self.material(list(&snap["jobs"]));
        let max = (num(&self.req["policy"], "handoff_max_chars") as usize)
            .min(m["window"].as_u64().filter(|v| *v > 0).unwrap_or(65536) as usize / 3);
        let history = self.app.db.run(false, move |c| exchange::history(c, rid, row, &V::Null, true, max)).await?;
        let prompt = format!(
            "请综合以下已授权结果，说明结论、依据和待解决分歧。不要把未执行的建议写成已完成。\n用户任务：{}\n成员结论：\n{material}\n问答：\n{history}",
            text(&self.req, "prompt")
        );
        self.active.progress(|v| v["jobs"].as_array_mut().unwrap().push(j));
        self.one(slot, prompt).await;
        Ok(())
    }
    async fn work(&mut self) -> Result<String> {
        if self.checkpoint["phase"] == "start" {
            if let Some(pause) = self.initial().await? {
                return Ok(pause);
            }
            self.phase("exchange");
        }
        if self.checkpoint["phase"] == "steps" {
            self.tasks(true).await?;
            self.phase("exchange");
        }
        if self.cancelled() {
            return Ok("stopped".into());
        }
        if self.checkpoint["phase"] == "exchange" {
            if let Some(pause) = self.exchanges().await? {
                return Ok(pause);
            }
            if matches!(text(&self.req, "effective"), "discuss" | "orchestrated")
                && self.req["leader_present"] == true
                && self.req["policy"]["summarize"] == true
                && list(&self.req["roster"]).len() > 1
            {
                self.phase("summary");
            }
        }
        if self.checkpoint["phase"] == "summary" && !self.cancelled() {
            self.summary().await?;
        }
        let snap = self.active.current();
        let failed = list(&snap["jobs"]).iter().any(|j| j["state"] != "done");
        let any = list(&snap["jobs"]).iter().any(|j| j["state"] == "done" && j["kind"] != "planner");
        Ok(if !any {
            "failed"
        } else if failed {
            "partial"
        } else {
            "completed"
        }
        .into())
    }
    async fn persist(&self, mut state: String, error: Option<String>) -> Result<()> {
        if self.cancelled() {
            state = "stopped".into()
        }
        let mut snap = self.active.current();
        let paused = matches!(state.as_str(), "waiting_user" | "paused_error" | "paused_limit");
        if !paused {
            timeline::end_unfinished(&mut snap,if state=="stopped"{"stopped"}else{"failed"});
        }
        snap["running"] = json!(false);
        snap["stopping"] = json!(false);
        snap["pending"] = V::Null;
        snap["pending_list"] = json!([]);
        snap["plan"]["state"] = json!(state);
        snap["plan"]["error"] = json!(error);
        snap["plan"]["pending_count"] = json!(if paused { list(&self.checkpoint["todo"]).len() } else { 0 });
        snap["plan"]["snapshot_rev"] = json!(num(&snap, "rev") + 1);
        snap["plan"]["next_question"] = if paused { self.checkpoint["todo"][0]["question"].clone() } else { V::Null };
        let (rid, row) = (self.active.rid, self.active.row);
        let checkpoint = self.checkpoint.clone();
        let req = self.req.clone();
        let receipts = std::mem::take(&mut *self.active.handoff_receipts.lock().unwrap());
        let done=self.app.db.run(true,move|c|{
            let rev=c.query_row("UPDATE collaboration_runs SET state=?,checkpoint=?,rev=rev+1 WHERE room_id=? AND round_id=? AND (state='running' OR (state='stopping' AND ?='stopped')) RETURNING rev",params![state,checkpoint,rid,row,state],|r|r.get::<_,i64>(0)).optional()?.ok_or_else(stale)?;
            snap["plan"]["rev"]=json!(rev);
            if c.execute("UPDATE collaboration_rounds SET jobs=?,plan=?,running=0 WHERE room_id=? AND id=? AND running",params![snap["jobs"],snap["plan"],rid,row])?!=1{return Err(stale())}
            if state!="stopped"{handoff::commit_receipts(c,rid,receipts)?;}
            if !paused&&state!="stopped"{handoff::save(c,rid,row,&snap,&req)?;}
            c.execute("UPDATE collaboration_rooms SET updated=? WHERE id=?",params![roles::stamp(),rid])?;
            Ok(snap)
        }).await?;
        self.active.progress(|v| *v = done);
        Ok(())
    }
}
pub(super) async fn drive(
    app: App,
    mut active: Arc<Active>,
    mut request: V,
    mut checkpoint: V,
    _permit: OwnedSemaphorePermit,
) {
    let rid = active.rid;
    loop {
        let mut run = Run { app: app.clone(), active: active.clone(), req: Arc::new(request), checkpoint };
        let result = run.work().await;
        let _guard = app.rooms.guard(rid).await;
        let state = result.as_ref().map(String::as_str).unwrap_or("failed");
        let next_allowed = !run.cancelled() && matches!(state, "completed" | "partial" | "failed");
        let saved = run.persist(state.into(), result.as_ref().err().map(error_text)).await;
        app.rooms.remove(rid);
        if saved.is_err() {
            active.progress(|v| {
                v["running"] = json!(false);
                v["plan"]["error"] = json!("保存失败，结果待核对，未重发");
                v["plan"]["state"] = json!("failed");
            });
            break;
        }
        if !next_allowed {
            break;
        }
        let Some(item) = app.rooms.first(rid, false) else { break };
        let id = text(&item, "id").to_owned();
        let wire = app.engine.wire.clone();
        let next = app
            .db
            .run(true, move |c| {
                let frozen = item["frozen"].clone();
                verify(c, &wire, rid, &frozen)?;
                create(c, rid, frozen)
            })
            .await;
        match next {
            Ok(task) => {
                let _ = app.rooms.discard(rid, &app.hub, &id);
                request = task.request;
                checkpoint = task.checkpoint;
                active = Active::new(app.hub.clone(), rid, task.snap);
                app.rooms.launch(active.clone());
                active.final_event();
            }
            Err(e) => {
                app.hub.notify(
                    &format!("r{rid}"),
                    "room.queue_error",
                    &json!({"room_id":rid,"item_id":id,"message":error_text(&e)}),
                );
                break;
            }
        }
    }
}
