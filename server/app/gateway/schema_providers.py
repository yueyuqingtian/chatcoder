"""供应商和模型管理的请求与响应。"""
from pydantic import BaseModel


# ── 模型（沿用现有字段）──
class ModelCreate(BaseModel):
    name: str
    provider: str | None = None
    provider_id: int | None = None
    base_url: str | None = None
    intelligence_level: int = 2
    context_window: int | None = None
    source_type: str = "byok"
    is_active: bool = True
    is_multimodal: bool = False
    api_format: str = "openai"
    api_key: str | None = None
    reasoning_efforts: list[str] | None = None


class ModelUpdate(BaseModel):
    name: str | None = None
    provider: str | None = None
    provider_id: int | None = None
    base_url: str | None = None
    intelligence_level: int | None = None
    context_window: int | None = None
    is_active: bool | None = None
    is_multimodal: bool | None = None
    api_format: str | None = None
    api_key: str | None = None
    reasoning_efforts: list[str] | None = None


class ModelOut(BaseModel):
    id: int
    name: str
    provider: str | None = None
    provider_id: int | None = None
    provider_name: str | None = None
    base_url: str | None = None
    intelligence_level: int = 2
    context_window: int | None = None
    source_type: str = "byok"
    is_active: bool = True
    is_multimodal: bool = False
    api_format: str = "openai"
    has_api_key: bool = False
    reasoning_efforts: list[str] = []
    # plan-248-1258 M2.4: 所属供应商启用状态（false 时前端选择器需过滤；
    # 供应商被禁用但模型仍 active 时，输入框选择器不应再显示其模型）
    provider_active: bool = True
    # plan-89-386: 所属供应商的排序位（全局模型选择器按「设置-模型管理」的顺序展示供应商）
    provider_sort_order: int = 0
    # ── trae 供应商扩展（源自 trae_meta）──
    trae_max_context: int | None = None        # max 档上下文（如 1000000 = 1M）
    trae_consumption_rate: float | None = None  # 积分消耗倍率（max 档更快）
    trae_available: bool = False               # TRAE 客户端实际可用
    trae_thinking: bool = False                # 支持思考档位


# ── 供应商（v16）──
class ProviderCreate(BaseModel):
    ta3_alt_base_urls: list[str] | None = None
    name: str
    base_url: str | None = None
    api_key: str | None = None
    api_format: str = "openai"
    is_active: bool = True
    # plan-248-1258 M2.3: 供应商级代理
    proxy_mode: str = "inherit"
    proxy_url: str | None = None
    # plan-271-1364: 凭据取用策略（sticky | round_robin）
    credential_strategy: str = "sticky"


class ProviderUpdate(BaseModel):
    ta3_alt_base_urls: list[str] | None = None
    name: str | None = None
    base_url: str | None = None
    api_key: str | None = None  # 传空字符串 = 清除
    api_format: str | None = None
    is_active: bool | None = None
    proxy_mode: str | None = None
    proxy_url: str | None = None
    # plan-271-1364: 凭据取用策略（sticky | round_robin）
    credential_strategy: str | None = None


class ProviderReorder(BaseModel):
    """plan-41-225: 供应商拖拽排序提交（数组下标即目标顺序）。"""
    ids: list[int]


class ProviderCredentialOut(BaseModel):
    """plan-248-1258 M2.2: 供应商凭据（多 Key/多账号）输出。"""
    id: int
    provider_id: int
    label: str | None = None
    has_api_key: bool = False
    # 掩码后的 key 预览（如 sk-…abcd），供 UI 展示而不泄漏完整 key
    api_key_preview: str | None = None
    token_ref: str | None = None
    priority: int = 0
    is_active: bool = True
    status: str = "ok"
    last_error: str | None = None
    cooldown_until: str | None = None
    last_ok_at: str | None = None
    credits: float | None = None
    extra: dict | None = None
    # plan-20261020-retry-cred-perf：当前会被优先取用的凭据（模型页「当前使用」徽标）
    preferred: bool = False
    # 处于失败暂缓窗口内（模型页展示为「暂缓使用」，窗口到期自动恢复）
    demoted: bool = False


class ProviderCredentialCreate(BaseModel):
    label: str | None = None
    api_key: str | None = None
    token_ref: str | None = None
    priority: int | None = None
    is_active: bool = True
    extra: dict | None = None


class ProviderCredentialUpdate(BaseModel):
    label: str | None = None
    api_key: str | None = None  # 传空字符串 = 清除
    priority: int | None = None
    is_active: bool | None = None
    extra: dict | None = None


class CredentialRevealOut(BaseModel):
    """用于设置页安全查看明文密钥与复制。"""
    api_key: str | None = None


class ProviderProxyTestOut(BaseModel):
    ok: bool
    latency_ms: int = 0
    proxy: str | None = None
    error: str | None = None


class ProviderOut(BaseModel):
    ta3_alt_base_urls: list[str] = []
    ta3_resolved_base_url: str | None = None
    id: int
    name: str
    base_url: str | None = None
    api_format: str = "openai"
    is_active: bool = True
    has_api_key: bool = False
    model_count: int = 0
    # v23: ta3 供应商登录态
    auth_status: str | None = None
    account_label: str | None = None
    created_at: str | None = None
    # plan-248-1258 M2.3: 供应商级代理
    proxy_mode: str = "inherit"
    proxy_url: str | None = None
    # plan-248-1258 M2.2: 凭据数量（多 Key/多账号）
    credential_count: int = 0
    active_credential_count: int = 0
    # plan-271-1364: 凭据取用策略（sticky=粘性优先 | round_robin=按优先级轮转）
    credential_strategy: str = "sticky"
    # plan-41-225: 供应商排序位（前端拖拽排序依据）
    sort_order: int = 0
    # 方案 antigravity：档位/项目/认证方式常显（从 auth 行读，仅 antigravity 有值）
    antigravity_tier: str | None = None
    antigravity_project: str | None = None
    antigravity_auth_kind: str | None = None


# ── ta3 登录/同步（v23）──
class Ta3LoginStartOut(BaseModel):
    status: str
    authorize_url: str | None = None
    state: str | None = None
    port: int | None = None
    expires_in: int | None = None


class Ta3LoginStatusOut(BaseModel):
    status: str  # pending | logged_in | failed
    account: dict | None = None
    error: str | None = None


class Ta3SyncOut(BaseModel):
    synced: int
    models: list[dict]


# ── kiro（AWS Kiro）登录/同步（v26）──
class KiroLoginStartOut(BaseModel):
    status: str  # logged_in | failed
    account: dict | None = None
    region: str | None = None
    error: str | None = None


class KiroLoginStatusOut(BaseModel):
    status: str  # pending | logged_in | failed
    account: dict | None = None
    region: str | None = None
    error: str | None = None


class KiroSyncOut(BaseModel):
    synced: int
    models: list[dict]


# ── antigravity（Google Antigravity）登录/同步（方案 §6）──
class AntigravityLoginImportOut(BaseModel):
    ok: bool = True
    account: str | None = None
    project: str | None = None
    tier: str | None = None
    error: str | None = None


class AntigravityLoginStartOut(BaseModel):
    ok: bool = True
    auth_url: str | None = None
    state: str | None = None
    error: str | None = None


class AntigravityLoginStatusOut(BaseModel):
    status: str  # idle | pending | success | failed | cancelled
    message: str | None = None
    account: str | None = None


class AntigravitySyncOut(BaseModel):
    ok: bool = True
    added: int = 0
    total: int = 0
    error: str | None = None


class AntigravityQuotaBucketOut(BaseModel):
    bucket_id: str = ""
    display_name: str = ""
    window: str = ""
    reset_time: str | None = None
    description: str | None = None
    # 剩余百分比（0-100，一位小数）；网关未给时为 None
    remaining_percent: float | None = None


class AntigravityQuotaGroupOut(BaseModel):
    display_name: str = ""
    description: str | None = None
    buckets: list[AntigravityQuotaBucketOut] = []


class AntigravityQuotaModelOut(BaseModel):
    model_id: str
    token_type: str = ""
    reset_time: str | None = None
    remaining_percent: float | None = None


class AntigravityQuotaPoolOut(BaseModel):
    name: str = ""
    pool: str = ""
    used_percent: float | None = None
    remaining_percent: float | None = None
    reset_time: str | None = None
    aside: bool = True
    span_seconds: int | None = None


class AntigravityQuotaModelWindowOut(BaseModel):
    name: str = ""
    model_id: str = ""
    vendor: str = ""
    used_percent: float | None = None
    remaining_percent: float | None = None
    reset_time: str | None = None
    pool: str = ""
    span_seconds: int | None = None


class AntigravityQuotaOut(BaseModel):
    ok: bool = True
    summary: dict | None = None
    models: list[AntigravityQuotaModelOut] = []
    pools: list[AntigravityQuotaPoolOut] = []
    model_windows: list[AntigravityQuotaModelWindowOut] = []
    project: str | None = None
    tier: str | None = None
    account: str | None = None
    error: str | None = None


# ── workbuddy（腾讯 CodeBuddy/WorkBuddy）登录/同步（v24）──
class WorkBuddyLoginStartOut(BaseModel):
    status: str  # pending | logged_in
    auth_url: str | None = None
    state: str | None = None
    expires_in: int | None = None
    account: dict | None = None
    # plan-271-1364: 多账号——登录成功后回传新建的账号凭据 id 与显示名
    credential_id: int | None = None
    account_label: str | None = None


class WorkBuddyLoginStatusOut(BaseModel):
    status: str  # pending | logged_in | failed
    account: dict | None = None
    error: str | None = None
    # plan-271-1364: 多账号——供前端定位刚登录的账号
    credential_id: int | None = None
    account_label: str | None = None


class WorkBuddySyncOut(BaseModel):
    synced: int
    models: list[dict]


# ── TRAE SOLO CN 登录/同步（v25）──
class TraeLoginStartOut(BaseModel):
    status: str  # pending | logged_in | failed
    authorize_url: str | None = None
    state: str | None = None
    port: int | None = None
    expires_in: int | None = None


class TraeLoginStatusOut(BaseModel):
    status: str  # pending | logged_in | failed
    account: dict | None = None
    error: str | None = None


class TraeSyncOut(BaseModel):
    synced: int
    models: list[dict]


class ScannedModel(BaseModel):
    """供应商扫描到的模型条目。"""
    id: str
    context_window: int | None = None
    owned_by: str | None = None


class ProviderScanOut(BaseModel):
    models: list[ScannedModel]


class ProviderModelItem(BaseModel):
    """批量保存时单个模型的配置。"""
    name: str
    is_active: bool = True
    context_window: int | None = None
    is_multimodal: bool = False
    reasoning_efforts: list[str] | None = None


class ProviderModelsBulkIn(BaseModel):
    models: list[ProviderModelItem]


class ProviderModelsBatchUpdateIn(BaseModel):
    """plan-20261123-ux-fixes：批量修改供应商下多个模型的配置（未传字段保持各模型原值）。"""
    model_ids: list[int]
    is_active: bool | None = None
    is_multimodal: bool | None = None
    context_window: int | None = None
    reasoning_efforts: list[str] | None = None


class ProviderModelsBatchDeleteIn(BaseModel):
    """plan-20261123-ux-fixes：批量删除供应商下多个模型。"""
    model_ids: list[int]
