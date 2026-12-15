"""凭据冷却与重试期间状态的数据库回归（plan-290、plan-20261126-credential-retry）。

两条规则：
1. 连续失败达阈值才冷却——单次抖动只累计 fail_count，凭据仍可用；
2. 供应商只有一个凭据时永不冷却（冷却等于全局不可用，没有备选可切）。
"""
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.persistence.database import Base
from app.persistence.models.model_reg import Provider, ProviderCredential
from app.services import credential_service as cs


@pytest.fixture
async def db(tmp_path):
    db_url = f"sqlite+aiosqlite:///{tmp_path}/cred.db"
    engine = create_async_engine(db_url)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    from app.persistence import write_engine as _we
    _we.configure(db_url, foreign_keys=False)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        yield session
    await engine.dispose()
    _we.configure(None)


async def _make_creds(db, provider_name: str, n: int, *, api_format: str = "openai") -> tuple[int, list[int]]:
    provider = Provider(tenant_id=1, name=provider_name, api_format=api_format,
                        base_url="https://x.example/v1")
    db.add(provider)
    await db.flush()
    ids = []
    for i in range(n):
        c = ProviderCredential(provider_id=provider.id, label=f"k{i}", api_key=f"sk-{i}",
                               priority=i, is_active=True, status="ok")
        db.add(c)
        await db.flush()
        ids.append(c.id)
    await db.commit()
    return provider.id, ids


async def _reload(db, cid: int) -> ProviderCredential:
    res = await db.execute(select(ProviderCredential).where(
        ProviderCredential.id == cid).execution_options(populate_existing=True))
    return res.scalars().one()


async def test_single_credential_never_cools_down(db):
    """规则 2：唯一凭据反复失败也不进入冷却。"""
    _, ids = await _make_creds(db, "单凭据", 1)
    cid = ids[0]

    for i in range(1, 7):
        cooled = await cs.mark_failed(db, cid, "模型请求失败 500：boom")
        assert cooled is False, f"第 {i} 次失败不应冷却（唯一凭据）"
        c = await _reload(db, cid)
        assert c.status == "ok"
        assert c.cooldown_until is None
        assert c.fail_count == i          # 计数照常累计（留痕）
        assert c.last_error is not None

    # 且仍可被选中使用
    creds = await cs.list_credentials(db, await _provider_id(db, cid))
    assert [c.id for c in cs.available_credentials(creds)] == [cid]


async def test_multi_credentials_cool_only_after_threshold(db):
    """规则 1：多凭据时，未达阈值不冷却，达到阈值才冷却。"""
    threshold = cs.fail_threshold()
    assert threshold >= 2, "本用例要求阈值 > 1"
    _, ids = await _make_creds(db, "多凭据", 2)
    cid = ids[0]

    for i in range(1, threshold):
        cooled = await cs.mark_failed(db, cid, "模型请求失败 503：bad gateway")
        assert cooled is False, f"第 {i} 次失败未达阈值，不应冷却"
        c = await _reload(db, cid)
        assert c.status == "ok"
        assert c.cooldown_until is None
        assert c.fail_count == i

    cooled = await cs.mark_failed(db, cid, "模型请求失败 503：bad gateway")
    assert cooled is True, "达到阈值应冷却"
    c = await _reload(db, cid)
    assert c.status == "cooldown"
    assert c.cooldown_until is not None


async def test_success_resets_fail_count(db):
    """成功即清零计数，避免"隔很久的零星失败"累积成冷却。"""
    _, ids = await _make_creds(db, "清零", 2)
    cid = ids[0]
    await cs.mark_failed(db, cid, "500")
    await cs.mark_failed(db, cid, "500")
    assert (await _reload(db, cid)).fail_count == 2

    await cs.mark_ok(db, cid)
    c = await _reload(db, cid)
    assert c.fail_count == 0
    assert c.status == "ok"
    assert c.last_error is None


async def test_legacy_cooldown_waits_for_retry_budget_and_keeps_only_enabled_account(db, monkeypatch):
    monkeypatch.setattr(cs.settings, "provider_credential_fail_threshold", 3)
    _, (first, second) = await _make_creds(db, "重试中的账号", 2, api_format="ta3")
    for attempt in range(1, 5):
        assert not await cs.mark_failed(db, first, "503 bad gateway", allow_cooldown=False)
        credential = await _reload(db, first)
        assert credential.fail_count == attempt
        assert credential.is_active and credential.status == "ok" and credential.cooldown_until is None
    assert await cs.mark_failed(db, first, "503 bad gateway")
    assert (await _reload(db, first)).status == "cooldown"

    disabled = await _reload(db, second)
    disabled.is_active = False
    disabled.status = "disabled"
    await db.commit()
    assert not await cs.mark_failed(db, first, "503 bad gateway")
    assert not await cs.mark_failed(db, second, "503 bad gateway")
    assert (await _reload(db, first)).status == "ok"
    assert (await _reload(db, second)).status == "disabled"


async def test_batched_health_persists_actual_cooldown_and_recovery(db, monkeypatch):
    monkeypatch.setattr(cs.settings, "provider_credential_fail_threshold", 3)
    monkeypatch.setattr(cs, "_state", {})
    monkeypatch.setattr(cs, "_pending_flush", set())
    monkeypatch.setattr(cs, "_flusher", None)
    _, (first, _) = await _make_creds(db, "健康状态落盘", 2)

    cs.report_success(first)
    await cs._flusher
    cs.report_failure(first, "502 upstream")
    await cs._flusher
    assert (await _reload(db, first)).fail_count == 1
    cs.report_success(first)
    await cs._flusher
    assert (await _reload(db, first)).fail_count == 0

    for _ in range(3):
        cs.report_failure(first, "503 upstream", allow_cooldown=False)
    await cs._flusher
    credential = await _reload(db, first)
    assert credential.fail_count == 3 and credential.status == "ok"
    assert credential.cooldown_until is None

    cs.report_failure(first, "503 upstream", allow_cooldown=False)
    cs.report_failure(first, "503 upstream")
    await cs._flusher
    credential = await _reload(db, first)
    assert credential.fail_count == 5 and credential.status == "cooldown"
    assert credential.is_active and credential.cooldown_until is not None

    cs.report_success(first)
    await cs._flusher
    credential = await _reload(db, first)
    assert credential.fail_count == 0 and credential.status == "ok"
    assert credential.cooldown_until is None and credential.last_error is None


async def test_ta3_retry_selects_cooled_backup_and_keeps_legacy_policy(db, monkeypatch):
    from app.models import registry

    provider_id, (first, second, third) = await _make_creds(db, "TA3 备用账号", 3, api_format="ta3")
    backup = await _reload(db, second)
    backup.status = "cooldown"
    backup.cooldown_until = "2099-01-01T00:00:00+00:00"
    disabled = await _reload(db, third)
    disabled.is_active = False
    await db.commit()

    monkeypatch.setattr(registry, "_build_provider", lambda **kwargs: SimpleNamespace())
    model = SimpleNamespace(provider_id=provider_id, name="测试模型")
    provider, _, credential_id = await registry.ModelRegistry().next_provider_for_model(db, model, {first})
    assert credential_id == second
    assert provider.credential_row_id == second and provider.credential_legacy


async def test_populated_single_credential_cool_state_is_ignored(db):
    """历史遗留：库里唯一凭据已被旧版本置为 cooldown → 选取层仍应放行。"""
    _, ids = await _make_creds(db, "遗留冷却", 1)
    cid = ids[0]

    def _force(s):
        c = s.get(ProviderCredential, cid)
        c.status = "cooldown"
        c.cooldown_until = "2099-01-01T00:00:00+00:00"
        s.commit()

    from app.persistence.database import run_write_locked
    await run_write_locked(_force, label="test.force_cooldown")

    creds = await cs.list_credentials(db, await _provider_id(db, cid))
    assert [c.id for c in cs.available_credentials(creds)] == [cid], \
        "唯一凭据的历史冷却状态应被忽略"


async def test_multi_credentials_cooled_one_is_skipped(db):
    """多凭据时冷却中的那条确实被跳过（不受单凭据豁免影响）。"""
    _, ids = await _make_creds(db, "跳过冷却", 2)
    first, second = ids

    def _force(s):
        c = s.get(ProviderCredential, first)
        c.status = "cooldown"
        c.cooldown_until = "2099-01-01T00:00:00+00:00"
        s.commit()

    from app.persistence.database import run_write_locked
    await run_write_locked(_force, label="test.force_cooldown_multi")

    creds = await cs.list_credentials(db, await _provider_id(db, first))
    assert [c.id for c in cs.available_credentials(creds)] == [second]


async def _provider_id(db, credential_id: int) -> int:
    c = await _reload(db, credential_id)
    return c.provider_id
