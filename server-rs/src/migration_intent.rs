//! plan-align23-1 保留迁移前的启用意图，待用户在相应设置页逐项确认。清单不复制命令和凭据。
use super::{Check, db};
use rusqlite::{Connection,OptionalExtension};
use crate::store::{fail,Result};
use ring::{hmac,rand::SystemRandom};
use std::sync::OnceLock;
use serde_json::{Value, json};

pub(crate) fn quarantine(c: &Connection) -> Check<()> {
    // 状态与回执位于同一事务。迁移重试不会重复登记已暂停的项目。
    for (kind,query,update) in [
        ("schedule","SELECT id,session_id,enabled FROM scheduled_tasks WHERE enabled=1",
            "UPDATE scheduled_tasks SET enabled=0 WHERE enabled=1"),
        ("hook","SELECT id,NULL,enabled FROM hook_configs WHERE enabled=1",
            "UPDATE hook_configs SET enabled=0 WHERE enabled=1"),
        ("mcp","SELECT id,NULL,is_active FROM mcp_servers WHERE is_active=1",
            "UPDATE mcp_servers SET is_active=0 WHERE is_active=1"),
        ("goal","SELECT id,id,goal_status FROM sessions WHERE goal_status='active'",
            "UPDATE sessions SET goal_status='paused' WHERE goal_status='active'"),
        ("workflow","SELECT id,session_id,status FROM workflow_runs WHERE status IN ('running','queued','waiting','ready') OR (status='paused' AND pause_kind='network')",
            "UPDATE workflow_runs SET status='paused',pause_kind='migration',pause_reason='资料迁移后等待用户确认'
             WHERE status IN ('running','queued','waiting','ready') OR (status='paused' AND pause_kind='network')"),
    ]{
        let mut stmt=db(c.prepare(query))?;
        let mut rows=db(stmt.query([]))?;
        let mut count=0;
        while let Some(row)=db(rows.next())?{
            let id=db(row.get::<_,i64>(0))?;
            let session=db(row.get::<_,Option<i64>>(1))?;
            let previous=match db(row.get_ref(2))?{
                rusqlite::types::ValueRef::Text(value)=>json!(std::str::from_utf8(value).map_err(|_|"invalid_automation_state")?),
                rusqlite::types::ValueRef::Integer(1)=>json!(true),
                _=>return Err("invalid_automation_state"),
            };
            let detail=json!({"kind":kind,"id":id,"previous":previous});
            if db(c.execute("INSERT INTO audit_logs(session_id,action,detail) VALUES(?,'native.migration.pending',?)",
                rusqlite::params![session, detail]))?!=1{return Err("pending_receipt_failed");}
            count+=1;
        }
        if db(c.execute(update,[]))?!=count{return Err("pending_receipt_mismatch");}
    }
    Ok(())
}

// plan-align23-1 确认只适用于本次打开时展示的那份配置。修改、重启或重复提交须重新读取。
fn revision(c:&Connection,kind:&str,id:i64)->Result<String>{
    static KEY:OnceLock<Option<hmac::Key>>=OnceLock::new();
    let secret=KEY.get_or_init(||hmac::Key::generate(hmac::HMAC_SHA256,&SystemRandom::new()).ok())
        .as_ref().ok_or_else(||fail(503,"暂时无法核对迁入配置"))?;
    let query=match kind{
        "hook"=>"SELECT json_array(event,matcher,command,prompt,hook_type) FROM hook_configs WHERE id=?1 AND NOT enabled",
        "schedule"=>"SELECT json_array(session_id,name,cron,prompt,missed_policy) FROM scheduled_tasks WHERE id=?1 AND NOT enabled",
        "mcp"=>"SELECT json_array(name,display_name,source,transport,command,args,env,url,path,meta) FROM mcp_servers WHERE id=?1 AND NOT is_active",
        _=>return Err(fail(409,"请在原会话中确认恢复")),
    };
    let raw=c.query_row(query,[id],|r|r.get::<_,String>(0)).optional()?
        .ok_or_else(||fail(409,"配置不存在或已经启用，请重新读取"))?;
    let data=json!([kind,id,raw]).to_string();
    Ok(hmac::sign(secret,data.as_bytes()).as_ref().iter().map(|b|format!("{b:02x}")).collect())
}

pub(crate) fn review(c:&Connection,kind:&str,id:i64,body:&Value)->Result<()>{
    let Some(receipt)=body.get("migration_review") else{return Ok(());};
    let flag=if kind=="mcp"{"is_active"}else{"enabled"};
    if body[flag]!=true || body.as_object().is_none_or(|o|o.len()!=2)
        || !c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs WHERE action='native.migration.pending'
            AND CASE WHEN json_valid(detail) THEN detail->>'$.kind'=?1 AND detail->>'$.id'=?2 ELSE 0 END)",
            rusqlite::params![kind,id],|r|r.get::<_,bool>(0))? || receipt!=&revision(c,kind,id)?{
        return Err(fail(409,"迁入配置或确认范围已变化，请重新运行诊断并核对"));
    }
    Ok(())
}
pub(crate) fn resolved(c:&Connection,kind:&str,id:i64)->Result<()>{
    c.execute("UPDATE audit_logs SET action='native.migration.confirmed'
        WHERE action='native.migration.pending' AND CASE WHEN json_valid(detail)
        THEN detail->>'$.kind'=?1 AND detail->>'$.id'=?2 ELSE 0 END",rusqlite::params![kind,id])?;
    Ok(())
}

pub(crate) fn list(c: &Connection) -> crate::store::Result<Vec<Value>> {
    let mut items=crate::store::rows(
        c,
        r#"WITH pending AS (
         SELECT DISTINCT detail->>'$.kind' kind,detail->>'$.id' target FROM audit_logs
         WHERE action='native.migration.pending' AND json_valid(detail)
       ), available AS (
         SELECT 'schedule' kind,id,name label FROM scheduled_tasks WHERE NOT enabled
         UNION ALL SELECT 'hook',id,event FROM hook_configs WHERE NOT enabled
         UNION ALL SELECT 'mcp',id,coalesce(display_name,name) FROM mcp_servers WHERE NOT is_active
         UNION ALL SELECT 'goal',id,title FROM sessions WHERE goal_status='paused'
         UNION ALL SELECT 'workflow',id,title FROM workflow_runs WHERE status='paused' AND pause_kind='migration'
       ) SELECT a.kind,a.id,substr(coalesce(a.label,''),1,160) label
       FROM pending p JOIN available a ON a.kind=p.kind AND a.id=p.target ORDER BY a.kind,a.id"#,
        [],
    )?;
    for item in &mut items{
        if let (Some(kind @ ("schedule"|"hook"|"mcp")),Some(id))=(item["kind"].as_str(),item["id"].as_i64()){
            item["review"]=json!(revision(c,kind,id)?);
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disabled_by_default_and_no_secrets_in_pending_report() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(crate::store::BASE).unwrap();
        db.execute_batch("INSERT INTO sessions(id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
          VALUES(1,'合成会话','active',0,'agent',0,'active',4);
          INSERT INTO scheduled_tasks(id,session_id,name,cron,prompt,enabled,missed_policy) VALUES(1,1,'日报','*','模拟私有正文',1,'skip');
          INSERT INTO hook_configs(id,event,command,enabled,hook_type) VALUES(2,'user_prompt_submit','模拟私有命令',1,'command'),
             (3,'user_prompt_submit','一直停用',0,'command');
          INSERT INTO mcp_servers(id,name,source,transport,command,is_active) VALUES(4,'连接器','local','stdio','模拟私有参数',1);").unwrap();
        quarantine(&db).unwrap();
        quarantine(&db).unwrap();
        let items = list(&db).unwrap();
        assert_eq!(items.len(), 4);
        assert!(!json!(items).to_string().contains("私有"));
        let count = db
            .query_row("SELECT count(*) FROM audit_logs", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap();
        assert_eq!(count, 4);
        let key=items.iter().find(|i|i["kind"]=="hook").unwrap()["review"].clone();
        let patch=json!({"migration_review":key,"enabled":true});
        review(&db,"hook",2,&patch).unwrap();
        assert!(review(&db,"hook",3,&patch).is_err());
        assert!(review(&db,"hook",2,&json!({"migration_review":key,"enabled":true,"command":"替换"})).is_err());
        db.execute("UPDATE hook_configs SET command='已变更' WHERE id=2",[]).unwrap();
        assert!(review(&db,"hook",2,&patch).is_err());
        resolved(&db,"hook",2).unwrap();
        db.execute("UPDATE scheduled_tasks SET enabled=1 WHERE id=1", [])
            .unwrap();
        assert_eq!(list(&db).unwrap().len(), 2);
    }
}
