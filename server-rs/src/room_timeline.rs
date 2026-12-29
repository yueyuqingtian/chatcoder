//! plan-core4-1228：同一轮的开始、过程、交流与结束共用快照锁和单调序号，同毫秒并发也能还原先后。
use super::*;

pub(crate) fn next(round:&mut V)->i64{
    let target=if round["plan"].is_object(){&mut round["plan"]}else{round};
    let seq=target["round_seq"].as_i64().unwrap_or(0).saturating_add(1);
    target["round_seq"]=json!(seq);
    seq
}

pub(crate) fn start(round:&mut V,slot:usize) {
    if !round["jobs"][slot].is_object() || round["jobs"][slot]["started_seq"].is_number() {return;}
    let seq=next(round);
    let job=&mut round["jobs"][slot];
    let t=roles::stamp();
    job["started_seq"]=json!(seq);
    job["started_at"]=json!(t);
    job["started"]=json!(t);
}

pub(crate) fn retry(job:&mut V) {
    let attempt=job["attempt"].as_i64().unwrap_or(1);
    let failed=json!({"attempt":attempt,"started_seq":job["started_seq"],"completed_seq":job["completed_seq"],
        "started_at":job["started_at"],"ended_at":job["ended_at"],"error":job["error"]});
    if !job["attempts"].is_array(){job["attempts"]=json!([]);}
    let attempts=job["attempts"].as_array_mut().unwrap();
    attempts.push(failed);
    if attempts.len()>20 {attempts.remove(0);}
    for key in ["started","started_at","ended","ended_at","started_seq","completed_seq","error","handoff","input","output"] {
        job.as_object_mut().unwrap().remove(key);
    }
    for key in ["text","thinking","stage"]{job[key]=json!("");}
    for key in ["tools","timeline","files","plan"]{job[key]=json!([]);}
    job["attempt"]=json!(attempt+1);
    job["state"]=json!("queued");
}

pub(crate) fn finish(round:&mut V,slot:usize,state:&str,answer:Option<&str>){
    if !round["jobs"][slot].is_object()||round["jobs"][slot]["completed_seq"].is_number(){return;}
    if let Some(answer)=answer && round["jobs"][slot]["text"]!=answer {
        step(round,slot,"token.snapshot",&json!({"delta":answer}));
    }
    let seq=next(round);
    let j=&mut round["jobs"][slot];
    let end=roles::stamp();
    j["completed_seq"]=json!(seq);
    j["ended_at"]=json!(end);
    j["ended"]=json!(end);
    j["state"]=json!(state);
    j["stage"]=json!("");
    for group in ["tools","timeline"] {
        for tool in j[group].as_array_mut().into_iter().flatten().filter(|it|it["state"]=="running") {
            tool["state"]=json!("stopped");
            tool["ok"]=json!(false);
            tool["ended"]=json!(end);
            tool["duration_ms"]=json!((end-tool["started"].as_i64().unwrap_or(end)).max(0));
        }
    }
}

pub(crate) fn end_unfinished(round:&mut V,state:&str){
    for slot in 0..round["jobs"].as_array().map_or(0,Vec::len){
        if matches!(round["jobs"][slot]["state"].as_str(),Some("queued"|"running")){
            finish(round,slot,state,None);
        }
    }
}

fn preview(raw:&V,limit:usize)->V{
    if raw.is_null(){return V::Null;}
    let text=raw.as_str().map(str::to_owned).unwrap_or_else(||raw.to_string());
    let cleaned=crate::agent_compact::budget::safe_lines(&text);
    if cleaned.len()<=limit && cleaned==text && !raw.is_string(){return raw.clone();}
    let mut visible=cleaned[..cleaned.floor_char_boundary(cleaned.len().min(limit))].to_owned();
    if visible.len()<cleaned.len(){visible.push('…');}
    json!(visible)
}

fn tool(job:&mut V,seq:i64,ts:i64,p:&V,end:bool){
    if !job["tools"].is_array(){job["tools"]=json!([]);}
    let tools=job["tools"].as_array_mut().unwrap();
    let Some(key)=p["call_key"].as_str().filter(|s|!s.is_empty())else{return;};
    let index=tools.iter().position(|v|v["key"]==key).unwrap_or(tools.len());
    if index==tools.len() {
        let name=p["tool"].as_str().unwrap_or("工具");
        let label=p["summary"].as_str().filter(|s|!s.is_empty()).unwrap_or(match name {
            "fs_list"=>"列出目录","fs_read"=>"读取文件","fs_write"=>"写入文件","fs_edit"=>"编辑文件",
            "fs_search"|"grep"=>"搜索内容","shell"=>"执行命令",_=>name,
        });
        tools.push(json!({"key":key,"name":name,"summary":preview(&json!(label),360),"seq":seq,"ts":ts,
            "args":{},"output":"","state":"running","ok":null,"duration_ms":null,"returncode":null,
            "change_stat":null,"files":[],"started":ts}));
    }
    let t=&mut tools[index];
    if t["state"]!="running" {return;}
    let args=if p["args"].is_null(){&p["args_preview"]}else{&p["args"]};
    if !args.is_null(){
        let data=args.as_str().and_then(|s|serde_json::from_str::<V>(s).ok()).unwrap_or_else(||args.clone());
        t["args"]=preview(&data,8192);
    }
    let output=if p["output"].is_null(){&p["output_preview"]}else{&p["output"]};
    if !output.is_null(){t["output"]=preview(output,16_384);}
    for (k,n) in [("returncode",32),("change_stat",4096),("diff",16384),("path",1024),("files",8192),("kind",50),("exit_note",256)] {
        if !p[k].is_null() && p[k]!="" {t[k]=preview(&p[k],n);}
    }
    if end{
        t["state"]=json!(if p["ok"]==true{"done"}else{"failed"});
        t["ok"]=json!(p["ok"]==true);
        t["ended"]=json!(ts);
        t["completed_seq"]=json!(seq);
        t["duration_ms"]=json!(p["duration_ms"].as_i64().unwrap_or_else(||ts-t["started"].as_i64().unwrap_or(ts)).max(0));
    }
    let mut record=t.clone();
    record["tool_kind"]=t["kind"].clone();
    record["kind"]=json!("tool");
    record["index"]=json!(index);
    if let Some(steps)=job["timeline"].as_array_mut(){
        if let Some(prev)=steps.iter_mut().find(|it|it["kind"]=="tool"&&it["key"]==key){*prev=record.clone();}
        else{steps.push(record.clone());}
    }
    if !job["files"].is_array(){job["files"]=json!([]);}
    let files=job["files"].as_array_mut().unwrap();
    for path in record["files"].as_array().into_iter().flatten().filter(|p|p.is_string()){
        if !files.contains(path){files.push(path.clone());}
    }
    job["stage"]=json!(if end{"生成中"}else{"调用工具"});
}

pub(crate) fn step(round:&mut V,slot:usize,event:&str,p:&V){
    if !round["jobs"][slot].is_object()||round["jobs"][slot]["completed_seq"].is_number(){return;}
    let seq=next(round);
    let j=&mut round["jobs"][slot];
    let ts=roles::stamp();
    if matches!(event,"tool.call"|"tool.result"){
        tool(j,seq,ts,p,event=="tool.result");
        return;
    }
    let kind=if event.starts_with("thinking."){"thinking"}else{"text"};
    let snapshot=event.ends_with(".snapshot");
    let delta=p["delta"].as_str().unwrap_or_default();
    if !snapshot && delta.is_empty(){return;}
    if !j[kind].is_string(){j[kind]=json!("");}
    if snapshot {
        j[kind]=json!(delta);
    }else if let V::String(s)=&mut j[kind] {s.push_str(delta);}
    let Some(steps)=j["timeline"].as_array_mut() else{return;};
    if snapshot {
        // 有的通道给出全量纠正，有的末尾会带结构化交流指令。只保留核实过的公开正文。
        let mut before=String::new();
        let last=steps.iter().rposition(|s|s["kind"]==kind);
        if let Some(at)=last{
            for item in &steps[..at] {
                if item["kind"]==kind {before.push_str(item["text"].as_str().unwrap_or(""));}
            }
            if let Some(suffix)=delta.strip_prefix(&before){
                steps[at]["text"]=json!(suffix);
                return;
            }
        }
        steps.retain(|s|s["kind"]!=kind);
    }else if let Some(last)=steps.last_mut() && last["kind"]==kind && let V::String(t)=&mut last["text"]{
        t.push_str(delta);
        return;
    }
    if !delta.is_empty(){steps.push(json!({"kind":kind,"seq":seq,"ts":ts,"text":delta}));}
}

pub(crate) fn exchange_process(job:&V)->V{
    let mut items=Vec::new();
    let mut used=0;
    let total=job["tools"].as_array().map_or(0,Vec::len);
    for item in job["tools"].as_array().into_iter().flatten(){
        let mut tool=item.clone();
        for key in ["args","output","diff"] {
            if !tool[key].is_null(){tool[key]=preview(&tool[key],2048);}
        }
        used+=tool.to_string().len();
        if used>48_000{break;}
        items.push(tool);
    }
    json!({"job_id":job["job_id"],"started_at":job["started_at"],"ended_at":job["ended_at"],
        "started_seq":job["started_seq"],"completed_seq":job["completed_seq"],"attempt":job["attempt"],
        "tool_count":total,"truncated":items.len()<total,"tools":items})
}

#[cfg(test)]
mod tests{
    use super::*;

    fn team()->Arc<Active>{
        let j=json!({"state":"queued","tools":[],"timeline":[],"text":"","thinking":"","dispatch":"team-v2"});
        Active::new(Hub::default(),2,json!({"id":42,"running":true,"plan":{"v2":true,"round_seq":0},"jobs":[j,j,j]}))
    }

    #[test]
    fn strict_order_parallel_updates_replies_and_summary(){
        let a=team();
        a.set_slot_state(0,"running","准备");
        a.set_slot_state(1,"running","分析");
        a.set_slot_state(0,"running","生成");
        a.update("thinking.delta",&json!({"agent_id":0,"delta":"正在核对"}));
        a.update("thinking.delta",&json!({"agent_id":0,"delta":"影响范围"}));
        a.update("tool.call",&json!({"agent_id":1,"call_key":"a","tool":"fs_read","args_preview":"{\"path\":\"a.rs\"}"}));
        a.update("token.delta",&json!({"agent_id":0,"delta":"{\"action\":\"ask_member\"}"}));
        a.update("tool.result",&json!({"agent_id":1,"call_key":"a","ok":true,"output_preview":"内容","duration_ms":4,"returncode":0}));
        a.progress(|v|{finish(v,0,"done",Some("结论"));finish(v,1,"done",Some("另一结论"));});
        let request=a.reserve_sequence();
        let answer=a.reserve_sequence();
        a.set_slot_state(2,"running","总结");
        a.progress(|v|finish(v,2,"done",Some("完成")));
        let v=a.current();
        let (j,k,l)=(&v["jobs"][0],&v["jobs"][1],&v["jobs"][2]);
        assert_eq!(j["started_seq"],1);
        assert_eq!(k["started_seq"],2);
        assert_eq!(j["thinking"],"正在核对影响范围");
        assert_eq!(j["timeline"][0]["text"],j["thinking"]);
        assert_eq!(j["timeline"][1]["text"],j["text"]);
        assert!(!j.to_string().contains("ask_member"));
        assert_eq!(k["timeline"][0]["args"]["path"],"a.rs");
        assert_eq!(k["timeline"][0]["duration_ms"],4);
        assert_eq!(k["timeline"][0]["returncode"],0);
        assert!(k["completed_seq"].as_i64().unwrap()<request&&request<answer&&answer<l["started_seq"].as_i64().unwrap());
        assert_eq!(l["completed_seq"],v["plan"]["round_seq"]);
        assert_eq!(exchange_process(k)["tools"][0]["output"],"内容");
    }

    #[test]
    fn snapshot_retry_and_late_result_never_mix_attempts(){
        let a=team();
        a.set_slot_state(1,"running","生成");
        for t in ["准备","准备就绪"]{a.update("thinking.snapshot",&json!({"agent_id":1,"delta":t}));}
        a.update("tool.call",&json!({"agent_id":1,"call_key":"x","tool":"shell","args":{"command":"pwd"}}));
        a.progress(|v|finish(v,1,"failed",None));
        a.update("tool.result",&json!({"agent_id":1,"call_key":"x","ok":true}));
        let old=a.current()["jobs"][1].clone();
        assert_eq!(old["tools"][0]["state"],"stopped");
        assert_eq!(old["timeline"][0]["text"],"准备就绪");
        a.progress(|v|retry(&mut v["jobs"][1]));
        a.set_slot_state(1,"running","生成");
        let new=a.current()["jobs"][1].clone();
        assert_eq!(new["attempt"],2);
        assert!(new["started_seq"].as_i64()>old["completed_seq"].as_i64());
        assert_eq!(new["thinking"],"");
        assert_eq!(new["tools"],json!([]));
        assert_eq!(new["timeline"],json!([]));
    }
}
