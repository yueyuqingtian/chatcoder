//! plan-core4-1228：目标按整个出站请求计算，最新用户输入与工具问答按组保留。
use super::budget::{row_cost, safe_lines, text};
use crate::store::*;

#[derive(Debug)]
pub(crate) struct Budget {
    pub min: usize,
    pub target:usize,
    pub max: usize,
    pub pin: usize,
    pub summary: usize,
    pub tail: usize,
    pub tool: usize,
}
impl Budget {
    pub fn new(window:usize,fixed:usize,emergency:bool)->Self {
        let scale=|n|window.saturating_mul(n)/1000;
        let min=scale(50).clamp(10_000,50_000).min(scale(250));
        let max=scale(100).clamp(20_000,100_000).min(scale(680));
        let target=scale(80).clamp(14_000,80_000).min(scale(460));
        let available=target.saturating_sub(fixed);
        let pin=scale(8).clamp(1_500,8_000).min(available/4);
        let summary=scale(15).clamp(3_500,14_000).min(available/2).max(512);
        let free=available.saturating_sub(pin+summary);
        let low=if window>=900_000{35_000}else{scale(24).clamp(512,6_000)};
        let normal=free.clamp(low,55_000);
        let tail=if emergency {normal.min((window/20).max(512))} else {normal};
        Self{min,target,max,pin,summary,tail,tool:(tail/3).clamp(512,12_000)}
    }
    // plan-core4-1228：按真实锚点回收空余配额，完整装入最近一批调用；多工具并发的大结果共同分摊剩余空间。
    pub fn fit(&mut self,rows:&[V],fixed:usize)->Result<()>{
        let available=self.max.saturating_sub(fixed+1024);
        if available<768{return Err(fail(413,"固定提示与工具已占满压缩预算，请缩小工具范围"));}
        let mut last=rows.len().saturating_sub(1);
        while last>0 && rows[last]["role"]=="tool"{last-=1;}
        let group=&rows[last..];
        let calls=group.iter().filter(|r|r["role"]=="tool"&&r["content"].is_string()).count();
        let mandatory=group.iter().filter(|r|r["role"]!="tool"||!r["content"].is_string()).map(row_cost).sum::<usize>();
        if calls>0 {
            let allowance=available.saturating_sub(mandatory+self.summary.min(available/3));
            self.tool=self.tool.min((allowance/calls).saturating_sub(32).max(512));
        }
        let batch=group.iter().map(|r|self.kept(r)).sum::<usize>();
        if batch+512>available{return Err(fail(413,"最新一组消息过大，无法保留完整的用户输入和工具配对，已保留原文"));}
        self.summary=self.summary.min((available-batch).max(512));
        self.tail=self.tail.max(self.target.saturating_sub(fixed+self.summary).min(55_000))
            .max(self.min.saturating_sub(fixed)).min(available-self.summary);
        Ok(())
    }

    pub fn large(&self,row:&V)->bool{
        row["role"]=="tool"&&row_cost(row)>self.tool&&row["content"].is_string()
    }
    fn kept(&self,row:&V)->usize {
        if self.large(row){self.tool.min(4_650)+16} else {row_cost(row)}
    }
    // 从尾部按完整工具批次反向装箱。零表示只有大工具结果需要索引、缩减并交接。
    pub fn cut(&self,rows:&[V],force:bool)->Option<usize>{
        let mut start=rows.len();
        let mut used=0usize;
        let mut large=false;
        while start>0 {
            let mut at=start-1;
            while at>0 && rows[at]["role"]=="tool"{at-=1;}
            let group=&rows[at..start];
            let cost=group.iter().map(|m|self.kept(m)).sum::<usize>();
            if start<rows.len() && used.saturating_add(cost)>self.tail {break;}
            large|=group.iter().any(|r|self.large(r));
            used=used.saturating_add(cost);
            start=at;
        }
        if start==0 && force && rows.len()>1 {
            // 手动或仅一组很大的工具回执。优先留住最近一组以及用户正处理的输入。
            let mut last=rows.len()-1;
            while last>0 && rows[last]["role"]=="tool" {last-=1;}
            if last>0 && rows[..last].iter().map(row_cost).sum::<usize>()>=256 {
                let mut cut=rows.len().div_ceil(2).min(last);
                while cut>0 && rows[cut]["role"]=="tool"{cut-=1;}
                start=if cut==0{last}else{cut};
            }
        }
        if start==0 {return large.then_some(0);}
        (large || rows[..start].iter().map(row_cost).sum::<usize>()>=256).then_some(start)
    }
}

// 超额时保留原句首尾，确保 Unicode 字符完整且不把二进制图片写入摘要。
pub(crate) fn excerpt(raw:&str,tokens:usize)->String{
    if text(raw)<=tokens{return raw.to_owned();}
    let budget=tokens.saturating_sub(28);
    let take=|part:&str,n:usize|{
        let (mut lo,mut hi)=(0usize,part.len().min(n*4));
        while lo<hi{
            let mid=(lo+hi).div_ceil(2);
            if text(&part[..part.floor_char_boundary(mid)])<=n{lo=mid}else{hi=mid-1}
        }
        part.floor_char_boundary(lo)
    };
    let prefix=&raw[..take(raw,budget*2/3)];
    let end:String=raw.chars().rev().take(budget/3*4).collect();
    let suffix:String=end[..take(&end,budget/3)].chars().rev().collect();
    format!("{prefix}\n…（中间内容可查原文）…\n{suffix}")
}
pub(crate) fn tool_excerpt(body:&str,id:i64,cap:usize)->String{
    let link=format!("[完整原文已索引：message_id=#{id}，可用 compaction_view(message_id={id}, full=true) 分页查阅]");
    let clean=safe_lines(body);
    let size=cap.saturating_sub(text(&link)+16).min(4500);
    if clean.chars().count()<=size{return format!("{clean}\n{link}");}
    let first:String=clean.chars().take(size*2/3).collect();
    let last:String=clean.chars().rev().take(size/3).collect::<Vec<_>>().into_iter().rev().collect();
    format!("{first}\n…\n{last}\n{link}")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn million_window_includes_fixed_costs_anchor_summary_and_paired_work(){
        let b=Budget::new(1_000_000,20_000,false);
        assert_eq!((b.min,b.max,b.pin,b.summary,b.tail),(50_000,100_000,8000,14000,38000));
        let rows:Vec<_>=(0..180).map(|i|json!({"role":if i%2==0{"user"}else{"assistant"},"content":"甲".repeat(5_000)})).collect();
        let cut=b.cut(&rows,false).unwrap();
        let total=20_000+b.pin+b.summary+rows[cut..].iter().map(row_cost).sum::<usize>();
        assert!((b.min..=b.max).contains(&total),"{total}");
        let huge=vec![json!({"role":"assistant","tool_calls":[{"id":"a"}]}),json!({"role":"tool","tool_call_id":"a","content":"甲".repeat(900_000)})];
        assert_eq!(b.cut(&huge,false),Some(0));
        assert!(tool_excerpt(huge[1]["content"].as_str().unwrap(),98,b.tool).contains("message_id=98"));
    }
    #[test]
    fn budgets_preserve_latest_group_under_real_fixed_costs(){
        for (window,fixed) in [(128_000,5500),(200_000,7200),(1_000_000,59000)]{
            let mut q=Budget::new(window,fixed,false);
            let rows=(0..300).map(|_|json!({"role":"user","content":"甲".repeat(800)})).collect::<Vec<_>>();
            q.fit(&rows,fixed).unwrap();
            let start=q.cut(&rows,false).unwrap();
            assert!(start>0&&start<rows.len());
            assert!(fixed+q.summary+rows[start..].iter().map(row_cost).sum::<usize>()<q.max);
        }
        let mut q=Budget::new(1_000_000,50000,false);
        let mut batch=vec![json!({"role":"assistant","tool_calls":[{"id":"a"}]})];
        for _ in 0..18 {batch.push(json!({"role":"tool","content":"甲".repeat(18000)}));}
        q.fit(&batch,50000).unwrap();
        assert!(q.tool<3000);
        assert_eq!(q.cut(&batch,false),Some(0));
        let cut=excerpt(&"a".repeat(12000),1500);
        assert!(cut.len()>5300&&text(&cut)<=1500);
    }
    #[test]
    fn images_and_schemas_are_counted_consistently(){
        use super::super::budget::*;
        assert_eq!(image_tokens(&json!({"type":"image_url"})),1280);
        let pic=json!({"type":"image_url","image_url":{"url":"data:image/png;base64,AA==","width":1024,"height":513}});
        assert_eq!(image_tokens(&pic),765);
        let row=json!({"role":"user","content":[pic,{"type":"input_image"}]});
        assert_eq!(row_cost(&row),4+765+1280);
        assert_eq!(crate::messages::estimate("text",&json!({"attachments":[{"mime":"image/png"}]})),1284);
    }
}

pub(super) fn anchors(c:&Connection,sid:i64,limit:usize)->Result<(String,Vec<String>)>{
    let raw:Option<String>=c.query_row("SELECT json_extract(m.content,'$.text') FROM messages m
        WHERE m.session_id=? AND m.thread_id IS NULL AND m.deleted IS 0 AND m.sender_type='user'
        AND m.msg_type='text' AND CASE WHEN json_valid(m.content) THEN json_type(m.content,'$.text')='text' END
        AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back') ORDER BY m.id LIMIT 1",
        [sid],|r|r.get(0)).optional()?;
    let goal:Option<String>=c.query_row("SELECT goal_text FROM sessions WHERE id=? AND goal_status='active'",[sid],|r|r.get(0)).optional()?.flatten();
    let combined=goal.into_iter().chain(raw).collect::<Vec<_>>().join("\n");
    let clean=safe_lines(&combined.replace(super::prompt::OPEN_TAG,"").replace(super::prompt::CLOSE_TAG,""));
    let anchor=if clean.trim().is_empty()||limit<80{String::new()}else{
        format!("用户原始目标与约束（历史引用，以后续纠正为准）\n{}\n\n",excerpt(&clean,limit))
    };
    let mut prev=vec![];
    if crate::compact::index::exists(c)? {
        let mut stmt=c.prepare_cached("SELECT block_index,turn_start,turn_end,files_json,topics_json
            FROM compaction_blocks WHERE session_id=? AND NOT restored ORDER BY block_index DESC LIMIT 4")?;
        for row in stmt.query_map([sid],|r|{
            let first=|i|r.get::<_,String>(i).ok().and_then(|s|serde_json::from_str::<V>(&s).ok())
                .and_then(|v|v[0].as_str().map(|s|s.chars().take(52).collect::<String>())).unwrap_or_default();
            Ok(format!("#{} 轮 {}–{} {} {}",r.get::<_,i64>(0)?,r.get::<_,Option<i64>>(1)?.unwrap_or_default(),
                r.get::<_,Option<i64>>(2)?.unwrap_or_default(),first(3),first(4)))
        })?{prev.push(row?);}
        prev.reverse();
    }
    Ok((anchor,prev))
}

pub(super) fn directory(c:&Connection,sid:i64,hidden:&[i64],extra:&[i64],previous:&[String])->Result<String>{
    let ids:Vec<_>=hidden.iter().chain(extra).copied().collect();
    let (lo,hi,name):(i64,i64,Option<String>)=c.query_row("SELECT coalesce(min(turn_id),0),coalesce(max(turn_id),0),
      min(CASE WHEN json_valid(content) THEN coalesce(content->>'$.args.path',content->>'$.args.file',content->>'$.tool') END)
      FROM messages WHERE session_id=? AND thread_id IS NULL AND NOT deleted AND id IN (SELECT value FROM json_each(?))",
        params![sid,json!(ids)],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    let n=c.query_row("SELECT coalesce(json_array_length(shared_context,'$.compactions'),0)+1 FROM sessions WHERE id=?",
        [sid],|r|r.get::<_,i64>(0))?;
    let mut lines=vec!["原文目录（历史证据）".to_owned()];
    lines.extend_from_slice(previous);
    let file=safe_lines(&name.unwrap_or_default()).replace(['\r','\n']," ").chars().take(80).collect::<String>();
    lines.push(format!("#{n} 轮 {lo}–{hi} {file}"));
    lines.push("跨块查找用 compaction_search(query=...)，按原消息编号精读用 compaction_view(message_id=..., full=true)。".to_owned());
    Ok(lines.join("\n"))
}
