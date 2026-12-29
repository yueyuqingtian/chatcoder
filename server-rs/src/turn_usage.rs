//! plan-align23-2 按实际模型请求记账，传输重试与提交重试使用不同身份。
use crate::{store::*,wire::Feed};
use serde::{Serialize,Deserialize};
use std::time::Instant;

#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    key:String, sid:i64, tid:i64, aid:i64, mid:i64, model:String, provider:String,
    prompt:i64, completion:i64, reasoning:i64, cached:i64, first:Option<i64>, elapsed:i64,
}

pub(crate) struct Meter {
    db:Db,
    owner:Receipt,
    active:Option<(String,Instant)>,
    pending:Vec<Receipt>,
    total:V,
}

fn one(n:usize)->Result<()> {
    if n!=1 {return Err(fail(500,"用量回执未写入"));}
    Ok(())
}
impl Receipt {
    fn recorded(&self,c:&Connection)->Result<bool>{
        Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
          AND action='native.usage.recorded' AND json_valid(detail) AND json_extract(detail,'$.key')=?3)",
          params![self.sid,self.tid,self.key],|r|r.get(0))?)
    }
    fn write(&self,c:&Connection)->Result<()> {
        if c.is_autocommit(){return Err(fail(500,"用量与回执必须同时提交"));}
        if self.recorded(c)? {return Ok(())}
        one(c.execute("INSERT INTO usage_records(session_id,turn_id,agent_id,model_id,model_name,provider_name,
            prompt_tokens,completion_tokens,reasoning_tokens,cached_tokens,usage_source,first_token_ms,gen_ms)
            VALUES(?,?,?,?,?,?,?,?,?,?,'api',?,?)",
            params![self.sid,self.tid,self.aid,self.mid,self.model,self.provider,self.prompt,self.completion,
                self.reasoning,self.cached,self.first,self.elapsed])?)?;
        let row=c.last_insert_rowid();
        one(c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'native.usage.recorded',?)",
            params![self.sid,self.tid,json!({"key":self.key,"row":row})])?)
    }
    // 数据库繁忙时允许独立重试，不能在半条回执上继续提交整轮正文。
    fn attempt(&self,c:&Connection)->Result<bool>{
        c.execute_batch("SAVEPOINT usage_receipt")?;
        let done=self.write(c).is_ok();
        if !done {c.execute_batch("ROLLBACK TO usage_receipt")?;}
        c.execute_batch("RELEASE usage_receipt")?;
        Ok(done)
    }
    fn settle(&self,c:&Connection)->Result<()> {
        if !self.attempt(c)? {
            one(c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail)
                VALUES(?,?,'native.usage.pending',?)",params![self.sid,self.tid,json!(self)])?)?;
        }
        Ok(())
    }
}

impl Meter {
    pub(super) fn new(db:Db,j:&super::Job)->Self {
        Self {db,owner:Receipt{key:String::new(),sid:j.sid,tid:j.tid,aid:j.aid,mid:j.mid,
            model:j.model.clone(),provider:j.provider.clone(),prompt:0,completion:0,reasoning:0,
            cached:0,first:None,elapsed:0},active:None,pending:vec![],total:V::Null}
    }
    // A temporary actor transport must have its own usage identity. Restore
    // after send; if a cancellation interrupts the send, finish() still
    // attributes any observed usage to the actor while its identity is live.
    pub(crate) fn swap_model(&mut self, mid:i64, model:String, provider:String)->(i64,String,String) {
        (std::mem::replace(&mut self.owner.mid,mid),
         std::mem::replace(&mut self.owner.model,model),
         std::mem::replace(&mut self.owner.provider,provider))
    }
    pub(crate) fn start(&mut self)->Result<()> {
        self.active=Some((crate::room_live::key()?,Instant::now()));
        Ok(())
    }
    fn capture(&mut self,u:&V,first:Option<i64>)->bool {
        let Some((key,started))=self.active.take() else{return false};
        if !u.is_object(){return false}
        let pick=|p:&str|u.pointer(p).and_then(V::as_i64).unwrap_or_default().clamp(0,i32::MAX as i64);
        let record=Receipt{key,first,elapsed:started.elapsed().as_millis().min(i64::MAX as u128) as i64,
            prompt:pick("/prompt_tokens"),completion:pick("/completion_tokens"),
            reasoning:pick("/completion_tokens_details/reasoning_tokens"),
            cached:pick("/prompt_tokens_details/cached_tokens").max(pick("/prompt_cache_hit_tokens")),
            ..self.owner.clone()};
        self.total=crate::agent_loop::merge_usage(&self.total,u);
        self.pending.push(record);
        true
    }
    pub(crate) async fn received(&mut self,u:&V,first:Option<i64>,feed:&Feed) {
        if !self.capture(u,first){return}
        feed.emit("usage.update",json!({"session_id":self.owner.sid,"turn_id":self.owner.tid,"usage":u}));
        let Some(row)=self.pending.last().cloned() else{return};
        // await 被停止信号打断时，原收据仍在 pending 中，同一编号只会入账一次。
        if self.db.run(true,move |c|row.write(c)).await.is_ok(){self.pending.pop();}
        else {feed.emit("usage.unconfirmed",json!({"session_id":self.owner.sid,"turn_id":self.owner.tid}));}
    }
    pub(crate) fn finish(&mut self,u:&mut V,first:Option<i64>){
        self.capture(u,first);
        *u=self.total.clone();
    }
    pub(super) fn flush(&self,c:&Connection)->Result<()> {
        for row in &self.pending {row.settle(c)?;}
        Ok(())
    }
}

pub(crate) fn recover(c:&Connection)->Result<()> {
    let mut st=c.prepare("SELECT id,session_id,turn_id,detail FROM audit_logs
        WHERE action='native.usage.pending' AND length(detail)<16384 ORDER BY id")?;
    let rows=st.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,Option<i64>>(1)?,
        r.get::<_,Option<i64>>(2)?,r.get::<_,String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(st);
    for (id,sid,tid,raw) in rows {
        let Ok(r)=serde_json::from_str::<Receipt>(&raw) else{continue};
        if Some(r.sid)!=sid || Some(r.tid)!=tid || r.key.len()!=32 || !r.key.bytes().all(|b|b.is_ascii_hexdigit())
            || [r.prompt,r.completion,r.cached,r.reasoning,r.elapsed].iter().any(|&x| x<0)
            || !c.query_row("SELECT EXISTS(SELECT 1 FROM agents WHERE session_id=? AND turn_id=? AND id=?)",
                params![r.sid,r.tid,r.aid],|v|v.get::<_,bool>(0))? {continue}
        if r.attempt(c)? {
            one(c.execute("DELETE FROM audit_logs WHERE id=? AND action='native.usage.pending'",[id])?)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn ignored_insert_and_incomplete_receipt_recover_once(){
        let mut db=Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../sql/tables.sql")).unwrap();
        db.execute_batch("PRAGMA foreign_keys=OFF;
          INSERT INTO agents(id,session_id,turn_id,kind,name,status) VALUES(3,1,2,'main','Main','completed');
          CREATE TRIGGER drop_usage BEFORE INSERT ON usage_records BEGIN SELECT RAISE(IGNORE); END;").unwrap();
        let row=Receipt{key:crate::room_live::key().unwrap(),sid:1,tid:2,aid:3,mid:5,model:"test".into(),provider:"local".into(),
            prompt:201,completion:5,reasoning:2,cached:12,first:Some(25),elapsed:120};
        let c=db.transaction().unwrap();
        assert!(row.write(&c).is_err());
        row.settle(&c).unwrap();
        c.commit().unwrap();
        db.execute_batch("DROP TRIGGER drop_usage; CREATE TRIGGER drop_marker BEFORE INSERT ON audit_logs
            WHEN NEW.action='native.usage.recorded' BEGIN SELECT RAISE(IGNORE); END;").unwrap();
        let c=db.transaction().unwrap();
        recover(&c).unwrap();
        assert_eq!(c.query_row("SELECT COUNT(*) FROM usage_records",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        c.commit().unwrap();
        db.execute_batch("DROP TRIGGER drop_marker").unwrap();
        let c=db.transaction().unwrap();
        recover(&c).unwrap();
        recover(&c).unwrap();
        row.write(&c).unwrap();
        assert_eq!(c.query_row("SELECT COUNT(*),SUM(prompt_tokens) FROM usage_records",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?))).unwrap(),(1,201));
        assert_eq!(c.query_row("SELECT COUNT(*) FROM audit_logs WHERE action='native.usage.pending'",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    }
}
