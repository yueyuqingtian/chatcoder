"""plan-20261213-collab-v2：多账号额度库/切号双模式续接、@其他会话注入、角色 CRUD 与规划编排全链路测试。"""

import base64
import json
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.gateway.routers import collaboration as api
from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.collaboration import CollaborationAccount, CollaborationAccountSecret
from app.persistence.models.message import Message, Session
from app.persistence.models.project import Project
from app.persistence.models.turn import Turn
from app.services.collaboration import accounts, catalog, cli, runtime

pytestmark = pytest.mark.asyncio


def _fake_jwt(payload: dict) -> str:
    header = base64.urlsafe_b64encode(b'{"alg":"none"}').decode().rstrip("=")
    body = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return f"{header}.{body}.sig"


async def _mock_discover(agent: str):
    return dict(models=[dict(id="m1", name=f"{agent}-m1", efforts=["medium"], default="medium")])


def _agy_fixture(email: str, value: str) -> bytes:
    return json.dumps({"id_token_email": email, "auth_method": "google_oauth",
                       "token": {"access_token": value}}).encode()


def _write_agy_fixture(home: Path, payload: bytes) -> Path:
    target = home / accounts._AGY_TOKEN_REL
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)
    return target


async def test_agy_switch_does_not_backup_a_different_live_identity(tmp_path, monkeypatch):
    live, vault = tmp_path / "live", tmp_path / "vault"
    old, new, target = (_agy_fixture(f"{x}@example.com", x) for x in ("old", "new", "target"))
    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(vault))
    monkeypatch.setenv("CHATCODER_AGY_HOME_OVERRIDE", str(live))
    monkeypatch.setenv("CHATCODER_CODEX_HOME_OVERRIDE", str(tmp_path / "empty"))
    file = _write_agy_fixture(live, old)
    await accounts.sync_local_accounts()
    async with async_session_factory() as db:
        previous = await db.scalar(select(CollaborationAccount))
    previous_path = accounts._profile_path("antigravity", previous.profile_dir) / accounts._AGY_TOKEN_REL
    source = tmp_path / "target"
    _write_agy_fixture(source, target)
    dto = await accounts._save_logged_in_profile("antigravity", source)
    assert not dto["is_active"] and file.read_bytes() == old
    file.write_bytes(new)  # External login changed the live credential before the periodic sync.
    await accounts.activate_account(dto["id"])
    assert not previous_path.exists()
    async with async_session_factory() as db:
        stored = await db.run_sync(lambda session: accounts._read_or_migrate_agy_secret(session, previous))
    assert stored[0]["token"]["access_token"] == "old"
    assert b"access_token" not in stored[1]
    assert file.read_bytes() == target


async def test_agy_database_probe_does_not_need_any_agent_files_or_desktop_account(tmp_path, monkeypatch):
    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(tmp_path / "vault"))
    busy = _agy_fixture("other@example.com", "other")
    _write_agy_fixture(tmp_path / "agent", busy)
    profiles = []
    for addr, token in (("old@example.com", "old"), ("new@example.com", "new")):
        source = tmp_path / token
        _write_agy_fixture(source, _agy_fixture(addr, token))
        # Keep the bootstrap activation out of the fixture: this is testing the quota path only.
        profiles.append(source)
    async with async_session_factory() as db:
        db.add(CollaborationAccount(provider="antigravity", account_uid="antigravity:bootstrap@example.com",
                                    profile_dir="bootstrap", is_active=True))
        await db.commit()
    saved = [await accounts._save_logged_in_profile("antigravity", source) for source in profiles]
    for source in profiles:
        (source / accounts._AGY_TOKEN_REL).unlink()
    monkeypatch.setattr(accounts, "_use_os_keyring", lambda: True)

    def forbidden(*_args, **_kwargs):
        pytest.fail("Independent quota refresh must not read live or archived agent directories")

    async def direct(payload, email):
        local, _, _ = email.partition("@")
        assert payload["token"]["access_token"] == local
        payload["token"]["access_token"] += "-rotated"
        return dict(status="ok", email=email, min_remaining_pct=71 if local == "old" else 29, buckets=[])

    monkeypatch.setattr(accounts, "_read_agy_blob", forbidden)
    monkeypatch.setattr(accounts, "_os_keyring_read", forbidden)
    monkeypatch.setattr(accounts, "_probe_agy_direct_http", direct)
    assert [(await accounts.refresh_account(row["id"]))["min_remaining_pct"] for row in saved] == [71, 29]
    async with async_session_factory() as db:
        for item in saved:
            row = await db.get(CollaborationAccount, item["id"])
            snapshot = await db.get(CollaborationAccountSecret, item["id"])
            assert b"rotated" not in snapshot.ciphertext and b"access_token" not in snapshot.ciphertext
            payload, _ = await db.run_sync(lambda session: accounts._read_or_migrate_agy_secret(session, row))
            assert payload["token"]["access_token"] == row.email.partition("@")[0] + "-rotated"


@pytest.mark.parametrize("rc", [0, 1])
async def test_agy_login_restores_both_slots_before_save(tmp_path, monkeypatch, rc):
    old = _agy_fixture("old@example.com", "old")
    older = _agy_fixture("older@example.com", "older")
    fresh = _agy_fixture("new@example.com", "new")
    slots = {False: older, True: old}
    monkeypatch.setattr(accounts, "_use_os_keyring", lambda: True)
    monkeypatch.setattr(accounts, "_agy_live_home", lambda: tmp_path / "live")
    monkeypatch.setattr(accounts, "_os_keyring_read", lambda *, unified: slots[unified])
    monkeypatch.setattr(accounts, "_os_keyring_write",
                        lambda *, unified, payload: slots.update({unified: payload}) or True)
    monkeypatch.setattr(cli, "executable", lambda name: [name])
    temp = tmp_path / "login"
    temp.mkdir()

    class Proc:
        def __init__(self):
            self.stdout = self
            self.returncode = rc

        async def readline(self):
            return b""

        async def wait(self):
            return rc

    async def spawn(*_args, **_kwargs):
        slots.update({False: fresh, True: fresh})
        return Proc()

    async def kill(_proc):
        pass

    async def save(provider, profile, **kwargs):
        assert not rc
        assert provider == "antigravity" and profile == temp and not kwargs["activate"]
        assert slots == {False: older, True: old}
        assert accounts._read_agy_identity(profile)["email"] == "new@example.com"
        return {"label": "new@example.com"}

    monkeypatch.setattr(accounts.asyncio, "create_subprocess_exec", spawn)
    monkeypatch.setattr(accounts, "_kill_proc", kill)
    monkeypatch.setattr(accounts, "_save_logged_in_profile", save)
    session = accounts.LoginSession(login_id="test", provider="antigravity", method="browser",
                                   label="", activate=False, temp_dir=temp)
    if rc:
        with pytest.raises(RuntimeError):
            await accounts._start_agy_login(session)
    else:
        await accounts._start_agy_login(session)
    await session.task
    assert session.status == ("failed" if rc else "completed")
    assert slots == {False: older, True: old} and not accounts._agy_login_switching


async def test_agy_legacy_mismatched_label_and_quota_do_not_show_the_new_account():
    row = CollaborationAccount(
        provider="antigravity", account_uid="antigravity:old@example.com", profile_dir="old",
        label="new@example.com", email="old@example.com", created_at=1, updated_at=1,
        quota={"email": "new@example.com", "status": "ok", "buckets": [{"id": "wrong"}]},
    )
    dto = accounts._account_dto(row)
    assert dto["label"] == dto["email"] == "old@example.com"
    assert dto["status"] == "unknown" and dto["buckets"] == []
    row.label = "我的备用账号"
    assert accounts._account_dto(row)["label"] == "我的备用账号"


async def test_agy_google_eligibility_failure_is_reported_without_quota():
    result = accounts._agy_quota_failure(
        "Error: Eligibility check failed: Client is not eligible for Gemini Code Assist for individuals. "
        "Client does not support Google TOS."
    )
    assert result["status"] == "error" and result["buckets"] == []
    assert "官方 Antigravity" in result["error"] and "服务条款" in result["error"]


def _codex_fixture(home: Path, account_id: str) -> bytes:
    raw = json.dumps(dict(auth_mode="chatgpt", tokens={
        "id_token": _fake_jwt({"email": "same@example.test"}),
        "account_id": account_id, "access_token": "fixture-" + account_id,
    })).encode()
    home.mkdir(parents=True, exist_ok=True)
    (home / "auth.json").write_bytes(raw)
    return raw


async def test_codex_switch_does_not_overwrite_old_workspace_with_same_email(tmp_path, monkeypatch):
    live, vault = tmp_path / "codex", tmp_path / "vault"
    monkeypatch.setenv("CHATCODER_CODEX_HOME_OVERRIDE", str(live))
    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(vault))
    first = _codex_fixture(live, "first")
    await accounts.sync_local_accounts("codex")
    async with async_session_factory() as db:
        existing = await db.scalar(select(CollaborationAccount))
    second_dir = tmp_path / "second"
    second = _codex_fixture(second_dir, "second")
    dto = await accounts._save_logged_in_profile("codex", second_dir)
    _codex_fixture(live, "external")
    await accounts.activate_account(dto["id"])
    assert (live / "auth.json").read_bytes() == second
    assert (vault / "codex" / existing.profile_dir / "auth.json").read_bytes() == first


async def test_codex_offline_desktop_probe_uses_only_saved_home(tmp_path, monkeypatch):
    profile = tmp_path / "saved"
    _codex_fixture(profile, "single")
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-must-not-shadow-saved-account")
    monkeypatch.setattr(cli, "locate_codex", lambda: None)
    monkeypatch.setattr(cli, "executable", lambda _agent: ["codex-fixture"])
    requests = []

    async def launch(*args, **kwargs):
        assert args == ("codex-fixture", "app-server")
        env = kwargs["env"]
        assert env["CODEX_HOME"] == str(profile)
        assert not ({"OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_ACCESS_TOKEN"} & env.keys())
        return object()

    class RPC:
        def __init__(self, _proc):
            pass
        async def init(self):
            pass
        async def request(self, method):
            requests.append(method)
            if method == "account/read":
                return {"account": {"email": "same@example.test", "type": "chatgpt"}}
            return {"rateLimits": {"primary": {"usedPercent": 12, "windowDurationMins": 300}}}

    async def kill(_proc):
        pass

    monkeypatch.setattr(accounts.asyncio, "create_subprocess_exec", launch)
    monkeypatch.setattr(accounts, "_kill_proc", kill)
    monkeypatch.setattr(cli, "Codex", RPC)
    result = await accounts.probe_codex_profile(profile)
    assert requests == ["account/read", "account/rateLimits/read"]
    assert result["email"] == "same@example.test" and result["min_remaining_pct"] == 88


async def test_multi_account_sync_switch_quota_and_crud(tmp_path, monkeypatch):
    vault = tmp_path / "vault"
    codex_home = tmp_path / "codex_home"
    agy_home = tmp_path / "agy_home"
    codex_home.mkdir()
    (agy_home / ".gemini" / "antigravity-cli").mkdir(parents=True)

    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(vault))
    monkeypatch.setenv("CHATCODER_CODEX_HOME_OVERRIDE", str(codex_home))
    monkeypatch.setenv("CHATCODER_AGY_HOME_OVERRIDE", str(agy_home))
    accounts._quota_cache.clear()

    # 写入本机当前 Codex 与 Antigravity 凭据
    jwt_a = _fake_jwt(
        {
            "email": "alpha@example.com",
            "https://api.openai.com/auth": {"chatgpt_plan_type": "plus", "chatgpt_account_id": "acc-a"},
        }
    )
    (codex_home / "auth.json").write_text(
        json.dumps({"auth_mode": "chatgpt", "tokens": {"id_token": jwt_a, "access_token": "tok-a1"}}),
        encoding="utf-8",
    )
    (agy_home / ".gemini/antigravity-cli/antigravity-oauth-token").write_text(
        json.dumps({"id_token_email": "agy1@example.com", "auth_method": "google_oauth", "token": "t1"}),
        encoding="utf-8",
    )

    async def fake_codex_probe(profile_dir: Path):
        data = json.loads((profile_dir / "auth.json").read_text(encoding="utf-8"))
        tok = data["tokens"]["access_token"]
        rem = 10 if tok.startswith("tok-a") else 88
        return accounts._normalize_codex_quota(
            {"account": {"email": "alpha@example.com" if rem == 10 else "beta@example.com", "planType": "plus"}},
            {
                "ordinaryUsageAllowed": True,
                "rateLimits": {
                    "primary": {"usedPercent": 100 - rem, "windowDurationMins": 300, "resetsAt": 1900000000},
                    "secondary": {"usedPercent": 20, "windowDurationMins": 10080, "resetsAt": 1900500000},
                },
            },
        )

    async def fake_agy_probe(data: dict, email: str):
        assert data["id_token_email"] == email
        return accounts._normalize_agy_quota(
            {
                "command": {
                    "data": {
                        "groups": [
                            {
                                "name": "Gemini Models",
                                "buckets": [
                                    {
                                        "id": "gemini:5h",
                                        "window": "5h",
                                        "remaining_fraction": 0.72,
                                        "reset_time": "2027-01-01T00:00:00Z",
                                    }
                                ],
                            }
                        ]
                    }
                }
            },
            email="agy1@example.com",
        )

    monkeypatch.setattr(accounts, "probe_codex_profile", fake_codex_probe)
    monkeypatch.setattr(accounts, "_probe_agy_direct_http", fake_agy_probe)

    listed = await api.list_accounts(refresh=True)
    assert len(listed) == 2
    codex_a = next(a for a in listed if a["provider"] == "codex")
    agy_1 = next(a for a in listed if a["provider"] == "antigravity")
    assert codex_a["email"] == "alpha@example.com"
    assert codex_a["is_active"] is True
    assert codex_a["status"] == "low"
    assert codex_a["min_remaining_pct"] == 10
    assert agy_1["min_remaining_pct"] == 72

    # 模拟登录第二个 Codex 账号（隔离目录保存）
    second_home = tmp_path / "second_codex"
    second_home.mkdir()
    jwt_b = _fake_jwt(
        {
            "email": "beta@example.com",
            "https://api.openai.com/auth": {"chatgpt_plan_type": "pro", "chatgpt_account_id": "acc-b"},
        }
    )
    (second_home / "auth.json").write_text(
        json.dumps({"auth_mode": "chatgpt", "tokens": {"id_token": jwt_b, "access_token": "tok-b1"}}),
        encoding="utf-8",
    )
    codex_b = await accounts._save_logged_in_profile(
        "codex", second_home, custom_label="备用 Pro 号", activate=False
    )
    assert codex_b["is_active"] is False

    # 模拟当前主账号 A 在本机刷新了 token，然后切换到账号 B
    (codex_home / "auth.json").write_text(
        json.dumps({"auth_mode": "chatgpt", "tokens": {"id_token": jwt_a, "access_token": "tok-a-refreshed"}}),
        encoding="utf-8",
    )
    switched = await api.activate_account(codex_b["id"])
    assert switched["is_active"] is True
    assert json.loads((codex_home / "auth.json").read_text(encoding="utf-8"))["tokens"]["access_token"] == "tok-b1"

    # 验证切走前已把账号 A 刷新后的 token 备份回凭据库
    async with async_session_factory() as db:
        row_a = await db.get(CollaborationAccount, codex_a["id"])
        snap_a = accounts._profile_path("codex", row_a.profile_dir) / "auth.json"
        assert json.loads(snap_a.read_text(encoding="utf-8"))["tokens"]["access_token"] == "tok-a-refreshed"

    # 重命名与删除校验（激活态不可删除，非激活态可删）
    renamed = await api.rename_account(codex_a["id"], api.AccountRename(label="主号 Alpha"))
    assert renamed["label"] == "主号 Alpha"
    with pytest.raises(HTTPException) as exc_active:
        await api.delete_account(codex_b["id"])
    assert exc_active.value.status_code == 409
    assert await api.delete_account(codex_a["id"]) is True


async def test_switch_and_resume_dual_strategies(workspace, tmp_path, monkeypatch):
    vault = tmp_path / "vault"
    codex_home = tmp_path / "codex_home"
    codex_home.mkdir()
    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(vault))
    monkeypatch.setenv("CHATCODER_CODEX_HOME_OVERRIDE", str(codex_home))
    accounts._quota_cache.clear()
    monkeypatch.setattr(catalog, "discover", _mock_discover)

    jwt_a = _fake_jwt({"email": "a@example.com"})
    jwt_b = _fake_jwt({"email": "b@example.com"})
    (codex_home / "auth.json").write_text(
        json.dumps({"tokens": {"id_token": jwt_a, "access_token": "a1"}}), encoding="utf-8"
    )
    await accounts.sync_local_accounts()
    b_dir = tmp_path / "b_home"
    b_dir.mkdir()
    (b_dir / "auth.json").write_text(
        json.dumps({"tokens": {"id_token": jwt_b, "access_token": "b1"}}), encoding="utf-8"
    )
    acct_b = await accounts._save_logged_in_profile("codex", b_dir, custom_label="账号 B")

    project = await orm_add(Project, path=str(workspace), name="续接项目")
    room = await api.create(
        api.Create(project=project, members=[api.Member(agent="codex", model="m1")])
    )
    rid = room["id"]

    # 第一轮：执行中途写入上下文 ID 后遭遇 429 额度耗尽
    calls = []

    async def fail_quota(self, job, prompt):
        job.context = "thread-orig-999"
        job.delta("已完成第一步分析")
        raise cli.AgentError("HTTP 429 rate limit exceeded: quota reached")

    monkeypatch.setattr(runtime.Run, "invoke", fail_quota)
    first = await api.send(rid, api.Send(prompt="重构支付模块并补齐测试"))
    await runtime.active[rid].task

    async with async_session_factory() as db:
        hist = await api.history(rid, limit=20, db=db)
        assert hist["rounds"][0]["jobs"][0]["quota_exceeded"] is True
        preview = await api.resume_preview(rid, agent="codex", round_id=first["id"], db=db)
        assert preview["has_original_context"] is True
        assert preview["context_id"] == "thread-orig-999"
        assert "重构支付模块并补齐测试" in preview["summary"]

    async def ok_invoke(self, job, prompt):
        calls.append((job.context, prompt))
        job.delta("已续接完成")
        if not job.context:
            job.context = "thread-fresh-1000"

    monkeypatch.setattr(runtime.Run, "invoke", ok_invoke)

    # 策略 1：原有会话继续（保留 thread-orig-999）
    res_orig = await api.switch_resume(
        rid,
        api.SwitchResumeIn(agent="codex", account_id=acct_b["id"], strategy="resume_original"),
    )
    await runtime.active[rid].task
    assert res_orig["strategy"] == "resume_original"
    assert calls[-1][0] == "thread-orig-999"

    # 策略 2：新对话注入摘要续接（清空原 context，注入摘要）
    res_new = await api.switch_resume(
        rid,
        api.SwitchResumeIn(agent="codex", account_id=acct_b["id"], strategy="new_session_summary"),
    )
    await runtime.active[rid].task
    assert res_new["strategy"] == "new_session_summary"
    assert calls[-1][0] is None
    assert "任务续接摘要" in calls[-1][1]
    assert "重构支付模块并补齐测试" in calls[-1][1]


async def test_cross_session_mentions_and_context_injection(workspace, monkeypatch):
    monkeypatch.setattr(catalog, "discover", _mock_discover)
    project = await orm_add(Project, path=str(workspace), name="引用项目")

    # 创建常规会话（含正常消息、思考、已删除、已回滚及敏感密钥）
    chat_sid = await orm_add(Session, project_id=project, title="架构调研常规会话", status="active")
    ok_turn = await orm_add(Turn, session_id=chat_sid, status="completed")
    rb_turn = await orm_add(Turn, session_id=chat_sid, status="rolled_back")
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="user",
        msg_type="text",
        content={"text": "请评估 Redis 缓存方案，临时密钥 sk-1234567890abcdef1234567890"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="agent",
        msg_type="thinking",
        content={"text": "内部思考不应泄露"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="agent",
        msg_type="text",
        content={"text": "结论：优先采用本地 LRU + Redis 二级缓存。"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=rb_turn,
        sender_type="user",
        msg_type="text",
        content={"text": "已回滚内容不应出现"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="user",
        msg_type="text",
        deleted=True,
        content={"text": "已删除内容不应出现"},
    )

    # 创建另一个协作会话与当前协作会话
    other_room = await api.create(
        api.Create(
            project=project,
            title="历史协作评审",
            members=[api.Member(agent="codex", model="m1")],
        )
    )

    async def seed_invoke(self, job, prompt):
        job.delta("历史协作结论：接口统一使用 snake_case。")

    monkeypatch.setattr(runtime.Run, "invoke", seed_invoke)
    await api.send(other_room["id"], api.Send(prompt="统一接口命名规范"))
    await runtime.active[other_room["id"]].task

    cur_room = await api.create(
        api.Create(
            project=project,
            title="当前开发会话",
            members=[api.Member(agent="codex", model="m1"), api.Member(agent="chatcoder", model="m1")],
        )
    )

    # 检索候选列表
    async with async_session_factory() as db:
        cands = await api.session_candidates(
            room_id=cur_room["id"], project_id=project, limit=30, db=db
        )
    kinds_ids = {(c["kind"], c["id"]) for c in cands}
    assert ("chat", chat_sid) in kinds_ids
    assert ("collaboration", other_room["id"]) in kinds_ids
    assert ("collaboration", cur_room["id"]) not in kinds_ids

    # 不能引用自己
    with pytest.raises(HTTPException) as self_err:
        await api.send(
            cur_room["id"],
            api.Send(
                prompt="测试",
                session_refs=[api.SessionRef(kind="collaboration", id=cur_room["id"])],
            ),
        )
    assert self_err.value.status_code == 422

    # 正常引用两个会话，校验外部 Agent 收到脱敏摘要且排除思考/回滚/删除，原生 ChatCoder 拿到 session ref
    seen = {}

    async def capture_invoke(self, job, prompt):
        seen[job.agent] = (prompt, getattr(job, "native_resources", None))
        job.delta(f"{job.agent} 已读取")

    monkeypatch.setattr(runtime.Run, "invoke", capture_invoke)
    await api.send(
        cur_room["id"],
        api.Send(
            prompt="结合历史调研完成实现",
            session_refs=[
                api.SessionRef(kind="chat", id=chat_sid),
                api.SessionRef(kind="collaboration", id=other_room["id"]),
            ],
        ),
    )
    await runtime.active[cur_room["id"]].task

    codex_prompt = seen["codex"][0]
    assert "优先采用本地 LRU + Redis 二级缓存" in codex_prompt
    assert "接口统一使用 snake_case" in codex_prompt
    assert "[已脱敏]" in codex_prompt
    assert "sk-1234567890abcdef1234567890" not in codex_prompt
    assert "内部思考不应泄露" not in codex_prompt
    assert "已回滚内容不应出现" not in codex_prompt
    assert "已删除内容不应出现" not in codex_prompt

    cc_native = seen["chatcoder"][1]
    assert any(r["kind"] == "session" and r["value"] == str(chat_sid) for r in cc_native["refs"])


async def test_role_crud_and_orchestrated_plan_parallel_rework(workspace, monkeypatch):
    monkeypatch.setattr(catalog, "discover", _mock_discover)

    # 1. 内置角色自动初始化 + 自定义角色 CRUD
    roles = await api.list_roles()
    keys = {r["key"] for r in roles}
    assert {"planner", "frontend", "backend", "reviewer", "tester"} <= keys

    created = await api.create_role(
        api.RoleCreate(
            name="安全审计",
            description="专项排查鉴权与注入漏洞",
            responsibilities="检查权限与输入校验",
            system_prompt="你是安全审计专家。",
            color="purple",
            can_plan=False,
        )
    )
    assert created["name"] == "安全审计"
    updated = await api.update_role(created["key"], api.RoleUpdate(description="更新后的安全审计描述"))
    assert updated["description"] == "更新后的安全审计描述"
    with pytest.raises(HTTPException) as builtin_del:
        await api.delete_role("planner")
    assert builtin_del.value.status_code == 409
    assert await api.delete_role(created["key"]) is True

    # 2. 创建规划编排房间并分配角色（规划+后端=Antigravity，前端=Codex，审查=ChatCoder）
    project = await orm_add(Project, path=str(workspace), name="编排项目")
    room = await api.create(
        api.Create(
            project=project,
            title="全栈协作",
            default_mode="orchestrated",
            members=[
                api.Member(agent="antigravity", model="m1"),
                api.Member(agent="codex", model="m1"),
                api.Member(agent="chatcoder", model="m1"),
            ],
            roles_config=api.RolesConfigIn(
                planner_agent="antigravity",
                role_owners={
                    "planner": "antigravity",
                    "backend": "antigravity",
                    "frontend": "codex",
                    "reviewer": "chatcoder",
                },
                auto_review=True,
                max_rework_rounds=1,
            ),
        )
    )
    rid = room["id"]
    assert room["default_mode"] == "orchestrated"
    assert room["roles_config"]["planner_agent"] == "antigravity"
    agy_member = next(m for m in room["members"] if m["agent"] == "antigravity")
    assert set(agy_member["roles"]) == {"planner", "backend"}

    # 3. 模拟规划编排完整执行：规划者给自己分后端、给 Codex 分前端、给 ChatCoder 分审查，审查触发返工并复审
    exec_log = []

    async def scripted_invoke(self, job, prompt):
        sid = job.data.get("step_id")
        exec_log.append((sid, job.agent, job.data.get("role_key")))
        if sid == "plan":
            plan_json = json.dumps(
                {
                    "summary": "后端与前端并行开发，完成后统一审查",
                    "steps": [
                        {
                            "id": "step-1",
                            "title": "实现后端接口",
                            "role": "backend",
                            "agent": "antigravity",
                            "instructions": "编写 REST API",
                            "depends_on": [],
                            "acceptance": "接口单测通过",
                        },
                        {
                            "id": "step-2",
                            "title": "实现前端界面",
                            "role": "frontend",
                            "agent": "codex",
                            "instructions": "开发列表与弹窗",
                            "depends_on": [],
                            "acceptance": "typecheck 通过",
                        },
                        {
                            "id": "step-3",
                            "title": "全局代码审查",
                            "role": "reviewer",
                            "agent": "chatcoder",
                            "instructions": "核对前后端契约与边界",
                            "depends_on": ["step-1", "step-2"],
                            "acceptance": "无阻断问题",
                        },
                    ],
                },
                ensure_ascii=False,
            )
            job.delta(f"方案设计完成。\n```collab-plan\n{plan_json}\n```")
        elif sid == "step-3":
            review_json = json.dumps(
                {"verdict": "revise", "target_step": "step-2", "issues": ["缺少空态提示"]},
                ensure_ascii=False,
            )
            job.delta(f"发现前端边界遗漏：\n```collab-review\n{review_json}\n```")
        elif sid == "rework-1":
            assert "缺少空态提示" in prompt
            job.delta("已补齐前端空态提示并通过验证。")
        else:
            job.delta(f"{sid} 已完成")

    monkeypatch.setattr(runtime.Run, "invoke", scripted_invoke)
    await api.send(rid, api.Send(prompt="实现用户配额管理功能", mode="orchestrated"))
    await runtime.active[rid].task

    # 验证执行链路：plan -> step-1 & step-2 -> step-3(reviewer) -> rework-1(codex) -> recheck-1(chatcoder)
    step_ids = [x[0] for x in exec_log]
    assert step_ids[0] == "plan"
    assert set(step_ids[1:3]) == {"step-1", "step-2"}
    assert step_ids[3:] == ["step-3", "rework-1", "recheck-1"]
    assert exec_log[4] == ("rework-1", "codex", "frontend")
    assert exec_log[5] == ("recheck-1", "chatcoder", "reviewer")

    async with async_session_factory() as db:
        hist = await api.history(rid, limit=20, db=db)
        rnd = hist["rounds"][0]
        assert rnd["mode"] == "orchestrated"
        assert rnd["plan"]["planner"] == "antigravity"
        assert len(rnd["plan"]["steps"]) == 5
        assert all(s["status"] == "done" for s in rnd["plan"]["steps"])
        assert len(rnd["jobs"]) == 6  # plan + 3 steps + rework + recheck
        assert len({j["job_id"] for j in rnd["jobs"]}) == 6


async def test_antigravity_unified_keyring_sync_and_logout_refresh(tmp_path, monkeypatch):
    """回归验证：Antigravity 桌面端切号/退出登录后，必须同步系统凭据库中的新账号，绝不被过期旧文件卡死。"""
    vault = tmp_path / "vault"
    codex_home = tmp_path / "codex_home"
    agy_home = tmp_path / "agy_home"
    codex_home.mkdir()
    (agy_home / ".gemini" / "antigravity-cli").mkdir(parents=True)

    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(vault))
    monkeypatch.setenv("CHATCODER_CODEX_HOME_OVERRIDE", str(codex_home))
    monkeypatch.setattr(accounts, "_agy_live_home", lambda: agy_home)
    monkeypatch.setattr(accounts, "_use_os_keyring", lambda: True)
    accounts._quota_cache.clear()

    # 磁盘旧文件里仍残留已退出登录的旧账号
    stale_payload = json.dumps(
        {"id_token_email": "old-logged-out@example.com", "auth_method": "consumer", "token": {"access_token": "old"}}
    ).encode("utf-8")
    (agy_home / ".gemini" / "antigravity-cli" / "antigravity-oauth-token").write_bytes(stale_payload)
    # 存在桌面端统一会话标记
    (agy_home / ".gemini" / "antigravity-unified-session").write_text("", encoding="utf-8")

    # 模拟系统凭据库：unified 槽位已是桌面端新登录账号，legacy 槽位残留旧账号
    keyring_state: dict[bool, bytes | None] = {
        True: json.dumps(
            {
                "id_token_email": "fresh-app@example.com",
                "auth_method": "consumer",
                "unified": True,
                "token": {"access_token": "fresh"},
            }
        ).encode("utf-8"),
        False: stale_payload,
    }
    monkeypatch.setattr(accounts, "_os_keyring_read", lambda *, unified: keyring_state.get(unified))

    def fake_write(*, unified: bool, payload: bytes) -> bool:
        keyring_state[unified] = payload
        return True

    def fake_delete(*, unified: bool) -> bool:
        keyring_state[unified] = None
        return True

    monkeypatch.setattr(accounts, "_os_keyring_write", fake_write)
    monkeypatch.setattr(accounts, "_os_keyring_delete", fake_delete)

    async def fake_probe_agy(data: dict, email: str):
        assert data["id_token_email"] == email
        pct = 82 if email == "fresh-app@example.com" else 3
        return dict(
            status="ok" if pct > 15 else "low",
            min_remaining_pct=pct,
            ordinary_allowed=True,
            email=email,
            plan_type="consumer",
            buckets=[dict(id="g-5h", group="Gemini", label="5 小时窗口", window="5h", remaining_pct=pct, used_pct=100 - pct, reset_at="")],
            error="",
        )

    monkeypatch.setattr(accounts, "_probe_agy_direct_http", fake_probe_agy)

    # 先同步一次：应优先识别 unified 槽位的 fresh-app@example.com，而非旧文件里的 old-logged-out@example.com
    rows = await accounts.list_accounts("antigravity", refresh=True)
    assert len(rows) == 1
    assert rows[0]["email"] == "fresh-app@example.com"
    assert rows[0]["is_active"] is True
    assert rows[0]["min_remaining_pct"] == 82

    # 模拟桌面端退出登录（unified 槽位清空，但磁盘旧文件仍在）：不能回退显示旧文件账号，应将全部账号标记为非当前
    keyring_state[True] = None
    rows_after_logout = await accounts.list_accounts("antigravity", refresh=True)
    assert all(not r["is_active"] for r in rows_after_logout)

    # 模拟桌面端登录第二个新账号：应自动同步并切换为新账号激活
    keyring_state[True] = json.dumps(
        {
            "id_token_email": "second-app@example.com",
            "auth_method": "consumer",
            "unified": True,
            "token": {"access_token": "second"},
        }
    ).encode("utf-8")
    rows_second = await accounts.list_accounts("antigravity", refresh=True)
    active = [r for r in rows_second if r["is_active"]]
    assert len(active) == 1
    assert active[0]["email"] == "second-app@example.com"


async def test_refresh_single_account_only_probes_target_and_bypasses_cache(tmp_path, monkeypatch):
    vault = tmp_path / "vault"
    codex_home = tmp_path / "codex_home"
    agy_home = tmp_path / "agy_home"
    codex_home.mkdir()
    (agy_home / ".gemini" / "antigravity-cli").mkdir(parents=True)

    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(vault))
    monkeypatch.setenv("CHATCODER_CODEX_HOME_OVERRIDE", str(codex_home))
    monkeypatch.setenv("CHATCODER_AGY_HOME_OVERRIDE", str(agy_home))
    accounts._quota_cache.clear()

    jwt_a = _fake_jwt(
        {"email": "alpha@example.com", "https://api.openai.com/auth": {"chatgpt_plan_type": "plus", "chatgpt_account_id": "acc-a"}}
    )
    jwt_b = _fake_jwt(
        {"email": "beta@example.com", "https://api.openai.com/auth": {"chatgpt_plan_type": "pro", "chatgpt_account_id": "acc-b"}}
    )
    (codex_home / "auth.json").write_text(
        json.dumps({"auth_mode": "chatgpt", "tokens": {"id_token": jwt_a, "access_token": "tok-a"}}),
        encoding="utf-8",
    )
    _write_agy_fixture(agy_home, _agy_fixture("agy1@example.com", "agy-tok"))

    await accounts.sync_local_accounts()
    second_home = tmp_path / "second_codex"
    second_home.mkdir()
    (second_home / "auth.json").write_text(
        json.dumps({"auth_mode": "chatgpt", "tokens": {"id_token": jwt_b, "access_token": "tok-b"}}),
        encoding="utf-8",
    )
    beta = await accounts._save_logged_in_profile("codex", second_home, custom_label="备用 Beta", activate=False)

    probed_calls: list[str] = []
    sync_calls: list[str | None] = []
    pct_by_tok = {"tok-a": 50, "tok-b": 80, "agy1@example.com": 90}

    async def fake_codex_probe(profile_dir: Path):
        data = json.loads((profile_dir / "auth.json").read_text(encoding="utf-8"))
        tok = data["tokens"]["access_token"]
        email = "alpha@example.com" if tok == "tok-a" else "beta@example.com"
        probed_calls.append(email)
        rem = pct_by_tok[tok]
        return accounts._normalize_codex_quota(
            {"account": {"email": email, "planType": "plus"}},
            {
                "ordinaryUsageAllowed": True,
                "rateLimits": {
                    "primary": {"usedPercent": 100 - rem, "windowDurationMins": 300, "resetsAt": 1900000000},
                },
            },
        )

    async def fake_agy_probe(data: dict, email: str):
        assert data["id_token_email"] == email
        probed_calls.append("agy1@example.com")
        if pct_by_tok["agy1@example.com"] < 0:
            raise RuntimeError("模拟单次探测异常")
        rem = pct_by_tok["agy1@example.com"]
        return accounts._normalize_agy_quota(
            {
                "command": {
                    "data": {
                        "groups": [
                            {
                                "name": "Gemini Models",
                                "buckets": [
                                    {
                                        "id": "gemini:5h",
                                        "window": "5h",
                                        "remaining_fraction": rem / 100,
                                        "reset_time": "2027-01-01T00:00:00Z",
                                    }
                                ],
                            }
                        ]
                    }
                }
            },
            email="agy1@example.com",
        )

    orig_sync = accounts.sync_local_accounts

    async def spy_sync(provider: str | None = None):
        sync_calls.append(provider)
        return await orig_sync(provider)

    monkeypatch.setattr(accounts, "probe_codex_profile", fake_codex_probe)
    monkeypatch.setattr(accounts, "_probe_agy_direct_http", fake_agy_probe)
    monkeypatch.setattr(accounts, "sync_local_accounts", spy_sync)

    initial = await api.list_accounts(refresh=True)
    alpha = next(a for a in initial if a["email"] == "alpha@example.com")
    agy_1 = next(a for a in initial if a["provider"] == "antigravity")
    assert len(probed_calls) == 3

    # 在缓存 TTL 内：全量 list_accounts(refresh=False) 不触发探测；单独刷新 beta 绕过缓存且只探测 beta
    probed_calls.clear()
    sync_calls.clear()
    pct_by_tok.update({"tok-a": 35, "tok-b": 95, "agy1@example.com": 20})

    cached_rows = await api.list_accounts(refresh=False)
    assert probed_calls == []
    assert next(a for a in cached_rows if a["id"] == beta["id"])["min_remaining_pct"] == 80

    sync_calls.clear()
    refreshed_beta = await api.refresh_account(beta["id"])
    assert sync_calls == ["codex"]
    assert probed_calls == ["beta@example.com"]
    assert refreshed_beta["id"] == beta["id"]
    assert refreshed_beta["min_remaining_pct"] == 95

    # 缓存与数据库应仅更新 beta，alpha 与 agy1 保持原有缓存值
    after_rows = await api.list_accounts(refresh=False)
    assert next(a for a in after_rows if a["id"] == beta["id"])["min_remaining_pct"] == 95
    assert next(a for a in after_rows if a["id"] == alpha["id"])["min_remaining_pct"] == 50
    assert next(a for a in after_rows if a["id"] == agy_1["id"])["min_remaining_pct"] == 90

    # 单独刷新异常处理：异常应转为单卡错误状态返回并落库，不影响其余账号
    probed_calls.clear()
    sync_calls.clear()
    pct_by_tok["agy1@example.com"] = -1
    failed_agy = await api.refresh_account(agy_1["id"])
    assert sync_calls == []  # Antigravity single-account refresh never reads the desktop login.
    assert probed_calls == ["agy1@example.com"]
    assert failed_agy["status"] == "error"
    assert "模拟单次探测异常" in failed_agy["error"]

    # 缓存读取应保留落库后的单卡错误状态，且其余账号状态保持不变
    persisted_after_err = await api.list_accounts(refresh=False)
    persisted_agy = next(a for a in persisted_after_err if a["id"] == agy_1["id"])
    assert persisted_agy["status"] == "error"
    assert "模拟单次探测异常" in persisted_agy["error"]
    assert next(a for a in persisted_after_err if a["id"] == beta["id"])["min_remaining_pct"] == 95

    # 探测期间发生并发重命名，refresh_account 应返回最新落库备注而非探测前旧值，且同账号探测严格串行
    import asyncio

    entered = asyncio.Event()
    release = asyncio.Event()
    active_beta_probes = 0
    max_beta_concurrency = 0

    async def slow_codex_probe(profile_dir: Path):
        nonlocal active_beta_probes, max_beta_concurrency
        data = json.loads((profile_dir / "auth.json").read_text(encoding="utf-8"))
        tok = data["tokens"]["access_token"]
        if tok == "tok-b":
            active_beta_probes += 1
            max_beta_concurrency = max(max_beta_concurrency, active_beta_probes)
            entered.set()
            await release.wait()
            active_beta_probes -= 1
        return await fake_codex_probe(profile_dir)

    monkeypatch.setattr(accounts, "probe_codex_profile", slow_codex_probe)
    pct_by_tok["tok-b"] = 77
    t_first = asyncio.create_task(api.refresh_account(beta["id"]))
    await entered.wait()
    await api.rename_account(beta["id"], api.AccountRename(label="并发重命名 Beta"))
    t_second = asyncio.create_task(api.refresh_account(beta["id"]))
    await asyncio.sleep(0)
    assert max_beta_concurrency == 1
    release.set()
    first_res, second_res = await asyncio.gather(t_first, t_second)
    assert first_res["label"] == "并发重命名 Beta"
    assert second_res["label"] == "并发重命名 Beta"
    assert second_res["min_remaining_pct"] == 77

    # 不存在的账号 ID 返回 404
    with pytest.raises(HTTPException) as exc_404:
        await api.refresh_account(999999)
    assert exc_404.value.status_code == 404
