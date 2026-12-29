//! plan-core4-1228：目录、全文检索、原文精读与 HTTP 分页共用可见性校验，索引绝不授予消息访问权限。
use super::*;
use std::collections::BTreeMap;

pub(crate) fn schema(name:&str)->V{
    let mut props=json!({"page":{"type":"integer","minimum":1},"page_size":{"type":"integer","minimum":1,"maximum":100},
        "offset":{"type":"integer","minimum":0},"limit":{"type":"integer","minimum":1,"maximum":100}});
    let desc=match name{
        "compaction_index"=>{
            props["include_merged"]=json!({"type":"boolean"});
            "分页列出当前会话压缩块、关联文件、工具、主题、轮次及合并去向，默认含已合并块。"
        },
        "compaction_search"=>{
            for key in ["query","file","tool","sender_type","msg_type","compaction_id"]{props[key]=json!({"type":"string"});}
            for key in ["turn_start","turn_end"]{props[key]=json!({"type":"integer","minimum":1});}
            "跨当前会话全部压缩块按原文子串或文件、工具、轮次过滤。返回 matches、原文 message_id、命中片段与总页数。"
        },
        _=>{
            for key in ["index","id","message_id","around_id"]{props[key]=json!({"type":"integer","minimum":1});}
            for key in ["compaction_id","keyword"]{props[key]=json!({"type":"string"});}
            props["context_radius"]=json!({"type":"integer","minimum":0,"maximum":30});
            props["char_offset"]=json!({"type":"integer","minimum":0});
            props["char_limit"]=json!({"type":"integer","minimum":1,"maximum":32000});
            props["full"]=json!({"type":"boolean"});
            "按块 index、compaction_id 或摘要 id 分页。也可按 message_id 精读原文，按 next_char_offset 续读，或用 around_id 和 context_radius 展开相邻消息。"
        }
    };
    json!({"type":"function","function":{"name":name,"description":desc,"parameters":{"type":"object","properties":props}}})
}

#[derive(Clone,Copy,PartialEq)]
pub(crate) enum Read {Index,Search,View,Http}
fn integer(args:&V,key:&str,initial:i64,min:i64,max:i64)->Result<i64>{
    args.get(key).map_or(Some(initial),V::as_i64).filter(|v|(min..=max).contains(v))
        .ok_or_else(||fail(422,format!("{key} 超出有效范围")))
}
fn field(args:&V,key:&str)->Result<String>{
    args.get(key).map_or(Some(""),V::as_str).filter(|s|s.chars().count()<=500 && !s.contains('\0'))
        .map(|s|s.trim().to_owned()).ok_or_else(||fail(422,format!("{key} 过长或格式无效")))
}
fn flag(args:&V,key:&str,default:bool)->Result<bool>{
    args.get(key).map_or(Some(default),V::as_bool).ok_or_else(||fail(422,format!("{key} 必须为布尔值")))
}
fn page(args:&V)->Result<(i64,i64,i64)>{
    let limit=integer(args,"page_size",integer(args,"limit",20,1,100)?,1,100)?;
    let p=integer(args,"page",1,1,1_000_000)?;
    let offset=integer(args,"offset",(p-1)*limit,0,100_000_000)?;
    Ok((offset/limit+1,limit,offset))
}

pub(crate) async fn execute(db:&Db,sid:i64,mode:Read,args:V)->Result {
    let input=args.clone();
    let writable=db.writable();
    let cached=db.run(false,move|c|{
        let ctx=index::context(c,sid)?;
        if index::warm(c,sid,&ctx)? { return select(c,sid,mode,&input).map(Some); }
        if !writable{
            index::sync(c,sid,&ctx)?;
            return select(c,sid,mode,&input).map(Some);
        }
        Ok(None)
    }).await?;
    if let Some(result)=cached{return Ok(result);}
    db.run(true,move|c|{
        let ctx=index::context(c,sid)?;
        index::sync(c,sid,&ctx)?;
        select(c,sid,mode,&args)
    }).await
}

pub(crate) async fn http(db:&Db,i:&Input)->Result{
    let mut args=json!({"compaction_id":i.ids.get("compaction_id").ok_or_else(||fail(422,"缺少压缩块编号"))?});
    for (k,v) in &i.query {
        match k.as_str(){
            "page"|"page_size"|"turn_start"|"turn_end"|"around_id"|"context_radius"|"message_id"|"char_offset"|"char_limit"=>{
                args[k]=json!(v.parse::<i64>().map_err(|_|fail(422,"分页或消息参数无效"))?);
            },
            "q"=>args["query"]=json!(v),
            "tool"|"file"|"sender_type"|"msg_type"|"query"=>args[k]=json!(v),
            _=>{}
        }
    }
    execute(db,i.id("session_id")?,Read::Http,args).await
}

fn catalog(c:&Connection,sid:i64)->Result<Vec<V>>{
    let mut extra:BTreeMap<String,V>=list(c,sid)?.as_array().into_iter().flatten()
        .filter_map(|b|Some((b["compaction_id"].as_str()?.to_owned(),b.clone()))).collect();
    let mut blocks=index::meta(c,sid)?;
    for b in &mut blocks{
        let id=b["compaction_id"].as_str().unwrap_or_default();
        let old=extra.remove(id).ok_or_else(||fail(409,"压缩块索引已变化"))?;
        b["index"]=b["block_index"].clone();
        b["count"]=b["message_count"].clone();
        b["summary_preview"]=old["summary_preview"].clone();
        b["saved_tokens"]=old["saved_tokens"].clone();
        b["shadowed_tokens"]=old["shadowed_tokens"].clone();
        b["turn_range"]=json!([b["turn_start"],b["turn_end"]]);
        b["time_range"]=json!([b["first_at"],b["last_at"]]);
    }
    Ok(blocks)
}

fn select(c:&Connection,sid:i64,mode:Read,args:&V)->Result{
    let (page,limit,mut offset)=page(args)?;
    let mut blocks=catalog(c,sid)?;
    if mode==Read::Index{
        if !flag(args,"include_merged",true)?{blocks.retain(|v|v["merged"]!=true);}
        let items:Vec<_>=blocks.iter().skip(offset as usize).take(limit as usize).collect();
        let n=blocks.len() as i64;
        return Ok(json!({"items":items,"count":n,"total_blocks":n,"total_pages":(n+limit-1)/limit,
            "page":page,"page_size":limit,"offset":offset,"has_more":offset+limit<n}));
    }
    let selectors=["compaction_id","index","id"].iter().filter(|k|args.get(**k).is_some()).count();
    let message=integer(args,"message_id",0,0,i64::MAX)?;
    let around=integer(args,"around_id",0,0,i64::MAX)?;
    if selectors>1 || (message>0&&around>0) || (mode==Read::View && selectors+usize::from(message>0)==0 && around==0) {
        return Err(fail(422,"请指定一个压缩块、原消息 ID 或相邻消息中心"));
    }
    let mut block=V::Null;
    if selectors==1{
        let mut selected=blocks.iter().filter(|b|
            ["index","compaction_id","id"].iter().any(|k|!args[*k].is_null()&&b[if *k=="id"{"summary_message_id"}else{k}]==args[*k]));
        block=selected.next().cloned().ok_or_else(||fail(404,"未找到指定压缩块"))?;
        if selected.next().is_some(){return Err(fail(409,"压缩块定位结果不唯一"));}
    }
    let keyword=if args.get("query").is_some(){field(args,"query")?}else{field(args,"keyword")?};
    let file=field(args,"file")?.replace('\\',"/");
    let tool=field(args,"tool")?;
    let sender=field(args,"sender_type")?;
    let kind=field(args,"msg_type")?;
    let start=integer(args,"turn_start",0,0,i64::MAX)?;
    let end=integer(args,"turn_end",i64::MAX,0,i64::MAX)?;
    if start>end{return Err(fail(422,"轮次范围无效"));}
    let char_offset=integer(args,"char_offset",0,0,i32::MAX as i64)?;
    let single=message>0;
    let full=flag(args,"full",single||(mode==Read::Http&&keyword.is_empty()))?;
    if char_offset>0 && !single{return Err(fail(422,"字符分页需指定原消息 ID"));}
    let cap=integer(args,"char_limit",if single{24_000}else if full{(32_000/limit).max(400)}else{400},1,32_000)?;
    let cap=if single{cap}else{cap.min((48_000/limit).max(400))};
    // 三字及以上走 FTS5 trigram，短中文与标点子串走精确匹配；始终使用参数化字面匹配。
    let body=if mode==Read::Http{"e.body_text"}else{"coalesce(e.tool_body,e.body_text)"};
    let mut where_sql=String::from("e.session_id=?1 AND m.session_id=?1 AND m.deleted IS 0 AND m.thread_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back')");
    let mut values=vec![rusqlite::types::Value::Integer(sid)];
    let mut add=|test:&str,v:V|{
        // plan-core4-1228：serde_json 字符串直接绑定会额外写入双引号，FTS 及文件过滤需绑定 SQLite 文本。
        values.push(match v {
            V::String(s)=>rusqlite::types::Value::Text(s),
            _=>rusqlite::types::Value::Integer(v.as_i64().unwrap_or_default()),
        });
        where_sql.push_str(" AND ");
        where_sql.push_str(&test.replace('?',&format!("?{}",values.len())));
    };
    if !block.is_null(){add("e.compaction_id=?",block["compaction_id"].clone());}
    if single{add("e.message_id=?",json!(message));}
    if !keyword.is_empty(){
        if keyword.chars().count()>=3{
            add("e.id IN(SELECT rowid FROM compaction_entries_fts WHERE compaction_entries_fts MATCH ?)",
                json!(format!("\"{}\"",keyword.replace('"',"\"\""))));
        }
        add(&format!("instr(lower({body}),lower(?))>0"),json!(keyword));
    }
    if !file.is_empty(){add("instr(lower(e.file_paths),lower(?))>0",json!(file));}
    if !tool.is_empty(){add("e.tool_name=? COLLATE NOCASE",json!(tool));}
    if !sender.is_empty(){add("e.sender_type=?",json!(sender));}
    if !kind.is_empty(){add("e.msg_type=?",json!(kind));}
    if start>0{add("e.turn_id>=?",json!(start));}
    if end<i64::MAX{add("e.turn_id<=?",json!(end));}
    // 历史块恢复后可能再次被吸收。同一原文跨块命中只展示一次，默认优先最新关联。
    let from=format!("FROM compaction_entries e JOIN messages m ON m.id=e.message_id
        JOIN compaction_blocks b ON b.session_id=e.session_id AND b.compaction_id=e.compaction_id
        WHERE {where_sql}");
    let total=c.query_row(&format!("SELECT count(DISTINCT e.message_id) {from}"),rusqlite::params_from_iter(&values),|r|r.get::<_,i64>(0))?;
    if single&&total==0{return Err(fail(404,"当前会话未找到这条压缩原文"));}
    let mut take=if single{1}else{limit};
    if around>0{
        let radius=integer(args,"context_radius",3,0,30)?;
        let (before,hit)=c.query_row(&format!("SELECT count(DISTINCT CASE WHEN e.message_id<{around} THEN e.message_id END),
            coalesce(max(e.message_id={around}),0) {from}"),rusqlite::params_from_iter(&values),|r|Ok((r.get::<_,i64>(0)?,r.get::<_,bool>(1)?)))?;
        if !hit{return Err(fail(404,"定位消息不在当前检索范围内"));}
        offset=(before-radius).max(0);
        take=before-offset+radius+1;
    }
    if single{offset=0;}
    let pos=if !single&&!full&&!keyword.is_empty(){
        let n=values.len()+1;values.push(rusqlite::types::Value::Text(keyword.clone()));
        format!("max(1,instr(lower({body}),lower(?{n}))-80)")
    }else{(char_offset+1).to_string()};
    let sql=format!("WITH hits AS (SELECT max(e.id) AS entry,e.message_id {from}
        GROUP BY e.message_id ORDER BY e.message_id LIMIT {take} OFFSET {offset})
        SELECT e.message_id AS id,e.message_id,e.session_id,e.turn_id,e.sender_type,e.msg_type,e.tool_name,e.file_paths,e.created_at,
        e.compaction_id,b.block_index,e.token_est,substr({body},{pos},{cap}) AS text,
        length({body}) AS total_chars,{pos}-1 AS char_offset
        FROM hits JOIN compaction_entries e ON e.id=hits.entry
        JOIN compaction_blocks b ON b.compaction_id=e.compaction_id AND b.session_id=e.session_id
        ORDER BY e.message_id");
    let mut items=rows(c,&sql,rusqlite::params_from_iter(&values))?;
    for row in &mut items {
        let raw=row["text"].as_str().unwrap_or("");
        let next=row["char_offset"].as_i64().unwrap_or(0)+raw.chars().count() as i64;
        let text=raw.to_owned();
        let truncated=next<row["total_chars"].as_i64().unwrap_or(0);
        row["text"]=json!(text);
        row["truncated"]=json!(truncated);
        row["next_char_offset"]=json!(truncated.then_some(next));
        if mode==Read::Search && !keyword.is_empty(){
            row["snippet"]=json!(text);
            if let Some(begin)=text.to_ascii_lowercase().find(&keyword.to_ascii_lowercase()) {
                row["highlight"]=json!([text[..begin].chars().count(),keyword.chars().count()]);
            }
        }
    }
    let next=offset+items.len() as i64;
    let mut result=json!({"block":block,"offset":offset,"count":items.len(),"total":total,"total_matches":total,
        "total_pages":(total+take-1)/take,"page":if around>0||single{offset/take+1}else{page},
        "page_size":take,"has_more":next<total,"next_offset":if next<total{Some(next)}else{None}});
    result[match mode {Read::Http=>"items",Read::Search=>"matches",_=>"messages"}]=V::Array(items);
    Ok(result)
}
#[cfg(test)]
fn query(c:&Connection,sid:i64,details:bool,args:&V)->Result{
    index::sync(c,sid,&index::context(c,sid)?)?;
    select(c,sid,if details{Read::View}else{Read::Index},args)
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn reads_real_checkpoint_and_rejects_invisible_rows_and_query_failure(){
        let db=Connection::open_in_memory().unwrap();
        db.execute_batch(r#"CREATE TABLE sessions(id INTEGER PRIMARY KEY,shared_context TEXT);
          CREATE TABLE turns(id INTEGER PRIMARY KEY,status);
          CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,turn_id,thread_id,sender_type,msg_type,content,deleted);
          INSERT INTO sessions VALUES(1,'{"compactions":[{"compaction_id":"abc","index":1,"summary_message_id":9,"shadowed_ids":[1,2,3,4,5,6]}]}'),(2,'{}');
          INSERT INTO turns VALUES(1,'completed'),(2,'rolled_back');
          INSERT INTO messages VALUES(1,1,1,NULL,'user','text','{"text":"问题"}',0),
            (2,1,1,NULL,'agent','tool_result','{"tool":"fs_read","output":"关键原文","data":"私有"}',0),
            (3,1,1,NULL,'agent','text','{"text":"已删除"}',1),(4,1,2,NULL,'agent','text','{"text":"已撤销"}',0),
            (5,2,1,NULL,'user','text','{"text":"外部"}',0),(6,1,1,2,'user','text','{"text":"子线程"}',0),
            (9,1,1,NULL,'system','summary','{"text":"真实摘要"}',0);"#).unwrap();
        assert_eq!(query(&db,1,false,&json!({})).unwrap()["items"][0]["summary_preview"],"真实摘要");
        let all=query(&db,1,true,&json!({"index":1})).unwrap();
        assert_eq!(all["count"],2);
        assert_eq!(query(&db,1,true,&json!({"id":9,"limit":1})).unwrap()["next_offset"],1);
        let filtered=query(&db,1,true,&json!({"compaction_id":"abc","keyword":"关键"})).unwrap();
        assert_eq!(filtered["count"],1);
        assert!(!filtered.to_string().contains("私有"));
        assert!(query(&db,2,true,&json!({"id":9})).is_err());
        assert_eq!(query(&db,2,false,&json!({})).unwrap()["count"],0);
        db.execute_batch("DROP TABLE messages").unwrap();
        assert!(query(&db,1,false,&json!({})).is_err());
        assert!(query(&db,1,true,&json!({"id":9})).is_err());
    }
}

#[cfg(test)]
#[path="compaction_search_tests.rs"]
mod search_tests;
