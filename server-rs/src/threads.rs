//! 只读历史代理投影：先筛出会话，再聚合这些线程的消息和节点。不会创建调度器或触发任务。
use crate::{input::Input, store::*};

const THREADS: &str = r#"WITH selected AS (
 SELECT id,name,turn_id,status,workflow_node_id,subagent_mode,subagent_role,subagent_profile_name,created_at,
        CASE WHEN json_valid(checkpoint_json) THEN json_extract(checkpoint_json,'$.spec') END AS spec
 FROM agents WHERE session_id=?1 AND kind='sub' AND (?2 IS NULL OR turn_id=?2)),
 msg AS (SELECT thread_id,min(id) AS first_id,count(*) AS total,max(created_at) AS last_at,coalesce(sum(token_usage),0) AS msg_tokens FROM messages
       WHERE thread_id IN (SELECT id FROM selected) AND deleted IS 0 GROUP BY thread_id),
 task_pick AS (SELECT agent_id,coalesce(max(CASE WHEN status='running' THEN id END),max(id)) AS task_id FROM tasks
       WHERE agent_id IN (SELECT id FROM selected) GROUP BY agent_id)
 SELECT m.first_id AS spawn_message_id,a.id AS agent_id,coalesce(nullif(a.name,''),'子代理 #'||a.id) AS name,
        a.turn_id,t.status AS turn_status,k.id AS task_id,k.title AS task_title,
        coalesce(nullif(a.subagent_mode,''),nullif(json_extract(a.spec,'$.subagent_mode'),''),
          CASE WHEN p.id IS NOT NULL AND n.kind IN ('review','explore') THEN 'readonly' END) AS subagent_mode,
        coalesce(nullif(a.subagent_role,''),json_extract(a.spec,'$.subagent_role')) AS subagent_role,
        coalesce(nullif(a.subagent_profile_name,''),json_extract(a.spec,'$.subagent_profile_name')) AS subagent_profile_name,
        CASE WHEN k.status='failed' AND a.status IN ('running','paused') THEN a.status
             WHEN coalesce(k.status,'')!='' THEN k.status WHEN a.status IN ('idle','') THEN 'terminated' ELSE a.status END AS status,
        coalesce(NULLIF(k.created_at,''),NULLIF(a.created_at,'')) AS created_at,coalesce(NULLIF(k.updated_at,''),NULLIF(m.last_at,'')) AS updated_at,max(coalesce(k.token_usage,0),coalesce(m.msg_tokens,0)) AS token_usage,
        0 AS files_count,coalesce(m.total,0) AS message_count,
        CASE WHEN p.id IS NOT NULL THEN json_object(
            'node_id',n.id,'node_key',n.node_key,'node_title',coalesce(nullif(n.title,''),n.node_key),'kind',n.kind,
            'status',n.status,'attempt_no',n.attempt_no,'rework_round',n.rework_round,
            'mode',CASE (SELECT mode FROM workflow_attempts WHERE node_id=n.id ORDER BY id DESC LIMIT 1)
              WHEN 'fresh' THEN '新建' WHEN 'checkpoint' THEN '续跑' WHEN 'rework' THEN '返工'
              WHEN 'repair' THEN '格式修复' WHEN 'manual' THEN '手动重试' ELSE '' END,
            'verdict',coalesce(json_extract(n.verdict_json,'$.decision'),''),
            'summary',substr(coalesce(nullif(json_extract(n.output_json,'$.summary'),''),json_extract(n.output_json,'$.text'),''),1,400),
            'flow_key',coalesce(f.package_key,''),'flow_title',coalesce(nullif(f.title,''),f.package_key,''),
            'program_id',p.id,'program_title',coalesce(p.title,''),
            'parts',CASE n.kind WHEN 'review' THEN json_extract(n.verdict_json,'$.issues')
              WHEN 'execute' THEN json_extract(n.output_json,'$.verification')
              WHEN 'explore' THEN json_extract(n.output_json,'$.plan') END
        ) END AS "workflow#json"
 FROM selected a LEFT JOIN task_pick tp ON tp.agent_id=a.id LEFT JOIN tasks k ON k.id=tp.task_id LEFT JOIN turns t ON t.id=a.turn_id
 LEFT JOIN msg m ON m.thread_id=a.id LEFT JOIN workflow_nodes n ON n.id=a.workflow_node_id
 LEFT JOIN workflow_runs f ON f.id=n.run_id AND f.kind='flow' AND f.session_id=?1
 LEFT JOIN workflow_runs p ON p.id=f.parent_run_id AND p.kind='program' AND p.parent_run_id IS NULL AND p.session_id=?1
 ORDER BY a.id,k.id"#;

fn parts(kind: &str, data: V) -> V {
    let items = data.as_array().into_iter().flatten();
    match kind {
        "explore" | "execute" => {
            let name = if kind == "explore" {
                "plan"
            } else {
                "verification"
            };
            let values = items
                .take(20)
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| v.to_string())
                        .chars()
                        .take(200)
                        .collect::<String>()
                })
                .collect::<Vec<_>>();
            json!({(name):values})
        }
        "review" => {
            let values=items.filter(|x|x.is_object()).take(20).map(|x|{
                let clip=|s:&V|s.as_str().unwrap_or("").chars().take(300).collect::<String>();
                json!({"severity":x["severity"].as_str().filter(|s|!s.is_empty()).unwrap_or("minor"),
                       "file":x["file"].as_str().unwrap_or(""),"line":x["line"].as_i64(),
                       "problem":clip(&x["problem"]),"fix_hint":clip(&x["fix_hint"])})
            }).collect::<Vec<_>>();
            json!({"issues":values})
        }
        _ => json!({}),
    }
}

pub fn list(c: &Connection, i: &Input) -> Result {
    let sid = i.id("session_id")?;
    let turn = i.int("turn_id")?;
    let mut out = rows(c, THREADS, params![sid, turn])?;
    for row in &mut out {
        let kind = row["workflow"]["kind"].as_str().unwrap_or("").to_owned();
        if row["subagent_role"].as_str().is_none_or(str::is_empty) {
            if matches!(kind.as_str(), "check" | "review") {
                row["subagent_role"] = json!("verifier")
            } else if kind == "explore" || row["subagent_mode"] == "readonly" {
                row["subagent_role"] = json!("explore")
            }
        }
        if let Some(work) = row["workflow"].as_object_mut() {
            let values = work.remove("parts").unwrap_or_default();
            work.insert("detail".into(), parts(&kind, values));
        }
    }
    // Attach only to a live row from this session, never to a copied fork snapshot.
    let mut targets=Vec::new();
    for row in &mut out {
        let w=&row["workflow"];
        if w["kind"]=="review" && w["status"]=="done" &&
            let (Some(pid),Some(nid),Some(aid),Some(num))=(w["program_id"].as_i64(),w["node_id"].as_i64(),
                                                          row["agent_id"].as_i64(),w["attempt_no"].as_i64()) {
            targets.push(([pid,nid,aid,num],row));
        }
    }
    let found=crate::workflows::review::load(c,sid,&targets.iter().map(|(k,_)|*k).collect::<Vec<_>>())?;
    for (key,row) in targets {
        if let Some(mark)=found.get(&key) {row["workflow"]["review_observation"]=mark.clone();}
    }
    let inherited = rows(
        c,
        r#"SELECT json_extract(fork_snapshot,'$.agents') AS "agents#json"
       FROM sessions WHERE id=? AND fork_snapshot IS NOT NULL"#,
        [sid],
    )?;
    if let Some(list) = inherited.first().and_then(|s| s["agents"].as_array()) {
        out.extend(
            list.iter()
                .filter(|a| turn.is_none_or(|id| a["turn_id"] == id))
                .cloned().map(|mut item| {
                    if let Some(w)=item.get_mut("workflow").and_then(V::as_object_mut) {
                        w.remove("review_observation");
                    }
                    item
                }),
        )
    }
    Ok(V::Array(out))
}
