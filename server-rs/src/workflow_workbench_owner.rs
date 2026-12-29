//! Electron 主进程自有普通工作台。独占一次连接，不进公共 HTTP、批量或 renderer。
use super::*;
use ring::{hmac,rand::{SecureRandom,SystemRandom}};
use serde::Deserialize;
use std::{net::Ipv4Addr,sync::Mutex as SyncMutex};
use tokio::{io::{AsyncBufReadExt,AsyncWriteExt,BufReader},net::{TcpListener,TcpStream},sync::mpsc,time::timeout};

#[path="workflow_workbench_rework.rs"]
mod rework;
#[cfg(feature="concentrated-session-stop-preview")]
#[path="workflow_workbench_session_stop.rs"]
mod stop;

const MAX_FRAME:usize=4096;
const TIMEOUT:Duration=Duration::from_secs(2);
const OFFER_LIFE:Duration=Duration::from_secs(30);
const HOST_DOMAIN:&[u8]=b"chatcoder-workbench-v1-host:";
const RUST_DOMAIN:&[u8]=b"chatcoder-workbench-v1-rust:";

#[derive(Debug,Deserialize)]
#[serde(rename_all="snake_case",deny_unknown_fields)]
enum Call {
    Offer{request:u64,generation:u64,project:i64,session:i64},
    Confirm{request:u64,generation:u64,offer:String},
    Status{request:u64,generation:u64},
    ReworkOffer{request:u64,generation:u64},
    ReworkDrop{request:u64,generation:u64,offer:String},
    ReworkCommit{request:u64,generation:u64,offer:String},
    ReworkReceipt{request:u64,generation:u64,offer:String},
    #[cfg(feature="concentrated-session-stop-preview")]
    StopNativeList{request:u64,generation:u64},
    #[cfg(feature="concentrated-session-stop-preview")]
    StopNativeChoose{request:u64,generation:u64,index:usize},
    #[cfg(feature="concentrated-session-stop-preview")]
    StopOffer{request:u64,generation:u64},
    #[cfg(feature="concentrated-session-stop-preview")]
    StopCommit{request:u64,generation:u64,offer:String},
    #[cfg(feature="concentrated-session-stop-preview")]
    StopReceipt{request:u64,generation:u64,offer:String},
    Revoke{generation:u64},
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Handshake { proof:String }

#[derive(Clone,PartialEq,Eq)]
struct Scope {project:i64,session:i64,project_name:String,session_name:String,
    path:String,project_born:String,session_born:String}
impl Scope {
    fn same_entity(&self,other:&Self)->bool{
        self.project==other.project&&self.session==other.session&&self.path==other.path&&
            self.project_born==other.project_born&&self.session_born==other.session_born
    }
    fn projection(&self)->V {
        json!({"project":self.project,"session":self.session,"project_name":label(&self.project_name),
            "session_name":label(&self.session_name),"path":self.path.chars().map(|c|if c.is_control() || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}') {'�'} else {c}).collect::<String>()})
    }
}
fn current(c:&Connection,book:&SessionBook,project:i64,session:i64)->Result<(Scope,Arc<SessionLife>)> {
    if !book.tracked() || !workflow_gate::safe_ui_integer(project) || !workflow_gate::safe_ui_integer(session) {
        return Err(unavailable());
    }
    let proof=book.get(EntityKey::Session(session)).filter(|p|p.phase()==Phase::Live).ok_or_else(unavailable)?;
    let (project_name,session_name,path,project_born,session_born):(String,String,String,String,String)=c.query_row(
        "SELECT p.name,coalesce(s.title,''),p.path,p.created_at,s.created_at
         FROM main.projects p JOIN main.sessions s ON s.project_id=p.id
         WHERE p.id=? AND s.id=? AND p.archived=0 AND p.is_worktree=0 AND p.parent_project_id IS NULL
           AND s.status='active' AND s.side_parent_id IS NULL AND s.side_kind IS NULL
           AND s.fork_parent_id IS NULL AND s.fork_snapshot IS NULL AND s.fork_request_id IS NULL AND coalesce(s.worktree_path,'')='' AND coalesce(s.workspace_root,'')=''
           AND typeof(p.path)='text' AND length(p.path) BETWEEN 1 AND 512",
        params![project,session],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)),
    ).optional()?.ok_or_else(unavailable)?;
    if !std::path::Path::new(&path).is_absolute(){return Err(unavailable());}
    Ok((Scope{project,session,project_name,session_name,path,project_born,session_born},proof))
}
#[derive(Clone,Copy,Eq,PartialEq)]
struct Stamp {epoch:u64,version:i64}
struct Staged {id:String,at:Instant,scope:Scope,proof:Arc<SessionLife>,stamp:Stamp}
struct Attached {scope:Scope,view:Arc<HostView>,stamp:Stamp,
    review:Option<rework::ReviewStage>,receipt:Option<rework::ReviewReceipt>}
#[derive(Clone)]
struct Product {app:App,delivery:Publication}
// 同一 writer 上的 SQLite data_version 加应用写代次。撤销前不允许同号实体
// （甚至相同显示名）经其它事务替换并延续本次打开。v1 保守地拒绝任意穿插写。
async fn snapshot(db:&Db,project:i64,session:i64,expect:Option<Stamp>)->Result<(Scope,Arc<SessionLife>,Stamp)> {
    let owned=db.clone();
    db.run_owned_write_then(move|c,b,_|{
        let current_stamp=Stamp{epoch:owned.write_epoch(),version:writer_data_version(c)?};
        if expect.is_some_and(|w|w!=current_stamp){return Err(changed());}
        let (scope,life)=current(c,b,project,session)?;
        Ok((scope,life,Stamp{epoch:current_stamp.epoch.checked_add(1).ok_or_else(unavailable)?,
            version:current_stamp.version}))
    }, |_|{}, |r|r).await
}
#[derive(Default)]
struct Owner {edge:u64,closed:bool,staged:Option<Staged>,attached:Option<Attached>,
    #[cfg(feature="concentrated-session-stop-preview")]
    stop:stop::State,
}
impl Owner {
    fn disarm(&mut self) {
        self.staged=None;
        #[cfg(feature="concentrated-session-stop-preview")]
        { self.stop=Default::default(); }
        if let Some(a)=self.attached.take(){a.view.retire();}
    }
    fn advance(&mut self,n:u64)->Result<()> {
        if self.closed || n==0 || n>crate::sessions::MAX_UI_ID as u64 || n<self.edge {return Err(changed());}
        if n>self.edge {self.disarm();self.edge=n;}
        Ok(())
    }
    fn close(&mut self){self.closed=true;self.disarm();}
    fn waiting(&self,n:u64)->Result<()> {
        if self.closed || n!=self.edge{return Err(changed());}
        Ok(())
    }
}
struct Lease(Arc<SyncMutex<Owner>>);
impl Drop for Lease {
    fn drop(&mut self){if let Ok(mut guard)=self.0.lock(){guard.close();}}
}
fn random()->Result<[u8;32]> {
    let mut raw=[0;32];SystemRandom::new().fill(&mut raw).map_err(|_|unavailable())?;Ok(raw)
}
fn decode_hex(s:&str)->Option<[u8;32]> {
    if s.len()!=64 || !s.bytes().all(|x| x.is_ascii_digit()||(b'a'..=b'f').contains(&x)){return None;}
    let mut raw=[0;32];
    for (i,n) in raw.iter_mut().enumerate(){*n=u8::from_str_radix(&s[i*2..i*2+2],16).ok()?;}
    Some(raw)
}
fn material(domain:&[u8],nonce:&Digest)->Vec<u8> {
    let mut msg=Vec::with_capacity(domain.len()+nonce.len());msg.extend_from_slice(domain);msg.extend_from_slice(nonce);msg
}
fn ioerr()->std::io::Error {std::io::Error::new(std::io::ErrorKind::InvalidData,"workbench channel invalid")}
async fn line<R:AsyncBufReadExt+Unpin>(r:&mut R)->std::io::Result<Option<Vec<u8>>> {
    let mut out=Vec::new();
    loop {
        let chunk=r.fill_buf().await?;
        if chunk.is_empty(){return if out.is_empty(){Ok(None)}else{Err(ioerr())};}
        let end=chunk.iter().position(|b|*b==b'\n');
        let take=end.map_or(chunk.len(),|i|i+1);
        if out.len()+take>MAX_FRAME{return Err(ioerr());}
        out.extend_from_slice(&chunk[..take]);r.consume(take);
        if end.is_some(){return Ok(Some(out));}
    }
}
async fn send<W:AsyncWriteExt+Unpin>(w:&mut W,value:&V)->std::io::Result<()> {
    let mut raw=serde_json::to_vec(value).map_err(|_|ioerr())?;
    if raw.len()>=MAX_FRAME{return Err(ioerr());}
    raw.push(b'\n');w.write_all(&raw).await
}
async fn authenticate(sock:&mut BufReader<TcpStream>,proof:&Digest)->std::io::Result<()> {
    let nonce=random().map_err(|_|ioerr())?;
    send(sock,&json!({"challenge":hex(&nonce)})).await?;
    let raw=line(sock).await?.ok_or_else(ioerr)?;
    let value=serde_json::from_slice::<Handshake>(&raw).map_err(|_|ioerr())?;
    let auth=decode_hex(&value.proof).ok_or_else(ioerr)?;
    let key=hmac::Key::new(hmac::HMAC_SHA256,proof);
    hmac::verify(&key,&material(HOST_DOMAIN,&nonce),&auth).map_err(|_|ioerr())?;
    let signature=hmac::sign(&key,&material(RUST_DOMAIN,&nonce));
    let mut bytes=[0;32];bytes.copy_from_slice(signature.as_ref());
    send(sock,&json!({"accepted":hex(&bytes)})).await
}
async fn handle(db:&Db,owner:&SyncMutex<Owner>,product:Option<&Product>,call:Call)->(u64,Result<V>) {
    let (id,result)=match call {
        Call::Offer{request,generation,project,session}=>(request,async {
            {let mut inner=owner.lock().map_err(|_|unavailable())?;if generation<=inner.edge{return Err(changed());}inner.advance(generation)?;}
            let (scope,proof,stamp)=snapshot(db,project,session,None).await?;
            let wire=hex(&random()?);
            let display=scope.projection();
            let mut inner=owner.lock().map_err(|_|unavailable())?;
            inner.waiting(generation)?;
            inner.staged=Some(Staged{id:wire.clone(),at:Instant::now(),scope,proof,stamp});
            Ok(json!({"offer":wire,"scope":display}))
        }.await),
        Call::Confirm{request,generation,offer}=>(request,async {
            let pending={
                let mut inner=owner.lock().map_err(|_|unavailable())?;
                inner.waiting(generation)?;
                inner.staged.take().filter(|p|p.id==offer && p.at.elapsed()<OFFER_LIFE).ok_or_else(changed)?
            };
            let (project,session)=(pending.scope.project,pending.scope.session);
            let (scope,proof,stamp)=snapshot(db,project,session,Some(pending.stamp)).await?;
            if scope!=pending.scope || !Arc::ptr_eq(&proof,&pending.proof) || pending.at.elapsed()>=OFFER_LIFE {
                return Err(changed());
            }
            let mut inner=owner.lock().map_err(|_|unavailable())?;
            inner.waiting(generation)?;
            let visible=scope.projection();
            inner.attached=Some(Attached{scope,view:Arc::new(HostView{project,session,life:proof,
                retired:AtomicBool::new(false),gate:Arc::new(Mutex::new(()))}),stamp,review:None,receipt:None});
            Ok(json!({"scope":visible,"host_owned":true}))
        }.await),
        Call::Status{request,generation}=>{
            let result=async {
            let (view,scope,stamp)={
                let inner=owner.lock().map_err(|_|unavailable())?;
                inner.waiting(generation)?;
                let a=inner.attached.as_ref().ok_or_else(unavailable)?;
                (a.view.clone(),a.scope.clone(),a.stamp)
            };
            let (project,session)=(view.project,view.session);
            let (now,proof,stamp)=snapshot(db,project,session,Some(stamp)).await?;
            if now!=scope || !Arc::ptr_eq(&proof,&view.life)
                || view.retired.load(Ordering::Acquire) {return Err(changed());}
            let mut inner=owner.lock().map_err(|_|unavailable())?;
            inner.waiting(generation)?;
            let entry=inner.attached.as_mut().filter(|a|Arc::ptr_eq(&a.view,&view)).ok_or_else(changed)?;
            entry.stamp=stamp;
            Ok(json!({"scope":scope.projection(),"host_owned":true}))
            }.await;
            if result.is_err() && let Ok(mut inner)=owner.lock()
                && inner.edge==generation && inner.attached.is_some() {inner.disarm();}
            (request,result)
        }
        Call::ReworkOffer{request,generation}=>{
            (request,match product {Some(p)=>rework::preview(&p.app,owner,generation).await,
                None=>Err(unavailable())})
        }
        Call::ReworkDrop{request,generation,offer}=>(request,rework::discard(owner,generation,&offer)),
        Call::ReworkCommit{request,generation,offer}=>{
            (request,match product {Some(p)=>rework::commit(&p.app,owner,generation,&offer,p.delivery.clone()).await,
                None=>Err(unavailable())})
        }
        Call::ReworkReceipt{request,generation,offer}=>{
            (request,match product {Some(p)=>rework::reconcile(&p.app,owner,generation,&offer).await,
                None=>Err(unavailable())})
        }
        #[cfg(feature="concentrated-session-stop-preview")]
        Call::StopNativeList{request,generation}=>(request,stop::native_list(product,owner,generation).await),
        #[cfg(feature="concentrated-session-stop-preview")]
        Call::StopNativeChoose{request,generation,index}=>(request,stop::native_choose(product,owner,generation,index).await),
        #[cfg(feature="concentrated-session-stop-preview")]
        Call::StopOffer{request,generation}=>(request,stop::offer(product,owner,generation).await),
        #[cfg(feature="concentrated-session-stop-preview")]
        Call::StopCommit{request,generation,offer}=>(request,stop::commit(product,owner,generation,&offer).await),
        #[cfg(feature="concentrated-session-stop-preview")]
        Call::StopReceipt{request,generation,offer}=>(request,stop::receipt(product,owner,generation,&offer).await),
        Call::Revoke{..}=>return (0,Err(unavailable())),
    };
    (id,result)
}
async fn serve(db:Db,product:Option<Product>,sock:BufReader<TcpStream>) {
    let owner=Arc::new(SyncMutex::new(Owner::default()));
    let (tx,mut rx)=mpsc::channel(4);
    let (mut r,mut w)=tokio::io::split(sock);
    let ingest=Lease(owner.clone());
    let intake=tokio::spawn(async move {
        let mut buffer=BufReader::new(&mut r);
        let _l=ingest;
        loop {
            let Ok(Some(raw))=line(&mut buffer).await else {break};
            let Ok(call)=serde_json::from_slice::<Call>(&raw) else {break};
            if let Call::Revoke{generation}=call {
                let Ok(mut inner)=_l.0.lock() else {break};
                // 仅更高代次撤销。迟到撤销不能撕毁已建立的新视图。
                if generation>inner.edge && inner.advance(generation).is_err(){break;}
            } else if tx.try_send(call).is_err(){break;}
        }
    });
    while let Some(call)=rx.recv().await {
        let (request,result)=handle(&db,&owner,product.as_ref(),call).await;
        let answer=match result {
            Ok(v)=>json!({"request":request,"ok":true,"data":v}),
            Err(e)=>json!({"request":request,"ok":false,"status":e.0.as_u16()}),
        };
        if !matches!(timeout(TIMEOUT,send(&mut w,&answer)).await,Ok(Ok(()))){break;}
    }
    intake.abort();
    if let Ok(mut inner)=owner.lock(){inner.close();}
}

pub(crate) async fn start(app:&App,desktop:bool)->Option<V> {
    if !desktop || !app.isolated || !app.db.session_book().tracked()
        || std::env::var("CHATCODER_NATIVE_WORKBENCH").as_deref()!=Ok("1"){return None;}
    listen(app.db.clone(),Some(Product{app:app.clone(),delivery:Publication::Product})).await
}
async fn listen(db:Db,product:Option<Product>)->Option<V>{
    let proof=random().ok()?;
    let listener=TcpListener::bind((Ipv4Addr::LOCALHOST,0)).await.ok()?;
    let port=listener.local_addr().ok()?.port();
    tokio::spawn(async move {
        let until=tokio::time::Instant::now()+Duration::from_secs(12);
        for _ in 0..4 {
            let Ok(Ok((sock,_)))=tokio::time::timeout_at(until,listener.accept()).await else {break};
            let mut sock=BufReader::new(sock);
            if matches!(timeout(TIMEOUT,authenticate(&mut sock,&proof)).await,Ok(Ok(()))) {
                drop(listener);
                serve(db,product,sock).await;
                return;
            }
        }
    });
    // 一次启动证明只在 Rust stdout ready 行由配对子进程的主进程接收。
    // 不进进程环境、文件、普通 HTTP、Renderer 能力 DTO 或工作器继承。
    Some(json!({"port":port,"proof":hex(&proof)}))
}


#[cfg(test)]
mod verification {
    use super::*;
    use crate::session_life::SessionDelta;

    pub(super) async fn fixture()->Db {
        let dir=std::env::temp_dir().join(format!("chatcoder-workbench-r06-{}-{}",std::process::id(),
            hex(&random().unwrap())));
        std::fs::create_dir(&dir).unwrap();
        let db=Db::start_scoped(dir.join("synthetic.sqlite3"),true,true,false,true).unwrap();
        let fake_path=dir.join("sample-a").display().to_string();
        db.run_sessions(true,move|c,_,delta|{
            let _: &mut SessionDelta=delta;
            c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(5,'真实合成项目',?,0,0,0,0)",[fake_path])?;
            let path=dir.join("sample-b").display().to_string();
            c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(6,'另一个合成项目',?,0,0,0,0)",[path])?;
            c.execute_batch("INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
                 VALUES (11,5,'同名会话','active',0,'default',0,'none',0),
                    (12,6,'同名会话','active',0,'default',0,'none',0);")?;
            for id in [11,12]{delta.born(EntityKey::Session(id));}
            Ok(())
        }).await.unwrap();
        db
    }
    pub(super) async fn peer(ready:&V)->BufReader<TcpStream> {
        let port=ready["port"].as_u64().unwrap() as u16;
        let proof=decode_hex(ready["proof"].as_str().unwrap()).unwrap();
        let key=hmac::Key::new(hmac::HMAC_SHA256,&proof);
        let mut socket=BufReader::new(TcpStream::connect((Ipv4Addr::LOCALHOST,port)).await.unwrap());
        let msg=receive(&mut socket).await;
        let nonce=decode_hex(msg["challenge"].as_str().unwrap()).unwrap();
        let mut raw=[0;32];raw.copy_from_slice(hmac::sign(&key,&material(HOST_DOMAIN,&nonce)).as_ref());
        send(&mut socket,&json!({"proof":hex(&raw)})).await.unwrap();
        let msg=receive(&mut socket).await;
        hmac::verify(&key,&material(RUST_DOMAIN,&nonce),&decode_hex(msg["accepted"].as_str().unwrap()).unwrap()).unwrap();
        socket
    }
    pub(super) async fn receive(s:&mut BufReader<TcpStream>)->V {
        serde_json::from_slice(&timeout(Duration::from_secs(6),line(s)).await.unwrap().unwrap().unwrap()).unwrap()
    }
    pub(super) async fn call(s:&mut BufReader<TcpStream>,op:V)->V {
        send(s,&op).await.unwrap();receive(s).await
    }
    #[tokio::test]
    async fn trusted_peer_binds_real_project_and_session_once_and_revokes_across_a_b_a() {
        let db=fixture().await;
        let ready=listen(db.clone(),None).await.unwrap();
        let mut s=peer(&ready).await;
        let wrong=call(&mut s,json!({"offer":{"request":1,"generation":1,"project":5,"session":12}})).await;
        assert_eq!(wrong["ok"],false);
        let staged=call(&mut s,json!({"offer":{"request":2,"generation":2,"project":5,"session":11}})).await;
        assert_eq!(staged["data"]["scope"]["project_name"],"真实合成项目");
        assert_eq!(staged["data"]["scope"]["session"],11);
        let before=call(&mut s,json!({"status":{"request":3,"generation":2}})).await;
        assert_eq!(before["ok"],false);
        let key=staged["data"]["offer"].clone();
        let bound=call(&mut s,json!({"confirm":{"request":4,"generation":2,"offer":key}})).await;
        assert_eq!(bound["data"]["host_owned"],true);
        assert_eq!(bound["data"]["scope"],staged["data"]["scope"]);
        let replay=call(&mut s,json!({"confirm":{"request":5,"generation":2,"offer":key}})).await;
        assert_eq!(replay["ok"],false);
        assert_eq!(call(&mut s,json!({"status":{"request":6,"generation":2}})).await["data"]["scope"]["session"],11);
        send(&mut s,&json!({"revoke":{"generation":3}})).await.unwrap();
        assert_eq!(call(&mut s,json!({"status":{"request":7,"generation":2}})).await["ok"],false);
        let b=call(&mut s,json!({"offer":{"request":8,"generation":4,"project":6,"session":12}})).await;
        assert_eq!(b["data"]["scope"]["session"],12);
        send(&mut s,&json!({"revoke":{"generation":5}})).await.unwrap();
        assert_eq!(call(&mut s,json!({"confirm":{"request":9,"generation":4,"offer":b["data"]["offer"]}})).await["ok"],false);
        let a=call(&mut s,json!({"offer":{"request":10,"generation":6,"project":5,"session":11}})).await;
        assert_ne!(a["data"]["offer"],staged["data"]["offer"]);
        assert_eq!(call(&mut s,json!({"confirm":{"request":11,"generation":6,"offer":a["data"]["offer"]}})).await["data"]["scope"]["session"],11);
        drop(s);
        assert!(TcpStream::connect((Ipv4Addr::LOCALHOST,ready["port"].as_u64().unwrap() as u16)).await.is_err());
        let count=db.run(false,|c|Ok(c.query_row("SELECT count(*) FROM workflow_runs",[],|r|r.get::<_,i64>(0))?)).await.unwrap();
        assert_eq!(count,0);
    }
    #[tokio::test]
    async fn same_named_entities_or_intervening_writes_invalidate_old_native_offers() {
        let db=fixture().await;
        let ready=listen(db.clone(),None).await.unwrap();
        let mut s=peer(&ready).await;
        let staged=call(&mut s,json!({"offer":{"request":1,"generation":1,"project":5,"session":11}})).await;
        db.run(true,|c|{c.execute("UPDATE projects SET name=name WHERE id=5",[])?;Ok(())}).await.unwrap();
        assert_eq!(call(&mut s,json!({"confirm":{"request":2,"generation":1,"offer":staged["data"]["offer"]}})).await["ok"],false);
        assert_eq!(call(&mut s,json!({"status":{"request":3,"generation":1}})).await["ok"],false);
        db.run(true,|c|{c.execute("UPDATE sessions SET workspace_root='custom' WHERE id=11",[])?;Ok(())}).await.unwrap();
        assert_eq!(call(&mut s,json!({"offer":{"request":8,"generation":2,"project":5,"session":11}})).await["ok"],false);
        db.run(true,|c|{c.execute("UPDATE sessions SET workspace_root=NULL WHERE id=11",[])?;Ok(())}).await.unwrap();
        let staged=call(&mut s,json!({"offer":{"request":4,"generation":3,"project":5,"session":11}})).await;
        assert_eq!(call(&mut s,json!({"confirm":{"request":5,"generation":3,"offer":staged["data"]["offer"]}})).await["data"]["host_owned"],true);
        db.run(true,|c|{c.execute("UPDATE sessions SET status='archived' WHERE id=11",[])?;Ok(())}).await.unwrap();
        assert_eq!(call(&mut s,json!({"status":{"request":6,"generation":3}})).await["ok"],false);
    }

    // QA 控制生命周期而不另造通路：同一个正式 listen/authenticate/serve，
    // 没有 App worker/scheduler/model，合成存储由 fixture 单独创建。
    #[tokio::test]
    #[ignore = "requires explicitly selected local synthetic host fixture"]
    async fn launch_synthetic_native_child() {
        assert_eq!(std::env::var("CHATCODER_QA_R06_BIND_ONLY").as_deref(),Ok("1"));
        let db=fixture().await;
        let ready=listen(db.clone(),None).await.unwrap();
        println!("\nR06-SYNTHETIC-READY {ready}");
        let wait=tokio::task::spawn_blocking(||{
            let mut line=String::new();
            let _=std::io::stdin().read_line(&mut line);
        });
        timeout(Duration::from_secs(40),wait).await.unwrap().unwrap();
        let count=db.run(false,|c|Ok(c.query_row("SELECT count(*) FROM workflow_events",[],|r|r.get::<_,i64>(0))?)).await.unwrap();
        assert_eq!(count,0);
    }

}

#[cfg(test)]
#[path="workflow_workbench_rework_tests.rs"]
mod rework_verification;

#[cfg(all(test,feature="concentrated-session-stop-preview"))]
#[path="workflow_workbench_session_stop_tests.rs"]
mod stop_tests;

#[cfg(all(test,feature="concentrated-session-stop-preview"))]
#[path="workflow_workbench_stop_s14_tests.rs"]
mod stop_s14_tests;

#[cfg(all(test,feature="concentrated-session-stop-preview"))]
#[path="workflow_workbench_stop_s15_tests.rs"]
mod stop_s15_tests;


#[cfg(all(test,feature="concentrated-session-stop-preview"))]
#[path="workflow_workbench_stop_s17_tests.rs"]
mod stop_s17_tests;
