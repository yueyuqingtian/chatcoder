//! plan-mid1-1 只展示当前会话登记的索引和命令，使用各自原始的停止通道。
use crate::agent_tools_ext::background;
use crate::{App, input::Input, session_life::{EntityKey, Phase, SessionBook, SessionLife}, store::*};
use ring::rand::{SecureRandom, SystemRandom};
use std::{path::Path, sync::{Arc, atomic::Ordering}, time::{Instant, SystemTime, UNIX_EPOCH}};
use super::{Active, Exit, JOBS, StopReason};

const TITLE: &str = "重建符号索引";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Workspace {
    project_id: i64,
    birth: String,
    pub(super) path: String,
}

#[derive(Clone)]
pub(super) struct SessionOwner {
    sid: i64,
    life: Arc<SessionLife>,
}

#[derive(Clone)]
pub(super) struct Owner {
    session: SessionOwner,
    workspace: Workspace,
    shell: String,
    started: f64,
    clock: Instant,
}

fn missing() -> Fault {
    fail(404, "后台任务不存在、已结束或不属于当前会话")
}
fn not_live(phase: Phase) -> Fault {
    if phase == Phase::Quiesce { fail(409, "会话归属正在变更，请刷新任务状态") } else { missing() }
}

impl SessionOwner {
    pub(super) fn admit(db: &Db, sid: i64) -> Result<Self> {
        let book = db.session_book();
        if !book.tracked() {
            return Err(fail(403,"当前档案未验证会话归属"));
        }
        if sid <= 0 { return Err(missing()); }
        let life = book.get(EntityKey::Session(sid)).ok_or_else(missing)?;
        let current = Self { sid, life };
        current.live(&book)?;
        Ok(current)
    }
    fn live(&self, book: &SessionBook) -> Result<()> {
        let phase = self.life.phase();
        if phase != Phase::Live { return Err(not_live(phase)); }
        if !book.get(EntityKey::Session(self.sid)).is_some_and(|present|Arc::ptr_eq(&self.life,&present)) {
            return Err(missing());
        }
        Ok(())
    }
    fn same(&self, other: &Self) -> bool {
        self.sid==other.sid && Arc::ptr_eq(&self.life,&other.life)
    }
    pub(super) fn registered(&self, c: &Connection, book: &SessionBook) -> Result<Workspace> {
        self.live(book)?;
        let found: Option<Workspace> = c.query_row(
            "SELECT p.id,p.created_at,p.path FROM main.sessions s JOIN main.projects p ON p.id=s.project_id
            WHERE s.id=?1 AND s.status='active' AND s.worktree_path IS NULL
            AND s.side_parent_id IS NULL AND s.side_kind IS NULL AND p.archived=0 AND p.is_worktree=0
            AND p.parent_project_id IS NULL",
            [self.sid], |r| Ok(Workspace{project_id:r.get(0)?,birth:r.get(1)?,path:r.get(2)?})
        ).optional()?;
        found.filter(|p|p.project_id>0&&!p.birth.is_empty()&&Path::new(&p.path).is_absolute())
            .ok_or_else(missing)
    }

    // Single writer is only a TOCTOU fence for the fresh registration read.
    // No DML or external I/O. The receipt uses the original life after commit
    // but before returning that writer. The Job/Life locks never acquire DB.
    async fn current<T: Send + 'static>(
        &self, db: &Db, expected: Option<Workspace>,
        effect: impl FnOnce(&Self,&Workspace)->Result<T> + Send + 'static,
    ) -> Result<T> {
        let owner=self.clone();
        db.run_owned_write_then(
            move |c,book,_| {
                let ws=owner.registered(c,book)?;
                if expected.as_ref().is_some_and(|was|was!=&ws) { return Err(missing()); }
                Ok((owner,ws,Some(effect),None))
            },
            |(owner,ws,effect,receipt)| {
                *receipt=effect.take().map(|action|action(owner,ws));
            },
            |(_,_,_,receipt)|receipt.unwrap_or_else(||Err(missing())),
        ).await?
    }
}

impl Owner {
    pub(super) fn new(session: SessionOwner, workspace: Workspace) -> Result<Self> {
        let mut raw = [0u8; 16];
        SystemRandom::new().fill(&mut raw).map_err(|_|fail(503,"无法生成后台任务标识"))?;
        let body: String = raw.iter().map(|v| format!("{v:02x}")).collect();
        Ok(Self {
            session,workspace,shell:format!("idx-{body}"),
            started:SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64(),
            clock:Instant::now()
        })
    }
    pub(super) fn live(&self, db: &Db) -> Result<()> { self.session.live(&db.session_book()) }
    pub(super) fn same_scope(&self, other: &Self) -> bool {
        self.owns(&other.session,&other.workspace)
    }
    fn owns(&self, session: &SessionOwner, workspace: &Workspace) -> bool {
        self.session.same(session)&&self.workspace==*workspace
    }
    pub(super) fn shell(&self) -> &str { &self.shell }
    pub(super) fn row(&self) -> V {
        json!({"shell_id":self.shell,"command":TITLE,"cwd":self.workspace.path,"turn_id":null,
               "started_at":self.started,"elapsed":self.clock.elapsed().as_secs(),
               "kind":"symbol-index","session_id":self.session.sid})
    }
    pub(super) async fn checked_reply(&self, db:&Db, answer:V) -> Result {
        self.session.current(db,Some(self.workspace.clone()),move |session,_| {
            session.life.with_live(||answer).ok_or_else(||not_live(session.life.phase()))
        }).await
    }
    pub(super) async fn publish(&self, db:&Db, hub:crate::ws::Hub, event:&'static str, row:V) -> bool {
        self.session.current(db,Some(self.workspace.clone()),move |session,_| {
            // While this life is held Live, its writer cannot quiesce/remove
            // it, so Hub's numeric lookup cannot capture a replacement life.
            Ok(session.life.with_live(||hub.publish(session.sid,event,row)).is_some())
        }).await.unwrap_or(false)
    }
}

fn scoped(items: &Active, session:&SessionOwner, workspace:&Workspace) -> V {
    let entry=items.get(Path::new(&workspace.path)).filter(|job|job.done.borrow().is_none())
        .and_then(|job|job.owner.as_ref().map(|owner|(job,owner)))
        .filter(|(_,owner)|owner.owns(session,workspace));
    json!({"items":entry.into_iter().map(|(job,owner)|{
        let mut row=owner.row();
        row["phase"]=json!(if job.spawned.load(Ordering::Acquire){"process"}else{"queued"});
        row
    }).collect::<Vec<_>>()})
}

fn stop_exact(items:&mut Active, session:&SessionOwner, workspace:&Workspace, shell:&str)
    ->Result<tokio::sync::watch::Receiver<Option<Exit>>> {
    let job=items.get_mut(Path::new(&workspace.path)).ok_or_else(missing)?;
    if job.done.borrow().is_some() || !job.owner.as_ref().is_some_and(|owner|
        owner.owns(session,workspace)&&owner.shell()==shell
    ) { return Err(missing()); }
    let stop=job.stop.take().ok_or_else(||fail(409,"停止已请求，请读取任务状态"))?;
    stop.send(StopReason::User).map_err(|_|missing())?;
    Ok(job.done.clone())
}

pub(crate) async fn handle(app: &App, i: Input) -> Result {
    if !cfg!(windows) || !app.isolated || !app.db.writable() {
        return Err(fail(403,"会话后台索引仅支持专用桌面档案"));
    }
    let session=SessionOwner::admit(&app.db,i.id("session_id")?)?;
    if i.method=="GET" {
        return session.current(&app.db,None,|bound,ws| {
            bound.life.with_live(||{
                let mut result=scoped(&JOBS.lock().unwrap(),bound,ws);
                result["items"].as_array_mut().unwrap().extend(background::list(bound.sid,&bound.life,Path::new(&ws.path),true,""));
                result
            }).ok_or_else(||not_live(bound.life.phase()))
        }).await;
    }
    if i.method!="POST" { return Err(missing()); }
    if let Some(shell)=i.ids.get("shell_id").filter(|s|s.starts_with("bg_")).cloned(){
        let (ws,done)=session.current(&app.db,None,move|bound,ws|{
            let handle=bound.life.with_live(||background::request_stop(bound.sid,&bound.life,Path::new(&ws.path),&shell))
                .ok_or_else(||not_live(bound.life.phase()))??;
            Ok((ws.clone(),handle))
        }).await?;
        let answer=background::receipt(done).await?;
        return session.current(&app.db,Some(ws),move|_,_|Ok(answer)).await;
    }
    let shell=i.ids.get("shell_id").filter(|shell|{
        let b=shell.as_bytes();
        b.len()==36&&b.starts_with(b"idx-")&&
            b[4..].iter().all(|c|c.is_ascii_digit()||matches!(*c,b'a'..=b'f'))
    }).ok_or_else(missing)?.to_owned();
    let (ws,mut done)=session.current(&app.db,None,move |bound,ws| {
        let mut jobs=JOBS.lock().unwrap();
        let done=bound.life.with_live(||stop_exact(&mut jobs,bound,ws,&shell))
            .ok_or_else(||not_live(bound.life.phase()))??;
        Ok((ws.clone(),done))
    }).await?;
    // This watch belongs to the original Job. No writer, JOBS or Life gate
    // is retained while waiting on the already registered worker to exit.
    let exit=tokio::time::timeout(std::time::Duration::from_secs(8),done.wait_for(|v|v.is_some()))
        .await.map_err(|_|fail(503,"暂未收到进程退出确认，请刷新任务状态"))?
        .map_err(|_|fail(503,"未收到进程退出确认"))?
        .ok_or_else(||fail(503,"未收到进程退出确认"))?;
    if !exit.confirmed { return Err(fail(503,"未收到进程退出确认")); }
    session.current(&app.db,Some(ws),move |bound,_| {
        bound.life.with_live(||json!({"ok":true,"stopped":exit.requested,"returncode":exit.code,
            "phase":if exit.requested&&exit.code.is_none(){"queued"}else{"process"}}))
            .ok_or_else(||not_live(bound.life.phase()))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{session_life::SessionDelta, symbols::Job};

    #[test]
    fn only_original_life_registration_and_shell_are_visible_or_stoppable() {
        let key=EntityKey::Session(4);
        let book=SessionBook::with_test_entities([key]);
        let bound=SessionOwner{sid:4,life:book.get(key).unwrap()};
        let other=SessionOwner{sid:4,life:SessionBook::with_test_entities([key]).get(key).unwrap()};
        let ws=Workspace{project_id:8,birth:"2026-12-01".into(),path:r"D:\synthetic\symbol-owner".into()};
        let moved=Workspace{project_id:9,..ws.clone()};
        let reborn=Workspace{birth:"2026-12-02".into(),..ws.clone()};
        let (stop,mut request)=tokio::sync::oneshot::channel();
        let (_,done)=tokio::sync::watch::channel(None);
        let owner=Owner::new(bound.clone(),ws.clone()).unwrap();
        let shell=owner.shell().to_owned();
        assert_eq!(shell.len(),36);
        let mut map=Active::new();
        map.insert(ws.path.clone().into(),Job{id:1,stop:Some(stop),done,owner:Some(owner),spawned:Default::default()});
        assert_eq!(scoped(&map,&bound,&ws)["items"][0]["kind"],"symbol-index");
        for (current,cwd,tag) in [(&other,&ws,shell.as_str()),(&bound,&moved,&shell),(&bound,&reborn,&shell),
            (&bound,&ws,"arbitrary-process")] {
            assert!(stop_exact(&mut map,current,cwd,tag).is_err());
        }
        assert_eq!(scoped(&map,&other,&ws)["items"],json!([]));
        assert_eq!(scoped(&map,&bound,&moved)["items"],json!([]));
        assert!(matches!(request.try_recv(),Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
        assert!(stop_exact(&mut map,&bound,&ws,&shell).is_ok());
        assert!(matches!(request.try_recv(),Ok(StopReason::User)));
    }

    #[test]
    fn quiesce_never_dispatches_and_rollback_restores_the_same_life() {
        let key=EntityKey::Session(4);
        let book=SessionBook::with_test_entities([key]);
        let bound=SessionOwner{sid:4,life:book.get(key).unwrap()};
        let mut c=Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE sessions(id INTEGER PRIMARY KEY); INSERT INTO sessions VALUES(4)").unwrap();
        let tx=c.transaction().unwrap();
        let mut delta=SessionDelta::new(true);
        delta.delete(&tx,EntityKey::Session,"DELETE FROM sessions WHERE id=4",[]).unwrap();
        let fence=book.prepare(delta).unwrap();
        assert_eq!(bound.live(&book).unwrap_err().0.as_u16(),409);
        assert!(bound.life.with_live(||panic!("stale effect")).is_none());
        drop(fence);
        drop(tx);
        assert!(bound.live(&book).is_ok());
    }
}
