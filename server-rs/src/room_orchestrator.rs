//! plan-ui07-1 规划输出只允许引用本轮已选成员和前序依赖，模型不能扩大授权或无限派生任务。
use super::{list,team::Team};
use crate::store::*;

fn clip(v:&V, limit:usize)->String{
    v.as_str().unwrap_or_default().trim().chars().take(limit).collect()
}
fn object(text:&str, key:&str)->Option<V>{
    let input=text.trim();
    for (idx,_) in input.match_indices('{').take(24) {
        if let Some(Ok(v))=serde_json::Deserializer::from_str(&input[idx..]).into_iter::<V>().next()
            && v.get(key).is_some(){return Some(v);}
    }
    None
}
fn role<'a>(team:&'a Team,key:&str)->Option<&'a V>{
    team.roles.iter().find(|r|r["key"]==key || r["name"]==key)
}
pub(super) fn prompt(team:&Team)->String{
    let roster=team.templates.iter().map(|t|json!({"agent":t["agent"],"model":t["model_name"]})).collect::<Vec<_>>();
    let roles=team.roles.iter().map(|r|json!({"role":r["key"],"name":r["name"],"owner":team.config["role_owners"][r["key"].as_str().unwrap_or_default()]})).collect::<Vec<_>>();
    format!(r#"你是规划负责人。请拆解用户任务，不直接执行。成员 {}，角色 {}。
仅输出 JSON 对象，最多 8 步。依赖只引用前面的步骤，独立任务可并行。审查放在被审查步骤之后。
{{"summary":"方案摘要","steps":[{{"id":"s1","title":"步骤标题","role":"角色键","agent":"成员标识","instructions":"执行要求","acceptance":"验收标准","depends_on":[]}}]}}
用户任务：
{}"#,json!(roster),json!(roles),team.prompt)
}

pub(super) fn plan(team:&Team,text:&str)->V{
    let raw=object(text,"steps").unwrap_or_default();
    let planner=&team.snap["jobs"][0]["agent"];
    let available=|agent:&V|team.templates.iter().any(|j|j["agent"]==*agent);
    let mut steps:Vec<V>=vec![];
    for (index,item) in list(&raw["steps"]).iter().filter(|s|s.is_object()).take(8).enumerate(){
        let mut id=clip(&item["id"],24);
        id.retain(|c|c.is_ascii_alphanumeric()||matches!(c,'_'|'-'));
        if id.is_empty() || id=="plan" || steps.iter().any(|s|s["id"]==id) {
            id=format!("step-{}",index+1);
            while steps.iter().any(|s|s["id"]==id){id.push('_');}
        }
        let key=clip(item.get("role").unwrap_or(&item["role_key"]),48);
        let info=role(team,&key).unwrap_or(&V::Null);
        let owner=&team.config["role_owners"][info["key"].as_str().unwrap_or("")];
        let agent=item.get("agent").or_else(||item.get("assignee")).filter(|v|available(v))
            .unwrap_or(if available(owner){owner}else{planner});
        let deps=steps.iter().filter(|s|list(&item["depends_on"]).contains(&s["id"])).map(|s|s["id"].clone()).collect::<Vec<_>>();
        let mut title=clip(&item["title"],120);
        if title.is_empty(){title=format!("步骤 {}",index+1);}
        let instructions=clip(item.get("instructions").unwrap_or(&item["description"]),3000);
        steps.push(json!({"id":id,"title":title,"instructions":if instructions.is_empty(){&title}else{&instructions},
            "acceptance":clip(item.get("acceptance").unwrap_or(&item["acceptance_criteria"]),600),
            "agent":agent,"role_key":info["key"].as_str().unwrap_or(&key),"role_name":info["name"].as_str().unwrap_or("协作执行"),
            "role_color":info["color"].as_str().unwrap_or("neutral"),"status":"pending","depends_on":deps,"job_id":format!("job-{id}")}));
    }
    let fallback=steps.is_empty();
    if fallback{
        let owners=&team.config["role_owners"];
        for r in &team.roles {
            let key=r["key"].as_str().unwrap_or("");
            let agent=&owners[key];
            if key=="planner"||!available(agent){continue;}
            let n=steps.len()+1;
            steps.push(json!({"id":format!("s{n}"),"job_id":format!("job-s{n}"),"agent":agent,
                "title":r["name"],"role_name":r["name"],"role_color":r["color"],"role_key":key,
                "instructions":clip(&r["responsibilities"],1200),"status":"pending",
                "depends_on":if n>1{vec![format!("s{}",n-1)]}else{vec![]}}));
            if n==6{break;}
        }
        if steps.is_empty(){
            for (i,member) in team.templates.iter().enumerate(){
                steps.push(json!({"id":format!("s{i}"),"job_id":format!("job-s{i}"),"agent":member["agent"],
                    "title":"执行用户任务","role_name":"协作执行","role_key":"","instructions":"根据原始要求完成任务",
                    "status":"pending","depends_on":[]}));
            }
        }
    }
    json!({"planner":planner,"fallback":fallback,"summary":if fallback{"未识别结构化计划，按已有分工执行".to_owned()}else{clip(&raw["summary"],400)},"steps":steps})
}

pub(super) fn job(team:&Team,step:&V)->V{
    let mut job=team.templates.iter().find(|j|j["agent"]==step["agent"]).unwrap().clone();
    for key in ["job_id","role_key","role_name","role_color"]{job[key]=step[key].clone();}
    job["step_id"]=step["id"].clone();
    job["step_title"]=step["title"].clone();
    job
}
fn reviewer(s:&V)->bool{
    s["role_key"]=="reviewer" || s["role_name"].as_str().is_some_and(|v|v.contains("审查"))
}
pub(super) fn instruction(team:&Team,snapshot:&V,step:&V)->String{
    let role=role(team,step["role_key"].as_str().unwrap_or("")).unwrap_or(&V::Null);
    let mut prompt=format!("用户任务：{}\n整体方案：{}\n当前步骤：{} · {}\n角色：{}\n{}\n{}\n执行要求：{}\n验收标准：{}\n",
        team.prompt,clip(&snapshot["plan"]["summary"],400),clip(&step["id"],32),clip(&step["title"],120),
        clip(&step["role_name"],60),clip(&role["responsibilities"],1200),clip(&role["system_prompt"],4000),
        clip(&step["instructions"],3000),clip(&step["acceptance"],600));
    let deps=list(&step["depends_on"]);
    let mut left=team.budget();
    for job in list(&snapshot["jobs"]).iter().skip(1).rev().filter(|j|j["state"]=="done"&&(reviewer(step)||deps.is_empty()||deps.contains(&j["step_id"]))) {
        let output=clip(&job["text"],left);
        prompt.push_str(&format!("\n上游步骤 {} · {}：\n{}",clip(&job["step_id"],32),clip(&job["step_title"],120),output));
        left-=output.chars().count();
        if left==0{break;}
    }
    if reviewer(step) && team.config["auto_review"]!=false {
        prompt.push_str("\n最后输出 JSON 审查结论，verdict 为 pass 或 revise，target_step 必须是被审查的步骤编号，issues 为问题数组。");
    }
    prompt
}

pub(super) fn rework(team:&Team,plan:&V,step:&V,text:&str,used:usize)->Vec<V>{
    if !reviewer(step)||team.config["auto_review"]==false||used>=team.config["max_rework_rounds"].as_u64().unwrap_or(1).min(3) as usize{return vec![];}
    let Some(verdict)=object(text,"verdict") else{return vec![];};
    if verdict["verdict"]!="revise"{return vec![];}
    let steps=list(&plan["steps"]);
    let mut candidates=steps.iter().rev().filter(|s|s["status"]=="done"&&!reviewer(s));
    let Some(target)=candidates.clone().find(|s|s["id"]==verdict["target_step"]).or_else(||candidates.next())else{return vec![]};
    let issues=list(&verdict["issues"]).iter().take(8).map(|s|clip(s,250)).collect::<Vec<_>>().join("\n");
    let mut fix=target.clone();
    let mut review=step.clone();
    let n=used+1;
    for (item,kind,verb) in [(&mut fix,"fix","返工"),(&mut review,"review","复审")]{
        let mut id=format!("{kind}-{n}");
        while steps.iter().any(|s|s["id"]==id){id.push('_');}
        item["job_id"]=json!(format!("job-{id}"));
        item["id"]=json!(id);
        item["title"]=json!(format!("{verb} {n} · {}",clip(&item["title"],95)));
        item["status"]=json!("pending");
    }
    fix["instructions"]=json!(format!("根据审查意见修正：{issues}\n{}",clip(&target["instructions"],950)));
    fix["depends_on"]=json!([target["id"],step["id"]]);
    review["depends_on"]=json!([fix["id"]]);
    vec![fix,review]
}
