//! plan-20261217-kernel：按账号显式发现模型。模型清单不能代替发送时的身份与能力复核。
use super::{Process, RoomTurnPoll, admit_room_phase, admit_room_work, failed, history};
use crate::{
    App,
    desktop_accounts::{self, Stored},
    external_member_lifecycle::ChildSlot,
    prefix::list,
    room_live::Active,
    store::*,
    supervisor::Supervisor,
};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::timeout;

fn stale() -> Fault {
    fail(409, "账号或模型已变化，请重新扫描")
}
fn check_model(models: &V, spec: &V) -> Result<()> {
    let model = list(models)
        .iter()
        .find(|m| m["id"] == spec["model"])
        .ok_or_else(stale)?;
    if !spec["effort"].is_null()
        && spec["effort"] != ""
        && !list(&model["efforts"]).contains(&spec["effort"])
    {
        return Err(fail(422, "模型不支持该思考深度"));
    }
    Ok(())
}
#[derive(Clone, Default)]
pub(crate) struct Catalog(Arc<Mutex<Option<(i64, PathBuf, V)>>>);
impl Catalog {
    pub fn check(&self, c: &Connection, choice: &V) -> Result<()> {
        let id = desktop_accounts::active(c)?.id;
        let lock = self.0.lock().map_err(|_| stale())?;
        let (_, _, models) = lock
            .as_ref()
            .filter(|(account,p,_)| *account == id && Some(p)==super::locate_executable().ok().as_ref())
            .ok_or_else(stale)?;
        if choice["account_id"] != id {
            return Err(stale());
        }
        check_model(models, choice)
    }
}
async fn open(
    root: &Path, account: &Stored, room: Option<&Supervisor>, slot: Option<ChildSlot>,
) -> Result<Process> {
    admit_room_phase(room)?;
    let secret = account.open()?;
    let mut rpc = Process::open_with_room_admission(root, Some(&secret), room, slot).await?;
    admit_room_phase(room)?;
    if rpc.identify(false, false).await?.uid != account.uid {
        return Err(stale());
    }
    Ok(rpc)
}
async fn list_models(rpc: &mut Process, room: Option<&Supervisor>) -> Result {
    let mut cursor = V::Null;
    let mut models: Vec<V> = vec![];
    for _ in 0..12 {
        admit_room_phase(room)?;
        let response = rpc.call("model/list", json!({"cursor":cursor})).await?;
        for model in response["data"].as_array().ok_or_else(failed)? {
            if model["hidden"] == true {
                continue;
            }
            let id = model["model"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
                .ok_or_else(failed)?;
            if models.iter().any(|v| v["id"] == id) {
                continue;
            }
            if models.len() >= 512 {
                return Err(failed());
            }
            let levels = list(&model["supportedReasoningEfforts"])
                .iter()
                .filter_map(|e| e["reasoningEffort"].as_str())
                .filter(|v| !v.is_empty() && v.len() <= 40)
                .take(32)
                .collect::<Vec<_>>();
            let default = model["defaultReasoningEffort"]
                .as_str()
                .filter(|v| levels.contains(v))
                .unwrap_or_default();
            let name = model["displayName"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 200)
                .unwrap_or(id);
            models.push(json!({"id":id,"name":name,"efforts":levels,"default":default,"preferred":model["isDefault"]==true}));
        }
        let Some(next) = response["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
            models.sort_by_key(|v| v["preferred"] != true);
            return Ok(V::Array(models));
        };
        if next.len() > 2048 || cursor == next {
            return Err(failed());
        }
        cursor = json!(next);
    }
    Err(failed())
}
pub async fn models(app: &App, refresh: bool) -> Result {
    let exe_path = super::locate_executable().ok();
    let path_str = exe_path.as_ref().map(|p| crate::files::plain(p)).unwrap_or_default();
    let unavailable = |msg: &str| json!({"agent":"codex","installed":exe_path.is_some(),"models":[],"path":path_str,"error":msg});
    if exe_path.is_none() {
        return Ok(unavailable("未找到 Codex CLI，请安装后运行 codex login"));
    }
    let account = match app.db.run(false, desktop_accounts::active).await {
        Ok(a) => Some(a),
        Err(e) if matches!(e.0.as_u16(), 404 | 409) => None,
        Err(e) => return Err(e),
    };
    let id = account.as_ref().map(|a| a.id).unwrap_or(0);
    let cache = &app.codex_models.0;
    let cached = if !refresh {
        cache.lock().ok().and_then(|g| g.as_ref().filter(|(n,p,_)| *n == id && Some(p)==exe_path.as_ref()).map(|(_,_,v)| v.clone()))
    } else {
        None
    };
    let models = if let Some(v) = cached {
        v
    } else {
        let _permit = desktop_accounts::reserve()?;
        let mut rpc = if let Some(ref acc) = account {
            let root = app.db.path.parent().ok_or_else(failed)?;
            open(root, acc, None, None).await?
        } else {
            Process::open_local().await?
        };
        let found = timeout(Duration::from_secs(30), list_models(&mut rpc, None))
            .await
            .map_err(|_| failed())??;
        if let Some(acc) = account {
            app.db.run(false, move |c| acc.verify(c)).await?;
        }
        if exe_path!=super::locate_executable().ok(){return Err(stale());}
        *cache.lock().map_err(|_| stale())? = Some((id,exe_path.clone().ok_or_else(stale)?,found.clone()));
        found
    };
    let error = if list(&models).is_empty() {
        "未读取到可用的 Codex 模型，请先运行 codex login"
    } else {
        ""
    };
    Ok(json!({
        "agent": "codex",
        "installed": true,
        "account_id": if id > 0 { json!(id) } else { V::Null },
        "models": models,
        "path": path_str,
        "error": error
    }))
}

pub(crate) struct Session {
    rpc: Process,
    thread: String,
    file: Option<PathBuf>,
    root: PathBuf,
}
pub async fn prepare(
    root: &Path,
    account: &Stored,
    rid: i64,
    spec: &V,
    cwd: &str,
    prior: Option<&str>,
    host: &Supervisor,
    slot: ChildSlot,
) -> Result<Session> {
    let mut rpc = open(root, account, Some(host), Some(slot)).await?;
    check_model(&list_models(&mut rpc, Some(host)).await?, spec)?;
    admit_room_work(host)?;
    let mut options = json!({"model":spec["model"],"cwd":cwd,"sandbox":"read-only","approvalPolicy":"on-request"});
    let old = if let Some(ctx) = prior {
        let home = rpc.home.as_ref().ok_or_else(failed)?.clone();
        let (root, ctx) = (root.to_owned(), ctx.to_owned());
        let gate = host.clone();
        admit_room_work(host)?;
        let (thread, file) = tokio::task::spawn_blocking(move || {
            // The original timeout may drop its async waiter, not this
            // already running closure. Keep the real temporary-directory
            // lease until the blocking restore returns.
            admit_room_work(&gate)?;
            history::restore(&root, rid, home.path(), &ctx)
        }).await.map_err(|_| failed())??;
        options["threadId"] = json!(thread);
        options["path"] = json!(file);
        options["excludeTurns"] = json!(true);
        Some(thread)
    } else {
        None
    };
    admit_room_work(host)?;
    let v = rpc
        .call(
            if old.is_some() {
                "thread/resume"
            } else {
                "thread/start"
            },
            options,
        )
        .await?;
    let thread = v["thread"]["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 96)
        .ok_or_else(failed)?
        .to_owned();
    if old.is_some_and(|t| t != thread) {
        return Err(fail(409, "未恢复指定线程，已停止发送"));
    }
    if v["model"] != spec["model"]
        || v["sandbox"]["type"] != "readOnly"
        || v["approvalPolicy"] != "on-request"
    {
        return Err(fail(409, "Codex 未确认所选模型、审批策略或只读沙盒"));
    }
    let file = v["thread"]["path"].as_str().map(PathBuf::from);
    admit_room_work(host)?;
    Ok(Session {
        rpc,
        thread,
        file,
        root: root.to_owned(),
    })
}
pub fn discard(root: &Path, rid: i64, old: &str) {
    history::discard(root, rid, old)
}

pub(crate) enum RoomTurnEnd {
    HostClosedBeforePipePoll,
    Completed(Option<String>),
}

impl Session {
    pub async fn send(
        mut self, active: &Active, spec: &V, prompt: &str, host: &Supervisor, witness: &RoomTurnPoll,
    ) -> Result<RoomTurnEnd> {
        if !self.turn(active, spec, prompt, host, witness, 0).await? {
            return Ok(RoomTurnEnd::HostClosedBeforePipePoll);
        }
        self.archive(active.rid).await
    }

    // plan-ui07-1 同一成员的规划与返工须复用已核对的只读线程，待轮次结束才封存。
    pub(crate) async fn turn(&mut self, active: &Active, spec: &V, prompt: &str,
        host: &Supervisor, witness: &RoomTurnPoll, slot: usize) -> Result<bool> {
        self.turn_with_input(
            active,
            spec,
            vec![json!({"type":"text","text":prompt,"text_elements":[]})],
            host,
            witness,
            slot,
        )
        .await
    }

    pub(crate) async fn turn_with_input(
        &mut self,
        active: &Active,
        spec: &V,
        input: Vec<V>,
        host: &Supervisor,
        witness: &RoomTurnPoll,
        slot: usize,
    ) -> Result<bool> {
        let rpc = &mut self.rpc;
        rpc.seq += 1;
        let seq = rpc.seq;
        let effort = spec["effort"].as_str().filter(|s| !s.is_empty());
        if !rpc.write_room_turn(
            json!({"id":seq,"method":"turn/start","params":{"threadId":self.thread,
            "model":spec["model"],"effort":effort,"approvalPolicy":"on-request",
            "input":input}}),
            host, witness, || active.set_slot_state(slot, "running", "生成中"),
        ).await? {
            return Ok(false);
        }
        let mut turn = None::<String>;
        let mut early = std::collections::VecDeque::new();
        let mut size = 0usize;
        let mut rendered=std::collections::HashSet::new();
        let mut thought_bytes=0usize;
        loop {
            let mut v = if turn.is_some() && !early.is_empty() {
                early.pop_front().unwrap()
            } else {
                rpc.read().await?
            };
            if let Some(id) = v.get("id") {
                if v.get("method").is_some() {
                    // 只读文本成员不代替用户批准工具调用或文件变更。
                    rpc.write(
                        json!({"id":id,"error":{"code":-32601,"message":"此模式未授权操作"}}),
                    )
                    .await?;
                    continue;
                }
                if *id != seq {
                    continue;
                }
                if !v["error"].is_null() || turn.is_some() {
                    return Err(failed());
                }
                turn = Some(
                    v["result"]["turn"]["id"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or_else(failed)?
                        .to_owned(),
                );
                continue;
            }
            let p = &v["params"];
            if p["threadId"] != self.thread {
                continue;
            }
            let method = v["method"].as_str().unwrap_or_default();
            if !matches!(
                method,
                "item/agentMessage/delta" | "turn/completed" | "item/completed" | "item/started" | "item/reasoning/summaryTextDelta"
            ) {
                continue;
            }
            let Some(ref id) = turn else {
                if early.len() >= 32 {
                    return Err(failed());
                }
                early.push_back(v.take());
                continue;
            };
            if method == "turn/completed" {
                let done = &p["turn"];
                if done["id"] != *id {
                    continue;
                }
                if done["status"] != "completed" || !done["error"].is_null() || size == 0 {
                    return Err(fail(502, "Codex 未确认有效的文本回复"));
                }
                break;
            }
            if p["turnId"] != *id {
                continue;
            }
            if method=="item/reasoning/summaryTextDelta"{
                if let Some(delta)=p["delta"].as_str(){
                    thought_bytes+=delta.len();
                    if thought_bytes>2*1024*1024{return Err(fail(413,"协作过程摘要过长"));}
                    active.update("thinking.delta",&json!({"agent_id":slot,"delta":delta}));
                }
                continue;
            }
            if method=="item/started"||method=="item/completed"{
                record_tool(active,slot,&p["item"],method=="item/completed");
                if method=="item/started"{continue;}
            }
            let text = if method == "item/agentMessage/delta" {
                if let Some(k)=p["itemId"].as_str(){rendered.insert(k.to_owned());}
                p["delta"].as_str()
            } else if p["item"]["type"] == "agentMessage" &&
                (size==0 || (!rendered.is_empty()&&p["item"]["id"].as_str().is_some_and(|k|!rendered.contains(k)))) {
                p["item"]["text"].as_str()
            } else {
                None
            };
            if let Some(delta) = text {
                size += delta.len();
                if size > 2 * 1024 * 1024 {
                    return Err(fail(413, "协作输出过长"));
                }
                active.update("token.delta", &json!({"agent_id":slot,"delta":delta}));
            }
        }
        Ok(true)
    }

    pub(crate) async fn archive(mut self, rid: i64) -> Result<RoomTurnEnd> {
        let rpc = &mut self.rpc;
        let Some(file) = self.file else {
            return Ok(RoomTurnEnd::Completed(None));
        };
        rpc.child
            .as_mut()
            .ok_or_else(failed)?
            .kill()
            .await
            .map_err(|_| failed())?;
        let home = rpc.home.take().ok_or_else(failed)?;
        let (root, thread) = (self.root, self.thread);
        // 无可核对的历史文件不伪造可续接标志；已确认的本轮文本仍须保存。
        Ok(RoomTurnEnd::Completed(tokio::task::spawn_blocking(move || {
            history::save(&root, rid, home.path(), &thread, &file).ok()
        })
        .await
        .unwrap_or_default()))
    }
}

// plan-core4-1228：仅消费已核对 threadId 与 turnId 的公开事件，展示执行回执不会批准新的工具请求。
fn record_tool(active:&Active,slot:usize,item:&V,end:bool){
    let Some(key)=item["id"].as_str().filter(|s|!s.is_empty())else{return;};
    let mut files=vec![];
    let mut diff=Vec::new();
    let (name,args,output)=match item["type"].as_str().unwrap_or(""){
        "commandExecution"=>("shell",json!({"command":item["command"],"cwd":item["cwd"]}),item["aggregatedOutput"].clone()),
        "fileChange"=>{
            for change in list(&item["changes"]).iter().take(80){
                if let Some(path)=change["path"].as_str(){files.push(path);}
                if let Some(body)=change["diff"].as_str(){diff.push(body);}
            }
            ("fs_edit",json!({"path":files.first()}),json!(diff.join("\n")))
        }
        "mcpToolCall"=>(item["tool"].as_str().unwrap_or("MCP"),item["arguments"].clone(),
            if item["error"].is_null(){item["result"]["content"].clone()}else{item["error"]["message"].clone()}),
        "webSearch"=>("web_search",json!({"query":item["query"]}),item["action"].clone()),
        _=>return
    };
    let success=item["error"].is_null() && item["exitCode"].as_i64().is_none_or(|code|code==0)
        && matches!(item["status"].as_str(),Some("completed"|"success")|None);
    active.update(if end{"tool.result"}else{"tool.call"},&json!({
        "agent_id":slot,"call_key":key,"tool":name,"args":args,"output":output,"ok":success,
        "duration_ms":item["durationMs"],"returncode":item["exitCode"],"diff":diff.join("\n"),"files":files,
        "change_stat":item["changeStat"]
    }));
}
