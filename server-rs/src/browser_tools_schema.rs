//! plan-ui08-1 内置浏览器 AI 工具 JSON Schema 声明，与 browser_tools.rs 调度实现解耦。
use crate::{global, store::*};

fn schema(name: &str, desc: &str, props: V, required: &[&str]) -> V {
    let mut params = json!({"type": "object", "properties": props});
    if !required.is_empty() {
        params["required"] = json!(required);
    }
    json!({"type": "function", "function": {"name": name, "description": desc, "parameters": params}})
}

pub(super) fn schemas(readonly: bool) -> Vec<V> {
    if !global::browser_enabled() {
        return Vec::new();
    }
    let ref_p = json!({"type":"string","description":"元素 ref（来自 browser_snapshot，如 ref_12）——首选定位方式"});
    let sel_p = json!({"type":"string","description":"CSS 选择器（没有 ref 时使用）"});
    let txt_p = json!({"type":"string","description":"按可见文字定位元素"});
    let x_p = json!({"type":"number","description":"横坐标：最近一次视口截图上的像素位置"});
    let y_p = json!({"type":"number","description":"纵坐标：最近一次视口截图上的像素位置"});
    let tab_p = json!({"type":"string","description":"标签 id（缺省为 AI 当前标签）"});
    let shot_p = json!({"type":"boolean","description":"动作完成后附带视口截图"});
    let dlg_p = json!({"type":"string","enum":["accept","dismiss"],"description":"触发网页确认框时确认还是取消，默认 accept"});

    let mut out = vec![
        schema("browser_tabs", "管理内置浏览器标签：list 列出、new 新建、select 切换、close 关闭。",
            json!({"action":{"type":"string","enum":["list","new","select","close"]},"tab_id":tab_p,"url":{"type":"string"}}), &[]),
        schema("browser_snapshot", "读取当前页面可交互元素树（带 ref，如 ref_12），用于精确点击与输入。传 screenshot=true 可单轮同时附带视口截图，省去一次额外往返。",
            json!({"query":{"type":"string"},"filter":{"type":"string","enum":["interactive","all"]},"ref":{"type":"string"},"snapshot_diff":{"type":"boolean","description":"同页只列新增、变化与移除项，缺少基准时返回全部"},"viewport_only":{"type":"boolean"},"max_chars":{"type":"integer"},"tab_id":tab_p,"screenshot":shot_p}), &[]),
        schema("browser_get_text", "读取页面主体正文，或用 ref/selector 读取元素文字。",
            json!({"ref":ref_p,"selector":sel_p,"max_chars":{"type":"integer"}}), &[]),
        schema("browser_screenshot", "截取内置浏览器当前页面（视口 / 整页 / 单个元素，可带编号框 marks）。",
            json!({"full_page":{"type":"boolean"},"marks":{"type":"boolean"},"ref":ref_p,"selector":sel_p,"url":{"type":"string"}}), &[]),
        schema("browser_scroll", "滚动页面或将指定元素滚入视口。",
            json!({"direction":{"type":"string","enum":["up","down","left","right"]},"amount":{"type":"number"},"ref":ref_p,"selector":sel_p,"text":txt_p,"to":{"type":"string","enum":["top","bottom"]}}), &[]),
        schema("browser_hover", "将鼠标悬停到元素上（展开菜单、查看提示）。",
            json!({"ref":ref_p,"selector":sel_p,"text":txt_p,"x":x_p,"y":y_p,"screenshot":shot_p}), &[]),
        schema("browser_wait", "等待文字/元素出现或消失、页面加载完成，或固定毫秒数。",
            json!({"text":{"type":"string"},"selector":sel_p,"ref":ref_p,"gone":{"type":"boolean"},"timeout_ms":{"type":"integer"},"ms":{"type":"integer"}}), &[]),
        schema("browser_logs", "读取当前标签控制台消息（console）或网络请求（network），传 request_id 读响应体。",
            json!({"kind":{"type":"string","enum":["console","network"]},"only_errors":{"type":"boolean"},"pattern":{"type":"string"},"limit":{"type":"integer"},"request_id":{"type":"string"},"clear":{"type":"boolean"}}), &[]),
        schema("browser_downloads", "查看内置浏览器下载记录，可传 wait_ms 等待进行中的下载完成。",
            json!({"wait_ms":{"type":"integer"},"limit":{"type":"integer"}}), &[]),
        schema("browser_recipe", "查询、保存或回放本站操作路线。保存时只用稳定的 selector 或文字，勿含账号、凭据、临时引用与坐标。只允许首步同站导航，后续同页动作带断言。回放前请核对站点与完整路线名。",
            json!({"action":{"type":"string","enum":["recall","save","replay"]},"site":{"type":"string"},"intent":{"type":"string"},"principle":{"type":"string"},"pitfalls":{"type":"string"},"steps":{"type":"array","items":{"type":"object","required":["action"],"properties":{"action":{"type":"string"}}}}}), &["action"]),
    ];

    if !readonly {
        out.extend([
            schema("browser_navigate", "在右侧面板内置浏览器打开网址，或 action=back/forward/reload。",
                json!({"url":{"type":"string"},"action":{"type":"string","enum":["back","forward","reload"]},"new_tab":{"type":"boolean"},"tab_id":tab_p,"wait_until":{"type":"string","enum":["load","domcontentloaded","commit"]}}), &[]),
            schema("browser_click", "点击页面元素：优先用 ref（含跨域 iframe 的 cf_N）；也可用 selector、text 或坐标 x/y。默认走极速 DOM 变化回执，遇报错/无变化/跨域 iframe 时自动附带紧凑截图，也可显式传 screenshot=true。",
                json!({"ref":ref_p,"selector":sel_p,"text":txt_p,"x":x_p,"y":y_p,"button":{"type":"string","enum":["left","right","middle"]},"click_count":{"type":"integer"},"modifiers":{"type":"array","items":{"type":"string","enum":["Control","Shift","Alt","Meta"]}},"force":{"type":"boolean"},"on_dialog":dlg_p,"screenshot":shot_p}), &[]),
            schema("browser_type", "向输入框/富文本输入文字（默认先清空），可回车提交或 blur=true 失焦触发重算；默认返回当前值与 DOM 变化摘要。",
                json!({"text":{"type":"string"},"ref":ref_p,"selector":sel_p,"clear":{"type":"boolean"},"submit":{"type":"boolean"},"press_enter":{"type":"boolean"},"blur":{"type":"boolean","description":"输入后触发 change+blur 失焦（适合金额/数量等需失焦重算的字段）"},"clear_before":{"type":"boolean"},"screenshot":shot_p}), &["text"]),
            schema("browser_press", "在页面中按键或组合键（Enter、Tab、Escape、Control+A 等）；默认返回 DOM 变化摘要，无变化或报错自动附带紧凑截图。",
                json!({"keys":{"type":"string"},"repeat":{"type":"integer"},"ref":ref_p,"on_dialog":dlg_p,"screenshot":shot_p}), &["keys"]),
            schema("browser_drag", "从一个元素或坐标拖拽到另一个元素或坐标。",
                json!({"from_ref":ref_p,"from_selector":sel_p,"from_x":x_p,"from_y":y_p,"to_ref":ref_p,"to_selector":sel_p,"to_x":x_p,"to_y":y_p}), &[]),
            schema("browser_fill", "直接设置表单控件的值并触发 input/change（数字框默认失焦重算），支持 fields 一次填写多项。",
                json!({"fields":{"type":"array","items":{"type":"object","properties":{"ref":{"type":"string"},"selector":{"type":"string"},"text":{"type":"string"},"value":{},"blur":{"type":"boolean"}}}},"ref":ref_p,"selector":sel_p,"text":txt_p,"value":{},"blur":{"type":"boolean"}}), &[]),
            schema("browser_clipboard", "页面内 copy/cut/paste/select_all（默认用 AI 剪贴板）。",
                json!({"action":{"type":"string","enum":["copy","cut","paste","select_all"]},"ref":ref_p,"selector":sel_p,"text":{"type":"string"},"system":{"type":"boolean"}}), &["action"]),
            schema("browser_evaluate", "在当前页面执行 JavaScript 并返回可序列化结果。",
                json!({"script":{"type":"string"}}), &["script"]),
            schema("browser_batch","同一页的确定性步骤一次派发，遇到页面跳转、用户接管、断言失败立即停止。wait_click 等待并点击唯一目标；assert_url 校验完整网址。默认返回增量快照，勿重放已成功的步骤。",
                json!({"actions":{"type":"array","minItems":1,"maxItems":20,"items":{"type":"object","required":["action"],
                "properties":{"action":{"type":"string","enum":["click","hover","type","fill","press","scroll","wait","wait_selector","wait_text","wait_click","assert_url","assert_text","navigate","snapshot","screenshot","get_text","drag","tabs","evaluate","clipboard"]},
                "ref":ref_p,"selector":sel_p,"text":{"type":"string"},"text_query":txt_p,"value":{},"fields":{"type":"array","items":{"type":"object"}},
                "keys":{"type":"string"},"url":{"type":"string"},"direction":{"type":"string"},"amount":{"type":"number"},"to":{"type":"string"},
                "ms":{"type":"integer"},"timeout_ms":{"type":"integer"},"submit":{"type":"boolean"},"clear":{"type":"boolean"}}}},
                "then":{"type":"string","enum":["screenshot","snapshot","snapshot_diff"]},"screenshot":{"type":"boolean"}}), &["actions"]),
        ]);
    }
    out
}
