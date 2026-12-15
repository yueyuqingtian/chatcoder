"""Provider 注册表:统一获取各来源的 Provider 实例。

v0.3:
- get_default_provider:服务端默认模型(持服务端密钥)。
- get_provider_for_model:按 model_id 查 Model 表构造 Provider。
  system_default → 用 settings 密钥构造;byok → 返回 None(服务端无密钥)。
- get_provider_for_agent:按 agent.model_id 路由,无绑定则回落默认。
v1.0:
- 支持 api_format 字段选择 provider(openai / anthropic)。
"""
from functools import lru_cache
from typing import TYPE_CHECKING

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.base import ModelProvider
from app.models.providers.openai_compatible import OpenAICompatibleProvider

if TYPE_CHECKING:
    from app.persistence.models.agent import Agent
    from app.persistence.models.model_reg import Model


_TA3_DISPATCH_SEGMENT = "/ai/dispatch/"


def _resolve_ta3_base_url(model, provider, meta: dict | None) -> str:
    """解析 ta3 的 LLM 网关地址（模型级 dispatch 路径）。

    URL 到底怎么存的（对齐参考项目 modelClient.ts getApiBase/getChatCompletionsEndpoint）：

    - Provider.base_url 存的是**站点根**，如 https://lc.yinhaiyun.com/newcoder——
      它只用于账号/OAuth/目录接口（/ai/continue/ide/*、/api/oauth/*）；
    - 模型行的 base_url 存的是**模型级请求基址**，由目录 list-assistants 下发的
      `apiBase` 写入，形如 https://lc.yinhaiyun.com/newcoder/ai/dispatch/v2
      （Anthropic 系模型存 apiBaseAnthropic = …/ai/dispatch/v2/anthropic）。
      请求 URL = 模型 base_url + `/chat/completions` 或 `/v1/messages`。

    用站点根去拼 /chat/completions 会打到…/newcoder/chat/completions → 404。

    这里做一层自愈：模型行缺失或存成站点根（历史脏数据/手工编辑）时，按站点根 +
    固定 dispatch 段补全，避免"库里的旧值"让修复失效。
    """
    root = (getattr(provider, "base_url", None) or "").rstrip("/")
    candidate = (getattr(model, "base_url", None) or "").rstrip("/")
    # plan-20261106-ta3-080：目录下发的自定义网关不要求包含固定 dispatch 路径。
    if candidate and candidate not in (root, root + "/v1"):
        return candidate
    base = candidate or root
    if not base:
        return candidate
    # 候选值不比站点根多出有效路径时，以站点根为准（如 …/newcoder、…/newcoder/v1）
    if root and base.startswith(root):
        base = root
    suffix = "/anthropic" if (meta or {}).get("anthropic") else ""
    return f"{base}{_TA3_DISPATCH_SEGMENT}v2{suffix}"


def _build_provider(
    api_key: str, base_url: str, model: str, api_format: str = "openai",
    meta: dict | None = None, provider=None, max_retries: int = 0,
) -> ModelProvider:
    """根据 api_format 构造对应的 Provider 实例。

    plan-248-1258 M2.3: 传入 Provider 行即可启用该供应商的代理配置
    （inherit/global/custom/direct，见 credential_service.resolve_proxy）。
    """
    api_format = (api_format or "openai").lower()
    from app.services.credential_service import (
        provider_client_kwargs, proxy_disabled, resolve_proxy,
    )

    proxy = resolve_proxy(provider) if provider is not None else None
    # plan-110-438 M3: ta3/anthropic/commandcode 同样按供应商代理配置注入
    # （此前仅 openai 兼容分支注入，其余格式忽略供应商自选代理）
    _client_kwargs = provider_client_kwargs(provider)
    # 仅当供应商确有代理语义时才注入（见 OpenAICompatibleProvider.__init__ 说明）
    _configured = bool(provider is not None and (
        (getattr(provider, "proxy_mode", None) or "inherit") != "inherit"
        or (getattr(provider, "proxy_url", None) or "").strip()
    ))
    if api_format == "ta3":
        from app.models.providers.ta3 import Ta3Provider

        return Ta3Provider(api_key=api_key, base_url=base_url, model=model, meta=meta or {},
                           client_kwargs=_client_kwargs)
    if api_format == "anthropic":
        from app.models.providers.anthropic import AnthropicProvider

        return AnthropicProvider(api_key=api_key, base_url=base_url, model=model,
                                 client_kwargs=_client_kwargs)
    if api_format == "commandcode":
        from app.models.providers.commandcode import CommandCodeProvider

        return CommandCodeProvider(api_key=api_key, base_url=base_url, model=model,
                                   client_kwargs=_client_kwargs)
    return OpenAICompatibleProvider(
        api_key=api_key, base_url=base_url, model=model,
        proxy=proxy, proxy_disabled=proxy_disabled(provider), proxy_configured=_configured,
        max_retries=max_retries,
    )


async def _build_trae_provider(
    db: AsyncSession, model: "Model | None", provider=None, credential=None,
) -> tuple["ModelProvider | None", str]:
    """构造 TraeProvider：token 实时取自 trae_auth 表（防过期），注入 401 刷新回调。

    对齐 workbuddy 模式：Model.api_key 为占位符（"__trae_session__"），
    真实 JWT 每次构造时从 trae_auth 动态加载；meta 携带设备指纹/账号信息
    供业务请求头使用（build_business_headers）。
    plan-248-1258 M2.2: 传入 credential 时取该凭据关联的账号（多账号）。
    """
    from app.auth.trae import session as trae_session
    from app.core.config import settings as _settings
    from app.models.providers.trae import TraeProvider
    from app.services.credential_service import provider_client_kwargs

    if model is None:
        return None, "trae_model_missing"
    if provider is None:
        if model.provider_id:
            from app.persistence.models.model_reg import Provider as _Provider

            provider = await db.get(_Provider, model.provider_id)
    provider_id = provider.id if provider is not None else model.provider_id
    if credential is not None:
        auth = await _load_auth_for_credential(db, "trae", provider_id, credential.id)
    else:
        auth = await trae_session.load_auth(db, provider_id)
    if auth is None or not auth.access_token:
        return None, "trae_login_required"

    agent_host = (
        (provider.base_url if provider is not None and provider.base_url else None)
        or _settings.trae_agent_endpoint
    ).rstrip("/")

    meta = dict(getattr(model, "trae_meta", None) or {})
    account = auth.account or {}
    meta.setdefault("region", account.get("region") or "cn")
    meta.setdefault("device_id", auth.device_id or "")
    meta.setdefault("machine_id", auth.machine_id or "")
    meta.setdefault("ide_version", _settings.trae_ide_version)
    meta.setdefault("app_id", _settings.trae_app_id)
    meta.setdefault("app_version_code", _settings.trae_app_version_code)
    user_info = {
        "user_id": account.get("user_id") or "",
        "name": account.get("name") or "",
        "token": auth.access_token,
        "region": account.get("region") or "cn",
        "scope": "marscode",
    }
    meta["user_info"] = user_info
    client_info = {
        "device_id": auth.device_id or "",
        "connect_session_id": f"trae-{provider_id}",
        "is_solo_mode": False,
    }
    meta["client_info"] = client_info
    common_params = {
        "device_id": auth.device_id or "",
        "machine_id": auth.machine_id or "",
        "region": (account.get("region") or "cn").upper(),
        "aiRegion": account.get("ai_region") or "CN",
        "quality": "stable",
        "app_version": _settings.trae_ide_version,
        "product_code": "SOLO_Lite",
    }
    meta["common_params"] = common_params

    async def _refresh() -> str | None:
        try:
            return await trae_session.refresh_session(
                db, provider_id, api_host=_settings.trae_account_endpoint,
                client_id=_settings.trae_client_id, ide_version=_settings.trae_ide_version)
        except trae_session.TraeAuthError:
            return None

    p = TraeProvider(
        api_key=auth.access_token,
        base_url=agent_host,
        model=model.name,
        meta=meta,
        refresh_token=_refresh,
        # plan-110-438 M3: 会话请求按该供应商的代理配置出网
        client_kwargs=provider_client_kwargs(provider),
    )
    return p, "trae_session"


async def _first_logged_in_antigravity_auth(db: AsyncSession, provider_id: int | None):
    """取该供应商下「首个已登录账号」的 antigravity auth 行。

    与 kiro 同因：多账号改造后 auth 行带 credential_id，仅按 provider 级查询
    会取不到登录态；此处按 id 顺序扫描兜底。
    """
    if not provider_id:
        return None, None
    from sqlalchemy import select

    from app.persistence.models.antigravity_auth import AntigravityAuth as _Auth

    res = await db.execute(
        select(_Auth).where(_Auth.provider_id == provider_id).order_by(_Auth.id.asc())
    )
    for row in res.scalars().all():
        if row.access_token:
            return row, getattr(row, "credential_id", None)
    return None, None


async def _build_antigravity_provider(
    db: AsyncSession, model: "Model | None", provider=None, credential=None,
) -> tuple["ModelProvider | None", str]:
    """构造 AntigravityProvider：token 实时取自 antigravity_auth 表（防过期）。

    方案 docs/plan-antigravity-provider-integration.md §5.2。
    Model.api_key 只是占位符（"__antigravity_session__"），真实 access_token
    每次构造时从 antigravity_auth 动态加载；project 从 auth 行取（登录时由
    loadCodeAssist 写入），Base URL 可覆盖网关地址（指向 sandbox 排障用）。
    """
    from app.auth.antigravity import session as ag_session
    from app.models.providers.antigravity import AntigravityProvider
    from app.services.credential_service import provider_client_kwargs

    if model is None:
        return None, "antigravity_model_missing"
    if provider is None:
        if model.provider_id:
            from app.persistence.models.model_reg import Provider as _Provider

            provider = await db.get(_Provider, model.provider_id)
    provider_id = provider.id if provider is not None else model.provider_id

    # API Key 通道（方案 §5.3）：凭据自带 api_key 时走 Gemini 原生接口，
    # 不依赖 antigravity_auth 登录态——这条通道只覆盖 Gemini 系模型。
    if credential is not None and (credential.api_key or "").strip():
        meta = dict(getattr(model, "antigravity_meta", None) or {})
        meta["auth_kind"] = "api_key"
        meta.pop("project", None)  # 原生接口不需要 project
        p = AntigravityProvider(
            api_key=credential.api_key.strip(),
            base_url=(provider.base_url if provider is not None else None) or "",
            model=model.name,
            meta=meta,
            client_kwargs=provider_client_kwargs(provider),
            auth_kind="api_key",
        )
        _attach_credential_meta(p, provider_id, credential.id)
        return p, "antigravity_api_key"

    resolved_cred_id: int | None = None
    if credential is not None:
        auth = await _load_auth_for_credential(db, "antigravity", provider_id, credential.id)
        resolved_cred_id = getattr(auth, "credential_id", None) if auth is not None else credential.id
    else:
        auth = await ag_session.load_auth(db, provider_id)
        if auth is None or not auth.access_token:
            auth, resolved_cred_id = await _first_logged_in_antigravity_auth(db, provider_id)
        else:
            resolved_cred_id = getattr(auth, "credential_id", None)
    if auth is None or not auth.access_token:
        return None, "antigravity_login_required"

    # 构造前确保令牌新鲜（access_token 约 1 小时）；刷新类失败 fail-open 沿用旧令牌，
    # 请求侧 401/403 兜底仍会再试一次，仅登录态缺失才判不可用。
    try:
        access_token = await ag_session.ensure_token(
            db, provider_id, provider, credential_id=resolved_cred_id,
        )
    except ag_session.AntigravityAuthError as e:
        if e.kind == "login_required":
            return None, "antigravity_login_required"
        access_token = auth.access_token

    meta = dict(getattr(model, "antigravity_meta", None) or {})
    meta["project"] = auth.project or ""
    meta["tier"] = auth.tier or ""
    meta["auth_kind"] = auth.auth_kind or "oauth"

    async def _refresh() -> str | None:
        try:
            return await ag_session.force_refresh(
                db, provider_id, provider, credential_id=resolved_cred_id,
            )
        except ag_session.AntigravityAuthError:
            return None

    p = AntigravityProvider(
        api_key=access_token,
        base_url=(provider.base_url if provider is not None else None) or "",
        model=model.name,
        meta=meta,
        refresh_token=_refresh,
        client_kwargs=provider_client_kwargs(provider),
    )
    if resolved_cred_id is not None:
        _attach_credential_meta(p, provider_id, resolved_cred_id)
    return p, "antigravity_session"


async def _first_logged_in_kiro_auth(db: AsyncSession, provider_id: int | None):
    """取该供应商下「首个已登录账号」的 kiro auth 行（含带 credential_id 的新式行）。

    与 workbuddy 同因：多账号改造后 auth 行带 credential_id，仅按 provider 级查询
    会取不到登录态；此处按 id 顺序扫描兜底。
    """
    if not provider_id:
        return None, None
    from sqlalchemy import select

    from app.persistence.models.kiro_auth import KiroAuth as _Auth

    res = await db.execute(
        select(_Auth).where(_Auth.provider_id == provider_id).order_by(_Auth.id.asc())
    )
    for row in res.scalars().all():
        if row.access_token:
            return row, getattr(row, "credential_id", None)
    return None, None


async def _build_kiro_provider(
    db: AsyncSession, model: "Model | None", provider=None, credential=None,
) -> tuple["ModelProvider | None", str]:
    """构造 KiroProvider：token 实时取自 kiro_auth 表（防过期），注入 401 强制刷新回调。

    kiro 模型的 Model.api_key 只是占位符（"__kiro_session__"），真实 accessToken
    每次构造时从 kiro_auth 动态加载；端点由 region 与供应商 base_url 覆盖推导，
    这正是「放开地区限制」的落点。
    """
    from app.auth.kiro import session as kiro_session
    from app.auth.kiro.token import DEFAULT_REGION
    from app.models.providers.kiro import KiroProvider
    from app.services.credential_service import provider_client_kwargs

    if model is None:
        return None, "kiro_model_missing"
    if provider is None:
        if model.provider_id:
            from app.persistence.models.model_reg import Provider as _Provider

            provider = await db.get(_Provider, model.provider_id)
    provider_id = provider.id if provider is not None else model.provider_id
    resolved_cred_id: int | None = None
    if credential is not None:
        auth = await _load_auth_for_credential(db, "kiro", provider_id, credential.id)
        resolved_cred_id = getattr(auth, "credential_id", None) if auth is not None else credential.id
    else:
        auth = await kiro_session.load_auth(db, provider_id)
        if auth is None or not auth.access_token:
            auth, resolved_cred_id = await _first_logged_in_kiro_auth(db, provider_id)
        else:
            resolved_cred_id = getattr(auth, "credential_id", None)
    if auth is None or not auth.access_token:
        return None, "kiro_login_required"

    # plan-116-458: 构造前确保令牌新鲜——此前直接使用库内 accessToken（有效期
    # 1 小时），过期后对话请求持续被上游以 403「The bearer token included in the
    # request is invalid」拒绝（用户实测：重新登录能用一会，之后又不行）。
    # ensure_token 未临期直接返回、临期带锁刷新；刷新类失败 fail-open 沿用旧
    # 令牌（请求侧 403 兜底仍会再试一次），仅登录态缺失才判不可用。
    try:
        access_token = await kiro_session.ensure_token(db, provider_id, provider)
    except kiro_session.KiroAuthError as e:
        if e.kind == "login_required":
            return None, "kiro_login_required"
        access_token = auth.access_token

    endpoints = kiro_session.endpoints_for(provider, auth)
    meta = dict(getattr(model, "kiro_meta", None) or {})
    meta["profile_arn"] = auth.profile_arn or ""
    meta["region"] = auth.region or DEFAULT_REGION
    meta["auth_method"] = auth.auth_method or "social"
    meta["client_id"] = str((auth.account or {}).get("clientId") or "")
    meta["model_id"] = str(meta.get("model_id") or model.name or "")

    async def _refresh() -> str | None:
        try:
            return await kiro_session.force_refresh(db, provider_id, provider)
        except kiro_session.KiroAuthError:
            return None

    p = KiroProvider(
        api_key=access_token,
        base_url=endpoints.chat,
        model=model.name,
        meta=meta,
        refresh_token=_refresh,
        client_kwargs=provider_client_kwargs(provider),
    )
    if resolved_cred_id is not None:
        _attach_credential_meta(p, provider_id, resolved_cred_id)
    return p, "kiro_session"


async def _first_logged_in_auth(db: AsyncSession, provider_id: int | None):
    """取该供应商下「首个已登录账号」的 workbuddy auth 行（含带 credential_id 的新式行）。

    plan-271-1364 回归修复：多账号改造后 `wb_session.load_auth(db, provider_id)`
    只匹配 `credential_id IS NULL` 的旧式行；而 workbuddy 模型在
    `get_provider_for_model` 中走「自带占位 api_key」分支（credential=None），
    迁移/登录后的 auth 行都带 credential_id，于是取不到登录态、模型被判不可用。
    此处先按凭据逐个查；凭据行缺失（迁移残留）时再直接扫描该供应商的 auth 行兜底。

    Returns:
        (auth_row, credential_id)；均无时返回 (None, None)。
    """
    if not provider_id:
        return None, None
    from app.auth.workbuddy import session as _wb_session
    from app.services import credential_service

    creds = await credential_service.list_credentials(db, provider_id)
    for c in creds:
        row = await _wb_session.load_auth(db, provider_id, c.id)
        if row is not None and row.access_token:
            return row, c.id

    # 兜底：凭据行缺失/未迁移完成时，直接找该供应商任一已登录 auth 行
    from sqlalchemy import select

    from app.persistence.models.workbuddy_auth import WorkBuddyAuth as _Auth

    res = await db.execute(
        select(_Auth).where(_Auth.provider_id == provider_id).order_by(_Auth.id.asc())
    )
    for row in res.scalars().all():
        if row.access_token:
            return row, getattr(row, "credential_id", None)
    return None, None


async def _build_workbuddy_provider(
    db: AsyncSession, model: "Model | None", provider=None, credential=None,
) -> tuple["ModelProvider | None", str]:
    """构造 WorkBuddyProvider：token 实时取自 auth 表（防过期），注入 401 刷新回调。

    workbuddy 模型的 Model.api_key 只是占位符（"__workbuddy_session__"），
    真实 accessToken 每次构造时从 workbuddy_auth 动态加载。
    plan-248-1258 M2.2: 传入 credential 时取该凭据关联的账号（多账号轮询）。
    """
    from app.auth.workbuddy import session as wb_session
    from app.models.providers.workbuddy import WorkBuddyProvider
    from app.services.credential_service import provider_client_kwargs

    if model is None:
        return None, "workbuddy_model_missing"
    if provider is None:
        if model.provider_id:
            from app.persistence.models.model_reg import Provider as _Provider

            provider = await db.get(_Provider, model.provider_id)
    provider_id = provider.id if provider is not None else model.provider_id
    resolved_cred_id: int | None = None
    if credential is not None:
        auth = await _load_auth_for_credential(db, "workbuddy", provider_id, credential.id)
        resolved_cred_id = getattr(auth, "credential_id", None) if auth is not None else credential.id
    else:
        # 先按旧式 provider 级行取；取不到再回落到「首个已登录账号」
        # （多账号后 auth 行都带 credential_id，只查旧式行会永远取不到登录态）
        auth = await wb_session.load_auth(db, provider_id)
        if auth is None or not auth.access_token:
            auth, resolved_cred_id = await _first_logged_in_auth(db, provider_id)
        else:
            resolved_cred_id = getattr(auth, "credential_id", None)
    if auth is None or not auth.access_token:
        return None, "workbuddy_login_required"

    endpoint = (
        (provider.base_url if provider is not None and provider.base_url else None)
        or getattr(settings, "workbuddy_endpoint", "https://copilot.tencent.com")
    ).rstrip("/")
    # v25: 网关 LLM 通道固定为 {endpoint}/v2（对齐 CLI resolveModelBaseURL 默认值）。
    # 请求 {endpoint}/chat/completions（无 /v2 前缀）会被 APISIX 302 重定向到别处。
    # 认证接口（auth/state、token/refresh 等）仍走 {endpoint}，不可复用带 /v2 的 base。
    api_base = f"{endpoint}/v2" if not endpoint.endswith("/v2") else endpoint
    meta = dict(getattr(model, "workbuddy_meta", None) or {})
    account = auth.account or {}
    meta.setdefault("account_uid", account.get("uid") or "")
    meta.setdefault("enterprise_id", account.get("enterpriseId") or "")

    async def _refresh() -> str | None:
        try:
            # 认证接口走 endpoint（不带 /v2，refresh_session 内部拼接 /v2/plugin/...）
            # plan-271-1364 M2.4: 按「token 实际所属的 auth 行」刷新——用 auth.credential_id
            # 而非传入凭据 id，因为 _load_auth_for_credential 可能回落到旧式 provider 级行；
            # 多账号下这样才不会用错账号的 refresh_token（修 D3）。
            refresh_cred_id = getattr(auth, "credential_id", None)
            return await wb_session.refresh_session(db, provider_id, endpoint, refresh_cred_id)
        except wb_session.WorkBuddyAuthError:
            return None

    p = WorkBuddyProvider(
        api_key=auth.access_token,
        base_url=api_base,
        model=model.name,
        meta=meta,
        refresh_token=_refresh,
        # plan-110-438 M3: 会话请求按该供应商的代理配置出网
        client_kwargs=provider_client_kwargs(provider),
    )
    # plan-271-1364 回归修复：占位 key 分支（credential=None）也要标记实际命中的凭据，
    # 否则 agent_loop 的失败上报/凭据轮询拿不到 credential_row_id，无法切换账号。
    if resolved_cred_id is not None:
        _attach_credential_meta(p, provider_id, resolved_cred_id)
    return p, "workbuddy_session"


def _attach_credential_meta(p: ModelProvider, provider_id: int | None, credential_id: int | None,
                            *, legacy: bool = False) -> None:
    """把 provider/credential 归属写到实例上，供 agent_loop 上报成功/失败（轮询用）。

    plan-20261020-retry-cred-perf：legacy=True 表示 ta3 —— 它继续走旧的粘性/轮转排序与
    mark_ok/mark_failed 上报；其余供应商走新的健康状态排序（rank_credentials）。
    """
    try:
        p.provider_row_id = provider_id  # type: ignore[attr-defined]
        p.credential_row_id = credential_id  # type: ignore[attr-defined]
        p.credential_legacy = bool(legacy)  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - 属性写入失败不影响主流程
        pass


async def _load_auth_for_credential(db: AsyncSession, api_format: str, provider_id: int,
                                    credential_id: int | None):
    """按凭据取 OAuth 登录态行（workbuddy/ta3/trae 多账号）。

    credential_id 为空时回落 provider 级（兼容旧单账号数据）。

    plan-271-1364：credential_id 给定时，若该凭据尚无 auth 行，会回落到
    `credential_id IS NULL` 的旧式 provider 级行——这是给「迁移前已登录、尚未
    重新登录」的旧安装用的兼容路径；注意该回落命中的是 provider 级账号，
    多账号并存后新账号都有各自 credential_id，不会再走这里。
    """
    from sqlalchemy import select

    if api_format == "workbuddy":
        from app.persistence.models.workbuddy_auth import WorkBuddyAuth as _Auth
    elif api_format == "ta3":
        from app.persistence.models.ta3_auth import Ta3Auth as _Auth
    elif api_format == "trae":
        from app.persistence.models.trae_auth import TraeAuth as _Auth
    elif api_format == "kiro":
        from app.persistence.models.kiro_auth import KiroAuth as _Auth
    elif api_format == "antigravity":
        from app.persistence.models.antigravity_auth import AntigravityAuth as _Auth
    else:
        return None
    stmt = select(_Auth).where(_Auth.provider_id == provider_id)
    if credential_id is not None:
        stmt = stmt.where(_Auth.credential_id == credential_id)
    else:
        stmt = stmt.where(_Auth.credential_id.is_(None))
    res = await db.execute(stmt)
    row = res.scalars().first()
    if row is None and credential_id is not None:
        # 兼容旧安装：provider_credentials 已创建，但旧 auth 行还没有 credential_id。
        legacy_stmt = select(_Auth).where(
            _Auth.provider_id == provider_id,
            _Auth.credential_id.is_(None),
        )
        legacy_res = await db.execute(legacy_stmt)
        row = legacy_res.scalars().first()
    return row


async def _pick_credential(db: AsyncSession, provider, exclude: set[int] | None = None,
                           db_provider_id: int | None = None):
    """按取用策略选取可用凭据，返回 (credential | None, api_key | None)。

    - API Key 供应商：直接取凭据的 api_key；
    - OAuth 供应商（workbuddy/ta3/trae）：以凭据关联的 auth 行 access_token 作为 key；
    - 无凭据记录时回落 provider.api_key（兼容未迁移/新建未配凭据的情况）。

    plan-271-1364 M3.1: 顺序由 provider.credential_strategy 决定——
    sticky（默认）粘性优先；round_robin 严格按 priority 轮转，并推进进程内游标
    （展示/计数路径不调用本函数，因此游标不会被无谓推进）。
    """
    from app.services import credential_service

    exclude = exclude or set()
    pid = db_provider_id or provider.id
    creds = await credential_service.list_credentials(db, pid)
    candidates = [c for c in creds if c.id not in exclude]
    strategy = getattr(provider, "credential_strategy", None) or "sticky"
    fmt = (provider.api_format or "openai").lower()
    if fmt == "ta3":
        # ta3 保持现状：旧的粘性/轮转排序与冷却硬过滤（既有单测与线上行为不变）
        avail = credential_service.available_credentials(
            candidates, strategy=strategy, provider_id=pid, rotate=True,
        )
        # v47 修复：额度耗尽会让凭据进入冷却，而这里是**硬过滤**——全部凭据都在冷却时
        # avail 为空，上层直接返回 provider_credential_unavailable，请求根本没发出去
        # （用户反馈：kimi-k3 这类高消耗模型打满日额度后，刷新额度也没用，一发送就秒报错）。
        # 冷却只是"暂缓"，不应当成"永久不可用"：只剩冷却行时按既有尝试序照常取第一条，
        # 让远端来判定是否真的没有额度；真正的失败会再次上报，不会卡死在本地。
        # 用 order_credentials 而非 rank_credentials：前者不创建进程内健康状态，
        # ta3 继续沿用自己那套"粘性/优先级"语义，不引入新的记账副作用。
        # plan-20261126-credential-retry：先排除已试凭据，避免它们挡住冷却中的备用账号。
        if not avail:
            _enabled = [c for c in candidates if getattr(c, "is_active", True)]
            if _enabled:
                avail = credential_service.order_credentials(
                    _enabled, strategy=strategy, rotate=False, provider_id=pid,
                )
    else:
        # 非 ta3：健康排序——暂缓者只排到队尾、不做硬过滤，也不再推进轮转游标
        avail = credential_service.rank_credentials(candidates, strategy=strategy)
    for c in avail:
        if c.api_key:
            return c, c.api_key
        if fmt in ("workbuddy", "ta3", "trae", "kiro", "antigravity"):
            auth = await _load_auth_for_credential(db, fmt, provider.id, c.id)
            if auth is not None and getattr(auth, "access_token", None):
                return c, auth.access_token
    if not creds and provider.api_key:
        # 尚未迁移出凭据：退回旧单 key 行为
        return None, provider.api_key
    return None, None


class ModelRegistry:
    """根据模型来源与配置构造 Provider。"""

    def get_default_provider(self) -> ModelProvider | None:
        """服务端默认模型 Provider(持有服务端密钥)。"""
        if not settings.default_model_ready:
            return None
        return _build_provider(
            api_key=settings.default_llm_api_key,
            base_url=settings.default_llm_base_url,
            model=settings.default_llm_model,
            api_format=getattr(settings, "default_llm_api_format", "openai"),
        )

    async def get_provider_for_model(
        self, db: AsyncSession, model: "Model | None"
    ) -> tuple[ModelProvider | None, str]:
        """按 Model 记录构造 Provider。

        优先级（plan-271-1364 起）:
        1. 模型挂在供应商下且供应商已配凭据 → 按凭据解析（启停/priority/策略生效）；
        2. model.api_key 自带密钥 → 用 model.base_url 直接构造（独立模型兼容路径）；
        3. system_default → 用 model.base_url + 服务端全局密钥；
        4. byok → 服务端无密钥,返回 None；
        5. model 为 None → 回落默认 provider。
        """
        from app.core.enums import ModelSource

        if model is None:
            p = self.get_default_provider()
            return p, "default" if p else "no_default_configured"

        model_api_key = getattr(model, "api_key", None)
        provider_id = getattr(model, "provider_id", None)

        # plan-271-1364 修复：挂在供应商下的模型必须优先走**凭据列表**——凭据是
        # 密钥/账号的唯一来源，启停（is_active）、priority 与 credential_strategy 都
        # 在凭据层生效。此前「model.api_key 自带密钥」分支优先级最高，导致停用的 key
        # 仍被调用、优先级/策略完全不生效（用户反馈的正是这两个现象）。
        if provider_id:
            from app.persistence.models.model_reg import Provider
            from app.services import credential_service

            provider = await db.get(Provider, provider_id)
            if provider is not None:
                if not provider.is_active:
                    # plan-248-1258 M2.4: 供应商被禁用即视为模型不可用
                    return None, "provider_disabled"
                # 仅当确有凭据行时才以凭据为准；否则回落旧行为（独立 key / 占位符）
                creds = await credential_service.list_credentials(db, provider.id)
                if creds:
                    api_format = (provider.api_format or getattr(model, "api_format", "openai") or "openai")
                    chosen, api_key = await _pick_credential(db, provider, exclude=set())
                    if chosen is None:
                        # 凭据全部停用/冷却中：明确失败，绝不回落到模型行旧 key 或 auth 兜底，
                        # 否则「停用某个 key/账号后仍被调用」（用户反馈现象）。
                        # plan-565-2323 G4：区分「全部被手动停用」与「取不到 token」——前者
                        # 用户只需回设置页打开开关，笼统报不可用会让人以为是凭据坏了
                        if not any(getattr(c, "is_active", True) for c in creds):
                            return None, "provider_credentials_all_disabled"
                        return None, "provider_credential_unavailable"
                    if api_format in ("workbuddy", "trae", "kiro", "antigravity"):
                        if api_format == "workbuddy":
                            p, reason = await _build_workbuddy_provider(db, model, provider, chosen)
                        elif api_format == "kiro":
                            p, reason = await _build_kiro_provider(db, model, provider, chosen)
                        elif api_format == "antigravity":
                            p, reason = await _build_antigravity_provider(db, model, provider, chosen)
                        else:
                            p, reason = await _build_trae_provider(db, model, provider, chosen)
                        if p is not None:
                            _attach_credential_meta(p, provider.id, chosen.id)
                        return p, reason
                    if provider.base_url and api_key:
                        # ta3 需要远端元数据（系统提示词/协议/目录配置），否则行为退化
                        _meta = (getattr(model, "ta3_meta", None) or {}) if api_format == "ta3" else None
                        # v0.5.13 修复：ta3 的 LLM 网关在**模型级** dispatch 路径下
                        # （{base}/ai/dispatch/v2 或 .../anthropic），且只认目录下发的
                        # per-model `llm-` key（参考项目 buildModelHeaders：LLM 通道只
                        # 认 llm- 前缀，ide-session- 一律拒）。此前一律用
                        # provider.base_url（站点根 https://.../newcoder）拼 /chat/completions
                        # → 404；用账号 ide-session- token → 401。目录同步已把两者落到模型行。
                        _base_url, _key = provider.base_url, api_key
                        if api_format == "ta3":
                            _base_url = _resolve_ta3_base_url(model, provider, _meta)
                            _key = getattr(model, "api_key", None) or _key
                        p = _build_provider(
                            api_key=_key, base_url=_base_url, model=model.name,
                            api_format=api_format, meta=_meta, provider=provider,
                        )
                        # ta3 继续走旧的凭据排序与上报路径（见 _pick_credential）
                        _attach_credential_meta(p, provider.id, chosen.id,
                                                legacy=(api_format == "ta3"))
                        return p, "provider_credential"
                    return None, "provider_incomplete"

        # v2.0: model 自带 api_key（独立模型 / 供应商无凭据时的兼容路径）
        if model_api_key:
            base_url = model.base_url or settings.default_llm_base_url
            model_name = model.name
            if base_url and model_name:
                api_format = getattr(model, "api_format", "openai") or "openai"
                # v24: workbuddy 模型 —— token 实时取自 auth 表（Model.api_key 为占位符）
                if api_format == "workbuddy":
                    return await _build_workbuddy_provider(db, model)
                # v25: trae 模型 —— token/设备指纹实时取自 trae_auth 表
                if api_format == "trae":
                    return await _build_trae_provider(db, model)
                # v26: kiro 模型 —— token 实时取自 kiro_auth 表（Model.api_key 为占位符）
                if api_format == "kiro":
                    return await _build_kiro_provider(db, model)
                # antigravity 模型 —— token 实时取自 antigravity_auth 表（Model.api_key 为占位符）
                if api_format == "antigravity":
                    return await _build_antigravity_provider(db, model)
                # v23: ta3 模型携带远端元数据（系统提示词/协议/目录配置）
                ta3_meta = getattr(model, "ta3_meta", None) or {}
                return (
                    _build_provider(api_key=model_api_key, base_url=base_url, model=model_name,
                                    api_format=api_format, meta=ta3_meta),
                    "model_key",
                )

        if model.source_type == ModelSource.BYOK:
            return None, "byok_requires_client"

        # system_default:用 model.base_url + 服务端密钥
        base_url = model.base_url or settings.default_llm_base_url
        api_key = settings.default_llm_api_key
        model_name = model.name
        if not (base_url and api_key and model_name):
            return None, "system_default_incomplete"
        api_format = getattr(model, "api_format", "openai") or "openai"
        return (
            _build_provider(api_key=api_key, base_url=base_url, model=model_name, api_format=api_format),
            "system_default",
        )

    async def next_provider_for_model(
        self, db: AsyncSession, model: "Model | None", exclude: set[int]
    ) -> tuple[ModelProvider | None, str, int | None]:
        """plan-248-1258 M2.2: 凭据轮询——构造「下一个未尝试凭据」的 Provider。

        返回 (provider, reason, credential_id)。仅对挂在供应商下、配有多凭据的
        模型有效；model 自带 key / system_default / 无候选时返回 (None, reason, None)，
        调用方据此结束轮询。
        """
        if model is None:
            return None, "no_model", None
        provider_id = getattr(model, "provider_id", None)
        if not provider_id:
            return None, "no_provider", None

        from app.persistence.models.model_reg import Provider

        provider = await db.get(Provider, provider_id)
        if provider is None or not provider.is_active:
            return None, "provider_unavailable", None
        chosen, api_key = await _pick_credential(db, provider, exclude=exclude)
        if chosen is None:
            return None, "no_more_credentials", None

        api_format = (provider.api_format or getattr(model, "api_format", "openai") or "openai")
        if api_format == "workbuddy":
            p, reason = await _build_workbuddy_provider(db, model, provider, chosen)
        elif api_format == "trae":
            p, reason = await _build_trae_provider(db, model, provider, chosen)
        elif api_format == "kiro":
            p, reason = await _build_kiro_provider(db, model, provider, chosen)
        elif api_format == "antigravity":
            p, reason = await _build_antigravity_provider(db, model, provider, chosen)
        elif api_format == "ta3":
            ta3_meta = getattr(model, "ta3_meta", None) or {}
            if not (provider.base_url and api_key):
                return None, "provider_incomplete", None
            # v0.5.13 修复：同 get_provider_for_model —— ta3 走模型级 dispatch 路径与
            # per-model llm- key，避免站点根 URL 404 与 ide-session- token 401。
            p, reason = _build_provider(
                api_key=getattr(model, "api_key", None) or api_key,
                base_url=_resolve_ta3_base_url(model, provider, ta3_meta),
                model=model.name,
                api_format=api_format, meta=ta3_meta, provider=provider,
            ), "provider_credential"
        else:
            if not (provider.base_url and api_key):
                return None, "provider_incomplete", None
            p, reason = _build_provider(
                api_key=api_key, base_url=provider.base_url, model=model.name,
                api_format=api_format, provider=provider,
            ), "provider_credential"
        if p is not None:
            _attach_credential_meta(p, provider.id, chosen.id, legacy=(api_format == "ta3"))
        return p, reason, chosen.id

    async def get_provider_for_agent(
        self, db: AsyncSession, agent: "Agent"
    ) -> tuple[ModelProvider | None, str]:
        """按 agent.model_id 路由 Provider。

        - agent.model_id 为空 → 回落默认 provider。
        - 否则查 Model 表,按来源路由。
        """
        if not agent.model_id:
            p = self.get_default_provider()
            return p, "default" if p else "no_default_configured"

        from app.persistence.models.model_reg import Model

        model = await db.get(Model, agent.model_id)
        return await self.get_provider_for_model(db, model)


@lru_cache
def get_model_registry() -> ModelRegistry:
    return ModelRegistry()
