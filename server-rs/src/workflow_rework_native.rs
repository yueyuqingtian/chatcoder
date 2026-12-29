//! 原生工作流返工的持久提交边界。此模块未注册 HTTP、renderer IPC 或正向宿主签发。
#![allow(dead_code)] // 正式会话签发器完成独立审核后，才允许接入此模块。
// 同一持久业务路径与常规闸门共享。防止迟到动作跨窗口、代次或实体。
use super::*;
#[cfg(windows)]
#[path="workflow_workbench_owner.rs"]
mod workbench;
#[cfg(windows)]
pub(crate) use workbench::start as start_native_workbench;
use ring::{digest::{digest, SHA256}, rand::{SecureRandom, SystemRandom}};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

const VALID_FOR: Duration = Duration::from_secs(30);
const AUDIT_ACTION: &str = "native.workflow.rework.accepted";
type Digest = [u8; 32];

fn unavailable() -> Fault {
    fail(403, "缺少可信的当前会话或原生返工确认")
}
fn changed() -> Fault {
    fail(409, "工作流、目标或授权代次已变化，请重新查看")
}

/// 仅未来经独审的主进程签发器可以安装此类型；没有 HTTP/serde 构造器。
/// 一次实例只属于一个文档代次；切换或断线永久退役，不复活。
struct HostView {
    project: i64,
    session: i64,
    life: Arc<SessionLife>,
    retired: AtomicBool,
    gate: Arc<Mutex<()>>,
}
impl HostView {
    fn retire(&self) { self.retired.store(true, Ordering::Release); }
    fn live(&self, book: &SessionBook) -> bool {
        !self.retired.load(Ordering::Acquire) && book.tracked()
            && book.get(EntityKey::Session(self.session))
                .is_some_and(|current| Arc::ptr_eq(&current, &self.life))
            && self.life.phase() == Phase::Live
    }
    // 在 Store 获得 SQLite 写锁之后调用。先成功占 pin 的操作允许提交，
    // 先发生撤销则不得执行第一笔业务写；此 pin 经成功提交或回滚才释放。
    fn pin(self: &Arc<Self>, since: Instant) -> Result<OwnedMutexGuard<()>> {
        let pin = self.gate.clone().try_lock_owned().map_err(|_| changed())?;
        if self.retired.load(Ordering::Acquire) || since.elapsed() >= VALID_FOR {
            return Err(unavailable());
        }
        Ok(pin)
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Pick { program: i64, flow: String, node: String }
#[derive(PartialEq, Eq)]
struct Offer {
    project_title: String,
    session_title: String,
    project_path: String,
    program_title: String,
    flow_title: String,
    source_title: String,
    target_title: String,
    program_born: String,
    session_born: String,
    project_born: String,
    program_rev: i64,
    sequence: i64,
    flow_id: i64,
    source_id: i64,
    target_id: i64,
    source_seq: i64,
    target_seq: i64,
    target_key: String,
}
fn label(input: &str) -> String {
    input.chars().take(160).map(|c| {
        if c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}'
            | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {'�'} else {c}
    }).collect()
}
impl Offer {
    // 只供可信原生提示；不使用 renderer 的文案、路径或影响说明。
    fn dialog(&self) -> V {
        json!({"project":label(&self.project_title),"session":label(&self.session_title),
            "program":label(&self.program_title),"flow":label(&self.flow_title),
            "source":label(&self.source_title),"target":label(&self.target_title),
            "source_id":self.source_id,"target_id":self.target_id,
            "effect":"批准只把这一步加入队列；运行时仍遵循原有任务权限，不表示已经执行。"})
    }
}

fn inspect(c: &Connection, view: &HostView, pick: &Pick) -> Result<(Offer,V)> {
    inspect_lane(c,view,pick,false)
}
fn inspect_lane(c:&Connection,view:&HostView,pick:&Pick,verify_only:bool)->Result<(Offer,V)> {
    if !workflow_gate::safe_ui_integer(pick.program)
        || [pick.flow.as_str(),pick.node.as_str()].iter().any(|s| s.is_empty() || s.len()>128) {
        return Err(changed());
    }
    // 普通项目、根会话、同一普通工作流及其单一 flow。
    // 该查询只验证已经由宿主确定的范围，不以候选参数扩大范围。
    let owner = c.query_row(
        "SELECT p.name,coalesce(s.title,''),p.path,p.created_at,s.created_at,r.created_at
         FROM main.workflow_runs r
         JOIN main.sessions s ON s.id=r.session_id
         JOIN main.projects p ON p.id=s.project_id
         WHERE r.id=?1 AND s.id=?2 AND p.id=?3 AND r.kind='program'
           AND r.parent_run_id IS NULL AND r.isolation='shared'
           AND r.status IN ('waiting_human','running')
           AND s.status='active' AND s.side_parent_id IS NULL AND s.side_kind IS NULL
           AND s.fork_parent_id IS NULL AND coalesce(s.worktree_path,'')=''
           AND p.archived=0 AND p.is_worktree=0 AND p.parent_project_id IS NULL",
        params![pick.program, view.session, view.project],
        |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                 r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?)),
    ).optional()?.ok_or_else(changed)?;
    let snapshot = workflows::snapshot(c,pick.program)?;
    let (flow,source) = pair(&snapshot,&pick.flow,&pick.node)?;
    if !matches!(text(&source["kind"]),"gate"|"review"|"verify")
        || source["status"]!="waiting_human" || !actual_gate(source)
        || !matches!(text(&flow["run"]["status"]),"waiting_human"|"running")
        || flow["run"]["isolation"]!="shared" {
        return Err(changed());
    }
    let key = source["rework_to"].as_str().filter(|x| !x.is_empty()).ok_or_else(changed)?;
    let target = list(&flow["nodes"]).iter().find(|n| n["key"]==key).ok_or_else(changed)?;
    if verify_only && !verify_only_graph(&snapshot) {
        return Err(changed());
    }
    if verify_only && !list(&source["inputs"]).iter().any(|v|v.as_str()==Some(key)) {
        return Err(changed()); // 不能在目标尚未重验时，同次推进就重开原闸门。
    }
    let target_kind=if verify_only {"verify"}else{"execute"};
    if id(target)==id(source) || target["kind"]!=target_kind || target["status"]!="done"
        || !target["commands"].as_array().is_some_and(Vec::is_empty)
        || !target["write_scope"].as_array().is_some_and(Vec::is_empty) {
        return Err(changed());
    }
    let flow_id=id(&flow["run"]);
    let source_id=id(source);
    let target_id=id(target);
    let seq=|nid| c.query_row(
        "SELECT updated_seq FROM main.workflow_nodes WHERE id=? AND run_id=?",
        params![nid,flow_id], |r| r.get::<_,i64>(0),
    ).optional()?.ok_or_else(changed);
    Ok((Offer {
        project_title:owner.0,session_title:owner.1,project_path:owner.2,
        project_born:owner.3,session_born:owner.4,program_born:owner.5,
        program_title:text(&snapshot["run"]["title"]).into(),
        program_rev:snapshot["run"]["plan_rev"].as_i64().filter(|n|*n>0).ok_or_else(changed)?,
        sequence:snapshot["run"]["last_seq"].as_i64().filter(|n|*n>=0).ok_or_else(changed)?,
        flow_title:text(&flow["run"]["title"]).into(),source_title:text(&source["title"]).into(),
        target_title:text(&target["title"]).into(),flow_id,source_id,target_id,
        source_seq:seq(source_id)?,target_seq:seq(target_id)?,target_key:key.into(),
    },snapshot))
}

fn verify_only_graph(s:&V)->bool{
    list(&s["flows"]).iter().all(|f|f["run"]["isolation"]=="shared"
        && list(&f["nodes"]).iter().all(|n| matches!(text(&n["kind"]), "verify"|"gate")
            && n["commands"].as_array().is_some_and(Vec::is_empty)
            && n["write_scope"].as_array().is_some_and(Vec::is_empty)))
}

// 客户端没有可提交的授权字符串;Pending 属于一次原生交互、不可 Clone/Deserialize。
struct Pending {
    view: Arc<HostView>,
    pick: Pick,
    offer: Offer,
    issued: Instant,
    writer_epoch: u64,
    data_version: i64,
    lookup: Digest,
    verify_only: bool,
}
#[derive(Clone)]
struct ReceiptOnly {
    view: Arc<HostView>,
    program: i64,
    source: i64,
    target: i64,
    lookup: Digest,
}
async fn offer(app: &App, view: Arc<HostView>, pick: Pick) -> Result<Pending> {
    if !app.isolated || app.supervisor.is_closing() {return Err(unavailable());}
    let db=app.db.clone();
    // 先通过正常唯一 writer 获取读证据；同一连接的 data_version
    // 会发现其它连接写入，Store epoch 则涵盖本进程所有已提交 writer。
    app.db.run_owned_write_then(move |c,book,_| {
        if !view.live(book) {return Err(unavailable());}
        let (offer,_)=inspect(c,&view,&pick)?;
        let mut entropy=[0;32];
        SystemRandom::new().fill(&mut entropy).map_err(|_| unavailable())?;
        let mut lookup=[0;32];
        lookup.copy_from_slice(digest(&SHA256,&entropy).as_ref());
        Ok(Pending {view,pick,offer,issued:Instant::now(),
            writer_epoch:db.write_epoch().checked_add(1).ok_or_else(unavailable)?,
            data_version:writer_data_version(c)?,lookup,verify_only:false})
    }, |_|{}, |pending|pending).await
}
impl Pending {
    fn dialog(&self) -> V {
        let mut prompt=self.offer.dialog();
        prompt["project_id"]=json!(self.view.project);
        prompt["session_id"]=json!(self.view.session);
        prompt["program_id"]=json!(self.pick.program);
        prompt
    }
    fn receipt_only(&self) -> ReceiptOnly {
        ReceiptOnly {view:self.view.clone(),program:self.pick.program,
            source:self.offer.source_id,target:self.offer.target_id,lookup:self.lookup}
    }
}
#[cfg(test)]
fn record(c:&Connection,key:&ReceiptOnly,seq:i64)->Result<()> {
    record_queue(c,key,seq,None)
}
fn record_queue(c:&Connection, key:&ReceiptOnly, seq:i64, job:Option<crate::workflow_pool::Key>) -> Result<()> {
    if !valid_receipt_seq(seq) {return Err(changed());}
    if c.execute("INSERT INTO main.audit_logs(session_id,action,detail) VALUES(?,?,?)",
        params![key.view.session,AUDIT_ACTION,json!({"project_id":key.view.project,"program_id":key.program,
            "source_id":key.source,"target_id":key.target,
            "digest":hex(&key.lookup),"seq":seq,
            "queued_job":job.map(|j|json!({"id":j.nid,"flow":j.fid,"seq":j.seq})),
            "handoff":"reconcile_queued_target"})])? != 1 {return Err(changed());}
    Ok(())
}
fn hex(bytes:&Digest)->String { bytes.iter().map(|b| format!("{b:02x}")).collect() }
fn valid_receipt_seq(n:i64)->bool {(1..=crate::sessions::MAX_UI_ID).contains(&n)}
fn receipt(c:&Connection,key:&ReceiptOnly)->Result<Option<i64>> {
    let found = c.query_row(
        "SELECT json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.seq') FROM main.audit_logs
         WHERE session_id=?1 AND action=?2 AND json_valid(detail)
           AND json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.program_id')=?3 AND json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.source_id')=?4
           AND json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.target_id')=?5 AND json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.digest')=?6
           AND json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.project_id')=?7
         ORDER BY id DESC LIMIT 1",
        params![key.view.session,AUDIT_ACTION,key.program,key.source,key.target,hex(&key.lookup),key.view.project],
        |row|row.get::<_,i64>(0),
    ).optional()?;
    Ok(found.filter(|n|valid_receipt_seq(*n)))
}
async fn receipt_only(app:&App,key:ReceiptOnly)->Result<Option<i64>> {
    if !app.isolated {return Err(unavailable());}
    app.db.run_sessions(false, move|c,book,_| {
        if !key.view.live(book) {return Err(unavailable());}
        receipt(c,&key)
    }).await
}

// 复用正式 DAG：只有唯一授权目标真正进入 queued，才记录已接受。
fn enqueue_confirmed(c:&Connection,s:&V,f:&V,n:&V,target:&V,
    offer:&Offer,key:&ReceiptOnly)->Result<(i64,Events)> {
    let mut events=Events::new(s);
    apply_rework(c,f,n,target,&offer.target_key,"",&mut events)?;
    let answer=events.advance(c)?;
    let job=if let [only]=events.jobs.as_slice() { only } else {return Err(changed());};
    if events.stop || job.pid!=key.program || job.sid!=key.view.session
        || job.fid!=offer.flow_id || job.nid!=offer.target_id
        || job.seq<=offer.sequence {
        return Err(changed());
    }
    let (state,seq):(String,i64)=c.query_row(
        "SELECT status,updated_seq FROM main.workflow_nodes WHERE id=? AND run_id=?",
        params![offer.target_id,offer.flow_id],|r|Ok((r.get(0)?,r.get(1)?))
    )?;
    if state!="queued" || seq!=job.seq {return Err(changed());}
    let seq=answer["run"]["last_seq"].as_i64().filter(|n|*n>=seq).ok_or_else(changed)?;
    record_queue(c,key,seq,Some(*job))?;
    Ok((seq,events))
}

// 仅独占私桥上的可见原生工作台通过明确确认构造；旧 HTTP 不能构造。
struct NativeAccepted { pending: Pending }
#[derive(Clone)]
enum Publication {
    Product,
    #[cfg(test)]
    Capture(Arc<std::sync::Mutex<Vec<crate::workflow_pool::Key>>>),
}
impl Publication {
    fn deliver(self,app:&App,events:Events,claim:crate::workflow_model::WorkbenchClaim)->Result<()> {
        match self {
            Self::Product=>events.deliver_checked(app,Some(claim)),
            #[cfg(test)]
            Self::Capture(log)=>log.lock().map_err(|_|unavailable())?.extend(events.jobs),
        }
        Ok(())
    }
}
type CommittedJob=crate::workflow_pool::Key;
type BeforePublishCommit=Box<dyn Fn(&Connection,&SessionBook,CommittedJob,i64)->Result<()>+Send+'static>;
async fn commit_after_native_confirmation<T:Send+'static,F:Future<Output=Result<(T,crate::workflow_model::WorkbenchClaim)>>+Send+'static>(
    app:&App,accepted:NativeAccepted,delivery:Publication,check_in_tx:BeforePublishCommit,
    prove:impl FnOnce(i64,crate::workflow_pool::Key)->F+Send+'static,
)->Result<T> {
    let app=app.clone();
    tokio::spawn(async move {
        let (seq,events)=consume(&app,accepted,check_in_tx).await?;
        // 先证明已提交原实体的回执，避免自己的后续工作器写入污染版本。
        // 宿主导航不撤回已完成的实际 COMMIT；若底库实体/版本变动，
        // 保留原耐久记录，不向已经不明确的实体交付或显示成功。
        let job=if let [key]=events.jobs.as_slice(){*key}else{return Err(changed());};
        let (verified,claim)=prove(seq,job).await?;
        delivery.deliver(&app,events,claim)?;
        Ok(verified)
    }).await.map_err(|_| fail(503,"返工结果未核对，不能自动重送"))?
}
async fn consume(app:&App,accepted:NativeAccepted,check_in_tx:BeforePublishCommit)->Result<(i64,Events)> {
    let pending=accepted.pending;
    if !app.isolated || app.supervisor.is_closing() {return Err(unavailable());}
    let _serial=app.workflow.serial.lock().await;
    let view=pending.view.clone();
    let issued=pending.issued;
    let db=app.db.clone();
    let supervisor=app.supervisor.clone();
    let wire=app.engine.wire.clone();
    let key=pending.receipt_only();
    let (seq,events)=app.db.run_owned_write_pinned_then(
        move || view.pin(issued),
        move |c,book,_| {
            if supervisor.is_closing() || !pending.view.live(book)
                || pending.writer_epoch!=db.write_epoch()
                || pending.data_version!=writer_data_version(c)?
                || pending.issued.elapsed()>=VALID_FOR
                || receipt(c,&key)?.is_some() {
                return Err(changed());
            }
            let (offer,s)=inspect_lane(c,&pending.view,&pending.pick,pending.verify_only)?;
            if offer!=pending.offer {return Err(changed());}
            let (f,n)=pair(&s,&pending.pick.flow,&pending.pick.node)?;
            let target=list(&f["nodes"]).iter().find(|x|id(x)==offer.target_id).ok_or_else(changed)?;
            if pending.verify_only && local_preflight(c,&s,pending.pick.program,pending.view.session,false)? {
                return Err(changed());
            }
            preflight(c,&s,pending.pick.program,pending.view.session,&wire,false,false)?;
            let (seq,events)=enqueue_confirmed(c,&s,f,n,target,&offer,&key)?;
            let job=if let [key]=events.jobs.as_slice(){*key}else{return Err(changed());};
            // 和发布、真实申领使用同一 scoped proof。不合当下可派条件整笔回滚。
            check_in_tx(c,book,job,seq)?;
            Ok((seq,events))
        },
        |_|{}, |value|value,
    ).await?;
    Ok((seq,events))
}

#[cfg(test)]
#[path="workflow_rework_native_tests.rs"]
mod tests;
