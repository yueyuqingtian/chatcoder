//! Opt-in compare-and-save for one existing workflow template route.
//! No schema, sender grant, external operation, automatic retry or legacy fallback.
use super::{from_history,save,text};
use crate::{
    App,
    input::Input,
    room_relay_owner::WriterIdentity,
    session_life::{EntityKey,SessionBook,SessionLife},
    store::*,
    workflows,
};
use ring::{digest::{SHA256,digest},rand::{SecureRandom,SystemRandom}};
use rusqlite::{MAIN_DB,TransactionState};
use std::{collections::HashMap,sync::{Arc,Mutex,Weak},time::{Duration,Instant}};

pub(crate) const SOURCE_PATH:&str="/api/workflows/{program_id}";
pub(crate) const SAVE_PATH:&str="/api/workflows/{program_id}/template";
pub(crate) const OPT_IN:&str="include_template_source_guard";
pub(crate) const ENVELOPE:&str="guarded_template_save";
const TTL:Duration=Duration::from_secs(120);
const LIMIT:usize=128;
pub(crate) fn wants_read(method:&axum::http::Method,path:&str,query:&HashMap<String,String>)->bool {
    method==axum::http::Method::GET && path==SOURCE_PATH
        && query.get(OPT_IN).is_some_and(|value|value=="1")
}

#[derive(Clone)]
pub(crate) struct Table {
    db:WriterIdentity,
    entries:Arc<Mutex<HashMap<String,Ticket>>>,
}
impl Table {
    pub(crate) fn new(db:WriterIdentity)->Self {
        Self{db,entries:Default::default()}
    }
    fn present(&self,c:&Connection,book:&SessionBook)->bool {
        book.tracked() && !c.is_autocommit() && c.transaction_state(Some(MAIN_DB)).ok()==Some(TransactionState::Write)
            && self.db.matches_current(c)
            // The startup witness binds the file, not every later live catalog.
            // A changed layout never supplies or redeems a guarded source ticket.
            && matches!(crate::schema_copy::recognized_desktop_catalog(c), Ok(true))
    }
    fn issue(&self,row:Row,life:&Arc<SessionLife>,watch:WorkflowStopWatch,data_version:i64)->Option<Wire> {
        if !watch.current(){return None;}
        let mut bytes=[0;32];
        SystemRandom::new().fill(&mut bytes).ok()?;
        if bytes==[0;32] {return None;}
        let token:String=bytes.into_iter().map(|b|format!("{b:02x}")).collect();
        let wire=Wire{scope:row.scope,token};
        let ticket=Ticket{row,owner:Arc::downgrade(life),watch,data_version,issued:Instant::now()};
        let (expired,inserted)={
            let mut entries=self.entries.lock().ok()?;
            let expired=entries.extract_if(|_,t|!t.fresh()||t.owner.strong_count()==0).collect::<Vec<_>>();
            let can_insert=entries.len()<LIMIT&&!entries.contains_key(&wire.token);
            if can_insert {entries.insert(wire.token.clone(),ticket);}
            (expired,can_insert)
        };
        // Dropping a watch removes it from the writer-watch map. Never do so
        // with the capability ledger locked, including the false/error branches.
        drop(expired);
        inserted.then_some(wire)
    }
    fn take(&self,wire:&Wire)->Result<Ticket> {
        let ticket={self.entries.lock().map_err(|_|unavailable())?.remove(&wire.token)};
        ticket.filter(|ticket|ticket.row.scope==wire.scope && ticket.fresh()).ok_or_else(stale)
    }
}

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
struct Scope {program:i64,session:i64,project:i64}
#[derive(PartialEq,Eq)]
struct Row {
    scope:Scope,
    status:String,
    created:String,
    updated:Option<String>,
    project_path:String,
    revision:i64,
    seq:i64,
    graph:[u8;32],
}
struct Ticket {
    row:Row,
    owner:Weak<SessionLife>,
    watch:WorkflowStopWatch,
    data_version:i64,
    issued:Instant,
}
impl Ticket {
    fn fresh(&self)->bool { self.issued.elapsed()<TTL && self.watch.current() }
    fn matches(&self,c:&Connection,book:&SessionBook,row:&Row)->Result<bool> {
        // Endpoints require an active source at both observations. An archived
        // and exactly restored same entity is not a different incarnation.
        if !self.fresh() || self.row!=*row || writer_data_version(c)?!=self.data_version {return Ok(false);}
        let Some(life)=self.owner.upgrade() else {return Ok(false);};
        Ok(book.get(EntityKey::Session(row.scope.session)).is_some_and(|now|Arc::ptr_eq(&life,&now))
            && life.with_live(||()).is_some())
    }
}
#[derive(Clone,Debug)]
struct Wire {scope:Scope,token:String}
impl Wire {
    fn json(&self)->V {
        json!({"version":1,"program_id":self.scope.program,"session_id":self.scope.session,
            "project_id":self.scope.project,"token":self.token})
    }
}
fn positive(n:i64)->bool { (1..=crate::sessions::MAX_UI_ID).contains(&n) }
fn invalid()->Fault {fail(422,"带源核验的模板保存请求格式无效")}
fn unavailable()->Fault { fail(403,"当前资料库不支持带源核验的模板保存") }
fn stale()->Fault {fail(409,"源工作流已变化、失效或核验票已使用。未保存模板。")}

fn source(c:&Connection,id:i64)->Result<Option<(Row,V)>> {
    if !positive(id){return Ok(None);}
    let match_row=c.query_row(
        "SELECT s.id,p.id,r.status,r.created_at,r.updated_at,p.path,r.plan_rev,r.last_seq,
            CASE WHEN typeof(r.graph_json)='text' AND length(CAST(r.graph_json AS BLOB))<=1048576 THEN r.graph_json END
         FROM main.workflow_runs r JOIN main.sessions s ON s.id=r.session_id
         JOIN main.projects p ON p.id=s.project_id
         WHERE r.id=?1 AND r.kind='program' AND r.parent_run_id IS NULL
           AND typeof(p.path)='text' AND length(CAST(p.path AS BLOB))<=4096
           AND typeof(r.status)='text' AND length(CAST(r.status AS BLOB))<=64
           AND typeof(r.created_at)='text' AND length(CAST(r.created_at AS BLOB))<=64
           AND (r.updated_at IS NULL OR (typeof(r.updated_at)='text' AND length(CAST(r.updated_at AS BLOB))<=64))
           AND p.archived=0 AND p.is_worktree=0 AND p.parent_project_id IS NULL
           AND s.status!='archived' AND s.side_parent_id IS NULL AND s.side_kind IS NULL AND s.fork_parent_id IS NULL
           AND coalesce(s.worktree_path,'')=''",
        [id],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,
            r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,String>(5)?,
            r.get::<_,i64>(6)?,r.get::<_,i64>(7)?,r.get::<_,Option<String>>(8)?))).optional()?;
    let Some((session,project,status,created,updated,project_path,revision,seq,Some(raw)))=match_row else {return Ok(None);};
    if !positive(session)||!positive(project)||revision<1||seq<0||created.is_empty()||
        !std::path::Path::new(&project_path).is_absolute()||!crate::workflow_dag::same_program_children(c,id,session)?
    {return Ok(None);}
    let Ok(plan)=serde_json::from_str::<V>(&raw) else {return Ok(None);};
    if plan["flows"].as_array().is_none_or(|rows|rows.is_empty()||rows.iter().any(|flow|!flow.is_object())) {
        return Ok(None);
    }
    let mut hash=[0;32];
    hash.copy_from_slice(digest(&SHA256,raw.as_bytes()).as_ref());
    Ok(Some((Row{scope:Scope{program:id,session,project},status,created,updated,project_path,revision,seq,graph:hash},plan)))
}

pub(crate) async fn read(app:&App,i:Input)->Result<V> {
    let (Some(table),Some(watches))=(app.template_source.clone(),app.db.workflow_stop_watches()) else {
        return app.db.run(false,move|c|workflows::handle(c,&i)).await;
    };
    let id=i.id("program_id")?;
    // Only the bounded source witness uses this writer lease. The potentially
    // large ordinary workflow snapshot is still read/encoded on the normal lane.
    let obtain=table.clone();
    let prepared=app.db.run_sessions(true,move|c,book,_|{
        if !obtain.present(c,book)||!workflow_id_is_writer_rowid(c)? {return Ok(None);}
        let Some((row,graph))=source(c,id)? else {return Ok(None);};
        let Some(life)=book.get(EntityKey::Session(row.scope.session)) else {return Ok(None);};
        if life.with_live(||()).is_none(){return Ok(None);}
        let Ok(watch)=watches.attach(id) else {return Ok(None);};
        Ok(Some((row,graph,life,watch,writer_data_version(c)?)))
    }).await?;
    let mut snapshot=app.db.run(false,move|c|workflows::handle(c,&i)).await?;
    if let Some((row,graph,life,watch,data_version))=prepared {
        let shown=&snapshot["run"];
        if shown["id"]==row.scope.program && shown["session_id"]==row.scope.session &&
           shown["status"]==row.status && shown["plan_rev"]==row.revision &&
           shown["last_seq"]==row.seq && shown["updated_at"].as_str()==row.updated.as_deref() &&
           shown["graph"]==graph && life.with_live(||()).is_some()
           && let Some(proof)=table.issue(row,&life,watch,data_version)
        {
            snapshot["template_source_guard"]=proof.json();
        }
    }
    Ok(snapshot)
}
fn parse(i: &mut Input)->Result<Wire> {
    let outer=i.body.as_object().filter(|v|v.len()==1).ok_or_else(invalid)?;
    let body=outer.get(ENVELOPE).and_then(V::as_object).ok_or_else(invalid)?;
    if !body.keys().all(|k|matches!(k.as_str(),"version"|"source"|"name"|"description")) || body.get("version")!=Some(&json!(1)) {
        return Err(invalid());
    }
    let source=body.get("source").and_then(V::as_object).filter(|v|v.len()==5).ok_or_else(invalid)?;
    if source.get("version")!=Some(&json!(1)){return Err(invalid());}
    let required=|k:&str|source.get(k).and_then(V::as_i64).filter(|n|positive(*n)).ok_or_else(invalid);
    let scope=Scope{program:required("program_id")?,session:required("session_id")?,project:required("project_id")?};
    if scope.program!=i.id("program_id")? {return Err(invalid());}
    let token=source.get("token").and_then(V::as_str).filter(|s|s.len()==64&&s.bytes().all(|b|matches!(b,b'0'..=b'9'|b'a'..=b'f')))
        .ok_or_else(invalid)?.to_owned();
    // Reuse the old field validation on just the explicitly nested name and description.
    let mut template=serde_json::Map::new();
    for key in ["name","description"] {
        if let Some(value)=body.get(key){template.insert(key.to_owned(),value.clone());}
    }
    i.body=V::Object(template);
    Ok(Wire{scope,token})
}
fn insert(c:&Connection,name:&str,desc:&str,graph:V,wire:&Wire)->Result<V> {
    let plan=from_history(graph);
    let mut saved=save(c,name,desc,&plan)?;
    if saved["source"]!="user" || saved["enabled"]!=true || saved["name"]!=name ||
       saved["description"]!=desc || saved["plan"]!=plan || saved["key"].as_str().is_none_or(str::is_empty) {
        return Err(stale()); // The enclosing writer transaction rolls back the insert.
    }
    saved["saved_source_guard"]=wire.json();
    Ok(saved)
}
pub(crate) async fn save_guarded(app:&App,mut i:Input)->Result<V> {
    let wire=parse(&mut i)?;
    let name=text(&i,"name",80)?.to_owned();
    let desc=text(&i,"description",300)?.to_owned();
    let table=app.template_source.clone().ok_or_else(unavailable)?;
    let ticket=table.take(&wire)?;
    app.db.run_sessions(true,move|c,book,_|{
        if !table.present(c,book)||!workflow_id_is_writer_rowid(c)? {return Err(unavailable());}
        let (row,graph)=source(c,wire.scope.program)?.ok_or_else(stale)?;
        if !ticket.matches(c,book,&row)? {return Err(stale());}
        insert(c,&name,&desc,graph,&wire)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_life::EntityKey;
    use rusqlite::TransactionBehavior::Immediate;

    fn request(body:V)->Input {
        Input{route:SAVE_PATH,method:"POST".into(),ids:[("program_id".into(),"5".into())].into(),
            query:Default::default(),body}
    }
    fn wire()->Wire {Wire{scope:Scope{program:5,session:3,project:4},token:"a".repeat(64)}}
    fn envelope()->V {json!({(ENVELOPE):{"version":1,"source":wire().json(),"name":"fixture","description":"note"}})}
    fn fixture()->Connection {
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch(crate::store::BASE).unwrap();
        let root=if cfg!(windows){r"C:\scope"}else{"/scope"};
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
            VALUES(4,'active',?,0,0,0,0)",[root]).unwrap();
        c.execute_batch(r#"INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(3,4,'idle',0,'default',0,'none',0);
            INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,resume_count,rework_total,
                token_used,token_budget,workspace,isolation,plan_rev,last_seq,graph_json)
            VALUES(5,3,'program','fixture','','','draft',0,0,0,0,'','shared',1,13,
                '{"flows":[{"key":"main"},{"title":"集成验收","nodes":[{"key":"verify","kind":"review","commands":["review"]}]}]}');"#).unwrap();
        c
    }
    fn count(c:&Connection)->i64 {c.query_row("SELECT count(*) FROM workflow_templates",[],|r|r.get(0)).unwrap()}
    fn ticket(row:Row,book:&SessionBook,c:&Connection)->(Ticket,WorkflowStopWatches) {
        let watches=WorkflowStopWatches::default();
        let t=Ticket{row,owner:Arc::downgrade(&book.get(EntityKey::Session(3)).unwrap()),
            watch:watches.attach(5).unwrap(),data_version:writer_data_version(c).unwrap(),issued:Instant::now()};
        (t,watches)
    }
    #[test]
    fn nested_version_fails_closed_for_old_handler_and_mixed_body() {
        let c=fixture();
        let mut valid=request(envelope());
        let parsed=parse(&mut valid).unwrap();
        assert_eq!(parsed.json(),wire().json());
        assert_eq!(valid.body,json!({"name":"fixture","description":"note"}));
        let opt=request(envelope());
        assert_eq!(super::super::handle(&c,&opt).unwrap_err().0,422);
        assert_eq!(count(&c),0);
        let mut mixed=envelope();
        mixed["name"]=V::from("old shape");
        assert_eq!(parse(&mut request(mixed)).unwrap_err().0,422);
        let mut wrong=envelope();
        wrong[ENVELOPE]["source"]["program_id"]=V::from(8);
        assert_eq!(parse(&mut request(wrong)).unwrap_err().0,422);
        let save=super::super::handle(&c,&valid).unwrap();
        assert!(save.get("saved_source_guard").is_none()); // Old opted-out format still works.
    }
    #[test]
    fn raw_revision_and_weak_session_are_checked_even_with_the_same_numbers() {
        let mut c=fixture();
        let book=SessionBook::with_test_entities([EntityKey::Session(3)]);
        let other=SessionBook::with_test_entities([EntityKey::Session(3)]);
        let (first,raw)=source(&c,5).unwrap().unwrap();
        let (ticket,_watches)=ticket(first,&book,&c);
        let tx=c.transaction_with_behavior(Immediate).unwrap();
        let (current,mut changed)=source(&tx,5).unwrap().unwrap();
        assert!(!ticket.matches(&tx,&other,&current).unwrap());
        assert!(ticket.matches(&tx,&book,&current).unwrap());
        changed["flows"][0]["key"]=json!("changed");
        tx.execute("UPDATE workflow_runs SET graph_json=? WHERE id=5",[changed]).unwrap();
        let (different,_)=source(&tx,5).unwrap().unwrap();
        assert!(!ticket.matches(&tx,&book,&different).unwrap()); // plan_rev unchanged
        tx.execute("UPDATE workflow_runs SET graph_json=?,last_seq=last_seq+2 WHERE id=5",[raw]).unwrap();
        let (same_graph,_)=source(&tx,5).unwrap().unwrap();
        assert!(!ticket.matches(&tx,&book,&same_graph).unwrap()); // A -> B -> A
        tx.execute("UPDATE projects SET archived=1 WHERE id=4",[]).unwrap();
        assert!(source(&tx,5).unwrap().is_none());
        tx.rollback().unwrap();
        let (row,_)=source(&c,5).unwrap().unwrap();
        assert!(ticket.matches(&c,&book,&row).unwrap());
        drop(book);
        assert!(!ticket.matches(&c,&other,&row).unwrap());
    }
    #[test]
    fn only_exact_opt_in_get_is_a_ticket_request() {
        use axum::http::Method;
        let good=[(OPT_IN.to_owned(),"1".to_owned())].into();
        let bad=[(OPT_IN.to_owned(),"true".to_owned())].into();
        assert!(wants_read(&Method::GET,SOURCE_PATH,&good));
        assert!(!wants_read(&Method::HEAD,SOURCE_PATH,&good));
        assert!(!wants_read(&Method::GET,SAVE_PATH,&good));
        assert!(!wants_read(&Method::GET,SOURCE_PATH,&bad));
    }
    #[test]
    fn proof_echo_and_template_are_staged_together_but_rollback_leaves_nothing() {
        let mut c=fixture();
        let (_,graph)=source(&c,5).unwrap().unwrap();
        let tx=c.transaction_with_behavior(Immediate).unwrap();
        let saved=insert(&tx,"fixture","note",graph,&wire()).unwrap();
        assert_eq!(saved["saved_source_guard"],wire().json());
        assert_eq!(saved["plan"]["flows"].as_array().unwrap().len(),1);
        assert_eq!(saved["plan"]["after"]["commands"],json!(["review"]));
        tx.rollback().unwrap();
        assert_eq!(count(&c),0);
    }
}
