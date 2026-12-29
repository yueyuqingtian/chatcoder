//! plan-r0108-13 / plan-r0108-14：桌面操控坐标系隔离、单调元素编号、弹窗顶置横幅、相邻标签与自窗锁定单测。
use super::{observe::*, ops::*, state::*, *};

#[test]
fn desktop_zoom_is_registered_as_readonly_desktop_tool_and_schemas_cover_zoom_and_wait_click() {
    assert!(is_desktop_readonly("desktop_observe"));
    assert!(is_desktop_readonly("desktop_zoom"));
    assert!(!is_desktop_readonly("desktop_click"));
    assert!(is_desktop_tool("desktop_zoom"));
    let list = schemas();
    let click = list
        .iter()
        .find(|s| s["function"]["name"] == "desktop_click")
        .expect("desktop_click schema");
    let click_spaces = click["function"]["parameters"]["properties"]["coord_space"]["enum"]
        .as_array()
        .unwrap();
    assert!(click_spaces.iter().any(|v| v == "zoom"));
    assert!(
        click["function"]["parameters"]["properties"]
            .get("wait_text")
            .is_some()
    );
    assert!(
        click["function"]["parameters"]["properties"]
            .get("expect")
            .is_some()
    );

    let batch = list
        .iter()
        .find(|s| s["function"]["name"] == "desktop_batch")
        .expect("desktop_batch schema");
    let ops =
        batch["function"]["parameters"]["properties"]["steps"]["items"]["properties"]["op"]["enum"]
            .as_array()
            .unwrap();
    assert!(ops.iter().any(|v| v == "wait_click"));
    assert!(tool_summary("desktop_zoom", &json!({"element": "e3"})).contains("e3"));
    assert!(tool_summary("desktop_wait_click", &json!({"text": "阿莫西林"})).contains("阿莫西林"));
}

#[test]
fn zoom_coord_space_is_strictly_isolated_from_full_shot() {
    // plan-r0108-14：验证 zoom_shot 与 full_shot 完全隔离，zoom 失效报 409，image/norm1000/auto 绝不被 zoom 污染。
    let full = ShotTransform {
        vx: 0,
        vy: 0,
        src_w: 2560,
        src_h: 1600,
        out_w: 1280,
        out_h: 800,
    };
    let zoom = ShotTransform {
        vx: 1000,
        vy: 500,
        src_w: 320,
        src_h: 320,
        out_w: 960,
        out_h: 960,
    };
    let bounds = Some((0, 0, 2560, 1600));

    // 即使存在 zoom_shot，image / norm1000 / auto 也严格按 full_shot 反算
    assert_eq!(
        try_map_to_physical_with_bounds(full, Some(zoom), bounds, 640, 400, "image", 0, false)
            .unwrap(),
        (1280, 800, true)
    );
    assert_eq!(
        try_map_to_physical_with_bounds(full, Some(zoom), bounds, 500, 500, "norm1000", 0, false)
            .unwrap(),
        (1280, 800, true)
    );
    assert_eq!(
        try_map_to_physical_with_bounds(full, Some(zoom), bounds, 640, 400, "auto", 0, false)
            .unwrap(),
        (1280, 800, true)
    );
    assert_eq!(
        try_map_to_physical_with_bounds(full, Some(zoom), bounds, 500, 500, "auto", 0, true)
            .unwrap(),
        (1280, 800, true)
    );
    assert_eq!(
        try_map_to_physical_with_bounds(full, Some(zoom), bounds, 200, 100, "physical", 0, false)
            .unwrap(),
        (200, 100, false)
    );

    // 显式传 coord_space="zoom" 时映射到局部放大裁剪区
    assert_eq!(
        try_map_to_physical_with_bounds(full, Some(zoom), bounds, 480, 480, "zoom", 0, false)
            .unwrap(),
        (1160, 660, true)
    );

    // zoom_shot 清空或不存在时，传 coord_space="zoom" 必须报 409 拒绝盲点
    let err = try_map_to_physical_with_bounds(full, None, bounds, 480, 480, "zoom", 0, false)
        .unwrap_err();
    assert_eq!(err.0, axum::http::StatusCode::CONFLICT);
    assert!(
        err.1["message"]
            .as_str()
            .unwrap()
            .contains("局部放大视图已失效")
    );

    // 跨多屏负原点 norm1000 合法映射通过；越界坐标必须返回 422 拒绝夹取到屏幕边缘
    let multi = ShotTransform {
        vx: -1920,
        vy: 0,
        src_w: 3840,
        src_h: 1080,
        out_w: 1280,
        out_h: 360,
    };
    assert_eq!(
        try_map_to_physical_with_bounds(multi, None, None, 500, 500, "norm1000", 0, false).unwrap(),
        (0, 540, true)
    );
    let oob_norm =
        try_map_to_physical_with_bounds(multi, None, None, 1200, -10, "norm1000", 0, false)
            .unwrap_err();
    assert_eq!(oob_norm.0, axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    let oob_img = try_map_to_physical_with_bounds(full, None, bounds, 1500, 400, "image", 0, false)
        .unwrap_err();
    assert_eq!(oob_img.0, axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    let oob_phys =
        try_map_to_physical_with_bounds(full, None, bounds, 3000, 400, "physical", 0, false)
            .unwrap_err();
    assert_eq!(oob_phys.0, axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    let no_shot = try_map_to_physical_with_bounds(
        ShotTransform::default(),
        None,
        None,
        100,
        100,
        "image",
        0,
        false,
    )
    .unwrap_err();
    assert_eq!(no_shot.0, axum::http::StatusCode::CONFLICT);
}

#[test]
fn monotonic_element_ids_reject_stale_en_and_resolve_near_labels() {
    // plan-r0108-14：验证单调递增编号拒绝旧 eN（409 + 当前区间提示）、支持按相邻标签查找元素及清除 zoom 状态。
    let sid = 98761;
    DESKTOP_STATE.lock().unwrap().remove(&sid);
    let snap = json!({"items": [
        {"i": 65, "id": "btnSave", "n": "保存报表", "ct": "Button", "r": [100, 200, 80, 40]},
        {"i": 66, "id": "inpDiag", "n": "", "near": "诊断", "val": "上呼吸道感染", "ct": "Edit", "r": [300, 50, 200, 30]},
        {"i": 67, "id": "inpPwd", "n": "", "near": "登录密码", "pwd": true, "val": "secret123", "ct": "Edit", "r": [300, 100, 200, 30]}
    ]});
    let elems = parse_elements_clamped(99, &snap, None);
    assert_eq!(elems.len(), 3);
    assert_eq!(elems[0].id, "e65");
    assert_eq!(elems[1].near, "诊断");
    assert_eq!(elems[1].val, "上呼吸道感染");
    assert!(elems[2].is_pwd);
    assert!(elems[2].val.is_empty(), "密码框当前值必须脱敏置空");

    DESKTOP_STATE.lock().unwrap().insert(
        sid,
        SessionDesktopState {
            elems,
            elem_range: (65, 67),
            next_elem_id: 68,
            full_shot: ShotTransform {
                vx: 0,
                vy: 0,
                src_w: 1920,
                src_h: 1080,
                out_w: 1280,
                out_h: 720,
            },
            zoom_shot: Some(ShotTransform {
                vx: 100,
                vy: 100,
                src_w: 200,
                src_h: 200,
                out_w: 600,
                out_h: 600,
            }),
            screen_bounds: Some((0, 0, 1920, 1080)),
            ..SessionDesktopState::default()
        },
    );

    assert_eq!(resolve_element(sid, "e65").unwrap().cx, 140);
    assert_eq!(resolve_element(sid, "诊断").unwrap().id, "e66");
    assert_eq!(resolve_element(sid, "登录密码").unwrap().id, "e67");

    let stale = resolve_element(sid, "e3").unwrap_err();
    assert_eq!(stale.0, axum::http::StatusCode::CONFLICT);
    let msg = stale.1["message"].as_str().unwrap();
    assert!(msg.contains("已过期"), "实际报错: {msg}");
    assert!(msg.contains("e65..e67"), "实际报错: {msg}");

    assert!(try_map_to_physical(sid, 300, 300, "zoom").is_ok());
    clear_zoom(sid);
    assert!(try_map_to_physical(sid, 300, 300, "zoom").is_err());

    DESKTOP_STATE.lock().unwrap().remove(&sid);
}

#[test]
fn observe_formats_modal_dialog_top_banner_neighbor_labels_and_locks_external_window() {
    // plan-r0108-14：验证弹窗正文置顶横幅、相邻标签/当前值/[密码] 格式化、单调 next_elem_id 推进以及外部业务窗锁定（跳过 ChatCoder 自身）。
    let sid = 98762;
    DESKTOP_STATE.lock().unwrap().remove(&sid);

    // 1. 首次观察前台为 Edge（非 ChatCoder），应锁定 locked_app_handle=555
    let fused_edge = json!({
        "outW": 1280, "outH": 720,
        "srcX": 0, "srcY": 0, "srcW": 1920, "srcH": 1080,
        "targetH": 555, "targetRect": [0, 0, 1920, 1080],
        "frameSeq": 12,
        "windows": {"items": [
            {"h": 555, "title": "门诊医生站 - Microsoft Edge", "proc": "msedge", "fg": true},
            {"h": 888, "title": "ChatCoder", "proc": "chatcoder", "fg": false}
        ]},
        "snap": {
            "items": [
                {"i": 10, "n": "", "near": "诊断", "val": "", "ct": "Edit", "r": [200, 300, 220, 32]},
                {"i": 11, "n": "药品搜索", "val": "阿莫西林", "ct": "Edit", "r": [200, 350, 220, 32]},
                {"i": 12, "n": "", "near": "密码", "pwd": true, "ct": "Edit", "r": [200, 400, 220, 32]}
            ],
            "dialogs": [
                {"rect": [600, 400, 420, 180], "texts": ["校验失败", "患者过敏史未填写，禁止提交处方"]}
            ]
        }
    });
    let (text, data) = format_observe_payload(sid, &fused_edge, true, true);
    assert!(
        text.starts_with("⚠️ 检测到弹窗/校验提示（严禁盲点确定，请先完整阅读后再决定）："),
        "弹窗告警必须位于最首行，实际:\n{text}"
    );
    assert!(text.contains("患者过敏史未填写，禁止提交处方"));
    assert!(text.contains("- e10: [Edit] 标签=\"诊断\" 当前值=\"\""));
    assert!(text.contains("- e11: [Edit] 名称=\"药品搜索\" 当前值=\"阿莫西林\""));
    assert!(text.contains("- e12: [Edit] 标签=\"密码\" [密码]"));
    assert_eq!(data["dialogs"].as_array().unwrap().len(), 1);
    assert_eq!(locked_handle(sid), 555);
    assert_eq!(alloc_id_base(sid), 13);

    // 2. 当焦点短暂切回 ChatCoder 主窗时，locked_app_handle 必须保持原外部窗 555 不被覆盖
    let fused_self = json!({
        "outW": 1280, "outH": 720,
        "srcX": 0, "srcY": 0, "srcW": 1920, "srcH": 1080,
        "targetH": 888, "targetRect": [0, 0, 1200, 800],
        "frameSeq": 13,
        "windows": {"items": [
            {"h": 888, "title": "ChatCoder", "proc": "chatcoder", "fg": true},
            {"h": 555, "title": "门诊医生站 - Microsoft Edge", "proc": "msedge", "fg": false}
        ]},
        "snap": {"items": []}
    });
    let _ = format_observe_payload(sid, &fused_self, true, false);
    assert_eq!(locked_handle(sid), 555);

    // 3. 验证自窗拦截与点击前语义拦截回执格式化 + 输入回读自愈摘要
    let (m1, d1) = format_abort_if_any(
        &json!({"selfWindowBlocked": true, "error": "目标点或前台窗口属于 ChatCoder 自身"}),
        10,
        20,
    )
    .unwrap();
    assert!(m1.contains("ChatCoder 自身") && d1["self_window_blocked"] == true);
    let (m2, d2) = format_abort_if_any(
        &json!({"preHitMismatch": true, "expected": "张三", "hit": {"n": "李四", "ct": "ListItem"}}),
        300,
        400,
    )
    .unwrap();
    assert!(m2.contains("张三") && m2.contains("李四") && d2["pre_hit_mismatch"] == true);
    let note = format_text_verify_note(
        &json!({"typed": 4, "healed": true, "verified": true, "actualValue": "阿莫西林"}),
    );
    assert!(note.contains("尾字自愈补全") && note.contains("\"阿莫西林\"✓"));
    let pwd_note = format_text_verify_note(&json!({"typed": 8, "focusedPwd": true}));
    assert!(pwd_note.contains("密码框已脱敏"));

    DESKTOP_STATE.lock().unwrap().remove(&sid);
}

#[test]
fn detects_norm1000_vision_model_families_and_chatcoder_windows() {
    for name in [
        "gemini-2.5-pro",
        "kimi-k2.5",
        "MiniMax-VL-01",
        "step-1v-8k",
        "qwen2.5-vl-72b-instruct",
        "UI-TARS-1.5-7B",
        "doubao-1-5-vision-pro",
        "seed-vl-1.5",
        "glm-4v-plus",
        "glm-4.5v",
        "glm-4.6v",
    ] {
        assert!(
            is_norm1000_model(name),
            "期望识别为 0-1000 坐标模型: {name}"
        );
    }
    for name in ["claude-sonnet-4-5", "gpt-4o", "deepseek-chat"] {
        assert!(
            !is_norm1000_model(name),
            "不应误判为 0-1000 坐标模型: {name}"
        );
    }
    assert!(is_chatcoder_window("chatcoder", "ChatCoder"));
    assert!(is_chatcoder_window("electron", "ChatCoder - 工作台"));
    assert!(!is_chatcoder_window("chatcoder", "ChatCoder Overlay"));
    assert!(!is_chatcoder_window("msedge", "门诊医生站"));
    assert_eq!(extract_hit_name(&json!({"n": "取消"})), "取消");
    assert!((extract_guard_pct(&json!({"pct": 34.5})) - 34.5).abs() < 1e-6);
    assert!(is_hit_mismatch("保存报表", "取消"));
    assert!(is_hit_mismatch("删除草稿", "删除项目"));
    assert!(is_hit_mismatch("保存报表", "保存"));
    assert!(!is_hit_mismatch("保存报表", "保存报表"));
    assert!(!is_hit_mismatch("确认提交处方", "提交处方"));
}

#[test]
fn strict_abort_ledger_and_ambiguous_element_rejection() {
    // 验证假成功拦截：clicked=false、error、targetDisabled、ambiguous、keysError 必须全部触发中止
    assert!(format_abort_if_any(&json!({"clicked": false, "dispatched": true}), 10, 20).is_some());
    assert!(format_abort_if_any(&json!({"error": "目标窗口不在前台"}), 10, 20).is_some());
    assert!(format_abort_if_any(&json!({"targetDisabled": true}), 10, 20).is_some());
    assert!(
        format_abort_if_any(&json!({"ambiguous": true, "error": "多个候选"}), 10, 20).is_some()
    );
    assert!(
        format_abort_if_any(&json!({"clicked": true, "keysError": "未知键"}), 10, 20).is_some()
    );
    assert!(
        format_abort_if_any(&json!({"clicked": false, "fallbackKeysSent": true}), 10, 20).is_none()
    );

    // 验证去重账本：结果未知或已验证禁止重试，仅明确未派发可重试
    let id = new_action_id("click");
    assert!(can_retry_action(&id));
    record_action(&id, "click", ActionLedgerState::NotDispatched);
    assert!(can_retry_action(&id));
    record_action(&id, "click", ActionLedgerState::DispatchedUnknown);
    assert!(!can_retry_action(&id));
    record_action(&id, "click", ActionLedgerState::Verified);
    assert!(!can_retry_action(&id));

    // 验证歧义元素查询必须拒绝盲选并返回 409 + 候选提示
    let sid = 98763;
    DESKTOP_STATE.lock().unwrap().remove(&sid);
    let snap = json!({"items": [
        {"i": 1, "n": "确定", "ct": "Button", "r": [100, 100, 80, 32]},
        {"i": 2, "n": "确定", "ct": "Button", "r": [400, 100, 80, 32]},
        {"i": 3, "n": "删除草稿", "ct": "Button", "r": [100, 200, 80, 32]},
        {"i": 4, "n": "删除项目", "ct": "Button", "r": [250, 200, 80, 32]}
    ]});
    let elems = parse_elements_clamped(42, &snap, None);
    DESKTOP_STATE.lock().unwrap().insert(
        sid,
        SessionDesktopState {
            elems,
            elem_range: (1, 4),
            next_elem_id: 5,
            ..SessionDesktopState::default()
        },
    );
    let dup_err = resolve_element(sid, "确定").unwrap_err();
    assert_eq!(dup_err.0, axum::http::StatusCode::CONFLICT);
    assert!(dup_err.1["message"].as_str().unwrap().contains("同名候选"));

    let sub_err = resolve_element(sid, "删除").unwrap_err();
    assert_eq!(sub_err.0, axum::http::StatusCode::CONFLICT);
    assert!(sub_err.1["message"].as_str().unwrap().contains("歧义候选"));

    assert_eq!(resolve_element(sid, "e3").unwrap().name, "删除草稿");
    DESKTOP_STATE.lock().unwrap().remove(&sid);

    // 验证窗口三元组身份保存
    let sid2 = 98764;
    DESKTOP_STATE.lock().unwrap().remove(&sid2);
    DESKTOP_STATE
        .lock()
        .unwrap()
        .entry(sid2)
        .or_default()
        .locked_app_handle = 777;
    record_target_identity(sid2, 777, 1234, 999999);
    assert_eq!(locked_identity(sid2), (777, 1234, 999999));
    DESKTOP_STATE.lock().unwrap().remove(&sid2);
}

// plan-core4-1228：验证真实观察协议与序列化结果。测试不实例化输入设备。
fn observed(sid: i64, base: u64, count: u64, pid: u32) -> V {
    let items: Vec<_> = (0..count)
        .map(|i| {
            json!({"i":base+i,"id":format!("b{i}"),"n":format!("选项{i}"),
        "ct":"Button","r":[100, 80+i*40, 80, 24], "en":true})
        })
        .collect();
    let scene = json!({"outW":800,"outH":500,"srcX":0,"srcY":0,"srcW":1600,"srcH":1000,
        "targetH":171,"targetPid":pid,"targetStartTicks":638201203040506070i64,"targetRect":[40,50,810,610],
        "frameSeq":49, "frameTsMs":123456789i64, "snap":{"items":items},
        "windows":{"items":[{"h":171,"title":"隔离测试","proc":"qa","fg":true}]}});
    format_observe_payload(sid, &scene, true, true);
    scene
}

#[test]
fn desktop_observe_incremental_map_refreshes_unknown_and_empty_sources() {
    let sid = -401101;
    let mut scene = observed(sid, 8998, 9, 7);
    assert_eq!(alloc_id_base(sid), 9007);
    for row in scene["snap"]["items"].as_array_mut().unwrap() {
        row["i"] = json!(row["i"].as_u64().unwrap() + 9);
    }
    let (same, _) = format_observe_payload(sid, &scene, true, false);
    assert!(same.contains("e8998–e9006→e9007–e9015"), "{same}");
    assert!(!same.contains("选项0"));
    assert!(resolve_element(sid, "e8998").is_err());
    assert_eq!(resolve_element(sid, "e9007").unwrap().name, "选项0");
    scene["snap"]["items"][3]["en"] = json!(false);
    scene["snap"]["items"][5]["val"] = json!("返回内容");
    let (updated, _) = format_observe_payload(sid, &scene, true, false);
    assert!(
        updated.contains("~ e9010") && updated.contains("已禁用") && updated.contains("返回内容"),
        "{updated}"
    );
    assert!(
        batch::prepare(
            sid,
            false,
            &json!({"steps":[{"op":"click","element":"e9010"}]})
        )
        .is_err()
    );
    scene["targetPid"] = json!(8);
    assert!(
        format_observe_payload(sid, &scene, true, false)
            .0
            .contains("可交互元素")
    );
    let next = observed(sid, 9016, 1, 8);
    assert_eq!(resolve_element(sid, "e9016").unwrap().name, "选项0");
    format_observe_payload(sid, &next, false, false);
    assert!(resolve_element(sid, "e9016").is_err());
    DESKTOP_STATE.lock().unwrap().remove(&sid);
}

#[test]
fn native_batch_is_prepared_once_and_preserves_observed_identity_and_assertions() {
    let sid = -401102;
    observed(sid, 30, 8, 11);
    let input = json!({"then_observe":false,"steps":[
        {"op":"click","element":"e31","wait_change":true,"text":"搜索","wait_text":"从列表选择","timeout_ms":900},
        {"op":"wait_click","text":"确定","assert_window":true},
        {"op":"type","text":"样本"},
        {"op":"keys","keys":"TAB"},
        {"op":"scroll","clicks":-1,"x":120,"y":130,"coord_space":"image"}
    ]});
    let req = batch::prepare(sid, false, &input).unwrap();
    let first = &req["steps"][0];
    assert_eq!(req["op"], "batch");
    assert_eq!(req["thenObserve"], false);
    assert_eq!(req["steps"].as_array().unwrap().len(), 5);
    assert_eq!(first["x"], 140);
    assert_eq!(first["y"], 132);
    assert_eq!(first["expectName"], "选项1");
    assert_eq!(first["waitChange"], true);
    assert_eq!(first["changeTimeoutMs"], 900);
    assert_eq!(first["waitText"], "从列表选择");
    for s in req["steps"].as_array().unwrap() {
        assert_eq!(s["expectedPid"], 11);
        assert_eq!(s["expectedStartTicks"], 638201203040506070i64);
        assert_eq!(s["targetRect"], json!([40, 50, 810, 610]));
        assert_eq!(s["frameTsMs"], 123456789);
        assert_eq!(s["sinceFrame"], 49);
        assert_eq!(s["handle"], 171);
    }
    assert_eq!(req["steps"][1]["anchorX"], 140);
    assert_eq!(req["steps"][4]["x"], 240);
    assert_eq!(req["steps"][4]["y"], 260);
    assert!(last_click_pt(sid).is_none());
    for bad in [
        json!({"op":"click","element":"e31","handle":172}),
        json!({"op":"unknown"}),
        json!({"op":"click","element":"e29"}),
        json!({"op":"scroll","x":100,"clicks":1}),
        json!({"op":"type","text":""}),
        json!({"op":"wait","ms":-2}),
        json!({"op":"launch","keyword":"应用"}),
        json!({"op":"keys","keys":"A","wait_change":"false"}),
    ] {
        assert!(
            batch::prepare(sid, false, &json!({"steps":[{"op":"wait","ms":10},bad]})).is_err(),
            "{bad}"
        );
    }
    let long = vec![json!({"op":"wait","ms":1}); 13];
    assert!(batch::prepare(sid, false, &json!({"steps":long})).is_err());
    let switch = json!({"steps":[{"op":"focus","handle":87},{"op":"click","element":"e31"}]});
    assert!(batch::prepare(sid, false, &switch).is_err());
    DESKTOP_STATE.lock().unwrap().remove(&sid);
}

#[test]
fn bounded_watch_click_and_quarantined_batch_receipts() {
    let sid = -401103;
    assert!(is_desktop_tool("desktop_watch_click") && !is_desktop_readonly("desktop_watch_click"));
    let a = json!({"mode":"control","element":"e14","max_clicks":4});
    assert!(batch::prepare(sid, true, &a).is_err());
    observed(sid, 11, 7, 20);
    let watch = batch::prepare(sid, true, &a).unwrap();
    assert_eq!(watch["op"], "watch_click");
    assert_eq!(watch["maxClicks"], 4);
    assert_eq!(watch["expectName"], "选项3");
    let region = json!({"mode":"region","coord_space":"image","region":[25,50,250,150]});
    assert_eq!(
        batch::prepare(sid, true, &region).unwrap()["region"],
        json!([50, 100, 500, 300])
    );
    for bad in [
        json!({"mode":"control","x":100,"y":50,"coord_space":"physical"}),
        json!({"mode":"region","region":[1,3,50,80],"coord_space":"physical"}),
        json!({"mode":"control","element":"e15","max_clicks":999}),
        json!({"mode":"control","element":"e15","handle":444}),
    ] {
        assert!(batch::prepare(sid, true, &bad).is_err());
    }
    let mut reply = json!({"actionId":watch["actionId"],"completed_steps":1,"total_steps":4,"aborted":true,"dispatched":true,
        "steps":[{"op":"click","ok":true}],"stopped_reason":"窗口失焦","actionState":"dispatched_failed"});
    let stopped = batch::finish(sid, &watch, &reply);
    assert!(!stopped.ok && stopped.error.contains("窗口失焦"));
    assert_eq!(stopped.data["completed_steps"], 1);
    assert!(!can_retry_action(watch["actionId"].as_str().unwrap()));
    reply["actionId"] = json!("other");
    assert_eq!(
        batch::finish(sid, &watch, &reply).data["outcome_unknown"],
        true
    );
    reply["actionId"] = watch["actionId"].clone();
    reply["completed_steps"] = json!(4);
    reply["aborted"] = json!(false);
    assert_eq!(
        batch::finish(sid, &watch, &reply).data["outcome_unknown"],
        true
    );
    reply["steps"] = json!(vec![json!({"ok":true,"op":"click"}); 4]);
    reply["stopped_reason"] = json!("");
    reply["actionState"] = json!("completed");
    assert!(batch::finish(sid, &watch, &reply).ok);
    assert!(format_abort_if_any(&json!({"aborted":true,"reason":"收到新指令"}), 0, 0).is_some());
    assert!(format_abort_if_any(&json!({"dragged":false}), 0, 0).is_some());
    DESKTOP_STATE.lock().unwrap().remove(&sid);
}
