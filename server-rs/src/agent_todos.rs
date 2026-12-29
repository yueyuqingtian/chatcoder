//! plan-mid1-1 先提交同轮步骤再广播，断线重连和重开会话都能按提交顺序恢复。
use crate::{App, agent_tools::ToolContext, agent_tools_fs::ToolOutcome, store::*};
use std::collections::{HashMap,HashSet};

const LIMIT:usize=20;

fn normalize(args:&V)->std::result::Result<(Vec<V>,HashSet<String>),String>{
    let items=args["todos"].as_array().ok_or("todos 必须是数组")?;
    let mut seen=HashSet::new();
    let mut active=false;
    let mut todos=Vec::new();
    for item in items {
        let content=item["content"].as_str().or_else(||item["title"].as_str()).unwrap_or("").trim();
        if content.is_empty(){return Err("清单项内容不能为空".into());}
        let title:String=content.chars().take(200).collect();
        if !seen.insert(title.clone()){continue;}
        let status=match item["status"].as_str().unwrap_or("").trim(){
            "done"|"completed"=>"completed",
            "in_progress"|"running" if !active=>{active=true;"in_progress"},
            "pending"|"in_progress"|"running"=>"pending",
            _=>return Err("清单项状态无效".into()),
        };
        let owner=item["owner"].as_i64().or_else(||item["owner"].as_str()?.trim().parse().ok()).filter(|id|*id>0);
        let verb=item["activeForm"].as_str().unwrap_or("").trim().chars().take(200).collect::<String>();
        todos.push(json!({"content":title,"status":status,"owner":owner,"activeForm":verb}));
    }
    let mut excess=todos.len().saturating_sub(LIMIT);
    let mut folded=HashSet::new();
    todos.retain(|t|{
        if excess>0 && t["status"]=="completed" {
            folded.insert(t["content"].as_str().unwrap().to_string());
            excess-=1;
            return false;
        }
        true
    });
    if excess>0{return Err(format!("未完成的清单项超过 {LIMIT} 项，请合并后再提交"));}
    Ok((todos,folded))
}

fn save(c:&Connection,sid:i64,tid:i64,mut todos:Vec<V>,folded:HashSet<String>)->Result<Vec<V>>{
    let valid:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=? AND id=? AND status='running' AND NOT inherited)",
        [sid,tid],|r|r.get(0))?;
    if !valid{return Err(fail(409,"轮次已结束或不属于当前会话"));}
    let group=c.query_row("SELECT id FROM tasks WHERE session_id=? AND turn_id=? AND kind='group' AND title='任务清单' ORDER BY id LIMIT 1",
        [sid,tid],|r|r.get::<_,i64>(0)).optional()?;
    let group=if let Some(id)=group{id}else{
        c.execute("INSERT INTO tasks(session_id,turn_id,parent_task_id,kind,title,status,priority,is_hidden,token_usage)
          VALUES(?1,?2,(SELECT id FROM tasks WHERE session_id=?1 AND turn_id=?2 AND kind='request' ORDER BY id LIMIT 1),
          'group','任务清单','running',0,0,0)",[sid,tid])?;
        c.last_insert_rowid()
    };
    let mut existing:HashMap<String,i64>=c.prepare("SELECT title,id FROM tasks WHERE session_id=? AND turn_id=? AND parent_task_id=? AND kind='step' ORDER BY id")?
        .query_map([sid,tid,group],|r|Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    for (index,item) in todos.iter_mut().enumerate(){
        let index=index as i64;
        let title=item["content"].as_str().unwrap();
        let state=match item["status"].as_str(){Some("completed")=>"done",Some("in_progress")=>"running",_=>"pending"};
        let owner=if let Some(id)=item["owner"].as_i64(){
            c.query_row("SELECT id FROM agents WHERE id=? AND session_id=? AND turn_id=? AND kind='sub'",[id,sid,tid],|r|r.get::<_,i64>(0)).optional()?
        }else{None};
        if let Some(id)=existing.remove(title){
            c.execute("UPDATE tasks SET status=?,priority=?,agent_id=?,is_hidden=0,updated_at=CURRENT_TIMESTAMP WHERE id=?",
                params![state,index,owner,id])?;
        }else{
            c.execute("INSERT INTO tasks(session_id,turn_id,parent_task_id,kind,title,status,priority,agent_id,is_hidden,token_usage)
              VALUES(?,?,?,'step',?,?,?,?,0,0)",params![sid,tid,group,title,state,index,owner])?;
        }
        item["owner"]=json!(owner);
    }
    for (title,id) in existing {
        c.execute("UPDATE tasks SET is_hidden=1,status=CASE WHEN ? THEN 'done' ELSE 'cancelled' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND is_hidden=0",
            params![folded.contains(&title),id])?;
    }
    let done=todos.iter().all(|t|t["status"]=="completed");
    c.execute("UPDATE tasks SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",params![if done{"done"}else{"running"},group])?;
    Ok(todos)
}

pub(super) async fn execute(app:&App,ctx:&ToolContext,args:&V)->ToolOutcome{
    let (todos,folded)=match normalize(args){Ok(t)=>t,Err(e)=>return ToolOutcome::err(e)};
    let (sid,tid)=(ctx.sid,ctx.tid);
    match app.db.run(true,move|c|save(c,sid,tid,todos,folded)).await{
        Ok(items)=>{
            app.hub.publish(sid,"todo.updated",json!({"session_id":sid,"turn_id":tid,"todos":items,"persisted":true,"is_subagent":false}));
            let done=items.iter().filter(|item|item["status"]=="completed").count();
            ToolOutcome::ok(format!("清单已更新，已完成 {done}/{} 项",items.len()),json!({"todos":items}))
        }
        Err(_)=>ToolOutcome::err("任务清单未保存，请检查轮次状态后重试"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tasks_survive_reordering_and_reject_foreign_owners(){
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch("INSERT INTO sessions(id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
          VALUES(1,'测试','active',0,'read',0,'none',0);
          INSERT INTO turns(id,session_id,status,token_usage) VALUES(3,1,'running',0);").unwrap();
        let (todos,folded)=normalize(&json!({"todos":[{"content":"甲","status":"in_progress","owner":9},
            {"content":"甲","status":"completed"},{"content":"乙","status":"in_progress"}]})).unwrap();
        assert_eq!(todos.len(),2);
        assert_eq!(todos[1]["status"],"pending");
        assert!(save(&c,2,3,todos.clone(),folded.clone()).is_err());
        let mut out=save(&c,1,3,todos,folded).unwrap();
        assert!(out[0]["owner"].is_null());
        out.reverse();
        save(&c,1,3,out,HashSet::new()).unwrap();
        let line:String=c.query_row("SELECT title FROM tasks WHERE kind='step' ORDER BY priority LIMIT 1",[],|r|r.get(0)).unwrap();
        assert_eq!(line,"乙");
        save(&c,1,3,vec![],HashSet::new()).unwrap();
        let n:i64=c.query_row("SELECT count(*) FROM tasks WHERE kind='step' AND is_hidden=1",[],|r|r.get(0)).unwrap();
        assert_eq!(n,2);
    }
    #[test]
    fn fold_only_completed_after_dedup(){
        let mut list=(0..21).map(|i|json!({"content":i.to_string(),"status":"pending"})).collect::<Vec<_>>();
        assert!(normalize(&json!({"todos":list})).is_err());
        list[2]["status"]=json!("completed");
        list.push(list[0].clone());
        let (items,folded)=normalize(&json!({"todos":list})).unwrap();
        assert_eq!(items.len(),20);
        assert!(folded.contains("2"));
    }
}
