//! plan-ui07-1 轮次持有成员通道，模式只决定调度顺序，成员授权和停止信号不能由规划结果覆盖。
use super::{*,orchestrator as plan};
use crate::{
    codex_account::{self,RoomTurnPoll,member::{self,RoomTurnEnd}},
    desktop_accounts::{self,Stored},
    external_member_lifecycle::{Terminal,TerminalCommit,ChildSlot},
};
use std::time::Duration;
use tokio::{sync::Mutex,time::timeout,task::JoinSet};

pub(super) struct Binding{
    pub account:Stored,pub spec:V,pub cwd:String,pub role:String,pub prior:Option<String>,
}
pub(super) struct AgyBinding{
    pub spec:V,pub cwd:String,pub role:String,pub prior:Option<String>,
}
pub(super) struct Team{
    pub native:Option<MemberJob>,pub codex:Option<Binding>,pub agy:Option<AgyBinding>,
    pub resources:Option<crate::room_resources::BoundResources>,pub templates:Vec<V>,
    pub history:Vec<V>,pub prompt:String,pub mode:String,pub snap:V,pub config:V,pub roles:Vec<V>,pub handoff:V,
}
struct Channel{
    session:Mutex<Option<member::Session>>,
    witness:RoomTurnPoll,
}
struct Run{
    app:App,active:Arc<Active>,team:Team,channel:Option<Channel>,
}
type Outcome=(usize,&'static str,String,String,Option<String>);

impl Team{
    pub(super) fn budget(&self)->usize{
        self.handoff["handoff_max_chars"].as_u64().unwrap_or(8000).clamp(1000,32000) as usize
    }
    fn shared(&self)->String{
        if self.templates.len()<2{return String::new();}
        let mut text=String::new();
        for round in list(&self.handoff["shared_rounds"]).iter().rev(){
            text.push_str(&format!("\n此前共同任务：{}\n",round["prompt"].as_str().unwrap_or("")));
            for reply in list(&round["replies"]){
                text.push_str(&format!("{}：{}\n",reply["agent"],reply["text"].as_str().unwrap_or("")));
                if self.handoff["include_tools"]==true && !list(&reply["files"]).is_empty(){
                    text.push_str(&format!("涉及文件：{}\n",reply["files"]));
                }
            }
        }
        text.chars().take(self.budget()).collect()
    }
}

async fn open(app:&App,active:&Active,binding:&Binding,child:ChildSlot,terminal:&Terminal)->Result<Channel>{
    let root=app.db.path.parent().ok_or_else(||fail(409,"独立资料目录不可用"))?;
    let session=timeout(Duration::from_secs(45),member::prepare(root,&binding.account,active.rid,&binding.spec,
        &binding.cwd,binding.prior.as_deref(),&app.supervisor,child)).await.map_err(|_|fail(504,"Codex 初始化超时"))??;
    Ok(Channel{session:Mutex::new(Some(session)),witness:RoomTurnPoll::with_terminal(terminal.clone())})
}

impl Run{
    async fn invoke(&self,slot:usize,actor:&str,prompt:String)->Result<Outcome>{
        let active=&self.active;
        let shared=self.team.shared();
        let prompt=if shared.is_empty(){prompt}else{format!("{shared}\n本次任务：\n{prompt}")};
        let prompt=match &self.team.resources {
            Some(bundle)=>bundle.apply_prompt(actor,&prompt),
            None=>prompt,
        };
        match actor{
            "chatcoder"=>{
                let mut member=self.team.native.clone().ok_or_else(||fail(409,"本轮没有内置成员"))?;
                let images=if !matches!(&member.auth,MemberAuth::Ta3(_)) && let Some(bundle)=&self.team.resources {
                    bundle.raster_image_paths()
                } else {
                    vec![]
                };
                if let MemberAuth::External(binding)=&member.auth {
                    let mid=member.mid;
                    let stamp=binding.stamp();
                    self.app.db.run(false,move|c|{
                        if !crate::external_dispatch::select(c,mid)?.is_some_and(|current|current.stamp()==stamp){
                            return Err(fail(409,"协作账号或模型已变化，已停止后续派发"));
                        }
                        Ok(())
                    }).await?;
                }
                member.slot=slot;
                Ok(run_one_member(self.app.clone(),active.clone(),active.rid,active.row,member,prompt,images,self.team.history.clone()).await)
            }
            "codex"=>{
                let binding=self.team.codex.as_ref().ok_or_else(||fail(409,"未选择 Codex 成员"))?;
                let channel=self.channel.as_ref().ok_or_else(||fail(409,"Codex 未连接"))?;
                let account=binding.account.clone();
                self.app.db.run(false,move|c|account.verify(c)).await?;
                let mut guard=channel.session.lock().await;
                let session=guard.as_mut().ok_or_else(||fail(409,"只读线程已失效"))?;
                let text=if binding.role.is_empty(){prompt}else{format!("{}\n\n{}",binding.role,prompt)};
                let sent=if let Some(bundle)=&self.team.resources {
                    let input=bundle.codex_turn_input(&text);
                    timeout(Duration::from_secs(900),session.turn_with_input(active,&binding.spec,input,&self.app.supervisor,&channel.witness,slot))
                        .await.map_err(|_|fail(504,"Codex 等待超时"))??
                } else {
                    timeout(Duration::from_secs(900),session.turn(active,&binding.spec,&text,&self.app.supervisor,&channel.witness,slot))
                        .await.map_err(|_|fail(504,"Codex 等待超时"))??
                };
                Ok((slot,if sent{"done"}else{"stopped"},active.slot_text(slot),String::new(),None))
            }
            "antigravity"=>{
                let binding=self.team.agy.as_ref().ok_or_else(||fail(409,"未选择 Antigravity 成员"))?;
                let text=if binding.role.is_empty(){prompt}else{format!("{}\n\n{}",binding.role,prompt)};
                let final_ctx=crate::agy_cli::run_turn(
                    active,slot,&binding.spec,&binding.cwd,&text,binding.prior.as_deref(),
                    self.team.resources.as_ref(),&self.app.supervisor,None
                ).await?;
                if let Some(cid)=&final_ctx {
                    active.progress(|v|{v["jobs"][slot]["context_id"]=json!(cid);});
                }
                let state=if final_ctx.is_some(){"done"}else{"stopped"};
                Ok((slot,state,active.slot_text(slot),String::new(),None))
            }
            _=>Err(fail(409,"成员通道未连接")),
        }
    }

    async fn execute(&self,slot:usize,actor:String,prompt:String)->Outcome{
        let mut stop=self.active.running();
        let mut closing=self.app.supervisor.subscribe();
        let cancelled=|| (slot,"stopped",self.active.slot_text(slot),String::new(),None);
        if *stop.borrow()||self.app.supervisor.is_closing(){return cancelled();}
        tokio::select!{biased;
            _=stop.changed()=>cancelled(),
            _=closing.wait_for(|v|*v)=>cancelled(),
            result=self.invoke(slot,&actor,prompt)=>result.unwrap_or_else(|err|
                (slot,"failed",self.active.slot_text(slot),String::new(),Some(err.1["message"].as_str().unwrap_or("成员执行失败").to_owned()))),
        }
    }
    fn record(&self,result:Outcome){
        let (slot,state,text,thinking,error)=result;
        self.active.progress(|v|{
            let job=&mut v["jobs"][slot];
            job["ended"]=json!(roles::stamp());
            job["state"]=json!(if state=="skipped"{"stopped"}else{state});
            job["stage"]=json!("");
            job["text"]=V::String(text);
            if !thinking.is_empty(){job["thinking"]=V::String(thinking);}
            if let Some(msg)=error{job["error"]=json!(msg);}
            if slot>0 && v["plan"].is_object(){v["plan"]["steps"][slot-1]["status"]=json!(state);}
        });
    }
    async fn checkpoint(&self)->Result<()>{
        let snap=self.active.current();
        let (rid,row)=(self.active.rid,self.active.row);
        self.app.db.run(true,move|c|{
            if c.execute("UPDATE collaboration_rounds SET jobs=?,plan=? WHERE room_id=? AND id=? AND running",
                params![snap["jobs"],snap["plan"],rid,row])?!=1{return Err(fail(409,"协作轮次已变化"));}
            Ok(())
        }).await
    }

    async fn run(self:&Arc<Self>)->Result<()>{
        if self.team.mode=="orchestrated" {
            let agent=self.team.snap["jobs"][0]["agent"].as_str().unwrap_or_default();
            let result=self.execute(0,agent.to_owned(),plan::prompt(&self.team)).await;
            let parsed=(result.1=="done").then(||plan::plan(&self.team,&result.2));
            self.record(result);
            let Some(parsed)=parsed else{return Ok(())};
            self.active.progress(|v|{
                for step in list(&parsed["steps"]){v["jobs"].as_array_mut().unwrap().push(plan::job(&self.team,step));}
                v["plan"]=parsed;
            });
            self.checkpoint().await?;
        }
        let mut queue=JoinSet::new();
        let mut used=0;
        let mut busy=std::collections::HashSet::new();
        loop{
            if *self.active.running().borrow()||self.app.supervisor.is_closing(){break;}
            let snap=self.active.current();
            let jobs=list(&snap["jobs"]);
            let steps=list(&snap["plan"]["steps"]);
            let mut skipped=false;
            for (slot,job) in jobs.iter().enumerate().filter(|(_,j)|j["state"]=="queued"){
                let actor=job["agent"].as_str().unwrap_or_default().to_owned();
                if busy.contains(&actor){continue;}
                let mut prompt=self.team.prompt.clone();
                if self.team.mode=="relay" && slot>0{
                    if !busy.is_empty(){break;}
                    for prev in &jobs[..slot]{
                        if prev["state"]=="done" {
                            let reply=prev["text"].as_str().unwrap_or("").chars().take(self.team.budget()).collect::<String>();
                            prompt.push_str(&format!("\n\n上游成员 {} 的回复：\n{reply}",prev["agent"]));
                        }
                    }
                }else if self.team.mode=="orchestrated"{
                    let step=&steps[slot-1];
                    let deps=list(&step["depends_on"]);
                    let mut previous=steps.iter().filter(|s|deps.contains(&s["id"]));
                    if previous.clone().any(|p|matches!(p["status"].as_str(),Some("failed"|"skipped"|"stopped"))){
                        self.record((slot,"skipped",String::new(),String::new(),Some("前置步骤未完成，已跳过".into())));
                        skipped=true;continue;
                    }
                    if !previous.all(|p|p["status"]=="done"){continue;}
                    prompt=plan::instruction(&self.team,&snap,step);
                }
                self.active.progress(|v|{
                    v["jobs"][slot]["state"]=json!("running");
                    v["jobs"][slot]["stage"]=json!("准备中");
                    if !steps.is_empty(){v["plan"]["steps"][slot-1]["status"]=json!("running");}
                });
                let run=self.clone();
                busy.insert(actor.clone());
                queue.spawn(async move{run.execute(slot,actor,prompt).await});
            }
            if queue.is_empty() && skipped{continue;}
            let Some(next)=queue.join_next().await else{break};
            let result=next.map_err(|_|fail(500,"协作步骤意外中断"))?;
            busy.remove(jobs[result.0]["agent"].as_str().unwrap_or_default());
            let extra=if !steps.is_empty() && result.1=="done"{
                plan::rework(&self.team,&snap["plan"],&steps[result.0-1],&result.2,used)
            }else{vec![]};
            self.record(result);
            if !extra.is_empty(){
                used+=1;
                self.active.progress(|v|{
                    for step in extra{
                        v["jobs"].as_array_mut().unwrap().push(plan::job(&self.team,&step));
                        v["plan"]["steps"].as_array_mut().unwrap().push(step);
                    }
                });
            }
            if jobs.len()>1{self.checkpoint().await?;}
        }
        queue.shutdown().await;
        Ok(())
    }
}

fn finish(active:&Active,error:Option<&str>){
    active.progress(|v|{
        let state=if error.is_some(){"failed"}else{"stopped"};
        for job in v["jobs"].as_array_mut().unwrap(){
            if matches!(job["state"].as_str(),Some("queued"|"running")){
                job["state"]=json!(state);job["stage"]=json!("");job["ended"]=json!(roles::stamp());
                if let Some(message)=error{job["error"]=json!(message);}
            }
        }
        if let Some(steps)=v.get_mut("plan").and_then(|p|p.get_mut("steps")).and_then(V::as_array_mut){
            for s in steps{
                if matches!(s["status"].as_str(),Some("running"|"pending")){s["status"]=json!(state);}
            }
        }
    });
}

async fn persist(run:&Run,ctx:Option<String>,terminal:Option<Terminal>)->Result<()>{
    let (rid,row)=(run.active.rid,run.active.row);
    let snap=run.active.current();
    let update_codex=run.channel.is_some()&&list(&snap["jobs"]).iter().any(|j|j["agent"]=="codex"&&j["state"]=="done");
    let mut jobs=snap["jobs"].clone();
    for j in jobs.as_array_mut().unwrap(){
        if update_codex && j["agent"]=="codex" && j["state"]=="done"{j["context_id"]=json!(ctx);}
    }
    let finished=jobs.clone();
    run.app.db.run_then(true,move|c|{
        if c.execute("UPDATE collaboration_rounds SET jobs=?,plan=?,running=0 WHERE room_id=? AND id=? AND running",
            params![jobs,snap["plan"],rid,row])?!=1{return Err(fail(409,"协作轮次已变化"));}
        if let Some(j)=list(&jobs).iter().find(|j|j["agent"]=="chatcoder"&&j["state"]=="done"&&j["step_id"]!="plan"){
            c.execute("UPDATE collaboration_rooms SET contexts=json_set(coalesce(contexts,'{}'),'$.chatcoder',?),updated=? WHERE id=?",
                params![j["context_id"].as_str(),roles::stamp(),rid])?;
        }
        if update_codex{
            c.execute("UPDATE collaboration_rooms SET contexts=json_set(coalesce(contexts,'{}'),'$.codex',?),updated=? WHERE id=?",
                params![ctx,roles::stamp(),rid])?;
        }
        if let Some(j)=list(&jobs).iter().find(|j|j["agent"]=="antigravity"&&j["state"]=="done"&&j["context_id"].as_str().is_some_and(|s|!s.is_empty())){
            c.execute("UPDATE collaboration_rooms SET contexts=json_set(coalesce(contexts,'{}'),'$.antigravity',?),updated=? WHERE id=?",
                params![j["context_id"].as_str(),roles::stamp(),rid])?;
        }
        Ok(())
    },move |()|if let Some(t)=terminal{t.committed(TerminalCommit::Primary)}).await?;
    run.active.progress(|v|{v["jobs"]=finished;v["running"]=json!(false);v["stopping"]=json!(false);});
    Ok(())
}

fn launch(app:&App,rid:i64,team:&Team)->Arc<Active>{
    let active=Active::new(app.hub.clone(),rid,team.snap.clone());
    app.rooms.launch(active.clone());
    app.hub.notify(&format!("r{rid}"),"round.snapshot",&active.current());
    crate::room_live::notify(&app.hub,rid);
    active
}

fn worker(app:App,mut active:Arc<Active>,mut team:Team,mut external:Option<(ChildSlot,Terminal)>)->std::pin::Pin<Box<dyn std::future::Future<Output=()>+Send>>{
    Box::pin(async move{
    let rid=active.rid;
    loop{
        let mut terminal=None;
        let mut failure=None;
        let mut stop=active.running();
        let channel=if let (Some((child,t)),Some(binding))=(external.take(),team.codex.as_ref()){
            let mut close=app.supervisor.subscribe();
            let result=if *stop.borrow()||app.supervisor.is_closing(){None}else{
                tokio::select!{biased;
                    _=stop.changed()=>None,
                    _=close.wait_for(|v|*v)=>None,
                    ready=open(&app,&active,binding,child,&t)=>Some(ready),
                }
            };
            terminal=Some(t);
            match result{Some(Ok(channel))=>Some(channel),Some(Err(e))=>{failure=Some(e);None},None=>None}
        }else{None};
        let run=Arc::new(Run{app:app.clone(),active:active.clone(),team,channel});
        if failure.is_none() && !app.supervisor.is_closing(){failure=run.run().await.err();}
        finish(&active,failure.as_ref().and_then(|e|e.1["message"].as_str()));
        let mut ctx=None;
        let snapshot=active.current();
        let codex_jobs=list(&snapshot["jobs"]).iter().filter(|j|j["agent"]=="codex");
        if let Some(ch)=&run.channel && codex_jobs.clone().any(|j|j["state"]=="done")
            && let Some(session)=ch.session.lock().await.take()
            && let Ok(RoomTurnEnd::Completed(id))=session.archive(rid).await{ctx=id;}
        let _guard=app.rooms.guard(rid).await;
        let stopped=*stop.borrow();
        let saved=persist(&run,ctx.clone(),terminal.clone()).await;
        if saved.is_err(){
            let mut fallback=active.current();
            for j in fallback["jobs"].as_array_mut().unwrap(){
                j["state"]=json!("failed");j["error"]=json!("保存协作结果失败，请刷新核对");
            }
            if let Some(steps)=fallback.get_mut("plan").and_then(|p|p.get_mut("steps")).and_then(V::as_array_mut){for s in steps{s["status"]=json!("failed");}}
            fallback["running"]=json!(false);
            active.progress(|v|{v["jobs"]=fallback["jobs"].clone();v["plan"]=fallback["plan"].clone();v["running"]=json!(false);});
            let row=active.row;
            let _=app.db.run_then(true,move |c|Ok(c.execute("UPDATE collaboration_rounds SET jobs=?,plan=?,running=0 WHERE room_id=? AND id=? AND running",
                params![fallback["jobs"],fallback["plan"],rid,row])?==1),move|ok|if ok && let Some(t)=terminal{t.committed(TerminalCommit::Fallback)}).await;
        }
        if let Some(root)=app.db.path.parent() && let Some(binding)=&run.team.codex{
            if saved.is_ok() && ctx.is_some() && ctx!=binding.prior && let Some(old)=&binding.prior{member::discard(root,rid,old);}
            if saved.is_err() && let Some(id)=&ctx && Some(id)!=binding.prior.as_ref(){member::discard(root,rid,id);}
        }
        app.rooms.remove(rid);
        active.final_event();
        if saved.is_err()||app.supervisor.is_closing(){break;}
        let Some(next)=app.rooms.first(rid,stopped) else{break};
        let Some(id)=next["id"].as_str().map(str::to_owned) else{break};
        let wire=app.engine.wire.clone();
        let needs_codex=list(&next["targets"]).iter().any(|v|v=="codex");
        if needs_codex {
            // plan-ui08-1 混合队列出队若包含 Codex，必须重新取得账号租约并核对绑定，移交给 Committed::spawn 独立生命周期，绝不偷换账号。
            if !app.isolated || !app.db.writable() || !codex_account::available() {
                let _=crate::room_runtime::clear(&app,rid,None);
                app.hub.notify(&format!("r{rid}"),"room.queue_error",&json!({"room_id":rid,"item_id":id,"message":"Codex CLI 不可用，队列已暂停"}));
                break;
            }
            let Ok(acct_lease)=desktop_accounts::reserve() else {
                let _=crate::room_runtime::clear(&app,rid,None);
                app.hub.notify(&format!("r{rid}"),"room.queue_error",&json!({"room_id":rid,"item_id":id,"message":"Codex 账号正忙，队列已暂停"}));
                break;
            };
            let Ok(Some((mut ticket,child)))=app.external_member.reserve(&app.supervisor) else {
                let _=crate::room_runtime::clear(&app,rid,None);
                break;
            };
            let host=app.supervisor.clone();
            match app.db.run_then(true,move|c|{
                let next_team=prepare_multi(c,&wire,rid,&next,Some((&mut ticket,&host)))?;
                Ok((next_team,ticket))
            },|(next_team,ticket)|(next_team,ticket.committed())).await {
                Ok((next_team,committed))=>{
                    let next_active=launch(&app,rid,&next_team);
                    let _=app.rooms.discard(rid,&app.hub,&id);
                    let next_app=app.clone();
                    committed.spawn(move|next_terminal|async move{
                        let _acct=acct_lease;
                        worker(next_app,next_active,next_team,Some((child,next_terminal))).await;
                    });
                }
                Err(e)=>{
                    let _=crate::room_runtime::clear(&app,rid,None);
                    app.hub.notify(&format!("r{rid}"),"room.queue_error",&json!({"room_id":rid,"item_id":id,"message":e.1["message"]}));
                }
            }
            break;
        } else {
            match app.db.run(true,move|c|prepare_multi(c,&wire,rid,&next,None)).await{
                Ok(next_team)=>{
                    team=next_team;
                    active=launch(&app,rid,&team);
                    let _=app.rooms.discard(rid,&app.hub,&id);
                }
                Err(e)=>{
                    let _=crate::room_runtime::clear(&app,rid,None);
                    app.hub.notify(&format!("r{rid}"),"room.queue_error",&json!({"room_id":rid,"item_id":id,"message":e.1["message"]}));
                    break;
                }
            }
        }
    }
    })
}

pub(crate) async fn dispatch(app:&App,body:V,rid:i64)->Result{
    let permit=app.rooms.slot()?;
    let wire=app.engine.wire.clone();
    let host=app.supervisor.clone();
    codex_account::admit_room_work(&host)?;
    let background=app.clone();
    if list(&body["targets"]).iter().any(|v|v=="codex"){
        if !app.isolated || !app.db.writable() || !codex_account::available() || !app.rooms.list(rid).is_empty(){
            return Err(fail(409,"请先核对独立桌面、可信 Codex CLI 与待发队列"));
        }
        let account=desktop_accounts::reserve()?;
        let (mut ticket,child)=app.external_member.reserve(&host)?.ok_or_else(||fail(503,"工作台正在关闭"))?;
        let (team,committed)=app.db.run_then(true,move|c|{
            let team=prepare_multi(c,&wire,rid,&body,Some((&mut ticket,&host)))?;
            Ok((team,ticket))
        },|(team,ticket)|(team,ticket.committed())).await?;
        let active=launch(app,rid,&team);
        let snap=active.current();
        committed.spawn(move|terminal|async move{
            let _leases=(permit,account);
            worker(background,active,team,Some((child,terminal))).await;
        });
        Ok(snap)
    }else{
        let team=app.db.run(true,move|c|prepare_multi(c,&wire,rid,&body,None)).await?;
        let active=launch(app,rid,&team);
        let snap=active.current();
        tokio::spawn(async move{
            let _permit=permit;
            worker(background,active,team,None).await;
        });
        Ok(snap)
    }
}
