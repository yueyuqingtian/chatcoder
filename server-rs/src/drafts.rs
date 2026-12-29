//! 工作流草稿仅作声明式计划编辑。模板命令是字符串，不在保存时运行。
use crate::{
    input::{Input, invalid},
    store::*,
    templates::presets,
    workflows::snapshot,
};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::Arc,
};

pub(crate) const REPLACE_FLOW_ROUTE: &str = "/api/workflows/{program_id}/flows/{flow_key}/template";
fn assign(d: &mut V, k: &str, x: V) {
    if d.get(k).is_none() {
        d[k] = x
    }
}
fn fill(d: &mut V, k: &str, x: V) {
    if d[k].as_str().is_none_or(str::is_empty) {
        d[k] = x
    }
}
fn body<'a>(i: &'a Input, k: &str, n: usize) -> Result<&'a str> {
    let v = i.required(k)?;
    if v.is_empty() {
        return Err(invalid("body", k, "string_too_short", V::from(v)));
    }
    if v.chars().count() > n {
        return Err(crate::input::validation(
            "body",
            k,
            V::from(v),
            "string_too_long",
            format!("String should have at most {n} characters"),
            Some(json!({"max_length":n})),
        ));
    }
    Ok(v)
}
fn list(v: &V, key: &str) -> Vec<V> {
    v[key].as_array().cloned().unwrap_or_default()
}
fn normalize(mut plan: V) -> V {
    assign(&mut plan, "after", V::Null);
    assign(&mut plan, "based_on", V::Null);
    assign(&mut plan, "rationale", json!(""));
    for f in plan["flows"].as_array_mut().into_iter().flatten() {
        let key = f["key"].clone();
        fill(f, "title", key);
        assign(f, "depends_on", json!([]));
        assign(f, "isolation", V::Null);
        for node in f["nodes"].as_array_mut().into_iter().flatten() {
            let name = node["key"].clone();
            fill(node, "title", name);
            let role = match node["kind"].as_str() {
                Some("execute") => json!("implementer"),
                Some("review") => json!("reviewer"),
                Some("explore") => json!("explorer"),
                _ => V::Null,
            };
            if node["kind"] == "gate" {
                node["role"] = V::Null
            } else {
                fill(node, "role", role)
            }
            assign(node, "task", json!(""));
            if let Some(items) = node.get_mut("write_scope").and_then(V::as_array_mut) {
                for item in items {
                    if let Some(src) = item.as_str() {
                        *item = V::from(
                            src.trim()
                                .split(['/', '\\'])
                                .filter(|s| !s.is_empty() && *s != ".")
                                .collect::<Vec<_>>()
                                .join("/"),
                        )
                    }
                }
            }
            for k in ["inputs", "acceptance", "write_scope", "commands"] {
                assign(node, k, json!([]));
            }
            for k in ["rework_to", "max_rework", "question"] {
                assign(node, k, V::Null)
            }
        }
    }
    plan
}
pub(crate) fn research_graph() -> &'static V {
    static GRAPH: std::sync::OnceLock<V> = std::sync::OnceLock::new();
    GRAPH.get_or_init(|| {
        presets()
            .iter()
            .find(|row| row["key"] == "parallel_research")
            .map(|row| normalize(row["plan"].clone()))
            .unwrap_or(V::Null)
    })
}
pub(crate) fn is_parallel_research(graph: &V) -> bool {
    graph.is_object() && graph == research_graph()
}

fn populate(c: &Connection, fid: i64, f: &V, isolated: bool) -> Result<()> {
    let mut nodes = list(f, "nodes");
    if isolated {
        let keys = nodes.iter().map(|n| &n["key"]).collect::<Vec<_>>();
        nodes.push(json!({"key":"integrate","title":"并入主工作区","kind":"integrate","task":"","inputs":keys,"acceptance":[],"write_scope":[],"commands":[]}))
    }
    let existing = rows(
        c,
        "SELECT node_key FROM workflow_nodes WHERE run_id=? AND status='pending' AND kind NOT IN ('merge','integrate')",
        [fid],
    )?;
    let mut stmt=c.prepare_cached("INSERT INTO workflow_nodes(run_id,node_key,title,kind,role,task,inputs_json,acceptance_json,write_scope_json,commands_json,rework_to,max_rework,question,status,attempt_no,rework_round,token_used,updated_seq)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,0,0,0)
 ON CONFLICT(run_id,node_key) DO UPDATE SET title=excluded.title,kind=excluded.kind,role=excluded.role,task=excluded.task,
 inputs_json=excluded.inputs_json,acceptance_json=excluded.acceptance_json,write_scope_json=excluded.write_scope_json,
 commands_json=excluded.commands_json,rework_to=excluded.rework_to,max_rework=excluded.max_rework,question=excluded.question WHERE status='pending'")?;
    for node in &nodes {
        stmt.execute(params![
            fid,
            node["key"].as_str(),
            node["title"].as_str(),
            node["kind"].as_str(),
            node["role"].as_str(),
            node["task"].as_str(),
            node["inputs"],
            node["acceptance"],
            node["write_scope"],
            node["commands"],
            node["rework_to"].as_str(),
            node["max_rework"].as_i64(),
            node["question"].as_str()
        ])?;
    }
    // 旧实现先插入新节点再清理失效的 pending。反序会复用刚删除的最大行号。
    for current in existing {
        if !nodes.iter().any(|v| v["key"] == current["node_key"]) {
            c.execute(
                "DELETE FROM workflow_nodes WHERE run_id=? AND node_key=? AND status='pending'",
                params![fid, current["node_key"].as_str()],
            )?;
        }
    }
    Ok(())
}
fn new_program(c: &Connection, i: &Input) -> Result {
    let key = body(i, "preset", 80)?;
    let preset = presets()
        .iter()
        .find(|v| v["key"] == key)
        .ok_or_else(|| fail(404, "没有这个预设"))?;
    create_program(c,i.id("session_id")?,normalize(preset["plan"].clone()))
}

// plan-fix21-1 规划工具与预设共用校验、节点写入和版本记录。草稿不直接触发执行。
pub(crate) fn propose(c:&Connection,sid:i64,tid:i64,body:V)->Result<i64>{
    let live:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM turns t JOIN sessions s ON s.id=t.session_id
        JOIN projects p ON p.id=s.project_id WHERE s.id=?1 AND t.id=?2 AND t.status='running'
        AND s.status='active' AND NOT t.inherited AND NOT p.archived)
        AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE turn_id=?2 AND session_id=?1 AND action='workflow.proposed')",
        params![sid,tid],|r|r.get(0))?;
    if !live {return Err(fail(409,"当前轮次不可再提交工作流草稿"));}
    let mut nodes=list(&body,"steps");
    for (index,node) in nodes.iter_mut().enumerate(){
        if !matches!(node["kind"].as_str(),Some("explore"|"execute"|"review"|"check")) ||
            (node["kind"] != "check" && node["task"].as_str().is_none_or(|s|s.trim().is_empty())) {return Err(fail(422,"请检查步骤类型和任务描述"));}
        node["key"]=json!(format!("step{}",index+1));
        if index>0 {node["inputs"]=json!([format!("step{index}")]);}
    }
    let plan=json!({"title":body["title"],"goal":body["goal"],"flows":[{"key":"main","title":body["title"],"nodes":nodes}]});
    validate(c,&plan).map_err(|e|fail(422,format!("{} {}",e["path"].as_str().unwrap_or(""),e["message"].as_str().unwrap_or("计划格式错误"))))?;
    let snapshot=create_program(c,sid,normalize(plan))?;
    let id=snapshot["run"]["id"].as_i64().ok_or_else(||fail(500,"无法确认草稿编号"))?;
    // plan-fix24-10：绑定创建轮次，确保按轮撤回消息时能精准识别并一并撤回本轮创建的工作流草稿。
    c.execute("UPDATE workflow_runs SET origin_turn_id=?2,last_turn_id=?2 WHERE id=?1 OR parent_run_id=?1",params![id,tid])?;
    c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'workflow.proposed',?)",params![sid,tid,json!({"run":id})])?;
    Ok(id)
}

fn create_program(c:&Connection,sid:i64,plan:V)->Result{
    let ws=c.query_row("SELECT coalesce(nullif(s.worktree_path,''),p.path,'') FROM sessions s LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?",[sid],|r|r.get::<_,String>(0)).optional()?.filter(|p|!p.is_empty()).ok_or_else(||fail(409,"当前会话没有关联的项目目录，无法创建工作流"))?;

    let ts = now(c)?;
    c.execute("INSERT INTO workflow_runs(session_id,kind,title,goal,rationale,based_on,status,resume_count,rework_total,token_used,token_budget,workspace,isolation,graph_json,plan_rev,last_seq,updated_at)
 VALUES(?,'program',?,?,?,?,'draft',0,0,0,0,?,'shared',?,1,1,?)",
 params![sid,plan["title"].as_str(),plan["goal"].as_str(),plan["rationale"].as_str(),plan["based_on"].as_str(),ws,plan,ts])?;
    let root = c.last_insert_rowid();
    for f in plan["flows"].as_array().unwrap() {
        let mode = f["isolation"]
            .as_str()
            .unwrap_or(if crate::global::limits().isolated {
                "worktree"
            } else {
                "shared"
            });
        c.execute("INSERT INTO workflow_runs(session_id,parent_run_id,kind,package_key,title,goal,rationale,status,resume_count,rework_total,token_used,token_budget,workspace,isolation,depends_on_json,plan_rev,last_seq,updated_at)
    VALUES(?,?,'flow',?,?,'','','draft',0,0,0,0,'',?,?,1,0,?)",params![sid,root,f["key"].as_str(),f["title"].as_str(),mode,f["depends_on"],ts])?;
        populate(c, c.last_insert_rowid(), f, mode == "worktree")?;
    }
    c.execute(
        "INSERT INTO workflow_plan_revisions(run_id,rev,graph_json,reason)VALUES(?,1,?,'初始计划')",
        params![root, plan],
    )?;
    c.execute("INSERT INTO workflow_events(run_id,seq,type,payload_json) VALUES(?,1,'workflow.log.appended',?)",
 params![root,json!({"text":format!("已创建工作流计划：{}",plan["title"].as_str().unwrap()),"level":"info"})])?;
    snapshot(c, root)
}
fn validate(c: &Connection, plan: &V) -> std::result::Result<(), V> {
    let diag = |code: &str, path: &str, msg: &str| json!({"code":code,"path":path,"message":msg,"suggestion":null});
    let schema = |path: &str| diag("schema", path, "字段不合法：格式不正确");
    if !plan.is_object() {
        return Err(diag("schema", "$", "计划必须是对象"));
    }
    for (k, max) in [
        ("title", 40),
        ("goal", 2000),
        ("rationale", 200),
        ("based_on", 80),
    ] {
        if plan[k].is_null() && matches!(k, "rationale" | "based_on") {
            continue;
        }
        if plan.get(k).is_none() {
            return Err(diag("schema", k, "字段不合法：缺少必填项"));
        }
        if plan[k].as_str().is_none_or(|s| {
            s.chars().count() > max || s.is_empty() && matches!(k, "title" | "goal")
        }) {
            return Err(schema(k));
        }
    }
    let fields = |v: &V, allowed: &[&str]| {
        v.as_object()
            .is_some_and(|m| m.keys().all(|k| allowed.contains(&k.as_str())))
    };
    if !fields(
        plan,
        &["title", "goal", "rationale", "based_on", "flows", "after"],
    ) {
        return Err(schema("$"));
    }
    if let Some(add) = plan.get("after").filter(|v| !v.is_null())
        && (!fields(add, &["acceptance", "commands"])
            || ["acceptance", "commands"].iter().any(|k| {
                add.get(*k).is_some_and(|a| {
                    a.as_array()
                        .is_none_or(|arr| arr.len() > 12 || arr.iter().any(|s| !s.is_string()))
                })
            }))
    {
        return Err(schema("after"));
    }
    let flows = list(plan, "flows");
    if flows.is_empty() {
        return Err(diag("empty_program", "flows", "至少需要一个子工作流"));
    }
    if flows.len() > 6 || flows.iter().map(|f| list(f, "nodes").len()).sum::<usize>() > 30 {
        return Err(schema("flows"));
    }
    let okkey = |s: &str| {
        s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && s.len() <= 32
            && s.bytes()
                .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || v == b'-' || v == b'_')
    };
    let mut keys = HashSet::new();
    let mut deps = HashMap::new();
    for (idx, f) in flows.iter().enumerate() {
        let fp = format!("flows[{idx}]");
        if !fields(f, &["title", "key", "nodes", "isolation", "depends_on"])
            || f.get("title")
                .is_some_and(|v| v.as_str().is_none_or(|s| s.chars().count() > 40))
        {
            return Err(schema(&fp));
        }
        if f.get("depends_on")
            .is_some_and(|v| v.as_array().is_none_or(|a| a.len() > 6))
        {
            return Err(schema(&fp));
        }
        let fk = f["key"].as_str().unwrap_or_default();
        if !okkey(fk) || !keys.insert(fk) {
            return Err(schema(&fp));
        }
        deps.insert(fk.to_string(), list(f, "depends_on"));
        if f["isolation"]
            .as_str()
            .is_some_and(|v| !matches!(v, "worktree" | "shared"))
        {
            return Err(schema(&fp));
        }
        let nodes = list(f, "nodes");
        if nodes.is_empty() {
            return Err(diag(
                "empty_flow",
                &fp,
                &format!("子工作流『{fk}』没有节点"),
            ));
        }
        if nodes.len() > 8 {
            return Err(schema(&fp));
        }
        let mut done = HashMap::new();
        for (j, n) in nodes.iter().enumerate() {
            let np = format!("{fp}.nodes[{j}]");
            if !fields(
                n,
                &[
                    "key",
                    "title",
                    "kind",
                    "role",
                    "task",
                    "inputs",
                    "acceptance",
                    "write_scope",
                    "commands",
                    "rework_to",
                    "max_rework",
                    "question",
                ],
            ) {
                return Err(schema(&np));
            }
            for (k, lim) in [
                ("title", 40),
                ("task", 4000),
                ("role", 64),
                ("rework_to", 32),
                ("question", 300),
            ] {
                if let Some(value) = n.get(k)
                    && (!value.is_null() || matches!(k, "title" | "task"))
                    && value.as_str().is_none_or(|s| s.chars().count() > lim)
                {
                    return Err(schema(&format!("{np}.{k}")));
                }
            }
            let name = n["key"].as_str().unwrap_or_default();
            let kind = n["kind"].as_str().unwrap_or_default();
            if !okkey(name)
                || done.contains_key(name)
                || !matches!(kind, "explore" | "execute" | "check" | "review" | "gate")
            {
                return Err(schema(&np));
            }
            for (k, max) in [
                ("inputs", 8),
                ("acceptance", 12),
                ("commands", 8),
                ("write_scope", 20),
            ] {
                if let Some(x) = n.get(k)
                    && x.as_array()
                        .is_none_or(|a| a.len() > max || a.iter().any(|v| !v.is_string()))
                {
                    return Err(schema(&format!("{np}.{k}")));
                }
            }
            if list(n, "inputs")
                .iter()
                .any(|v| !done.contains_key(v.as_str().unwrap_or_default()))
            {
                return Err(schema(&format!("{np}.inputs")));
            }
            if let Some(role) = n["role"].as_str().filter(|s| !s.is_empty()) {
                let mode=match role{
             "explorer"|"explore"|"reviewer"=>"readonly".to_string(),
             "implementer"|"general"=>"agent".to_string(),
             _=>c.query_row("SELECT execution_mode FROM subagent_profiles WHERE name=? AND is_active=1",[role],|r|r.get::<_,String>(0)).map_err(|_|schema(&format!("{np}.role")))?
           };
                if matches!(kind, "explore" | "review") && mode != "readonly"
                    || kind == "execute" && mode != "agent"
                {
                    return Err(schema(&format!("{np}.role")));
                }
            }
            let scopes = list(n, "write_scope");
            if (kind == "execute") == scopes.is_empty()
                || scopes.iter().any(|v| {
                    let s = v.as_str().unwrap_or("").trim();
                    s.is_empty()
                        || s.contains(':')
                        || s.starts_with(['/', '\\'])
                        || s.split(['/', '\\']).any(|p| p == "..")
                })
            {
                return Err(schema(&format!("{np}.write_scope")));
            }
            if kind == "check" && list(n, "commands").is_empty() {
                return Err(diag(
                    "missing_commands",
                    &format!("{np}.commands"),
                    &format!("检查节点『{name}』必须给出命令"),
                ));
            }
            if kind == "gate" && n["question"].as_str().is_none_or(str::is_empty) {
                return Err(schema(&np));
            }
            if let Some(key) = n["rework_to"].as_str()
                && (kind != "review" || done.get(key) != Some(&"execute"))
            {
                return Err(schema(&np));
            }
            if !n["max_rework"].is_null()
                && n["max_rework"]
                    .as_i64()
                    .is_none_or(|m| !(0..=3).contains(&m))
            {
                return Err(schema(&np));
            }
            done.insert(name, kind);
        }
    }
    while !deps.is_empty() {
        let before = deps.len();
        let remaining: HashSet<_> = deps.keys().cloned().collect();
        deps.retain(|_, a| {
            a.iter().any(|v| {
                v.as_str()
                    .is_none_or(|s| !keys.contains(s) || remaining.contains(s))
            })
        });
        if deps.len() == before {
            return Err(schema("flows"));
        }
    }
    Ok(())
}

fn patch(c: &Connection, i: &Input) -> Result {
    let name = i.text("name")?;
    let desc = i.text("description")?;
    if name.is_some() {
        body(i, "name", 80)?;
    }
    if desc.is_some_and(|s| s.chars().count() > 300) {
        body(i, "description", 300)?;
    }
    let plan = &i.body["plan"];
    if !plan.is_null()
        && let Err(err) = validate(c, plan)
    {
        let mut bad = fail(422, "请求参数错误");
        bad.1["detail"] = json!({"errors":[err]});
        return Err(bad);
    }
    let key = &i.ids["key"];
    let changed=c.execute("UPDATE workflow_templates SET name=coalesce(?,name),description=coalesce(?,description),enabled=coalesce(?,enabled),graph_json=coalesce(?,graph_json),updated_at=? WHERE key=?",
 params![name,desc,i.boolean("enabled")?,if plan.is_null(){None}else{Some(plan)},now(c)?,key])?;
    if changed == 0 {
        return Err(fail(404, "模板不存在"));
    }
    single(
        rows(
            c,
            &format!("{} WHERE key=?", crate::templates::SELECT),
            [key],
        )?,
        "模板不存在",
    )
}
fn source(c: &Connection, t: &str, key: &str) -> Result<(V, String)> {
    let missing = || fail(404, "模板或其中的子工作流不存在");
    let template = if let Some(k) = t.strip_prefix("user:") {
        rows(c, &format!("{} WHERE key=?", crate::templates::SELECT), [k])?.pop()
    } else {
        presets().iter().find(|p| p["key"] == t).cloned()
    }
    .ok_or_else(missing)?;
    let f = list(&template["plan"], "flows")
        .into_iter()
        .find(|f| f["key"] == key)
        .ok_or_else(missing)?;
    let label = format!(
        "{} · {}",
        template["name"].as_str().unwrap_or(""),
        f["title"].as_str().filter(|s| !s.is_empty()).unwrap_or(key)
    );
    Ok((f["nodes"].clone(), label))
}
struct Updated {
    reply: V,
    session: i64,
    events: Vec<(&'static str, V)>,
}
fn replace(c: &Connection, i: &Input) -> Result<Updated> {
    let t = body(i, "template", 120)?;
    let key = body(i, "flow", 40)?;
    let target = &i.ids["flow_key"];
    let id = i.id("program_id")?;
    let mut snap = snapshot(c, id)?;
    let (nodes, label) = source(c, t, key)?;
    if snap["run"]["status"] != "draft" {
        return Err(fail(409, "只有待确认的计划可以替换子工作流的模板"));
    }
    let mut plan = snap["run"]["graph"].take();
    let f = plan["flows"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .find(|f| f["key"] == *target)
        .ok_or_else(|| fail(409, "子工作流不存在"))?;
    if target == "integration" {
        return Err(fail(409, "集成验收由程序级验收生成，不能替换模板"));
    }
    f["nodes"] = nodes;
    let title = f["title"].as_str().unwrap_or(target).to_owned();
    if let Err(err) = validate(c, &plan) {
        let mut bad = fail(409, err["message"].as_str().unwrap_or("计划未通过校验"));
        bad.1["detail"] = json!({"code":"plan_invalid","message":err["message"],"errors":[err]});
        return Err(bad);
    }
    let plan = normalize(plan);
    let ts = now(c)?;
    let session = snap["run"]["session_id"].as_i64().ok_or_else(crate::workflow_dag::stale)?;
    for f in plan["flows"].as_array().unwrap() {
        let fid = {
            let mut stmt = c.prepare_cached("SELECT id,isolation FROM workflow_runs
                 WHERE parent_run_id=? AND package_key=? AND session_id=? AND kind='flow' LIMIT 2")?;
            let mut rows = stmt.query(params![id, f["key"].as_str(),session])?;
            let first = rows.next()?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            let result = (first.get::<_, i64>(0)?, first.get::<_,String>(1)?);
            if rows.next()?.is_some() {
                return Err(fail(409, "流程标识重复，无法唯一定位草稿子工作流"));
            }
            result
        };
        c.execute(
            "UPDATE workflow_runs SET title=?,updated_at=?,depends_on_json=? WHERE id=?",
            params![f["title"].as_str(), ts, f["depends_on"], fid.0],
        )?;
        populate(c, fid.0, f, fid.1 == "worktree")?;
    }
    let mut seq = snap["run"]["last_seq"].as_i64().unwrap();
    let count=c.query_row("SELECT count(*) FROM workflow_nodes n JOIN workflow_runs p ON p.id=n.run_id WHERE p.parent_run_id=?",[id],|r|r.get::<_,i64>(0))?;
    let mut events = vec![
        (
            "workflow.log.appended",
            json!({"level":"info","text":format!("子工作流『{title}』改用模板『{label}』")}),
        ),
        (
            "workflow.run.updated",
            json!({"status":"draft","pause_kind":null,"progress":{"done":0,"total":count},"session_id":session}),
        ),
    ];
    for (name, value) in &mut events {
        seq += 1;
        c.execute(
            "INSERT INTO workflow_events(run_id,seq,type,payload_json)VALUES(?,?,?,?)",
            params![id, seq, *name, *value],
        )?;
        value["node_key"] = V::Null;
        value["run_id"] = json!(id);
        value["run_seq"] = json!(seq);
    }
    c.execute(
        "UPDATE workflow_runs SET graph_json=?,updated_at=?,last_seq=? WHERE id=?",
        params![plan, ts, seq, id],
    )?;
    if seq > 1000 {
        c.execute(
            "DELETE FROM workflow_events WHERE run_id=? AND seq<=?",
            [id, seq - 1000],
        )?;
    }
    Ok(Updated {
        reply: snapshot(c, id)?,
        session,
        events,
    })
}
pub async fn save(db: &Db, i: Input) -> Result {
    if i.route.ends_with("/draft") {
        return db.run(true, move |c| new_program(c, &i)).await;
    }
    db.run(true, move |c| patch(c, &i)).await
}

pub(crate) struct ReplaceHost<'a> {
    pub db: &'a Db,
    pub serial: &'a Arc<tokio::sync::Mutex<()>>,
    pub hub: &'a crate::ws::Hub,
}
pub(crate) type ReplaceAction<'a> = Pin<Box<dyn Future<Output = Result> + Send + 'a>>;
pub(crate) type ReplaceHandler = for<'a> fn(ReplaceHost<'a>, Input) -> ReplaceAction<'a>;

pub(crate) fn replace_http(host: ReplaceHost<'_>, i: Input) -> ReplaceAction<'_> {
    Box::pin(async move {
        // Remain attached while waiting to be the author. Once dispatched,
        // finish the actual commit and its notification under the same
        // serial guard as start/resume; do not detach the whole operation.
        let serial = host.serial.clone().lock_owned().await;
        let hub = host.hub.clone();
        host.db.run_then(true, move |c| replace(c, &i), move |change| {
            let _serial = serial;
            for (name, payload) in change.events {
                hub.publish(change.session, name, payload)
            }
            change.reply
        }).await
    })
}

#[test]
fn agent_proposal_is_scoped_ordered_and_deduplicated(){
    let c=Connection::open_in_memory().unwrap();
    c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
    c.execute_batch("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
        VALUES(1,'测试','D:/fixture',0,0,0,0);
        INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(2,1,'测试','active',0,'workflow',0,'none',0);
        INSERT INTO turns(id,session_id,status,token_usage) VALUES(3,2,'running',0);").unwrap();
    let payload=json!({"title":"优化布局","goal":"验证页面","steps":[
        {"kind":"explore","title":"检查","task":"定位界面"},
        {"kind":"execute","title":"调整","task":"调整间距","write_scope":["src/page.css"]},
        {"kind":"review","title":"复核","task":"检查样式"}]});
    assert!(propose(&c,2,4,payload.clone()).is_err());
    let mut invalid=payload.clone();
    invalid["steps"][1]["write_scope"]=json!([]);
    assert!(propose(&c,2,3,invalid).is_err());
    let id=propose(&c,2,3,payload.clone()).unwrap();
    assert_eq!(snapshot(&c,id).unwrap()["run"]["status"],"draft");
    assert_eq!(c.query_row("SELECT inputs_json FROM workflow_nodes WHERE node_key='step3'",[],|r|r.get::<_,V>(0)).unwrap(),json!(["step2"]));
    assert!(propose(&c,2,3,payload).is_err());
}
