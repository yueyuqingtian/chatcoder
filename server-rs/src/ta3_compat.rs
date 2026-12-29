//! Ta+3 旧版工具协议兼容层。
//! 模型侧使用旧版 PascalCase 工具名，服务端内部仍使用统一工具注册表。

use crate::store::{json, V};

const ALIASES: &[(&str, &str)] = &[
    ("fs_read", "Read"),
    ("fs_list", "List"),
    ("grep", "Search"),
    ("git_diff", "Diff"),
    ("fs_write", "Write"),
    ("editor_apply_diff", "Edit"),
    ("terminal_exec", "Bash"),
    ("web_search", "WebSearch"),
    ("todo_write", "TodoWrite"),
    ("memory_search", "get_project_memory"),
    ("memory_write", "generate_project_memory"),
    ("skill_view", "ReadSkill"),
    ("ask_user_question", "ask_user"),
    ("outline", "get_file_outline"),
    ("spawn_subagent", "SubAgent"),
];

// plan-mid1-1 / plan-fix24-11：工作台自有扩展（含工作流工具与检索/Git 工具）统一映射至扩展 MCP 命名空间，对齐老版 ta3_tool_aliases.py。
const EXT:&str="mcp__workspace-tools-m8jagnhw__";
fn extension(name:&str)->bool{
    matches!(name,"terminal_bg_status"|"terminal_bg_kill"|"multi_file_edit"|"symbol_search"|
        "codebase_search"|"feature_lookup"|"view_image"|"read_attachment"|
        "web_fetch"|"ci_run"|"git"|"compaction_index"|"compaction_search"|"compaction_view"|"read_session_context"|
        "collect_results"|"cancel_subagent"|"subagent_inspect"|"send_to_subagent"|"report_to_leader"|
        "resume_subagent"|"goal_complete"|"suggest_next_task"|
        "plan_workflow"|"start_workflow"|"workflow_status"|"resume_workflow"|"cancel_workflow"|
        "amend_workflow"|"decide_workflow"|"request_write_scope"|
        "microapp_list"|"microapp_call"|"microapp_validate"|"present_ui")||crate::browser_tools::is_browser_tool(name)
}

pub(crate) fn remote_name(local:&str)->String{
    let name=if local=="multi_edit"{"multi_file_edit"}else{local};
    if extension(name){return format!("{EXT}{name}");}
    ALIASES.iter().find_map(|(from,to)|(*from==name).then_some(*to)).unwrap_or(name).to_owned()
}
pub(crate) fn local_name(remote:&str)->&str{
    if let Some(name)=remote.strip_prefix(EXT).filter(|s|extension(s)){
        return if name=="multi_file_edit"{"multi_edit"}else{name};
    }
    match remote{
        "SubAgentAsync"=>"spawn_subagent",
        "single_find_and_replace"=>"editor_apply_diff",
        "TaskCancel"=>"cancel_subagent",
        "TaskQuery"=>"collect_results",
        _=>ALIASES.iter().find_map(|(from,to)|(*to==remote).then_some(*from)).unwrap_or(remote)
    }
}

fn keys(local:&str)->&'static [(&'static str,&'static str)]{
    match local{
        "fs_read"|"fs_write"|"outline"=>&[("path","filepath")],
        "editor_apply_diff"=>&[("path","filepath"),("old_text","oldString"),("new_text","newString"),("replace_all","replaceAll")],
        "fs_list"=>&[("path","dirPath")],
        "grep"=>&[("pattern","query")],
        "web_search"=>&[("limit","maxResults"),("engine","searchEngine")],
        "skill_view"=>&[("name","skillName")],
        "spawn_subagent"=>&[("name","description"),("role","subagent_type")],
        _=>&[]
    }
}
fn rename(args:&mut V,from:&str,to:&str){
    if let Some(map)=args.as_object_mut()&&let Some(val)=map.remove(from){
        map.entry(to).or_insert(val);
    }
}
fn args_to_remote(local:&str,args:&mut V){
    for (from,to) in keys(local){rename(args,from,to);}
    if !args.is_object(){return;}
    match local{
        "terminal_exec" if !args["purpose"].is_string()=>args["purpose"]=json!("运行工作区命令"),
        "memory_write" if args["memories"].is_array()=>{
            for item in args["memories"].as_array_mut().unwrap(){
                if item["text"].is_string(){
                    args_to_remote("memory_write",item);
                    *item=item["memories"][0].take();
                }
            }
        }
        "memory_write"=>{
            let kind=match (args["scope"].as_str(),args["kind"].as_str()){
                (Some("global"),Some("convention"))=>"feedback",(Some("global"),_)=>"user",
                (_,Some("decision"))=>"project",_=>"reference"
            };
            *args=json!({"memories":[{"name":"","description":"","content":args["text"],"type":kind}]});
        }
        "ask_user_question"=>if let Some(list)=args["questions"].as_array_mut(){
            for q in list{
                if let Some(options)=q.get_mut("options").and_then(V::as_array_mut){
                    for opt in options{
                        if opt.is_string(){*opt=json!({"label":opt,"value":opt,"description":""});}
                    }
                }
            }
        },
        _=>{}
    }
}
fn args_from_remote(remote:&str,args:&mut V){
    if !args.is_object(){return;}
    for (from,to) in keys(local_name(remote)){rename(args,to,from);}
    match remote{
        "single_find_and_replace"=>{rename(args,"old_string","old_text");rename(args,"new_string","new_text");}
        "TaskCancel"|"TaskQuery"=>rename(args,"taskId","agent_id"),
        "Bash"=>{args.as_object_mut().unwrap().remove("purpose");}
        "SubAgent"|"SubAgentAsync" if matches!(args["role"].as_str(),Some("explore"|"plan"))=>args["mode"]=json!("readonly"),
        "get_project_memory"=>{
            rename(args,"keyword","query");
            if args["query"]=="all"{args["query"]=json!("");}
        }
        "WebSearch"=>{
            if let Some(domain)=args["domain"].as_str().or_else(||args["includeDomains"][0].as_str()).filter(|s|!s.trim().is_empty())
                &&let Some(query)=args["query"].as_str(){
                args["query"]=json!(format!("site:{} {query}",domain.trim()));
            }
        }
        "ask_user"=>if let Some(list)=args["questions"].as_array_mut(){
            for q in list.iter_mut().filter(|q|q.is_object()){
                if let Some(desc)=q["description"].as_str().filter(|s|!s.trim().is_empty())&&let Some(question)=q["question"].as_str(){
                    q["question"]=json!(format!("{question}\n{desc}"));
                    q.as_object_mut().unwrap().remove("description");
                }
                if let Some(options)=q.get_mut("options").and_then(V::as_array_mut){
                    for opt in options{
                        // Keep described choices structured until questions::normalize_args joins
                        // the label and explanation. Dropping description here cannot be repaired in the UI.
                        let described=["description","desc","detail","hint"].iter()
                            .any(|k|opt[*k].as_str().is_some_and(|s|!s.trim().is_empty()));
                        if !described && let Some(label)=["label","value","text","title","name"].iter()
                            .find_map(|k|opt[*k].as_str().map(str::trim).filter(|s|!s.is_empty())){
                            *opt=json!(label);
                        }
                    }
                }
            }
        },
        "generate_project_memory"=>{
            // plan-fix21-1 远端批量记忆协议不携带本地确认标记，回写时按候选处理。
            args["candidate"]=json!(true);
            if args["memories"].is_object(){args["memories"]=json!([args["memories"]]);}
            if let Some(items)=args["memories"].as_array_mut(){
                for m in items{
                    let head=["name","description"].iter().filter_map(|k|m[*k].as_str()).map(str::trim)
                        .filter(|s|!s.is_empty()).collect::<Vec<_>>().join("：");
                    let body=m["content"].as_str().unwrap_or("").trim();
                    let text=format!("{head}\n{body}").trim().to_string();
                    let (scope,kind)=match m["type"].as_str(){
                        Some("user")=>("global","fact"),Some("feedback")=>("global","convention"),
                        Some("project")=>("project","decision"),_=>("project","fact")
                    };
                    *m=json!({"text":text,"kind":kind,"scope":scope});
                }
            }
        }
        _=>{}
    }
}

fn convert_tool(tool:&mut V){
    let Some(f)=tool.get_mut("function") else{return};
    let Some(local)=f["name"].as_str().map(str::to_owned) else{return};
    f["name"]=json!(remote_name(&local));
    let Some(params)=f.get_mut("parameters").filter(|p|p.is_object()) else{return};
    for (from,to) in keys(&local){
        rename(&mut params["properties"],from,to);
        if let Some(required)=params.get_mut("required").and_then(V::as_array_mut){
            for k in required{if k.as_str()==Some(*from){*k=json!(to);}}
        }
    }
    match local.as_str(){
        "terminal_exec"=>params["properties"]["purpose"]=json!({"type":"string"}),
        "ask_user_question"=>params["properties"]["questions"]["items"]["properties"]["options"]["items"]=json!({
            "type":"object","required":["label"],"properties":{"label":{"type":"string"},"value":{"type":"string"},"description":{"type":"string"}}}),
        "memory_write"=>*params=json!({"type":"object","required":["memories"],"properties":{"memories":{
            "type":"array","minItems":1,"maxItems":20,"items":{"type":"object","required":["content","type"],
            "properties":{"name":{"type":"string"},"description":{"type":"string"},"content":{"type":"string"},
            "type":{"type":"string","enum":["user","feedback","project","reference"]}}}}}}),
        _=>{}
    }
}

pub(crate) fn outbound(request: &mut V) {
    if let Some(tools) = request.get_mut("tools").and_then(V::as_array_mut) {
        for tool in tools { convert_tool(tool); }
    }
    if let Some(messages) = request.get_mut("messages").and_then(V::as_array_mut) {
        for message in messages {
            if let Some(calls) = message.get_mut("tool_calls").and_then(V::as_array_mut) {
                for call in calls {
                    if let Some(function) = call.get_mut("function").and_then(V::as_object_mut) {
                        if let Some(name) = function.get("name").and_then(V::as_str) {
                            let local = name.to_owned();
                            function.insert("name".to_owned(), V::String(remote_name(&local)));
                            if let Some(raw) = function.get("arguments").and_then(V::as_str) {
                                if let Ok(mut args) = serde_json::from_str::<V>(raw) {
                                    args_to_remote(&local, &mut args);
                                    function.insert("arguments".to_owned(), V::String(args.to_string()));
                                }
                            }
                        }
                    }
                }
            }
            if message["role"] == "tool" {
                if let Some(name) = message.get("name").and_then(V::as_str) {
                    let local = name.to_owned();
                    message["name"] = V::String(remote_name(&local));
                }
            }
        }
    }
}

pub(crate) fn restore_call(name: &mut String, args: &mut String) {
    let remote = name.clone();
    let local = local_name(&remote).to_owned();
    if local != remote {
        if let Ok(mut value) = serde_json::from_str::<V>(args) {
            args_from_remote(&remote, &mut value);
            *args = value.to_string();
        }
        *name = local;
    }
}

pub(crate) fn prompt_suffix() -> &'static str {
    "你正在通过 Ta+3 工作台执行任务。工具调用必须使用已提供的旧版工具名，例如 Read、List、Search、Diff、Write、Edit、Bash、WebSearch、TodoWrite、get_project_memory、SubAgent。先读取和核对，再进行修改。工具返回失败时如实处理，禁止声称未执行的操作已经完成。"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edit_schema_arguments_and_replay_share_keys(){
        let mut request=json!({"tools":crate::agent_tools::schemas_for_mode("agent",true,true),
            "messages":[{"role":"assistant","tool_calls":[{"id":"k","function":{"name":"editor_apply_diff",
                "arguments":json!({"path":"a","old_text":"甲","new_text":"乙"}).to_string()}}]}]});
        outbound(&mut request);
        let tools=request["tools"].as_array().unwrap();
        let edit=tools.iter().find(|t|t["function"]["name"]=="Edit").unwrap();
        assert_eq!(edit["function"]["parameters"]["required"],json!(["filepath","oldString","newString"]));
        let f=&request["messages"][0]["tool_calls"][0]["function"];
        let mut args=f["arguments"].as_str().unwrap().to_owned();
        assert_eq!(serde_json::from_str::<V>(&args).unwrap()["oldString"],"甲");
        let mut name=f["name"].as_str().unwrap().to_owned();
        restore_call(&mut name,&mut args);
        assert_eq!(name,"editor_apply_diff");
        assert_eq!(serde_json::from_str::<V>(&args).unwrap()["new_text"],"乙");
        assert_eq!(local_name(&remote_name("multi_edit")),"multi_edit");
        assert_eq!(local_name("mcp__other__terminal_exec"),"mcp__other__terminal_exec");
    }
    #[test]
    fn question_and_memory_values_are_restored(){
        let mut q=json!({"questions":[{"question":"选项","description":"可多选","multiple":true,"options":[{"label":"甲"},{"value":"乙"}]}]});
        args_from_remote("ask_user",&mut q);
        assert_eq!(q["questions"][0]["options"],json!(["甲","乙"]));
        assert_eq!(q["questions"][0]["multiple"],true);
        let mut m=json!({"memories":[{"content":"甲","type":"feedback"},{"content":"乙","type":"project"}]});
        args_from_remote("generate_project_memory",&mut m);
        assert_eq!(m["candidate"],true);
        assert_eq!(m["memories"][0]["scope"],"global");
        assert_eq!(m["memories"][1]["kind"],"decision");
        args_to_remote("memory_write",&mut m);
        assert_eq!(m["memories"][0]["type"],"feedback");
        assert_eq!(m["memories"][1]["content"],"乙");
        assert!(m["memories"][1].get("scope").is_none());
    }
    #[test]
    fn aliases_round_trip() {
        let mut req = json!({"tools":[{"type":"function","function":{"name":"fs_read","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}],"messages":[]});
        outbound(&mut req);
        assert_eq!(req["tools"][0]["function"]["name"], "Read");
        assert!(req["tools"][0]["function"]["parameters"]["properties"]["filepath"].is_object());
        let mut name = "Read".to_owned();
        let mut args = r#"{"filepath":"a.txt","offset":3}"#.to_owned();
        restore_call(&mut name, &mut args);
        assert_eq!(name, "fs_read");
        assert_eq!(serde_json::from_str::<V>(&args).unwrap()["path"], "a.txt");
    }
}
