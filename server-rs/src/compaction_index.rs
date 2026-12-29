//! plan-core4-1228：压缩索引是可重建的派生数据。历史块 ID 在分叉会话中可能重复，所有键均带会话。
use super::*;
use std::collections::{BTreeMap,HashMap};

pub(crate) const DDL:&str=include_str!("../sql/compaction.sql");

pub(crate) fn exists(c:&Connection)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name='compaction_blocks' AND type='table')",[],|r|r.get(0))
}

// 只允许与内置 DDL 完全相同的可选扩展（含 FTS5 影子表）。不执行来源库中的建表语句。
pub(crate) fn catalog_matches(c:&Connection)->rusqlite::Result<bool>{
    fn ddl(c:&Connection)->rusqlite::Result<Vec<(String,String)>>{
        let mut s=c.prepare("SELECT name,sql FROM main.sqlite_schema WHERE sql IS NOT NULL
            AND (name GLOB 'compaction_*' OR name GLOB 'ix_compaction_*' OR tbl_name GLOB 'compaction_*')
            ORDER BY name LIMIT 24")?;
        s.query_map([],|r|Ok((r.get(0)?,r.get::<_,String>(1)?.replace('\r',""))))?.collect()
    }
    let expected=Connection::open_in_memory()?;
    expected.execute_batch(DDL)?;
    Ok(ddl(c)?==ddl(&expected)?)
}

fn temporary(c:&Connection)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE name='compaction_blocks' AND type='table')",[],|r|r.get(0))
}
fn ensure(c:&Connection)->Result<()> {
    // plan-core4-1228：已带索引的只读副本也可能发生回滚。需要修正时用完整临时目录遮蔽只读主表。
    if temporary(c)? {return Ok(());}
    if c.is_readonly(rusqlite::MAIN_DB)? {
        // 只读老档案只建连接级临时索引，关闭连接即释放。主库始终只读。
        let tmp=DDL.replace("CREATE TABLE ","CREATE TEMP TABLE ")
            .replace("CREATE VIRTUAL TABLE compaction_entries_fts","CREATE VIRTUAL TABLE temp.compaction_entries_fts")
            .replace(" REFERENCES sessions(id) ON DELETE CASCADE","")
            .replace(" REFERENCES messages(id) ON DELETE CASCADE","");
        c.execute_batch(&tmp)?;
    }else if !exists(c)? {c.execute_batch(DDL)?;}
    Ok(())
}

pub(super) fn context(c:&Connection,sid:i64)->Result{
    let raw=c.query_row("SELECT coalesce(shared_context,'{}') FROM sessions WHERE id=?",[sid],
        |r|r.get::<_,String>(0)).optional()?.ok_or_else(||fail(404,"会话不存在"))?;
    let ctx:V=serde_json::from_str(&raw).map_err(|_|fail(409,"会话压缩记录格式异常"))?;
    if !ctx["compactions"].is_null()&&!ctx["compactions"].is_array(){return Err(fail(409,"无法核对会话压缩清单"));}
    Ok(ctx)
}

fn paths(value:&V, files:&mut BTreeSet<String>,depth:usize){
    if depth>6||files.len()>=64{return;}
    match value {
        V::Object(obj)=>for (key,val) in obj {
            if matches!(key.as_str(),"path"|"file"|"file_path"|"filePath"|"target_file"|"target_path"|"from_path"|"to_path"|"new_path"|"old_path"|"filename") {
                if let Some(path)=val.as_str().filter(|s|!s.is_empty()&&s.len()<=1024 && !s.contains(['\n','\r'])) {
                    files.insert(path.replace('\\',"/"));
                }
            }else if val.is_object()||val.is_array(){paths(val,files,depth+1);}
        },
        V::Array(a)=>for item in a.iter().take(128){paths(item,files,depth+1)},
        _=>{}
    }
}

fn visible_text(kind:&str,content:&V)->String{
    let tool=&content["tool"];
    match kind {
        "tool_call"=>json!({"tool":tool,"args":content["args"]}).to_string(),
        "tool_result"=>[tool.as_str().unwrap_or(""),content["output"].as_str().unwrap_or(""),
            content["error"].as_str().unwrap_or("")].into_iter().filter(|s|!s.is_empty()).collect::<Vec<_>>().join("\n"),
        _=>content["text"].as_str().or_else(||content["note"].as_str()).or_else(||content.as_str()).unwrap_or("").to_owned(),
    }
}

fn key(block:&V)->Result<&str>{
    block["compaction_id"].as_str().filter(|s|!s.is_empty()&&s.len()<=512).ok_or_else(||fail(409,"压缩块缺少有效编号"))
}

fn range(block:&V)->Result<Vec<i64>>{
    let mut entries=BTreeSet::new();
    for k in ["shadowed_ids","excerpt_ids"] {
        if block[k].is_null(){continue;}
        for value in block[k].as_array().ok_or_else(||fail(409,"压缩块原文范围不完整"))? {
            entries.insert(value.as_i64().filter(|n|*n>0).ok_or_else(||fail(409,"压缩块消息 ID 无效"))?);
        }
    }
    Ok(entries.into_iter().collect())
}

fn visible_ids(c:&Connection,sid:i64,block:&V)->Result<Vec<i64>>{
    let ids=range(block)?;
    let mut stmt=c.prepare_cached("SELECT m.id FROM messages m WHERE m.session_id=?1
        AND m.id IN (SELECT value FROM json_each(?2)) AND m.thread_id IS NULL AND m.deleted IS 0
        AND m.msg_type<>'summary' AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back')
        ORDER BY m.id")?;
    Ok(stmt.query_map(params![sid,json!(ids)],|r|r.get(0))?.collect::<rusqlite::Result<Vec<i64>>>()?)
}

fn rebuild(c:&Connection,sid:i64,block:&V,idx:i64,ids:&[i64],parent:Option<&str>)->Result<()> {
    let id=key(block)?;
    c.execute("DELETE FROM compaction_entries_fts WHERE rowid IN
        (SELECT id FROM compaction_entries WHERE session_id=?1 AND compaction_id=?2)",params![sid,id])?;
    c.execute("DELETE FROM compaction_entries WHERE session_id=? AND compaction_id=?",params![sid,id])?;
    c.execute("INSERT OR REPLACE INTO compaction_blocks(session_id,compaction_id,block_index,parent_compaction_id,
        merged_into,trigger,summary_message_id,raw_tokens,post_tokens,created_at,restored,merged,source_ids)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",params![sid,id,idx,parent,block["merged_into"].as_str(),block["trigger"].as_str(),
        block["summary_message_id"],block["shadowed_tokens"],block["post_compact_tokens"],block["created_at"].as_str(),
        block["restored"]==true,block["merged"]==true,json!(ids)])?;
    let created=if c.prepare("SELECT created_at FROM messages LIMIT 0").is_ok(){"m.created_at"}else{"NULL"};
    let mut stmt=c.prepare_cached(&format!("SELECT m.id,m.turn_id,m.sender_type,m.msg_type,m.content,{created}
        FROM messages m WHERE m.session_id=?1 AND m.thread_id IS NULL AND m.deleted IS 0
        AND m.id IN(SELECT value FROM json_each(?2)) AND m.msg_type<>'summary'
        AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back') ORDER BY m.id"))?;
    let mut cursor=stmt.query(params![sid,json!(ids)])?;
    let mut insert=c.prepare_cached("INSERT INTO compaction_entries(session_id,compaction_id,message_id,turn_id,
        seq_in_block,sender_type,msg_type,tool_name,file_paths,token_est,preview,body_text,tool_body,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")?;
    let mut fts=c.prepare_cached("INSERT INTO compaction_entries_fts(rowid,body_text) VALUES(?,?)")?;
    let mut files=BTreeSet::new();
    let mut tools=BTreeMap::<String,usize>::new();
    let mut topics=Vec::new();
    let mut calls=HashMap::new();
    let mut count=0;
    while let Some(r)=cursor.next()?{
        let mid:i64=r.get(0)?;
        let turn:Option<i64>=r.get(1)?;
        let sender:String=r.get(2)?;
        let kind:String=r.get(3)?;
        let data:V=serde_json::from_str(&r.get::<_,String>(4)?).unwrap_or_default();
        let tool=data["tool"].as_str().unwrap_or("");
        let call=data["call_key"].as_str().map(|k|(turn,k.to_owned()));
        let mut touched=BTreeSet::new();
        if kind=="tool_call"{
            paths(&data["args"],&mut touched,0);
            if let Some(k)=call.clone(){calls.insert(k,touched.clone());}
        }else if kind=="tool_result"{
            if let Some(k)=call.as_ref() && let Some(used)=calls.get(k){touched.extend(used.iter().cloned());}
            paths(&data["change_stat"],&mut touched,0);
        }
        if !tool.is_empty() && (kind=="tool_call"||!call.as_ref().is_some_and(|k|calls.contains_key(k))) {
            *tools.entry(tool.to_owned()).or_default()+=1;
        }
        let body=visible_text(&kind,&data);
        // plan-core4-1228：整行脱敏后再分页，不能让字符偏移或命中片段绕过密钥行、跨行证书保护。
        let safe=crate::agent_compact::budget::safe_lines(&body);
        let short:String=safe.chars().take(240).collect();
        if sender=="user"&&topics.len()<6&&!short.is_empty(){
            topics.push(crate::agent_compact::budget::safe_lines(&short).chars().take(72).collect::<String>());
        }
        let names=touched.iter().cloned().collect::<Vec<_>>().join("\n");
        files.extend(touched);
        insert.execute(params![sid,id,mid,turn,count,sender,kind,tool,names,crate::messages::estimate(&kind,&data) as i64,
            short,body,(safe!=body).then_some(&safe),r.get::<_,Option<String>>(5)?])?;
        fts.execute(params![c.last_insert_rowid(),body])?;
        count+=1;
    }
    let files:Vec<_>=files.into_iter().take(120).collect();
    c.execute("UPDATE compaction_blocks SET (turn_start,turn_end,msg_id_start,msg_id_end,first_at,last_at)=(
        SELECT min(turn_id),max(turn_id),min(message_id),max(message_id),min(created_at),max(created_at)
        FROM compaction_entries WHERE session_id=?1 AND compaction_id=?2),
        message_count=?3,files_json=?4,tools_json=?5,topics_json=?6 WHERE session_id=?1 AND compaction_id=?2",
        params![sid,id,count,json!(files),json!(tools),json!(topics)])?;
    Ok(())
}

// 从检查点清单惰性回填。仅缺失或原文范围被替换的块读正文，普通查询只核对谱系。
pub(crate) fn sync(c:&Connection,sid:i64,ctx:&V)->Result<()>{
    ensure(c)?;
    let blocks=ctx["compactions"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut unique=BTreeSet::new();
    for (pos,block) in blocks.iter().enumerate(){
        let id=key(block)?;
        if !unique.insert(id){return Err(fail(409,"压缩块定位结果不唯一"));}
        let parent=blocks.iter().rev().find(|b|b["merged_into"]==id).and_then(|b|b["compaction_id"].as_str());
        let idx=block["index"].as_i64().unwrap_or(pos as i64+1);
        let ids=visible_ids(c,sid,block)?;
        let old=c.query_row("SELECT source_ids FROM compaction_blocks WHERE session_id=? AND compaction_id=?",
            params![sid,id],|r|r.get::<_,String>(0)).optional()?;
        if old.as_deref()!=Some(&json!(&ids).to_string()){
            rebuild(c,sid,block,idx,&ids,parent)?;
        }else{
            c.execute("UPDATE compaction_blocks SET restored=?3,merged=?4,merged_into=?5,parent_compaction_id=?6
                WHERE session_id=?1 AND compaction_id=?2 AND
                (restored IS NOT ?3 OR merged IS NOT ?4 OR merged_into IS NOT ?5 OR parent_compaction_id IS NOT ?6)",
                params![sid,id,block["restored"]==true,block["merged"]==true,block["merged_into"].as_str(),parent])?;
        }
    }
    // 物理删除消息会级联移除表行，内容独立存放的检索项在下次同步时一同清理。
    c.execute("DELETE FROM compaction_entries_fts WHERE rowid NOT IN (SELECT id FROM compaction_entries)",[])?;
    let keys=json!(unique);
    c.execute("DELETE FROM compaction_entries_fts WHERE rowid IN(
        SELECT id FROM compaction_entries WHERE session_id=? AND compaction_id NOT IN(SELECT value FROM json_each(?)))",params![sid,keys])?;
    c.execute("DELETE FROM compaction_entries WHERE session_id=? AND compaction_id NOT IN(SELECT value FROM json_each(?))",params![sid,keys])?;
    c.execute("DELETE FROM compaction_blocks WHERE session_id=? AND compaction_id NOT IN(SELECT value FROM json_each(?))",params![sid,keys])?;
    Ok(())
}

pub(super) fn warm(c:&Connection,sid:i64,ctx:&V)->Result<bool>{
    if !exists(c)? && !temporary(c)? {return Ok(false);}
    let mut known=c.prepare_cached("SELECT compaction_id,source_ids,restored,merged,merged_into FROM compaction_blocks WHERE session_id=? ORDER BY block_index")?;
    let mut stored=known.query([sid])?;
    for b in ctx["compactions"].as_array().into_iter().flatten() {
        let Some(row)=stored.next()? else {return Ok(false)};
        if row.get::<_,String>(0)?!=key(b)? || row.get::<_,String>(1)?!=json!(visible_ids(c,sid,b)?).to_string()
            || row.get::<_,bool>(2)?!=(b["restored"]==true) || row.get::<_,bool>(3)?!=(b["merged"]==true)
            || row.get::<_,Option<String>>(4)?.as_deref()!=b["merged_into"].as_str() {return Ok(false);}
    }
    Ok(stored.next()?.is_none())
}

pub(super) fn meta(c:&Connection,sid:i64)->Result<Vec<V>>{
    rows(c,r#"SELECT compaction_id,block_index,summary_message_id,trigger,created_at,merged_into,parent_compaction_id,
        turn_start,turn_end,msg_id_start,msg_id_end,first_at,last_at,message_count,
        raw_tokens,post_tokens,files_json AS "files_touched#json",tools_json AS "tools_summary#json",
        topics_json AS "topics#json",merged AS "merged#bool",restored AS "restored#bool"
        FROM compaction_blocks WHERE session_id=? ORDER BY block_index"#,[sid])
}
