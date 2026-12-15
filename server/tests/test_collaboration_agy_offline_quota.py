"""Antigravity quota reads and renewal without any desktop/CLI state."""
import json

import httpx
import pytest
from cryptography.exceptions import InvalidTag
from sqlalchemy import select

from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.collaboration import CollaborationAccount, CollaborationAccountSecret
from app.services.collaboration import account_secrets, accounts

pytestmark = pytest.mark.asyncio


def mock_google(monkeypatch, handler):
    transport = httpx.MockTransport(handler)
    original = httpx.AsyncClient
    monkeypatch.setattr(accounts, "get_proxy_url", lambda: None)
    monkeypatch.setattr(accounts.httpx, "AsyncClient", lambda **kw: original(transport=transport, **kw))


async def test_each_offline_account_renews_with_its_own_oauth_binding(monkeypatch):
    from urllib.parse import parse_qs

    calls = []
    monkeypatch.setattr(accounts.settings, "antigravity_client_id", "configured-elsewhere")
    monkeypatch.setattr(accounts.settings, "antigravity_client_secret", "not-for-these-accounts")
    def handler(request):
        path = request.url.path
        if path == "/token":
            form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            local = form["refresh_token"].removeprefix("refresh-")
            calls.append(local)
            assert form["client_id"] == "client-" + local
            assert form["client_secret"] == "secret-" + local
            return httpx.Response(200, json={"access_token": "access-" + local, "expires_in": 3600,
                                            "refresh_token": "rotated-" + local})
        local = request.headers["authorization"].removeprefix("Bearer access-")
        if path.endswith("loadCodeAssist"):
            return httpx.Response(200, json={"cloudaicompanionProject": {"id": "project-" + local}})
        assert path.endswith("retrieveUserQuotaSummary")
        assert json.loads(request.content) == {"project": "project-" + local}
        return httpx.Response(200, json={"groups": [{"displayName": "Gemini Models", "buckets": [
            {"bucketId": "weekly", "window": "weekly", "remainingFraction": 0.76 if local == "a" else 0.24}
        ]}]})

    mock_google(monkeypatch, handler)
    first, second = [
        {"id_token_email": f"{name}@example.test", "token": {"refresh_token": f"refresh-{name}"},
         "oauth_client": {"client_id": f"client-{name}", "client_secret": f"secret-{name}"}}
        for name in ("a", "b")
    ]
    assert (await accounts._probe_agy_direct_http(first, "a@example.test"))["min_remaining_pct"] == 76
    assert (await accounts._probe_agy_direct_http(second, "b@example.test"))["min_remaining_pct"] == 24
    assert calls == ["a", "b"]
    assert first["token"]["refresh_token"] == "rotated-a"
    assert second["token"]["refresh_token"] == "rotated-b"


async def test_ineligible_tier_message_does_not_block_an_allowed_account(monkeypatch):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        if request.url.path.endswith("loadCodeAssist"):
            return httpx.Response(200, json={
                "allowedTiers": [{"id": "allowed-fixture"}],
                "ineligibleTiers": [{"reasonMessage": "Client does not support Google TOS."}],
                "isWorkspaceUser": False,
            })
        assert json.loads(request.content) == {}
        if request.url.path.endswith("retrieveUserQuotaSummary"):
            return httpx.Response(200, json={"groups": []})
        assert request.url.path.endswith("retrieveUserQuota")
        return httpx.Response(200, json={"buckets": [{"modelId": "gemini-fixture", "remainingFraction": 0.72}]})

    mock_google(monkeypatch, handler)
    result = await accounts._probe_agy_direct_http({"access_token": "a"}, "a@example.test")
    assert result["status"] == "ok" and result["min_remaining_pct"] == 72
    assert [path.rsplit(":", 1)[-1] for path in calls] == ["loadCodeAssist", "retrieveUserQuotaSummary", "retrieveUserQuota"]


async def test_explicit_top_level_denial_still_honored_on_http_200(monkeypatch):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(200, json={"error": {
            "message": "Eligibility check failed: this account is not eligible",
            "status": "PERMISSION_DENIED",
        }})

    mock_google(monkeypatch, handler)
    result = await accounts._probe_agy_direct_http({"access_token": "a"}, "a@example.test")
    assert result["quota_error_code"] == "provider_eligibility"
    assert not result["buckets"] and len(calls) == 1


async def test_summary_top_level_denial_does_not_fall_through_to_model_endpoint(monkeypatch):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(200, json={"error": {"message": "Eligibility check failed for this account"}})

    mock_google(monkeypatch, handler)
    result = await accounts._probe_agy_direct_http({"access_token": "a", "project": "p"}, "a@example.test")
    assert result["quota_error_code"] == "provider_eligibility"
    assert not result["buckets"] and len(calls) == 1
    assert calls[0].endswith("retrieveUserQuotaSummary")


async def test_official_fallback_refuses_different_or_changed_native_account(tmp_path, monkeypatch):
    row = CollaborationAccount(provider="antigravity", account_uid="antigravity:a@example.test",
                               is_active=True, email="a@example.test")
    monkeypatch.setattr(accounts, "_agy_live_home", lambda: tmp_path)
    monkeypatch.setattr(accounts, "_use_os_keyring", lambda: False)
    payload = {"id_token_email": "b@example.test", "access_token": "fixture"}
    calls = []

    def native(home):
        return json.dumps(payload).encode(), dict(payload), "cli_file"

    async def official(home, email):
        calls.append((home, email))
        payload["id_token_email"] = "b@example.test"
        return {"buckets": [{"id": "fixture"}]}

    monkeypatch.setattr(accounts, "_read_agy_blob", native)
    monkeypatch.setattr(accounts, "_run_official_agy_usage", official)
    assert await accounts._matching_official_agy_usage(row, row.email) is None
    assert not calls
    payload["id_token_email"] = "a@example.test"
    assert await accounts._matching_official_agy_usage(row, row.email) is None
    assert calls == [(tmp_path, "a@example.test")]


async def test_same_account_can_query_with_official_cli_without_switching(tmp_path, monkeypatch):
    row = CollaborationAccount(provider="antigravity", account_uid="antigravity:a@example.test",
                               is_active=True, email="a@example.test")
    monkeypatch.setattr(accounts, "_agy_live_home", lambda: tmp_path)
    monkeypatch.setattr(accounts, "_use_os_keyring", lambda: False)
    payload = {"id_token_email": "a@example.test", "access_token": "fixture"}
    monkeypatch.setattr(accounts, "_read_agy_blob", lambda _home: (json.dumps(payload).encode(), payload, "cli_file"))

    async def official(home, email):
        assert home == tmp_path and email == row.email
        return {"quota_source": "official_cli", "buckets": [{"id": "fixture"}]}

    monkeypatch.setattr(accounts, "_run_official_agy_usage", official)
    result = await accounts._matching_official_agy_usage(row, row.email)
    assert result and result[0]["quota_source"] == "official_cli"
    row.is_active = False
    assert await accounts._matching_official_agy_usage(row, row.email) is None


async def test_failed_quota_check_keeps_only_same_users_unexpired_labeled_history():
    row = CollaborationAccount(provider="antigravity", account_uid="antigravity:a@example.test",
                               quota_updated_at=1000, quota={
                                   "account_uid": "antigravity:a@example.test",
                                   "buckets": [{"id": "still-valid", "reset_epoch": 4000000000},
                                               {"id": "already-reset", "reset_epoch": 1}],
                               })
    failure = {"status": "error", "account_uid": row.account_uid, "quota_error_code": "client_terms_unsupported"}
    accounts._apply_quota_to_row(row, failure, 2000)
    assert row.quota["quota_stale"]
    assert row.quota["quota_last_success_at"] == 1000
    assert [item["id"] for item in row.quota["buckets"]] == ["still-valid"]
    assert not row.quota.get("min_remaining_pct")
    accounts._apply_quota_to_row(row, {**failure, "quota_error_code": "provider_eligibility"}, 3000)
    assert not row.quota.get("buckets") and not row.quota.get("quota_stale")


async def test_partial_quota_uses_real_model_readings_without_guessing_windows(monkeypatch):
    def handler(request):
        if request.url.path.endswith("retrieveUserQuotaSummary"):
            return httpx.Response(200, json={"groups": []})
        assert request.url.path.endswith("retrieveUserQuota")
        return httpx.Response(200, json={"buckets": [
            {"modelId": "gemini-fixture", "remainingFraction": 0.42},
            {"modelId": "unknown-fixture"},
        ]})
    mock_google(monkeypatch, handler)
    result = await accounts._probe_agy_direct_http({"access_token": "a", "project": "p"}, "a@example.test")
    assert [(item["label"], item["window"], item["remaining_pct"]) for item in result["buckets"]] == [
        ("gemini-fixture", "model", 42),
    ]


async def test_google_eligibility_denial_never_switches_client_or_returns_other_quota(monkeypatch):
    paths = []
    def handler(request):
        paths.append(request.url.path)
        return httpx.Response(403, json={"error": "Eligibility check failed: Client does not support Google TOS."})
    mock_google(monkeypatch, handler)
    result = await accounts._probe_agy_direct_http({"access_token": "a", "refresh_token": "never"}, "a@example.test")
    assert len(paths) == 1 and paths[0].endswith("loadCodeAssist")
    assert result["status"] == "error" and not result["buckets"]
    assert "服务条款" in result["error"]


async def test_migration_uses_only_matching_backup_and_seals_it_to_the_account(tmp_path, monkeypatch):
    monkeypatch.setenv("CHATCODER_COLLAB_ACCOUNTS_DIR", str(tmp_path / "vault"))
    account_id = await orm_add(CollaborationAccount, provider="antigravity", account_uid="antigravity:old@example.test",
                               profile_dir="archived", email="old@example.test")
    profile = accounts._profile_path("antigravity", "archived")
    path = profile / accounts._AGY_TOKEN_REL
    path.parent.mkdir(parents=True, exist_ok=True)
    wrong = b'{"id_token_email":"wrong@example.test","access_token":"wrong"}'
    right = b'{"id_token_email":"old@example.test","access_token":"correct"}'
    path.write_bytes(wrong)
    backup = path.with_name(path.name + ".bak")
    backup.write_bytes(right)
    async with async_session_factory() as db:
        row = await db.get(CollaborationAccount, account_id)
        data, ciphertext = await db.run_sync(lambda session: accounts._read_or_migrate_agy_secret(session, row))
        await db.commit()
    assert data["access_token"] == "correct" and b"correct" not in ciphertext
    with pytest.raises(InvalidTag):
        account_secrets.unseal(accounts.vault_root().parent, account_id + 1, "antigravity:old@example.test", ciphertext)
    assert path.read_bytes() == wrong
    path.unlink()
    backup.unlink()
    async with async_session_factory() as db:
        row = await db.get(CollaborationAccount, account_id)
        migrated = await db.run_sync(lambda session: accounts._read_or_migrate_agy_secret(session, row))
        assert migrated[0]["access_token"] == "correct"
        assert await db.scalar(select(CollaborationAccountSecret.account_id)) == account_id
