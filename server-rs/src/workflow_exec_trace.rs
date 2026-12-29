//! Persist execution evidence on the owning child only, never in workflow_messages / model context.
use super::{AttemptOwner,Key,WorkerLease,require_owner,stale};
use crate::{App,session_life::{EntityKey,Phase,SessionLife},store::*};
use std::sync::Arc;
use tokio::sync::watch;
#[derive(Clone)]
pub(super) struct Scope {
    pub(super) key:Key,pub(super) owner:AttemptOwner,pub(super) batch:usize,pub(super) verify_only:bool,
    pub(super) project:Option<i64>,pub(super) root:Option<std::path::PathBuf>,pub(super) window:usize,
    pub(super) life:Option<Arc<SessionLife>>,pub(super) lease:WorkerLease,pub(super) ticket:watch::Receiver<bool>,
}
impl Scope{
    pub(super) fn live(&self,app:&App)->bool{
        if self.verify_only||app.supervisor.is_closing()||!*self.ticket.borrow()||self.ticket.has_changed().is_err()||
            self.life.as_ref().is_some_and(|l|l.phase()!=Phase::Live){return false;}
        #[cfg(feature="concentrated-session-stop-preview")]
        if self.lease.as_ref().is_some_and(|l|!app.workflow.running_attempt_matches(l,super::lease_attempt(self.owner))){return false;}
        true
    }
    fn guard(&self,app:&App,c:&Connection,book:&crate::session_life::SessionBook)->Result<()>{
        if !self.live(app){return Err(stale());}
        if let Some(life)=&self.life{
            if life.phase()!=Phase::Live||!book.get(EntityKey::Session(self.key.sid)).is_some_and(|v|Arc::ptr_eq(&v,life)){
                return Err(stale());
            }
        }else if book.tracked(){return Err(stale());}
        require_owner(c,self.key,self.owner)?;
        let k=self.key;let o=self.owner;
        let project=self.project.filter(|p|*p>0).ok_or_else(stale)?;
        let root=self.root.as_ref().and_then(|p|p.to_str()).ok_or_else(stale)?;
        let exact=c.query_row("SELECT EXISTS(SELECT 1 FROM workflow_runs r JOIN sessions s ON s.id=r.session_id JOIN projects p ON p.id=s.project_id AND NOT p.archived AND p.id=?10 AND p.path=?11
            JOIN workflow_runs f ON f.parent_run_id=r.id AND f.session_id=s.id JOIN workflow_nodes n ON n.run_id=f.id
            JOIN workflow_attempts x ON x.node_id=n.id AND x.attempt_no=n.attempt_no JOIN agents a ON a.id=x.agent_id AND a.id=n.agent_id
            WHERE s.id=?1 AND s.status!='archived' AND r.id=?2 AND r.kind='program' AND r.parent_run_id IS NULL AND r.status='running'
            AND f.id=?3 AND f.kind='flow' AND f.status='running' AND n.id=?4 AND n.updated_seq=?5 AND n.status='running'
            AND n.kind IN ('explore','review','execute','implement') AND x.id=?6 AND x.status='running' AND x.attempt_no=?7 AND a.id=?8
            AND a.kind='sub' AND a.status='running' AND a.workflow_node_id=n.id AND a.session_id=s.id AND a.turn_id IS ?9
            AND (?9 IS NULL OR EXISTS(SELECT 1 FROM turns t WHERE t.id=?9 AND t.session_id=s.id)))",
            params![k.sid,k.pid,k.fid,k.nid,k.seq,o.attempt,o.number,o.aid,o.turn,project,root],|r|r.get::<_,bool>(0))?;
        if !exact{return Err(stale());}Ok(())
    }
    pub(super) fn key_for(&self,tool:&str,provider_id:Option<&str>,round:usize,index:usize,args:&V)->V{
        let k=self.key;let o=self.owner;
        let digest=provider_id.map(|s|crate::plan_doc::hash(s.as_bytes()));
        let key=format!("wf:{}:{}:{}:{}:{}:{}:{}:{round}:{index}",k.sid,k.pid,k.fid,k.nid,o.attempt,o.aid,self.batch);
        let name=if matches!(tool,"fs_list"|"fs_read"|"grep"|"glob_files"|"codebase_search"|"symbol_search"|"outline"|"git_status"|"git_diff"|"fs_write"|"editor_apply_diff"|"multi_edit"|"terminal_exec"){tool}else{"unsupported"};
        let mut obj=json!({"tool":name,"call_key":key,"agent_id":o.aid,"workflow_run_id":k.pid,"workflow_flow_id":k.fid,
            "workflow_node_id":k.nid,"workflow_node_seq":k.seq,"workflow_attempt_id":o.attempt,"workflow_attempt_no":o.number,
            "provider_call_id_digest":digest,"id_source":if digest.is_some(){"provider"}else{"local_index"}});
        // plan-retry-ui-23：仅透出安全短字段供工作流子代理工具预览行展示目标，不落盘文件内容或大参数。
        if name!="unsupported" {
            let mut safe=serde_json::Map::new();
            for field in ["path","pattern","query","include","command"] {
                if let Some(raw)=args.get(field).and_then(V::as_str) {
                    let clean:String=raw.trim().chars().map(|ch|if ch.is_control(){' '}else{ch}).take(120).collect();
                    if !clean.is_empty() { safe.insert(field.to_owned(),json!(clean)); }
                }
            }
            if !safe.is_empty() {
                let preview=safe.get("path").or_else(||safe.get("command")).or_else(||safe.get("pattern")).or_else(||safe.get("query"))
                    .and_then(V::as_str).unwrap_or("").to_owned();
                obj["args"]=V::Object(safe);
                if !preview.is_empty() { obj["args_preview"]=json!(preview); }
            }
        }
        obj
    }
    pub(super) async fn record(&self,app:&App,base:&V,outcome:Option<bool>)->Result<()>{
        let scope=self.clone();let bound=app.clone();
        // Unmanaged legacy profiles have no session incarnation to publish against. Check ownership,
        // but do not mint a threaded receipt or change the old runner's authorization.
        if self.life.is_none(){return app.db.run_sessions(false,move|c,b,_|scope.guard(&bound,c,b)).await;}
        let life=self.life.clone().ok_or_else(stale)?;
        let hub=app.hub.clone();let publisher=app.clone();let publishing=self.clone();
        let k=self.key;let o=self.owner;let mut content=base.clone();
        let kind=if let Some(ok)=outcome{
            content["state"]=json!(if ok{"succeeded"}else{"failed"});content["ok"]=json!(ok);
            content[if ok{"output"}else{"error"}]=json!(if ok{"工作流工具已执行"}else{"工作流工具未成功；可核对节点状态"});
            "tool_result"
        }else{content["state"]=json!("requested");"tool_call"};
        app.db.run_owned_write_then(move|c,book,_|{
            scope.guard(&bound,c,book)?;
            let call=content["call_key"].as_str().ok_or_else(stale)?;
            let (started,settled):(i64,i64)=c.query_row("SELECT coalesce(sum(msg_type='tool_call'),0),coalesce(sum(msg_type='tool_result'),0)
                FROM messages WHERE session_id=?1 AND thread_id=?2 AND turn_id IS ?3 AND sender_id=?2 AND sender_type='agent'
                AND CASE WHEN json_valid(content) THEN json_extract(content,'$.call_key')=?4 ELSE 0 END",
                params![k.sid,o.aid,o.turn,call],|r|Ok((r.get(0)?,r.get(1)?)))?;
            if settled!=0||started!=i64::from(outcome.is_some()){return Err(stale());}
            if c.execute("INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
               VALUES(?1,?2,?3,'agent',?3,?4,?5,0,0)",params![k.sid,o.turn,o.aid,kind,content])?!=1{return Err(stale());}
            let msg=crate::generation::message(c,c.last_insert_rowid())?;
            if msg["session_id"]!=k.sid||msg["thread_id"]!=o.aid||msg["turn_id"]!=json!(o.turn)||msg["sender_id"]!=o.aid||
                msg["msg_type"]!=kind||msg["content"]!=content{return Err(stale());}
            Ok(msg)
        },move|msg|{
            if !publishing.live(&publisher)||life.phase()!=Phase::Live{return;}
            let payload=json!({"session_id":k.sid,"turn_id":o.turn,"thread_id":o.aid,"agent_id":o.aid,"is_subagent":true,"msg":msg});
            #[cfg(feature="concentrated-session-stop-preview")]
            hub.publish_bound(k.sid,&life,"message.created",payload);
            #[cfg(not(feature="concentrated-session-stop-preview"))]
            hub.publish(k.sid,"message.created",payload);
        },|_|()).await
    }

    /// plan-subagent-flow-1：工作流节点执行中按时序落库本步思考或中间文字到 messages(thread_id = aid)。
    pub(super) async fn record_text(&self,app:&App,msg_type:&'static str,text:&str)->Result<()>{
        let body=text.trim();
        if body.is_empty(){return Ok(());}
        let scope=self.clone();let bound=app.clone();
        if self.life.is_none(){return Ok(());}
        let life=self.life.clone().ok_or_else(stale)?;
        let hub=app.hub.clone();let publisher=app.clone();let publishing=self.clone();
        let k=self.key;let o=self.owner;
        let content=json!({"text":body,"agent_id":o.aid,"workflow_run_id":k.pid,"workflow_flow_id":k.fid,
            "workflow_node_id":k.nid,"workflow_node_seq":k.seq,"workflow_attempt_id":o.attempt,"workflow_attempt_no":o.number});
        app.db.run_owned_write_then(move|c,book,_|{
            scope.guard(&bound,c,book)?;
            if c.execute("INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
               VALUES(?1,?2,?3,'agent',?3,?4,?5,0,0)",params![k.sid,o.turn,o.aid,msg_type,content])?!=1{return Err(stale());}
            crate::generation::message(c,c.last_insert_rowid())
        },move|msg|{
            if !publishing.live(&publisher)||life.phase()!=Phase::Live{return;}
            let payload=json!({"session_id":k.sid,"turn_id":o.turn,"thread_id":o.aid,"agent_id":o.aid,"is_subagent":true,"msg":msg});
            #[cfg(feature="concentrated-session-stop-preview")]
            hub.publish_bound(k.sid,&life,"message.created",payload);
            #[cfg(not(feature="concentrated-session-stop-preview"))]
            hub.publish(k.sid,"message.created",payload);
        },|_|()).await
    }
}

/// plan-subagent-flow-1：在工作流节点起止事务内同步写入任务输入/最终回答/错误到子代理线程 messages。
pub(super) fn persist_in_tx(c:&Connection,sid:i64,tid:Option<i64>,aid:i64,sender_type:&str,msg_type:&str,text:&str){
    let body=text.trim();
    if body.is_empty(){return;}
    let sender_id=(sender_type=="agent").then_some(aid);
    let content=if sender_type=="agent"{json!({"text":body,"agent_id":aid})}else{json!({"text":body})};
    let _=c.execute("INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
        VALUES(?1,?2,?3,?4,?5,?6,?7,0,0)",params![sid,tid,aid,sender_type,sender_id,msg_type,content]);
}
