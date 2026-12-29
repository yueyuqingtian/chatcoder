//! 仅管理等待中的本地交互。短锁不跨 await；取消、断线重连与重复回答使用同一个队列。
use crate::{store::*, ws::{Hub, SocketAuthority}};
use ring::rand::{SecureRandom, SystemRandom};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;
type Answer = Option<V>;
#[path="approval_files.rs"]
mod files;
#[derive(Debug, Clone)]
pub struct ToolDecision {
    pub approved: bool,
    pub remember: bool,
    pub remember_scope: String, // "session" | "global"
}
struct Pending {
    id: String,
    sid: i64,
    detail: V,
    tx: oneshot::Sender<Answer>,
}
#[derive(Clone, Default)]
pub struct Queue(Arc<Mutex<Vec<Pending>>>);
struct Lease<'a> {
    queue: &'a Queue,
    id: String,
    hub: &'a Hub,
}
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let mut queue = self.queue.0.lock().unwrap();
        if let Some(i) = queue.iter().position(|e| e.id == self.id) {
            let entry = queue.remove(i);
            self.hub.publish(
                entry.sid,
                "approval.response",
                json!({"approval_id":self.id,"approved":false}),
            );
        }
    }
}
impl Queue {
    pub fn list(&self) -> V {
        let pending = self.0.lock().unwrap();
        let items = pending
            .iter()
            .map(|e| {
                let d = &e.detail;
                json!({"approval_id":e.id,"session_id":e.sid,"kind":d["kind"],"tool":d["tool"],
        "action_label":d["summary"],"agent_name":d["agent_name"],"is_subagent":false,
        "is_subsession":false,"detail":d})
            })
            .collect::<Vec<_>>();
        json!({"total":items.len(),"items":items})
    }
    pub async fn ask_bound(&self, db:&Db, hub:&Hub, sid:i64, tid:i64, agent:i64, questions:V)->Result<Answer>{
        // plan-align23-2 上传目标从当前运行的主代理获取，避免切换会话或模型后投给另一轮。
        let model=db.run(false,move|c|{
            Ok(c.query_row("SELECT a.model_id FROM agents a JOIN turns t ON t.id=a.turn_id AND t.session_id=a.session_id
                WHERE a.id=? AND a.session_id=? AND a.turn_id=? AND a.kind='main' AND a.status='running'
                  AND t.status='running' AND NOT t.inherited",params![agent,sid,tid],|r|r.get::<_,Option<i64>>(0))
                .optional()?.flatten())
        }).await?;
        self.ask(hub,sid,questions,model.map(|m|(tid,m))).await
    }
    async fn ask(&self, hub: &Hub, sid: i64, questions: V, owner:Option<(i64,i64)>) -> Result<Answer> {
        let mut bytes = [0u8; 16];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| fail(500, "无法创建交互编号"))?;
        let id = format!("ap_{:032x}", u128::from_be_bytes(bytes));
        let detail = json!({"kind":"question","tool":"ask_user_question","session_id":sid,
      "turn_id":owner.map(|o|o.0),"model_id":owner.map(|o|o.1),
      "agent_name":"Main","is_subagent":false,"is_subsession":false,"questions":questions,
      "summary":"Main 需要向你确认几个问题"});
        let (tx, rx) = oneshot::channel();
        {
            let mut queue = self.0.lock().unwrap();
            if queue.len() >= 32 {
                return Err(fail(429, "等待用户回答的任务已达上限"));
            }
            queue.push(Pending {
                id: id.clone(),
                sid,
                detail: detail.clone(),
                tx,
            });
            hub.publish(
                sid,
                "approval.request",
                json!({"approval_id":id,"detail":detail}),
            );
        }
        let _lease = Lease {
            queue: self,
            id,
            hub,
        };
        rx.await.map_err(|_| fail(409, "提问已关闭"))
    }
    pub async fn ask_tool_call(
        &self,
        hub: &Hub,
        sid: i64,
        tool: &str,
        args: &V,
        summary: &str,
        risk: &str,
    ) -> Result<ToolDecision> {
        let mut bytes = [0u8; 16];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| fail(500, "无法创建审批编号"))?;
        let id = format!("ap_{:032x}", u128::from_be_bytes(bytes));
        let command = args["command"].as_str().unwrap_or("").to_owned();
        let path = args["path"]
            .as_str()
            .or_else(|| args["file_path"].as_str())
            .unwrap_or("")
            .to_owned();
        let detail = json!({
            "kind": "tool_call",
            "tool": tool,
            "session_id": sid,
            "agent_name": "Main",
            "is_subagent": false,
            "is_subsession": false,
            "summary": summary,
            "description": summary,
            "command": command,
            "path": path,
            "args": args,
            "risk": risk,
        });
        let (tx, rx) = oneshot::channel();
        {
            let mut queue = self.0.lock().unwrap();
            if queue.len() >= 32 {
                return Err(fail(429, "等待用户审批的任务已达上限"));
            }
            queue.push(Pending {
                id: id.clone(),
                sid,
                detail: detail.clone(),
                tx,
            });
            hub.publish(
                sid,
                "approval.request",
                json!({"approval_id":id,"detail":detail}),
            );
        }
        let _lease = Lease {
            queue: self,
            id,
            hub,
        };
        let answer = rx.await.map_err(|_| fail(409, "审批已关闭"))?;
        Ok(match answer {
            Some(v) => ToolDecision {
                approved: true,
                remember: v["remember"].as_bool().unwrap_or(false),
                remember_scope: if v["remember_scope"].as_str() == Some("global") {
                    "global".into()
                } else {
                    "session".into()
                },
            },
            None => ToolDecision {
                approved: false,
                remember: false,
                remember_scope: "session".into(),
            },
        })
    }
    pub fn snapshot(&self, id: &str) -> Option<(i64, String, V)> {
        let queue = self.0.lock().unwrap();
        let entry = queue.iter().find(|e| e.id == id)?;
        let tool = entry.detail["tool"].as_str().unwrap_or("tool").to_owned();
        Some((entry.sid, tool, entry.detail.clone()))
    }
    pub(crate) async fn resolve_ws(&self, db:&Db, hub: &Hub, scope: &SocketAuthority, sid: i64, p: &V) -> Option<V> {
        let id = p["approval_id"].as_str().unwrap_or("");
        let rejected = |why: &str| Some(json!({"ref":id,"resolved":false,"error":why}));
        // plan-align23-1 读取文件不能持有审批锁。文件就绪后须重新核对审批是否仍然有效。
        let mut files=if p["approved"]==true && files::requested(p) {
            let detail={
                let queue=self.0.lock().unwrap_or_else(|e|e.into_inner());
                let Some(q)=queue.iter().find(|e|e.id==id&&e.sid==sid&&e.detail["kind"]=="question") else{
                    return rejected("无法核对提问与附件所属会话");
                };
                q.detail.clone()
            };
            match files::prepare(db,sid,&detail,p).await{
                Ok(v)=>Some(v),Err(e)=>return rejected(e.1["message"].as_str().unwrap_or("附件校验失败，请重新选择")),
            }
        }else{None};
        let mut queue = self.0.lock().unwrap();
        let Some(i) = queue.iter().position(|e| e.id == id) else {
            return rejected("此提问或审批已结束，请刷新待处理项。");
        };
        if queue[i].sid != sid {
            return rejected("session_mismatch");
        }
        let Some(approved) = p["approved"].as_bool() else {
            return rejected("请提交有效的决定");
        };
        let kind = queue[i].detail["kind"].as_str().unwrap_or("question");
        let answer = if approved {
            if kind == "tool_call" {
                Some(json!({
                    "remember": p["remember"].as_bool().unwrap_or(false),
                    "remember_scope": if p["remember_scope"].as_str() == Some("global") { "global" } else { "session" },
                }))
            } else if let Some(bundle)=&mut files {
                Some(bundle.answer.take())
            } else {
                match canonical(&queue[i].detail["questions"], p) {
                    Ok(a) => Some(a),
                    Err(e) => return rejected(&e),
                }
            }
        } else {
            None
        };
        // Keep Queue -> Life -> Hub and the original response event before
        // the exact pending sender is woken. The bound helper cannot re-enter Life.
        scope.with_live(|| hub.approve_bound(
            scope, sid, json!({"approval_id":id,"approved":approved}), |publish| {
                let entry = queue.remove(i);
                publish();
                if entry.tx.send(answer).is_err(){
                    return json!({"ref":id,"resolved":false,"error":"该操作已结束，请刷新后核对"});
                }
                if let Some(data)=files.as_mut(){data.commit();}
                json!({"ref":id,"resolved":true})
            },
        )).flatten()
    }
}
pub(crate) fn canonical(questions: &V, p: &V) -> std::result::Result<V, String> {
    let questions = questions.as_array().ok_or("提问已失效")?;
    let a = p["answer"].as_object().ok_or("回答格式无效，请重新提交")?;
    if files::requested(p) {
        return Err("当前通道未校验回答附件，请重新选择。".into());
    }
    if a.keys()
        .any(|key| !(0..questions.len()).any(|i| i.to_string() == *key))
    {
        return Err("题号已变化，请重新提交当前提问".into());
    }
    let mut result = json!({});
    let mut budget = 0;
    for (index, q) in questions.iter().enumerate() {
        let k = index.to_string();
        let v = a.get(&k).unwrap_or(&V::Null);
        let multi = q["multiple"] == true;
        let values = if multi {
            v.as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(v))
        } else {
            std::slice::from_ref(v)
        };
        if values.len() > 64 {
            return Err("可选答案过多".into());
        }
        let mut selected = Vec::new();
        for value in values {
            let val = value
                .as_str()
                .ok_or_else(|| format!("第 {} 题回答格式无效", index + 1))?
                .trim();
            if val.is_empty() {
                continue;
            }
            budget += val.len();
            if budget > 32768 {
                return Err("回复过长".into());
            }
            if q["allow_custom"] == false
                && q["options"]
                    .as_array()
                    .is_some_and(|list| !list.is_empty() && !list.iter().any(|item| item == val))
            {
                return Err(format!("第 {} 题仅接受预设选项", index + 1));
            }
            if !selected.contains(&val) {
                selected.push(val)
            }
        }
        if selected.is_empty() {
            return Err(format!("请回答第 {} 题", index + 1));
        }
        result[k] = if multi {
            json!(selected)
        } else {
            json!(selected[0])
        };
    }
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn answer_checked() {
        let q = json!([{"multiple":true,"allow_custom":false,"options":["a","b"]},{}]);
        let a = json!({"answer":{"0":["a ","b","a"],"1":" ok "}});
        assert_eq!(canonical(&q, &a).unwrap(), json!({"0":["a","b"],"1":"ok"}));
        for bad in [
            json!({"0":"x","1":"ok"}),
            json!({"0":"a","1":[]}),
            json!({"0":"a","1":"ok","2":""}),
        ] {
            assert!(canonical(&q, &json!({"answer":bad})).is_err())
        }
    }
    #[tokio::test]
    async fn abandoned_question_gets_removed() {
        let q = Queue::default();
        let hub = Hub::default();
        let wait = q.ask(&hub, 2, json!([{"question":"?"}]),None);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), wait)
                .await
                .is_err()
        );
        assert_eq!(q.list()["total"], 0);
    }
}
