//! 子会话详情的有限窗口。游标仅是位置和实体回执，不作为授权依据。
//! 每次交给本模块的连接已在本次正式只读事务里校验项目、父与子及其创建戳。
use crate::store::*;
use crate::input::Input;

const PAGE:i64=50;
fn facet(spec:&str)->Result<&'static str>{
    match spec {"tasks"=>Ok("tasks"),"changes"=>Ok("changes"),"subagents"=>Ok("subagents"),_=>Err(fail(422,"未知详情栏目"))}
}
fn batch(c:&Connection,child:i64,witness:&V,f:&str,before:Option<i64>)->Result{
    let (base,id)=match facet(f)?{
        "tasks"=>("SELECT k.id,substr(k.title,1,200) AS label,k.status FROM tasks k
             WHERE k.session_id=?1 AND k.is_hidden IS 0 AND
             (k.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns t WHERE t.id=k.turn_id AND t.session_id=?1 AND t.inherited IS 0))","k.id"),
        "subagents"=>("SELECT a.id,substr(a.name,1,80) AS label,a.status FROM agents a
             WHERE a.session_id=?1 AND a.kind='sub' AND (a.turn_id IS NULL OR EXISTS
             (SELECT 1 FROM turns t WHERE t.id=a.turn_id AND t.session_id=?1 AND t.inherited IS 0))","a.id"),
        _=>("SELECT w.id,w.path AS label,w.op AS status FROM rollback_writes w
             JOIN turns t ON t.id=w.turn_id AND t.session_id=w.session_id AND t.inherited IS 0
             WHERE w.session_id=?1","w.id"),
    };
    // SQL 片段均来自上述静态枚举；绑定值用参数。无 OFFSET，删除上一页末行仍能续读。
    let end=format!(" ORDER BY {id} DESC LIMIT {}",PAGE+1);
    let mut items=if let Some(n)=before {rows(c,&format!("{base} AND {id}<?2{end}"),params![child,n])?}
        else{rows(c,&format!("{base}{end}"),[child])?};
    if f=="changes"{for item in &mut items{
        let name=item["label"].as_str().unwrap_or("").rsplit(['/',char::from(92)]).next().unwrap_or("");
        item["label"]=json!(name.chars().take(240).collect::<String>());
    }}
    let more=items.len()>PAGE as usize;items.truncate(PAGE as usize);
    let cursor=if more{let id=items.last().and_then(|v|v["id"].as_i64()).ok_or_else(||fail(500,"无法生成详情游标"))?;
        Some(json!([1,witness,f,id]).to_string())}else{None};
    Ok(json!({"items":items,"has_more":more,"next_cursor":cursor}))
}
pub(super) fn read(c:&Connection,child:i64,w:&V)->Result{
    // 用量是整会话快照，不分批累加；翻页不会再次计算用量或查询其他栏目。
    let u=super::super::usage(c,child)?;
    Ok(json!({"session_id":child,"tasks":batch(c,child,w,"tasks",None)?,
       "changes":batch(c,child,w,"changes",None)?,"subagents":batch(c,child,w,"subagents",None)?,
       "usage":{"total":u["total"],"message_count":u["message_count"],"source":u["source"],"context_window":u["context_window"]}}))
}
pub(super) fn next(c:&Connection,child:i64,w:&V,i:&Input)->Result{
    let f=facet(i.query.get("facet").map(String::as_str).unwrap_or(""))?;
    let cur=i.query.get("cursor").filter(|s|!s.is_empty()&&s.len()<=2048)
        .ok_or_else(||fail(422,"缺少有效详情游标"))?;
    let v:V=serde_json::from_str(cur).map_err(|_|fail(422,"无效的详情游标"))?;
    let keys=v.as_array().filter(|a|a.len()==4&&a[0].as_i64()==Some(1)).ok_or_else(||fail(422,"无效的详情游标"))?;
    if &keys[1]!=w{
        // 当前归属已失效，区别于同一会话内的栏目/位置过期，不泄露替代实体。
        let mut failure=fail(409,"该历史会话已变更，请重新打开");failure.1["code"]=json!("child_scope_changed");return Err(failure);
    }
    if keys[2].as_str()!=Some(f){return Err(fail(409,"详情列表已变更，请重新打开"));}
    let n=keys[3].as_i64().filter(|n|(1..=super::MAX_ID).contains(n)).ok_or_else(||fail(422,"无效的位置"))?;
    Ok(json!({"scope":w,"read_only":true,"facet":f,"previous_cursor":cur,"rows":batch(c,child,w,f,Some(n))?}))
}
