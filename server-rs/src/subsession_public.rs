//! 历史子视图只发公开正文、已保存的附件标签与工具动作事实，不携带原始路径、参数或结果。
use crate::store::*;
use std::collections::{HashMap,HashSet};
type Key=(i64,String);
fn tool(c:&V)->Option<&str>{
 ["tool","tool_name","name"].into_iter().filter_map(|k|c[k].as_str()).find(|n|!n.is_empty()&&n.len()<=96&&n.chars().all(|s|s.is_alphanumeric()||"._-".contains(s)))
}
fn label(v:&V)->Option<V>{
 let name=v["filename"].as_str()?.trim();
 if name.is_empty()||name.len()>250||name=="."||name==".."||name.chars().any(|c|c.is_control()||matches!(c,'/'|'\\'|':')){return None}
 // 仅将确实保存了附件标识的项显示为标签，不声称文件字节仍可读取。
 let id=v["file_id"].as_str()?;if id.trim().is_empty()||id.len()>160{return None}
 let size=v["size"].as_u64().or_else(||v["size"].as_str()?.parse().ok()).filter(|&n|n<=9_007_199_254_740_991);
 Some(json!({"filename":name,"size":size}))
}
fn key(r:&V)->Option<Key>{let c=&r["content"];let k=c["call_key"].as_str()?;if k.is_empty()||k.len()>160{return None}Some((r["turn_id"].as_i64()?,k.to_owned()))}
pub(super) fn project(page:&mut V,sid:i64){
 let mut calls:HashMap<Key,(i64,String)>=HashMap::new();let mut ambiguous:HashSet<Key>=HashSet::new();
 for f in ["items","context"]{for r in page[f].as_array().into_iter().flatten(){
  if r["session_id"]!=sid||!r["thread_id"].is_null()||r["msg_type"]!="tool_call"{continue}
  if let (Some(k),Some(id),Some(tool))=(key(r),r["id"].as_i64(),tool(&r["content"])){
   if let Some(prev)=calls.insert(k.clone(),(id,tool.to_string()))&&prev.0!=id{ambiguous.insert(k);}
  }
 }}
 for f in ["items","context"]{if let Some(rows)=page[f].as_array_mut(){for r in rows{
   let c=&r["content"];let kind=r["msg_type"].as_str().unwrap_or("");
   let next=if c["thinking"]==true || r["session_id"]!=sid||!r["thread_id"].is_null(){json!({})}
   else if kind=="text" && matches!(r["sender_type"].as_str(),Some("user"|"agent"|"assistant")){
    let mut v=json!({"text":c["text"].as_str().unwrap_or("")});
    if r["sender_type"]=="user" {let labels:Vec<_>=c["attachments"].as_array().into_iter().flatten().take(24).filter_map(label).collect();
    if !labels.is_empty(){v["attachments"]=json!(labels);}} v
   }else if matches!(kind,"tool_call"|"tool_result"){
    let mut v=json!({});if let Some(n)=tool(c){v["tool"]=json!(n);
      if kind=="tool_call" && n=="read_file" && let Some(p)=c["args"]["path"].as_str()
       && !p.contains("://") && let Some(last)=p.rsplit(['/',char::from(92)]).next()
       && !last.is_empty() && last!="." && last!=".." && last.len()<160 && !last.contains(':') && !last.chars().any(char::is_control){v["target_label"]=json!(last);}
    }
    if let (Some(k),Some(id))=(key(r),r["id"].as_i64())&& !ambiguous.contains(&k)
     && let Some((call,n))=calls.get(&k)&&tool(c).is_none_or(|t|t==n)
     && ((kind=="tool_call"&&id==*call)||(kind=="tool_result"&&*call<id)){
      v["call_message_id"]=json!(call);v["tool"]=json!(n);
    }
    if kind=="tool_result"&&let Some(ok)=c["ok"].as_bool(){v["ok"]=json!(ok)}
    v
   }else{json!({})};
   r["content"]=next;
 }}}
}
