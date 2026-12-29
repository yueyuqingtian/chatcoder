"""全局设置请求和返回的字段定义。"""
from pydantic import BaseModel, Field

from app.orchestration.context_sanitizer import DEFAULT_CONTEXT_SANITIZE_KEYWORDS


# ── v1.0: 全局设置(记忆开关 + 全局规则) ──

class GlobalSettingsOut(BaseModel):
    memory_enabled: bool = True
    global_rules: str = ""
    # plan-278-1391: 上下文压缩触发阈值（占模型窗口比例）。默认 0.90，可配置范围 0.50~0.95。
    auto_compact_threshold_ratio: float = 0.90
    # plan-20261124-context-sanitize：上下文脱敏开关、当前生效关键词与只读默认词表
    context_sanitize_enabled: bool = True
    context_sanitize_keywords: list[str] = Field(
        default_factory=lambda: list(DEFAULT_CONTEXT_SANITIZE_KEYWORDS)
    )
    default_context_sanitize_keywords: list[str] = Field(
        default_factory=lambda: list(DEFAULT_CONTEXT_SANITIZE_KEYWORDS)
    )
    language: str = "zh"
    # v1.0: Agent/安全配置
    # plan-75-332：auto_approve_tools / force_approval_tools / sandbox_mode /
    # plan_mode_allow_outside_access / auto_approve_outside_read 均已**废弃**——
    # 是否放行统一由「执行模式 × 权限模式」裁决（见 orchestration/approval_policy.py）。
    # 字段保留仅为兼容旧配置文件回读（不做物理删除），前端不再展示。
    auto_approve_tools: bool = False
    force_approval_tools: str = "terminal_exec,ci_run,browser_navigate,browser_click,browser_type"
    # v2.2 (对齐 zcode 3.15/3.18): 常规面板补项
    terminal_shell: str = "auto"  # auto/pwsh/powershell/cmd/git-bash
    terminal_font: str = ""  # 留空继承系统终端字体
    http_proxy: str = ""
    enhanced_search: bool = True  # ripgrep 增强搜索
    # 只读：增强搜索实际使用的 rg 来源（bundled 随包内置 / path 系统 PATH / none 未找到，回落纯 Python 搜索）
    ripgrep_source: str = "none"
    show_todos: bool = True  # 消息流显示 todos 卡片
    # plan-156-619 S2：消息区搜索入口按钮（左上角）。默认关闭；关闭只隐藏入口，Ctrl+F 仍可唤起
    show_message_search: bool = False
    # 任务完成系统通知（仅桌面版）：always 始终开启 / unfocused 仅窗口未聚焦时（默认）/ off 关闭
    task_notify_mode: str = "unfocused"
    # plan-20261120-queue-message-mode：任务执行中新消息处理方式（queue 排队入列 / immediate 直接发送）
    queue_message_mode: str = "queue"
    # v3.0 (plan-88): 计划模式允许访问工作区外路径
    plan_mode_allow_outside_access: bool = False
    # v32 (plan-89): 沙箱模式（三态：workspace-write / read-only / danger-full-access）
    sandbox_mode: str = "workspace-write"
    # v36 (plan-321-1600 R2): 工作目录外读取自动审批（开启后不再弹审批卡）
    auto_approve_outside_read: bool = False
    # v36 (plan-321-1600 R3): ta3 额度自动透支（报错时查额度，日额度>=100% 自动透支一次）
    auto_overdraft_on_quota_exceeded: bool = False
    # v46: ta3 额度自动重置（报错时查额度，窗口用尽则自动提交重置；日窗走透支）
    auto_reset_on_quota_exceeded: bool = False
    agent_tool_temperature: float = 0.3
    agent_text_temperature: float = 0.7
    agent_max_output_tokens: int = 0
    # v45: 异常自动重试策略（任何报错都按此重试，穷尽后才停止并显示报错）
    # 间隔标签序列：每个间隔即一次重试（个数即次数），逗号分隔，默认 10,20,30 = 3 次；空串 = 不重试
    agent_retry_intervals: str = "10,20,30"
    # 浏览器自动化开关与无头模式
    browser_enabled: bool = True
    browser_headless: bool = True
    # 下一步建议卡开关（默认关闭，见 config.suggestion_enabled）
    suggestion_enabled: bool = False
    # plan-693-2868 §7 P5 第 8 条：社区仓库地址（owner/repo，留空即关闭社区、隐藏入口）。
    # 与 settings 里的其它项一样「修改即保存」；服务端 community_service.repo() 直接读这份配置。
    community_repo: str = ""
    # plan-334-1661: 电脑操控（内核常驻的内置工具集，不作为 MCP 注册）
    # 注意：这些字段必须同时出现在 Out 与 In 两个模型里——只加 In 会导致
    # _global_settings_out 传入的 kwarg 被 pydantic 静默丢弃，前端表现为"改了不保存"。
    desktop_enabled: bool = True
    desktop_plain_ops_enabled: bool = True
    desktop_require_foreground: bool = True
    desktop_screenshot_quality: int = 100
    desktop_screenshot_max_dim: int = 0
    desktop_recipe_enabled: bool = True
    # plan-20261019-desktop-targeting：坐标口径 auto / pixel / norm1000
    desktop_coord_mode: str = "auto"
    # plan-474-2105: 单会话并发上限（设置中心「子代理」面板可配，运行时立即生效）
    # plan-474-2105: 单会话并发上限（子代理，1~30）
    max_concurrent_subagents: int = 4
    # plan-156-619 S4d：子会话默认模型 / 思考深度（0 / 空 = 跟随主代理）。
    # 工具范围与执行模式由主代理在创建时决定，设置里只保留这两项可调项。
    subagent_model_id: int = 0
    subagent_reasoning_effort: str = ""
    # plan-156-619 S4e：子代理开关（plan-20261020-subsession-switch 起只管子代理）
    subagent_explore_enabled: bool = True
    subagent_execute_enabled: bool = True
    subagent_enabled: bool = True
    # plan-549-2281：subsession_enabled / operator_subsession_enabled 已删除——子会话下线，
    # GUI 操作改由子代理承担。
    # plan-549-2281：operator_reasoning_effort 改名 operator_subagent_effort（旧键一次性迁移）。
    operator_subagent_effort: str = "lowest"
    # 「操控子代理」开关（原 operator_subsession_enabled 的等价物）
    operator_subagent_enabled: bool = True
    # plan-156-619 S7：工具卡栏目全局默认展开策略（true = 默认全展开）
    tool_card_sections_expanded: bool = True
    # plan-20261019-toolcard-v2：工具卡默认形态与逐栏默认展开
    tool_card_default_form: str = "capsule"
    tool_card_section_defaults: dict[str, bool] = {}
    # plan-75-332: 审批卡「解释」专用模型 / 思考深度（0/空 = 跟随会话）
    approval_explain_model_id: int = 0
    approval_explain_reasoning_effort: str = ""
    # 工作流运行时（设置 → 工作流）：并发上限 0 = 不限
    workflow_enabled: bool = True
    workflow_max_concurrent_global: int = 3
    workflow_max_concurrent_per_session: int = 2
    workflow_max_parallel_nodes_per_flow: int = 2
    workflow_default_max_rework: int = 2
    workflow_token_budget_per_run: int = 0
    workflow_confirm_before_start: bool = True
    workflow_auto_resume_on_network: bool = False
    workflow_composition_mode: str = "runtime"
    workflow_hot_files: str = ""
    workflow_require_checks: bool = True
    workflow_rework_confirm: bool = True
    workflow_conflict_policy: str = "queue"
    workflow_auto_merge: bool = True
    workflow_isolation_default: str = "shared"
    # plan-20261213-collab-overhaul：协作模式设置
    collab_default_mode: str = "relay"
    collab_handoff_rounds: int = 4
    collab_handoff_max_chars: int = 8000
    collab_handoff_include_tools: bool = True
    collab_system_prompt: str = ""
    collab_codex_sandbox: str = "workspace-write"
    collab_codex_approval: str = "on-request"
    collab_codex_path: str = ""
    collab_agy_mode: str = "auto"
    collab_agy_skip_permissions: bool = False
    collab_agy_sandbox: bool = False
    collab_agy_path: str = ""
    collab_chatcoder_approval: str = "ask"
    collab_member_timeout_sec: int = 900
    collab_auto_expand_tools: bool = False
    collab_auto_expand_thinking: bool = False
    collab_show_context_bar: bool = True


class GlobalSettingsIn(BaseModel):
    memory_enabled: bool | None = None
    global_rules: str | None = None
    # plan-278-1391: 压缩触发阈值比例（0.50~0.95）
    auto_compact_threshold_ratio: float | None = None
    # plan-20261124-context-sanitize：上下文脱敏开关与自定义关键词列表（传 null 恢复默认）
    context_sanitize_enabled: bool | None = None
    context_sanitize_keywords: list[str] | None = None
    language: str | None = None
    # v1.0: Agent/安全配置
    auto_approve_tools: bool | None = None
    force_approval_tools: str | None = None
    # v2.2 (对齐 zcode 3.15/3.18): 常规面板补项
    terminal_shell: str | None = None
    terminal_font: str | None = None
    http_proxy: str | None = None
    enhanced_search: bool | None = None
    show_todos: bool | None = None
    show_message_search: bool | None = None
    # 任务完成系统通知档位（always / unfocused / off）
    task_notify_mode: str | None = None
    # plan-20261120-queue-message-mode：队列消息处理方式（queue / immediate）
    queue_message_mode: str | None = None
    plan_mode_allow_outside_access: bool | None = None
    sandbox_mode: str | None = None
    # v36 (plan-321-1600 R2): 工作目录外读取自动审批
    auto_approve_outside_read: bool | None = None
    # v36 (plan-321-1600 R3): ta3 额度自动透支
    auto_overdraft_on_quota_exceeded: bool | None = None
    # v46: ta3 额度自动重置
    auto_reset_on_quota_exceeded: bool | None = None
    agent_tool_temperature: float | None = None
    agent_text_temperature: float | None = None
    agent_max_output_tokens: int | None = None
    # v45: 异常自动重试策略（间隔标签序列）
    agent_retry_intervals: str | None = None
    browser_enabled: bool | None = None
    browser_headless: bool | None = None
    suggestion_enabled: bool | None = None
    # plan-693-2868 §7 P5 第 8 条：社区仓库地址（owner/repo；空串 = 关闭社区）
    community_repo: str | None = None
    # plan-334-1661: 电脑操控（集中一处，_global_settings_out 与 PUT 都读这里）
    desktop_enabled: bool | None = None
    desktop_plain_ops_enabled: bool | None = None
    desktop_require_foreground: bool | None = None
    desktop_screenshot_quality: int | None = None
    desktop_screenshot_max_dim: int | None = None
    desktop_recipe_enabled: bool | None = None
    desktop_coord_mode: str | None = None
    # plan-474-2105: 单会话并发上限
    max_concurrent_subagents: int | None = None
    # plan-549-2281：max_subsessions_per_parent 已删除
    # plan-156-619 S4d：子会话默认模型 / 思考深度
    subagent_model_id: int | None = None
    subagent_reasoning_effort: str | None = None
    # plan-156-619 S4e：子代理开关（plan-20261020-subsession-switch 起只管子代理）
    subagent_explore_enabled: bool | None = None
    subagent_execute_enabled: bool | None = None
    subagent_enabled: bool | None = None
    # plan-549-2281：subsession_enabled / operator_subsession_enabled 已删除；
    # 操控思考深度改名 operator_subagent_effort。
    operator_subagent_effort: str | None = None
    # 「操控子代理」开关（原 operator_subsession_enabled 的等价物）
    operator_subagent_enabled: bool | None = None
    # plan-156-619 S7：工具卡栏目全局默认展开策略
    tool_card_sections_expanded: bool | None = None
    # plan-20261019-toolcard-v2：工具卡默认形态与逐栏默认展开
    tool_card_default_form: str | None = None
    tool_card_section_defaults: dict[str, bool] | None = None
    # plan-75-332: 审批卡「解释」专用模型 / 思考深度（0/空 = 跟随会话）
    approval_explain_model_id: int | None = None
    approval_explain_reasoning_effort: str | None = None
    # 工作流运行时
    workflow_enabled: bool | None = None
    workflow_max_concurrent_global: int | None = None
    workflow_max_concurrent_per_session: int | None = None
    workflow_max_parallel_nodes_per_flow: int | None = None
    workflow_default_max_rework: int | None = None
    workflow_token_budget_per_run: int | None = None
    workflow_confirm_before_start: bool | None = None
    workflow_auto_resume_on_network: bool | None = None
    workflow_composition_mode: str | None = None
    workflow_hot_files: str | None = None
    workflow_require_checks: bool | None = None
    workflow_rework_confirm: bool | None = None
    workflow_conflict_policy: str | None = None
    workflow_auto_merge: bool | None = None
    workflow_isolation_default: str | None = None
    # plan-20261213-collab-overhaul：协作模式设置
    collab_default_mode: str | None = None
    collab_handoff_rounds: int | None = None
    collab_handoff_max_chars: int | None = None
    collab_handoff_include_tools: bool | None = None
    collab_system_prompt: str | None = None
    collab_codex_sandbox: str | None = None
    collab_codex_approval: str | None = None
    collab_codex_path: str | None = None
    collab_agy_mode: str | None = None
    collab_agy_skip_permissions: bool | None = None
    collab_agy_sandbox: bool | None = None
    collab_agy_path: str | None = None
    collab_chatcoder_approval: str | None = None
    collab_member_timeout_sec: int | None = None
    collab_auto_expand_tools: bool | None = None
    collab_auto_expand_thinking: bool | None = None
    collab_show_context_bar: bool | None = None
