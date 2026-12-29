//! plan-core4-1228：在派发前一次核对整批操作。支持融合的宿主只有一次请求，结果不明时绝不切回旧路径补发。
use super::*;
use std::{collections::HashMap,sync::{LazyLock,Mutex}};
type Reply=std::result::Result<ToolOutcome,String>;

pub(super) fn supports(name:&str)->bool{
    crate::browser_bridge::global().status()["capabilities"].as_array().is_some_and(|list|list.iter().any(|v|v==name))
}

fn bind(sid:i64,payload:&mut V){
    let (tab,nav,url)=current_tab_identity(sid);
    if let Some(id)=tab{
        payload["tab"]=json!(id);
        payload["expected_tab"]=json!(id);
        if nav>0{payload["expected_nav_seq"]=json!(nav);}
        if !url.is_empty(){payload["expected_url"]=json!(url);}
    }
}
fn frame(sid:i64,id:&str)->std::result::Result<V,String>{
    let t=lookup_cf(sid,id).ok_or_else(||format!("{id} 已失效，请重新观察页面"))?;
    if t.frame_id.is_empty()||t.rect.is_none()||t.url.is_empty(){return Err("框架身份不完整，已阻止点击".into());}
    Ok(json!({"name":t.label,"frame_id":t.frame_id,"rect":t.rect,"url":t.url,"frame_url":t.frame_url}))
}
fn target(sid:i64,raw:&V,action:&str)->std::result::Result<V,String>{
    let mut value=target_args(raw);
    if matches!(action,"type"|"press"){
        value.as_object_mut().unwrap().remove("text");
    }
    if let Some(query)=pick_str(raw,&["text_query"]){value["text"]=json!(query);}
    if matches!(action,"click"|"hover") && value.as_object().unwrap().is_empty(){
        let (Some(x),Some(y))=(raw["x"].as_f64(),raw["y"].as_f64())else{return Err("缺少操作目标".into());};
        let (x,y,guard)=state::to_css(sid,x,y)?;
        value=json!({"x":x,"y":y,"shot":guard});
    }
    Ok(value)
}

pub(super) async fn input(sid:i64,name:&str,args:&V)->Reply{
    let action=name.trim_start_matches("browser_");
    let target=target(sid,args,action)?;
    let mut payload=json!({"action_id":new_browser_action_id(action),"target":target,
        "on_dialog":args["on_dialog"].as_str().unwrap_or("accept"),"shot":flag(&args["screenshot"]),
        "settle_ms":SETTLE_CLICK,"shot_on_idle":matches!(action,"click"|"press")&&!flag(&args["_batch_mid"])});
    bind(sid,&mut payload);
    if let Some(r)=target["ref"].as_str().filter(|s|s.starts_with("cf_")){
        payload["frame"]=frame(sid,r)?;
        payload["shot"]=json!(true);
    }
    let op=match action{
        "type"=>{
            let Some(text)=args["text"].as_str()else{return Err("缺少输入文字".into());};
            payload["text"]=json!(text);
            payload["submit"]=json!(flag(&args["submit"])||flag(&args["press_enter"]));
            payload["clear"]=json!(args.get("clear").or_else(||args.get("clear_before")).is_none_or(flag));
            payload["blur"]=json!(flag(&args["blur"]));
            payload["key_events"]=json!(flag(&args["key_events"]));
            payload["label"]=json!("输入文字");
            if payload["submit"]!=true{payload["settle_ms"]=json!(SETTLE_TEXT);}
            "text"
        }
        "press"=>{
            let keys=normalize_keys(args["keys"].as_str().unwrap_or_default());
            if keys.is_empty(){return Err("按键不能为空".into());}
            if !payload["frame"].is_null(){return Err("请先核对跨域框架的输入焦点".into());}
            payload["keys"]=json!(keys);
            payload["repeat"]=json!(args["repeat"].as_i64().unwrap_or(1).clamp(1,50));
            payload["settle_ms"]=json!(SETTLE_KEYS);
            payload["label"]=json!("发送按键");
            "keys"
        }
        _=>{
            payload["action"]=json!(if action=="hover"{"move"}else{"click"});
            payload["label"]=json!(if action=="hover"{"悬停元素"}else{"点击目标"});
            if action=="hover"{payload["settle_ms"]=json!(SETTLE_HOVER);}
            payload["button"]=json!(args["button"].as_str().unwrap_or("left"));
            payload["count"]=json!(args["click_count"].as_i64().unwrap_or(1).clamp(1,3));
            payload["modifiers"]=args["modifiers"].clone();
            payload["force"]=json!(args["force"]==true);
            "mouse"
        }
    };
    if flag(&args["_batch_mid"]){payload["settle_ms"]=json!(95);payload["batch_mid"]=json!(true);}
    let resp=call_host(sid,op,payload,T_INPUT).await?;
    let label=resp["resolved_label"].as_str().unwrap_or("目标");
    let mut lines=vec![match action{
        "type"=>format!("已向{label}输入 {} 字",args["text"].as_str().unwrap_or_default().chars().count()),
        "press"=>"已派发按键".into(),
        "hover"=>format!("已悬停在 {label}"),
        _=>format!("已点击 {label}"),
    }];
    lines.extend(settle_lines(&resp));
    lines.extend(events_lines(&resp));
    if action=="click"&&let Some(note)=click_no_change_hint(&resp,false){lines.push(note);}
    let mut out=ToolOutcome::ok(lines.join("\n"),json!({"url":resp["url"],"nav_seq":resp["nav_seq"],"tab":resp["tab"]}));
    if resp["value_mismatch"]==true{
        out=ToolOutcome::err("输入后回读不一致，请核对页面，勿重复输入");
    }
    Ok(attach_shot(sid,&resp,out))
}

fn snapshot_text(sid:i64,resp:&V)->String{
    let mut text=resp["snapshot"]["text"].as_str().unwrap_or_default().to_owned();
    if let Some(items)=resp["frames"]["items"].as_array().filter(|v|!v.is_empty()){
        store_cf_items_bound(sid,resp["tab"].as_str().unwrap_or_default(),resp["nav_seq"].as_u64().unwrap_or(0),
            resp["url"].as_str().unwrap_or_default(),items,&mut text);
    }else if let Some(st)=STATES.lock().unwrap().get_mut(&sid){st.cf_refs.clear();}
    if let Some(reason)=resp["frames"]["error"].as_str(){text.push_str(&format!("\n跨域框架不可用：{}",clip(reason,160)));}
    if let Some(reason)=resp["settle"]["shot"]["error"].as_str(){text.push_str(&format!("\n截图失败：{}",clip(reason,160)));}
    text
}
pub(super) fn observation(sid:i64,resp:&V)->Reply{
    let v=&resp["snapshot"];
    if !v["text"].is_string(){return Err("无法确认页面快照".into());}
    let data=json!({"url":v["url"],"title":v["title"],"mode":v["mode"],"count":v["count"],"truncated":v["truncated"],
        "cross_frames":v["cross_frames"],"width":resp["settle"]["shot"]["width"],"height":resp["settle"]["shot"]["height"]});
    Ok(attach_shot(sid,resp,ToolOutcome::ok(snapshot_text(sid,resp),data)))
}

fn plan(sid:i64,args:&V)->std::result::Result<Option<V>,String>{
    let actions=args["actions"].as_array().or_else(||args["steps"].as_array()).ok_or("缺少 actions 数组")?;
    if !(1..=20).contains(&actions.len()){return Err("批处理只支持 1 至 20 步，未执行任何操作".into());}
    let mut steps=Vec::new();
    let mut legacy=false;
    for (i,item) in actions.iter().enumerate(){
        let action=item["action"].as_str().unwrap_or("");
        if !item.is_object()||item.get("frame").is_some()||item.get("point").is_some(){
            return Err("批处理目标无效".into());
        }
        let mut step=item.clone();
        match action{
            "click"|"hover"|"type"|"press"=>{
                let query=target(sid,item,action)?;
                if query["x"].is_number(){
                    if i>0{return Err("仅首步允许使用已核对的屏幕坐标，后续请用引用或选择器".into());}
                    step["point"]=query;
                }
                if let Some(r)=item["ref"].as_str().filter(|s|s.starts_with("cf_")){
                    if action=="press"{return Err("请先核对跨域框架的输入焦点".into());}
                    step["frame"]=frame(sid,r)?;
                }
            }
            "fill"|"wait"|"wait_text"|"wait_selector"|"wait_click"|"assert_text"|"assert_url"|"scroll"=>{}
            "navigate"|"drag"|"clipboard"|"screenshot"|"snapshot"|"get_text"|"evaluate"|"tabs"=>legacy=true,
            _=>return Err(format!("第 {} 步动作不支持：{action}",i+1)),
        }
        steps.push(step);
    }
    // plan-core4-1228：兼容逐步模式没有原子等待点击操作，须在第一步派发之前拒绝混搭。
    if legacy && steps.iter().any(|s|matches!(s["action"].as_str(),Some("assert_text"|"assert_url"|"wait_click"|"wait_text"|"wait_selector"))){
        return Err("请将导航或脚本和同页等待、断言拆成两批，本批未执行".into());
    }
    if legacy{return Ok(None);}
    let mut body=json!({"steps":steps,"then":args["then"],"screenshot":flag(&args["screenshot"]),
        "action_id":new_browser_action_id("batch"),"timeout_ms":45000});
    bind(sid,&mut body);
    Ok(Some(body))
}
fn receipt(sid:i64,n:usize,resp:&V)->Reply{
    let Some(done)=resp["completed_steps"].as_u64().map(|v|v as usize).filter(|d|*d<=n)
        else{return Err("批处理回执不完整，结果不明，已禁止自动重试".into());};
    if resp["total_steps"]!=json!(n)||resp["logs"].as_array().is_none_or(|steps|steps.len()!=done||
        steps.iter().enumerate().any(|(i,v)|v["index"]!=json!(i+1)||v["action"].as_str().is_none_or(str::is_empty))){
        return Err("批处理回执与派发步数不一致，请核对后操作".into());
    }
    let reason=resp["stopped_reason"].as_str().unwrap_or("回执不完整");
    let mut lines=vec![format!("已完成 {done}/{n} 步")];
    for l in crate::prefix::list(&resp["logs"]){
        lines.push(format!("{}. {}（{} ms）",l["index"],l["action"].as_str().unwrap_or(""),l["elapsed_ms"]));
    }
    if !resp["snapshot"].is_null(){lines.push(snapshot_text(sid,resp));}
    if let Some(e)=resp["observation_error"].as_str(){lines.push(format!("无法获取结束现场：{e}"));}
    let mut out=ToolOutcome::ok(lines.join("\n"),json!({"completed_steps":done,"steps":done,"total_steps":n,
        "stopped_reason":reason,"url":resp["url"],"mode":resp["snapshot"]["mode"],"logs":resp["logs"]}));
    if done!=n||!reason.is_empty()||resp["success"]!=true{
        out.ok=false;
        out.error=format!("已完成 {done}/{n} 步，已停止：{}",if reason.is_empty(){"未确认结果"}else{reason});
        out.output.push_str(&format!("\n{}",out.error));
    }
    Ok(attach_shot(sid,resp,out))
}
pub(super) async fn execute(sid:i64,args:&V)->Reply{
    let body=plan(sid,args)?;
    if let Some(body)=body&&supports("batch"){
        let expected:Vec<_>=body["steps"].as_array().unwrap().iter().map(|v|v["action"].clone()).collect();
        let n=expected.len();
        let reply=call_host(sid,"batch",body,Duration::from_secs(70)).await?;
        if reply["logs"].as_array().is_some_and(|logs|logs.iter().zip(&expected).any(|(entry,action)|entry["action"]!=*action)) {
            return Err("浏览器回执的动作顺序与请求不符，结果未知，禁止重放".into());
        }
        return receipt(sid,n,&reply);
    }
    if let Some(steps)=args["actions"].as_array().or_else(||args["steps"].as_array())
        && steps.iter().any(|s|matches!(s["action"].as_str(),Some("assert_text"|"assert_url"|"wait_click"|"wait_text"|"wait_selector"))){
        return Err("当前浏览器宿主暂不支持该批次的等待或断言，未执行任何操作".into());
    }
    legacy(sid,args).await
}
pub(super) fn suggest(sid:i64,args:&V,out:&ToolOutcome)->bool{
    static SEEN:LazyLock<Mutex<HashMap<i64,(u64,usize)>>>=LazyLock::new(||Mutex::new(HashMap::new()));
    let actions=args.get("actions").unwrap_or(&args["steps"]);
    let signature=out.ok.then(||recipe_tool::signature(actions,out.data["url"].as_str().unwrap_or(""))).flatten();
    let mut entries=SEEN.lock().unwrap();
    let Some(signature)=signature else{entries.remove(&sid);return false;};
    if entries.len()>=256&&!entries.contains_key(&sid){entries.clear();}
    let item=entries.entry(sid).or_default();
    if item.0!=signature{*item=(signature,0);}
    item.1+=1;
    item.1==2
}

// 旧宿主和不支持合批的扩展原语只在派发之前分流。
async fn legacy(sid:i64,args:&V)->Reply{
            let Some(actions) = args["actions"].as_array().or_else(||args["steps"].as_array()) else { return Err("缺少 actions 数组".into()); };
            let total=actions.len();
            let mut logs = Vec::new();
            let mut last_data = json!({});
            for (i, step) in actions.iter().take(total).enumerate() {
                let act = step["action"].as_str().unwrap_or("");
                let mut step_owned = step.clone();
                if i + 1 < total && let Some(obj) = step_owned.as_object_mut() {
                    obj.insert("_batch_mid".into(), json!(true));
                }
                let tool_name = match act {
                    "type" => "browser_type",
                    "navigate" | "click" | "fill" | "press" | "scroll" | "hover" | "drag" | "wait" | "clipboard"
                    | "screenshot" | "snapshot" | "get_text" | "evaluate" | "tabs" => {
                        let full = format!("browser_{act}");
                        // The batch "tabs" action has always listed tabs only.
                        let list = json!({"action":"list"});
                        let out = Box::pin(run_inner(sid, &full, if act == "tabs" { &list } else { &step_owned })).await?;
                        if !out.ok || out.data["met"]==false {
                            return Ok(ToolOutcome::err(format!("第 {} 步（{act}）失败：{}", i + 1, out.error)));
                        }
                        if out.data["base64"].as_str().is_some_and(|s| !s.is_empty()) { last_data = out.data.clone(); }
                        logs.push(format!("{}. [{act}] {}", i + 1, clip(&out.output, 240)));
                        continue;
                    }
                    _ => return Err(format!("第 {} 步动作不支持：{act}", i + 1)),
                };
                let out = Box::pin(run_inner(sid, tool_name, &step_owned)).await?;
                if !out.ok || out.data["met"]==false {
                    return Ok(ToolOutcome::err(format!("第 {} 步（{act}）失败：{}", i + 1, out.error)));
                }
                if out.data["base64"].as_str().is_some_and(|s| !s.is_empty()) { last_data = out.data.clone(); }
                logs.push(format!("{}. [{act}] {}", i + 1, clip(&out.output, 240)));
            }
            let then = args["then"].as_str().unwrap_or("");
            if then == "snapshot" {
                let snap = Box::pin(run_inner(sid, "browser_snapshot", &json!({}))).await?;
                logs.push(snap.output);
            }
            // plan-r0108-9：批量结束默认不额外抓整页大图，仅显式请求 screenshot=true/then="screenshot" 时抓取，或透传末步异常/无变化自动附带的紧凑截图。
            let want_shot = then == "screenshot" || args["screenshot"].as_bool().unwrap_or(false);
            if want_shot {
                let shot = Box::pin(run_inner(sid, "browser_screenshot", &json!({}))).await?;
                logs.push(shot.output);
                return Ok(ToolOutcome::ok(logs.join("\n"), shot.data));
            }
            last_data["steps"] = json!(logs.len());
            Ok(ToolOutcome::ok(logs.join("\n"), last_data))
}

pub(super) async fn legacy_observation(sid:i64,args:&V,a:V)->Reply{
            // plan-dkbw-1226：顶层快照优先极速返回，不再无条件并行扫描 iframe 又丢弃结果；仅检测到 cross_frames > 0 时按需穿透子帧
            let v = match call_host(
                sid,
                "observeAll",
                json!({"snapshot": a, "include_frames": false}),
                T_KIT,
            ).await {
                Ok(resp) if resp["snapshot"].is_object() => resp["snapshot"].clone(),
                _ => kit(sid, "snapshot", a, "读取页面结构").await?,
            };
            let mut text = v["text"].as_str().unwrap_or("（页面为空）").to_owned();
            let cross = v["cross_frames"].as_i64().unwrap_or(0);
            if cross > 0 {
                // plan-r0108-8 / plan-dkbw-1226：仅在确实存在跨域/嵌套 iframe 时按需穿透扫描并绑定五层代际引用
                if let Ok(fr) = call_host(sid, "frameSnapshot", json!({"max_items": 80}), T_KIT).await
                    && let Some(items) = fr["items"].as_array().filter(|a| !a.is_empty())
                {
                    let (tab, nav_seq, url) = current_tab_identity(sid);
                    store_cf_items_bound(
                        sid,
                        fr["tab"].as_str().or(tab.as_deref()).unwrap_or(""),
                        fr["nav_seq"].as_u64().unwrap_or(nav_seq),
                        fr["url"].as_str().unwrap_or(&url),
                        items,
                        &mut text,
                    );
                } else if let Ok(mut guard) = STATES.lock()
                    && let Some(st) = guard.get_mut(&sid)
                {
                    st.cf_refs.clear();
                }
            } else if let Ok(mut guard) = STATES.lock()
                && let Some(st) = guard.get_mut(&sid)
            {
                st.cf_refs.clear();
            }
            let mut data = json!({"url": v["url"], "title": v["title"], "count": v["count"], "truncated": v["truncated"], "cross_frames": cross});
            // plan-r0108-5（Skydive 路线）：browser_snapshot 支持 screenshot=true，单轮并行带回元素 ref 树与视口截图，减少一次完整工具往返。
            if flag(&args["screenshot"])
                && let Ok(resp) = call_host(sid, "capture", json!({"max_side": 1280, "quality": 66, "label": "快照截图"}), T_CAPTURE).await
                && let Some(b64) = resp["base64"].as_str().filter(|s| !s.is_empty())
            {
                let mime = resp["mime"].as_str().unwrap_or("image/jpeg");
                remember_shot(sid, resp["tab"].as_str().unwrap_or(""), &resp, "viewport");
                data["base64"] = json!(b64);
                data["mime_type"] = json!(mime);
                data["width"] = resp["width"].clone();
                data["height"] = resp["height"].clone();
                data["filename"] = json!(if mime.contains("png") { "browser-shot.png" } else { "browser-shot.jpg" });
            }
            Ok(ToolOutcome::ok(text, data))
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn repeated_route_matches_stable_targets_and_does_not_retain_values(){
        let sid=348910;
        let flow=|field:&str,value:&str| json!({"actions":[{"action":"type","selector":field,"text":value},
            {"action":"wait_click","text":"报表"},{"action":"assert_text","text":"完成"}]});
        let ok=ToolOutcome::ok("",json!({"url":"https://example.invalid/reports"}));
        assert!(!suggest(sid,&flow("#one","甲"),&ok));
        assert!(!suggest(sid,&flow("#two","甲"),&ok));
        assert!(suggest(sid,&flow("#two","乙"),&ok));
        assert!(!suggest(sid,&flow("#two","丙"),&ok));
        assert!(!suggest(sid,&flow("#two","丁"),&ToolOutcome::err("已中止")));
        assert!(!suggest(sid,&flow("#two","戊"),&ok));
        assert!(!suggest(sid,&flow("#password","测试"),&ok));
        assert!(!suggest(sid,&flow("#password","测试"),&ok));
    }
    #[test]
    fn fused_plan_preserves_assertions_and_prevents_stale_coordinates(){
        let sid=348901;
        let mut label=String::new();
        store_cf_items_bound(sid,"tab-qa",42,"https://example.invalid/app",&[json!({
          "frame_id":"f1","name":"选择","x":40,"y":24,"rect":{"x":20,"y":12,"w":40,"h":24},"frame_url":"https://sub.example.invalid"
        })],&mut label);
        let body=plan(sid,&json!({"actions":[{"action":"click","ref":"cf_1"},{"action":"type","selector":"#q","text":"蓝图"},
          {"action":"wait_click","text":"项目进度"},{"action":"assert_text","text":"完成"}],"then":"snapshot_diff"})).unwrap().unwrap();
        assert_eq!(body["steps"][0]["frame"]["frame_id"],"f1");
        assert_eq!(body["expected_nav_seq"],42);
        assert_eq!(body["expected_tab"],"tab-qa");
        assert_eq!(body["steps"].as_array().unwrap().len(),4);
        assert_eq!(body["then"],"snapshot_diff");
        assert!(plan(sid,&json!({"actions":[{"action":"click","ref":"cf_9"}]})).is_err());
        assert!(plan(sid,&json!({"actions":[{"action":"wait","ms":2},{"action":"click","x":23,"y":44}]})).is_err());
        assert!(plan(sid,&json!({"actions":vec![json!({"action":"click","ref":"ref_1"});21]})).is_err());
        assert_eq!(target(sid,&json!({"text":"需输入的文本"}),"type").unwrap(),json!({}));
        STATES.lock().unwrap().remove(&sid);
    }
    #[test]
    fn mixed_legacy_batch_cannot_partially_apply_before_an_unsupported_wait(){
        assert!(plan(348905,&json!({"steps":[{"action":"navigate","url":"https://example.invalid/"},{"action":"wait_click","text":"继续"}]})).is_err());
        let mixed=json!({"total_steps":2,"completed_steps":2,"logs":[{"index":1,"action":"click"},{"index":1,"action":"click"}],"success":true,"stopped_reason":""});
        assert!(receipt(348905,2,&mixed).is_err());
    }
    #[test]
    fn partial_receipt_retains_evidence_and_never_reports_success(){
        let data=json!({"completed_steps":1,"total_steps":2,"success":false,"stopped_reason":"断言未通过",
            "logs":[{"index":1,"action":"type","elapsed_ms":10}],"snapshot":{"text":"+ 发现错误","mode":"diff"}});
        let response=receipt(348902,2,&data).unwrap();
        assert!(!response.ok);
        assert!(response.output.contains("发现错误"));
        assert_eq!(response.data["completed_steps"],1);
        assert!(receipt(348902,3,&data).is_err());
        assert!(receipt(348902,2,&json!({"ok":true})).is_err());
    }
}
