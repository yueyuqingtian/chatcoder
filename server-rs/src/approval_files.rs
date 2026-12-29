//! plan-align23-1 逐题使用签发的上传凭据，解析失败或审批过期时释放预留，允许原样重试。
use crate::{model_uploads, store::*};
use std::collections::HashSet;

pub(super) struct Batch {
    pub answer: V,
    files: Vec<model_uploads::Prepared>,
}
impl Batch {
    pub fn commit(&mut self) {
        for group in &mut self.files {
            group.commit();
        }
    }
}
pub(super) fn requested(p: &V) -> bool {
    !p["attachments"].is_null() && !p["attachments"].as_array().is_some_and(Vec::is_empty)
        || !p["answer_attachments"].is_null()
            && !p["answer_attachments"]
                .as_object()
                .is_some_and(|m| m.values().all(|v| v.as_array().is_some_and(Vec::is_empty)))
}
fn groups(questions: &V, p: &V) -> Result<Vec<(String, V)>> {
    let count = questions
        .as_array()
        .ok_or_else(|| fail(409, "提问已失效"))?
        .len();
    let bad = || fail(422, "回答附件的题号或文件编号无效，请重新选择");
    let mut by_question = p["answer_attachments"].clone();
    if !p["attachments"].is_null() && !p["attachments"].as_array().is_some_and(Vec::is_empty) {
        if count != 1 || !by_question.is_null() {
            return Err(fail(422, "多题回答必须保留附件所属题号，请按题重新提交"));
        }
        by_question = json!({"0":p["attachments"]});
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (index, list) in by_question.as_object().ok_or_else(bad)? {
        if !(0..count).any(|n| n.to_string() == *index) {
            return Err(bad());
        }
        let docs = list.as_array().ok_or_else(bad)?;
        if docs.is_empty() {
            continue;
        }
        for doc in docs {
            let fid = doc["file_id"].as_str().filter(|s| !s.is_empty());
            let lp = doc["local_path"].as_str().filter(|s| !s.is_empty());
            let key = fid.map(|s| format!("id:{s}")).or_else(|| lp.map(|s| format!("lp:{}", s.to_lowercase()))).ok_or_else(bad)?;
            if !seen.insert(key) || seen.len() > 15 || !doc["filename"].is_string() {
                return Err(bad());
            }
        }
        out.push((index.clone(), list.clone()));
    }
    if out.is_empty() {
        return Err(bad());
    }
    Ok(out)
}
pub(super) async fn prepare(db: &Db, sid: i64, detail: &V, p: &V) -> Result<Batch> {
    let questions=&detail["questions"];
    let tid=detail["turn_id"].as_i64().ok_or_else(||fail(409,"提问所属轮次已变化"))?;
    let mid=detail["model_id"].as_i64().ok_or_else(||fail(409,"请刷新当前提问的模型信息"))?;
    let grouped = groups(questions, p)?;
    let answer =
        super::canonical(questions, &json!({"answer":p["answer"]})).map_err(|e| fail(422, e))?;
    let mut data = json!({"answer":answer,"answer_attachments":{},"attachment_context":{}});
    let mut files = Vec::new();
    let mut bytes = 0;
    let mut media=Vec::new();
    let mut image_bytes=0;
    for (key, docs) in grouped {
        let mut group = model_uploads::prepare(sid, &json!({"content":"","attachments":docs}))
            .await?
            .ok_or_else(|| fail(422, "未找到回答附件"))?;
        if group.model.is_some() && group.model != Some(mid) {
            return Err(fail(
                409,
                "附件缺少当前会话的上传回执，请在本会话中重新选择",
            ));
        }
        if !group.images.is_empty() {
            image_bytes+=group.images.iter().filter_map(|x|x["image_url"]["url"].as_str()).map(str::len).sum::<usize>();
            if image_bytes>56*1024*1024{return Err(fail(413,"回答图片合计超过上限，请减少图片"));}
            let mut parts=vec![json!({"type":"text","text":format!("用户回答第 {} 题时附上的图片，仅供该题参考。",key.parse::<usize>().unwrap_or_default()+1)})];
            parts.append(&mut group.images);
            media.push(json!({"role":"user","content":parts}));
        }
        bytes += group.prompt.len();
        if bytes > 96 * 1024 {
            return Err(fail(413, "回答附件的正文过长，请拆分后重试"));
        }
        data["answer_attachments"][&key] = group.metadata.clone();
        data["attachment_context"][&key] = json!(group.prompt);
        files.push(group);
    }
    let model = files.iter().find_map(|f| f.model).unwrap_or(mid);
    let has_images=!media.is_empty();
    if files.iter().any(|f|f.model.is_some() && f.model!=Some(model)) || !db.run(false,move|c|{
        Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM sessions s JOIN projects p ON p.id=s.project_id
            JOIN turns t ON t.session_id=s.id AND t.status='running'
            JOIN agents a ON a.turn_id=t.id AND a.session_id=s.id AND a.kind='main' AND a.status='running'
            JOIN models m ON m.id=a.model_id AND m.is_active
            WHERE s.id=?1 AND s.status='active' AND NOT p.archived AND a.model_id=?2 AND s.model_id=?2
              AND t.id=?3 AND (NOT ?4 OR m.is_multimodal))",
            params![sid,model,tid,has_images],|r|r.get::<_,bool>(0))?)
    }).await?{return Err(fail(409,if has_images{"当前模型不支持图片或提问已变化，请核对后重试"}else{"提问所属会话、轮次或模型已变化，未提交回答"}));}
    // 图片只送本轮多模态协议。调用方先取走临时字段，再把结构化回答写入历史。
    if has_images{data["_question_media"]=V::Array(media);}
    Ok(Batch {
        answer: data,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn never_guess_which_question_owns_a_flat_upload() {
        let f = json!({"file_id":"0123456789abcdef","filename":"a.txt"});
        let flat = json!({"attachments":[f],"answer":{"0":"A"}});
        assert_eq!(groups(&json!([{}]), &flat).unwrap()[0].0, "0");
        assert!(groups(&json!([{}, {}]), &flat).is_err());
        assert!(super::super::canonical(&json!([{}]), &flat).is_err());
        let qs = json!([{}, {}]);
        let grouped = json!({"answer_attachments":{"1":[f]}});
        assert_eq!(groups(&qs, &grouped).unwrap()[0].0, "1");
        for bad in [
            json!({"2":[f]}),
            json!({"01":[f]}),
            json!({"0":[f],"1":[f]}),
            json!({"1":{}}),
        ] {
            assert!(groups(&qs, &json!({"answer_attachments":bad})).is_err());
        }
    }
}
