//! plan-core4-1228：手动压缩复用真实交接模型。等待供应商期间不占用写锁，提交前重验消息版本。
use super::{budget,llm::{self,CompactOutcome,Tracker}};
use crate::{App,generation::agent_history,store::*,wire::Feed};
use std::{collections::BTreeSet,sync::Mutex,time::Instant};

pub(crate) const ROUTE:&str="/api/sessions/{session_id}/compact";
static RUNNING:Mutex<BTreeSet<(usize,i64)>>=Mutex::new(BTreeSet::new());
struct Guard((usize,i64));
impl Guard{
    fn reserve(sid:(usize,i64))->Result<Self>{
        if !RUNNING.lock().unwrap_or_else(|e|e.into_inner()).insert(sid){
            return Err(fail(409,"此会话正在压缩，请稍候"));
        }
        Ok(Self(sid))
    }
}
impl Drop for Guard{
    fn drop(&mut self){RUNNING.lock().unwrap_or_else(|e|e.into_inner()).remove(&self.0);}
}
#[derive(Clone,Copy,Debug)]
pub(crate) struct Receipt {
    pub fixed:usize,
    revision:i64,
    tid:i64,
    mid:i64,
    last_id:i64,
}
impl Receipt{
    fn load(c:&Connection,sid:i64)->Result<Self>{
        let (revision,fixed,active,tid,mid,last_id)=c.query_row(
            "SELECT message_revision,coalesce(json_extract(CASE WHEN json_valid(shared_context) THEN shared_context ELSE '{}' END,'$.fixed_overhead_tokens'),0),
                EXISTS(SELECT 1 FROM turns WHERE session_id=s.id AND status IN ('running','pending','queued','awaiting_confirmation')),
                (SELECT max(id) FROM turns WHERE session_id=s.id AND status<>'rolled_back'),
                coalesce(s.model_id,(SELECT model_id FROM agents WHERE session_id=s.id AND kind='main' AND model_id IS NOT NULL ORDER BY id DESC LIMIT 1)),
                coalesce((SELECT max(id) FROM messages WHERE session_id=s.id AND thread_id IS NULL),0)
             FROM sessions s WHERE id=? AND status='active'",[sid],
            |r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,bool>(2)?,r.get::<_,Option<i64>>(3)?,r.get::<_,Option<i64>>(4)?,r.get::<_,i64>(5)?))
        ).optional()?.ok_or_else(||fail(404,"未找到可压缩的活动会话"))?;
        if active{return Err(fail(409,"请等待当前轮结束再压缩"));}
        Ok(Self{fixed:fixed.max(0) as usize,revision,tid:tid.ok_or_else(||fail(409,"暂无历史轮次可以压缩"))?,
            mid:mid.ok_or_else(||fail(409,"请先为会话选择模型"))?,last_id})
    }
    pub fn verify(self,c:&Connection,sid:i64)->Result<()>{
        let now=Self::load(c,sid)?;
        if now.revision!=self.revision||now.last_id!=self.last_id||now.tid!=self.tid||now.mid!=self.mid{
            return Err(fail(409,"生成摘要期间会话已变化，已保留原历史，请重新压缩"));
        }
        Ok(())
    }
}
pub(crate) async fn run(app:&App,sid:i64)->Result{
    if !app.db.writable(){return Err(fail(403,"当前资料库只读"));}
    let _guard=Guard::reserve((std::sync::Arc::as_ptr(&app.engine.slots) as usize,sid))?;
    let _slot=app.engine.slots.clone().try_acquire_owned().map_err(|_|fail(429,"模型调用队列已满，请稍后再试"))?;
    let (receipt,window,mut req,mut ids)=app.db.run(false,move|c|{
        let receipt=Receipt::load(c,sid)?;
        let window=budget::resolve_session_window(c,sid,None)?;
        let history=agent_history::load_with_ids(c,sid,usize::MAX,None)?;
        let (messages,ids):(Vec<_>,Vec<_>)=history.into_iter().unzip();
        if ids.is_empty(){return Err(fail(409,"暂无可压缩的历史内容"));}
        Ok((receipt,window,json!({"messages":messages}),ids))
    }).await?;
    let feed=Feed{room:None,hub:app.hub.clone(),session:sid,agent:0,started:Instant::now()};
    let mut tracker=Tracker{manual:Some(receipt),..Default::default()};
    let mut count=ids.len();
    let before=budget::request_cost(&req)+receipt.fixed;
    match llm::compact_now(app,&feed,sid,receipt.tid,receipt.mid,window,before,"manual",false,
        &mut req,&mut count,&mut ids,&mut tracker,None,&||app.supervisor.is_closing()).await?{
        CompactOutcome::Compacted=>{
            let after=budget::request_cost(&req)+receipt.fixed;
            Ok(json!({"ok":true,"post_compact_tokens":after,"saved_tokens":before.saturating_sub(after),
                "summary_message_id":ids.first().and_then(|v|v.first()),"context_window":window}))
        },
        CompactOutcome::Skipped=>Err(fail(409,"当前历史太短，暂无可安全压缩的内容")),
        CompactOutcome::HostClosing=>Err(fail(499,"压缩已停止")),
    }
}
