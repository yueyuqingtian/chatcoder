//! plan-core4-1228：工具批次与数据库行不是一对一，保留显式映射，不能依据正文猜测覆盖范围。
use crate::{questions::Note,store::*,wire::Reply};

// 负值只在内存中标记 notes 的绝对下标，成功提交后一次性替换成真实消息 ID。
pub(crate) fn marker(index:usize)->i64{-(index as i64)-1}
pub(crate) fn track_step(ids:&mut Vec<Vec<i64>>,notes:&[Note],start:usize,results:usize,media:usize){
    let base=ids.len();
    ids.resize_with(base+1+results+media,Vec::new);
    let mut next=0;
    for (index,note) in notes.iter().enumerate().skip(start){
        let slot=match note.kind {
            "tool_result"=>{next+=1;next.min(results)}
            "subagent_notice" if next>0=>next.min(results),
            _=>0
        };
        ids[base+slot].push(marker(index));
    }
}
pub(crate) struct Pending {
    entries: Vec<(&'static str,V)>,
    pub batch:String,
    pub base:usize,
}
impl Pending {
    pub fn prepare(reply:Option<&mut Reply>,needed:bool)->Self{
        let mut pending=Self{entries:vec![],batch:String::new(),base:0};
        let Some(reply)=reply.filter(|_|needed) else{return pending};
        if reply.compact_batch.is_empty(){
            use std::sync::atomic::{AtomicU64,Ordering};
            static NEXT:AtomicU64=AtomicU64::new(0);
            reply.compact_batch=format!("{}-{}",chrono::Utc::now().timestamp_micros(),NEXT.fetch_add(1,Ordering::Relaxed));
        }
        pending.batch=reply.compact_batch.clone();
        pending.base=reply.compact_note_count;
        let notes=&reply.dialogue.notes;
        for (i,n) in notes.iter().enumerate().skip(pending.base){
            let mut body=n.body.clone();
            if n.kind=="text" && i>pending.base && notes[i-1].kind=="thinking"
                && let (Some(text),Some(thought))=(body["text"].as_str(),notes[i-1].body["text"].as_str())
                && let Some(order)=reply.note_view_order(i,1,text,thought){
                body["view_order"]=order;
            }
            pending.entries.push((n.kind,body));
        }
        pending
    }
    pub fn len(&self)->usize{self.entries.len()+self.base}
    pub fn flush(&self,c:&Connection,sid:i64,tid:i64,agent:i64,mapping:&mut [Vec<i64>])->Result<Vec<V>>{
        let mut saved=Vec::new();
        let mut actual=Vec::with_capacity(self.entries.len());
        for (kind,body) in &self.entries{
            if *kind=="injected_user"{
                let mid=body["id"].as_i64().ok_or_else(||fail(409,"缺少补充消息编号"))?;
                let live=c.query_row("SELECT EXISTS(SELECT 1 FROM messages WHERE id=?1 AND session_id=?2 AND turn_id=?3
                    AND sender_type='user' AND thread_id IS NULL AND deleted IS 0)",params![mid,sid,tid],|r|r.get::<_,bool>(0))?;
                if !live{return Err(fail(409,"轮中补充消息已变化"));}
                actual.push(mid);continue;
            }
            let mut content=body.clone();
            content["compacted_in_turn"]=json!(true);
            if content["view_order"].is_object() && let Some(id)=actual.last(){
                content["view_order"]["thinking_message_id"]=json!(id);
            }
            let (sender,msg_type,sender_id)=if *kind=="subagent_notice" {("system","text",None)}
                else {("agent",*kind,Some(agent))};
            let n=c.execute("INSERT INTO messages(session_id,turn_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
                VALUES(?,?,?,?,?,?,0,0)",params![sid,tid,sender,sender_id,msg_type,content])?;
            if n!=1{return Err(fail(409,"轮中消息未完整写入"));}
            let id=c.last_insert_rowid();
            actual.push(id);
            saved.push(crate::generation::message(c,id)?);
        }
        if !actual.is_empty(){
            for key in mapping.iter_mut().flatten().filter(|v|**v<0){
                let index=key.unsigned_abs() as usize-1;
                *key=index.checked_sub(self.base).and_then(|i|actual.get(i).copied())
                    .ok_or_else(||fail(409,"轮中原文未能一一对应"))?;
            }
        }
        Ok(saved)
    }
}

// 即使前台在提交后、收到回执前取消，终态写入依然能从同一事务的持久记录去重。
pub(crate) fn committed(c:&Connection,sid:i64,reply:&Reply)->Result<usize>{
    if reply.compact_batch.is_empty(){return Ok(0);}
    let count=c.query_row("SELECT coalesce(max(j.value->>'$.note_count'),0) FROM sessions s,
        json_each(s.shared_context,'$.compactions') j WHERE s.id=? AND j.type='object' AND j.value->>'$.note_batch'=?",
        params![sid,&reply.compact_batch],|r|r.get::<_,i64>(0))?;
    if count<0||count as usize>reply.dialogue.notes.len() {return Err(fail(409,"压缩消息回执与当前轮不匹配"));}
    Ok(count as usize)
}
