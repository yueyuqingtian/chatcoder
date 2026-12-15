"""plan-20261213-collab-v2：Codex 与 Antigravity 多账号隔离凭据库、额度查询、一键切换与任务续接摘要。"""

from __future__ import annotations

import asyncio
import base64
import ctypes
import hashlib
import json
import logging
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
from cryptography.exceptions import InvalidTag
from fastapi import HTTPException
from sqlalchemy import select, update

from app.auth.antigravity.quota import _post_rpc as _agy_post_rpc
from app.auth.antigravity.quota import normalize_summary as _agy_normalize_summary
from app.auth.antigravity.quota import normalize_models as _agy_normalize_models
from app.auth.antigravity.token import build_headers as _agy_build_headers
from app.auth.antigravity.token import client_metadata as _agy_client_metadata
from app.auth.antigravity.token import resolve_endpoints as _agy_resolve_endpoints
from app.core.config import settings
from app.core.http_client import get_proxy_url
from app.persistence.database import async_session_factory, run_write_locked
from app.persistence.models.collaboration import CollaborationAccount, CollaborationAccountSecret, Room, Round

from . import account_secrets, catalog, cli
from .job import now, preview

logger = logging.getLogger(__name__)

PROVIDERS = ("codex", "antigravity")
_QUOTA_CACHE_TTL = 30.0
_LOGIN_TTL = 600.0
_switch_lock = asyncio.Lock()
_agy_login_switching = False
_agy_login_epoch = 0

# (provider, account_id) -> (monotonic_ts, quota_dict)
_quota_cache: dict[tuple[str, int], tuple[float, dict]] = {}
_account_probe_locks: dict[int, asyncio.Lock] = {}


def _probe_lock(account_id: int) -> asyncio.Lock:
    lock = _account_probe_locks.get(account_id)
    if lock is None:
        lock = asyncio.Lock()
        _account_probe_locks[account_id] = lock
    return lock

_QUOTA_ERROR_RE = re.compile(
    r"(?i)(?:\b429\b|rate[\s_-]?limit|usage[\s_-]?limit|quota[\s_-]?(?:exceeded|exhausted|reached|limit)|"
    r"limit[\s_-]?reached|too many requests|insufficient[_\s-]?quota|credits?\s*exhausted|"
    r"capacity\s*(?:exceeded|exhausted)|额度不足|超出限额|达到上限|请求过于频繁)"
)
_RESUME_REJECT_RE = re.compile(
    r"(?i)(?:thread\s*not\s*found|session\s*not\s*found|conversation\s*not\s*found|"
    r"unknown\s*(?:thread|session|conversation)|cannot\s*resume|resume\s*failed|"
    r"permission[\s_-]?denied|unauthorized|forbidden|\b403\b|\b404\b)"
)
_URL_RE = re.compile(r"https://[^\s\"'<>]+")


def is_quota_error(text: str | None) -> bool:
    return bool(text and _QUOTA_ERROR_RE.search(text))


def is_resume_rejected_error(text: str | None) -> bool:
    return bool(text and _RESUME_REJECT_RE.search(text))


def vault_root() -> Path:
    override = os.environ.get("CHATCODER_COLLAB_ACCOUNTS_DIR", "").strip()
    if override:
        root = Path(override).expanduser()
    else:
        cfg_path = Path(
            os.environ.get("CHATCODER_USER_CONFIG", str(Path.home() / ".chatcoder" / "config.json"))
        )
        root = cfg_path.parent / "collab-accounts"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _codex_live_home() -> Path:
    override = os.environ.get("CHATCODER_CODEX_HOME_OVERRIDE", "").strip()
    if override:
        return Path(override).expanduser()
    env_home = os.environ.get("CODEX_HOME", "").strip()
    return Path(env_home).expanduser() if env_home else Path.home() / ".codex"


def _agy_live_home() -> Path:
    override = os.environ.get("CHATCODER_AGY_HOME_OVERRIDE", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home()


_AGY_TOKEN_REL = ".gemini/antigravity-cli/antigravity-oauth-token"
_AGY_UNIFIED_MARKER_REL = ".gemini/antigravity-unified-session"
_AGY_KEYRING_SERVICE = "gemini"
_AGY_KEYRING_UNIFIED_TARGET = "gemini:antigravity-unified"
_AGY_KEYRING_UNIFIED_USER = "antigravity-unified"
_AGY_KEYRING_CLI_TARGET = "gemini:antigravity"
_AGY_KEYRING_CLI_USER = "antigravity"


def _use_os_keyring() -> bool:
    """plan-20261213-collab-v2：真机 Windows/macOS 下 agy CLI 与桌面端统一走系统凭据库，单测覆盖目录时走文件隔离。"""
    if os.environ.get("CHATCODER_AGY_HOME_OVERRIDE", "").strip():
        return False
    return os.name == "nt" or sys.platform == "darwin"


def _agy_uses_unified(home_dir: Path) -> bool:
    return (home_dir / _AGY_UNIFIED_MARKER_REL).is_file()


if os.name == "nt":
    import ctypes.wintypes as _wt

    class _WIN_CREDENTIALW(ctypes.Structure):
        _fields_ = [
            ("Flags", _wt.DWORD),
            ("Type", _wt.DWORD),
            ("TargetName", _wt.LPWSTR),
            ("Comment", _wt.LPWSTR),
            ("LastWritten", _wt.FILETIME),
            ("CredentialBlobSize", _wt.DWORD),
            ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
            ("Persist", _wt.DWORD),
            ("AttributeCount", _wt.DWORD),
            ("Attributes", ctypes.c_void_p),
            ("TargetAlias", _wt.LPWSTR),
            ("UserName", _wt.LPWSTR),
        ]

    _advapi32 = ctypes.windll.advapi32
    _advapi32.CredReadW.argtypes = [
        _wt.LPCWSTR,
        _wt.DWORD,
        _wt.DWORD,
        ctypes.POINTER(ctypes.POINTER(_WIN_CREDENTIALW)),
    ]
    _advapi32.CredReadW.restype = _wt.BOOL
    _advapi32.CredWriteW.argtypes = [ctypes.POINTER(_WIN_CREDENTIALW), _wt.DWORD]
    _advapi32.CredWriteW.restype = _wt.BOOL
    _advapi32.CredDeleteW.argtypes = [_wt.LPCWSTR, _wt.DWORD, _wt.DWORD]
    _advapi32.CredDeleteW.restype = _wt.BOOL
    _advapi32.CredFree.argtypes = [ctypes.c_void_p]
    _advapi32.CredFree.restype = None


def _os_keyring_read(*, unified: bool) -> bytes | None:
    if not _use_os_keyring():
        return None
    if os.name == "nt":
        target = _AGY_KEYRING_UNIFIED_TARGET if unified else _AGY_KEYRING_CLI_TARGET
        ptr = ctypes.POINTER(_WIN_CREDENTIALW)()
        if not _advapi32.CredReadW(target, 1, 0, ctypes.byref(ptr)):
            return None
        try:
            cred = ptr.contents
            if not cred.CredentialBlob or cred.CredentialBlobSize <= 0:
                return None
            return bytes(cred.CredentialBlob[: cred.CredentialBlobSize])
        finally:
            _advapi32.CredFree(ptr)
    if sys.platform == "darwin":
        account = _AGY_KEYRING_UNIFIED_USER if unified else _AGY_KEYRING_CLI_USER
        try:
            res = subprocess.run(
                ["security", "find-generic-password", "-s", _AGY_KEYRING_SERVICE, "-a", account, "-w"],
                capture_output=True,
                timeout=4,
            )
            if res.returncode == 0 and res.stdout.strip():
                return res.stdout.strip()
        except (OSError, subprocess.SubprocessError):
            pass
    return None


def _os_keyring_write(*, unified: bool, payload: bytes) -> bool:
    if not _use_os_keyring() or not payload:
        return False
    if os.name == "nt":
        target = _AGY_KEYRING_UNIFIED_TARGET if unified else _AGY_KEYRING_CLI_TARGET
        user = _AGY_KEYRING_UNIFIED_USER if unified else _AGY_KEYRING_CLI_USER
        buf = (ctypes.c_ubyte * len(payload)).from_buffer_copy(payload)
        cred = _WIN_CREDENTIALW()
        cred.Flags = 0
        cred.Type = 1  # CRED_TYPE_GENERIC
        cred.TargetName = target
        cred.CredentialBlobSize = len(payload)
        cred.CredentialBlob = ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte))
        cred.Persist = 2  # CRED_PERSIST_LOCAL_MACHINE（与 agy.exe 保持一致）
        cred.UserName = user
        return bool(_advapi32.CredWriteW(ctypes.byref(cred), 0))
    if sys.platform == "darwin":
        account = _AGY_KEYRING_UNIFIED_USER if unified else _AGY_KEYRING_CLI_USER
        try:
            res = subprocess.run(
                [
                    "security",
                    "add-generic-password",
                    "-U",
                    "-s",
                    _AGY_KEYRING_SERVICE,
                    "-a",
                    account,
                    "-w",
                    payload.decode("utf-8"),
                ],
                capture_output=True,
                timeout=4,
            )
            return res.returncode == 0
        except (OSError, subprocess.SubprocessError, UnicodeDecodeError):
            return False
    return False


def _os_keyring_delete(*, unified: bool) -> bool:
    if not _use_os_keyring():
        return False
    if os.name == "nt":
        target = _AGY_KEYRING_UNIFIED_TARGET if unified else _AGY_KEYRING_CLI_TARGET
        return bool(_advapi32.CredDeleteW(target, 1, 0))
    if sys.platform == "darwin":
        account = _AGY_KEYRING_UNIFIED_USER if unified else _AGY_KEYRING_CLI_USER
        try:
            res = subprocess.run(
                ["security", "delete-generic-password", "-s", _AGY_KEYRING_SERVICE, "-a", account],
                capture_output=True,
                timeout=4,
            )
            return res.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False
    return False


def _parse_json_bytes(raw: bytes | None) -> dict | None:
    if not raw:
        return None
    try:
        obj = json.loads(raw.decode("utf-8-sig"))
        return obj if isinstance(obj, dict) else None
    except (UnicodeDecodeError, ValueError):
        return None


def _is_live_agy_home(home_dir: Path) -> bool:
    try:
        return home_dir.resolve() == _agy_live_home().resolve()
    except OSError:
        return False


def _read_agy_blob(home_dir: Path) -> tuple[bytes | None, dict | None, str]:
    """读取 Antigravity 凭据原文与结构化 JSON：真机优先按统一会话标记读取系统凭据库，避免被过期旧文件误导。"""
    if _use_os_keyring() and _is_live_agy_home(home_dir):
        if _agy_uses_unified(home_dir):
            raw = _os_keyring_read(unified=True)
            data = _parse_json_bytes(raw)
            if raw and data:
                return raw, data, "unified_keyring"
            # 存在统一会话标记但系统凭据库无记录，说明桌面端已退出登录，绝不回退旧 CLI 残余文件。
            return None, None, "logged_out"
        raw = _os_keyring_read(unified=False)
        data = _parse_json_bytes(raw)
        if raw and data:
            return raw, data, "cli_keyring"
    token_file = home_dir / _AGY_TOKEN_REL
    if token_file.is_file():
        with suppress(OSError):
            raw = token_file.read_bytes()
            data = _parse_json_bytes(raw)
            if data:
                return raw, data, "cli_file"
    oauth_creds = home_dir / ".gemini/oauth_creds.json"
    if oauth_creds.is_file():
        with suppress(OSError):
            raw = oauth_creds.read_bytes()
            data = _parse_json_bytes(raw)
            if data:
                return raw, data, "oauth_file"
    return None, None, "none"


def _write_atomic_bytes(dst: Path, raw: bytes, *, backup: bool = True) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f"{dst.name}.tmp-{uuid.uuid4().hex[:8]}")
    tmp.write_bytes(raw)
    if backup and dst.is_file():
        bak = dst.with_name(f"{dst.name}.bak")
        with suppress(OSError):
            shutil.copy2(dst, bak)
    os.replace(tmp, dst)
    if os.name != "nt":
        with suppress(OSError):
            os.chmod(dst, 0o600)


def _restore_agy_slots(before: dict[bool, bytes | None]) -> None:
    failed = False
    for slot, original in before.items():
        if _os_keyring_read(unified=slot) == original:
            continue
        if original is None:
            ok = _os_keyring_delete(unified=slot)
        else:
            ok = _os_keyring_write(unified=slot, payload=original)
        failed = failed or not ok or _os_keyring_read(unified=slot) != original
    if failed:
        raise OSError("无法恢复原 Antigravity 系统凭据，请在官方应用确认当前账号")


def _prepare_agy_keyring_blob(raw: bytes, *, unified: bool) -> bytes:
    data = _parse_json_bytes(raw)
    if not data:
        return raw
    cloned = dict(data)
    if unified:
        cloned["unified"] = True
    else:
        cloned.pop("unified", None)
    return json.dumps(cloned, ensure_ascii=False).encode("utf-8")


def _profile_path(provider: str, profile_dir: str) -> Path:
    # 防止路径穿越：只允许安全目录名。
    safe = re.sub(r"[^a-zA-Z0-9._-]", "_", profile_dir).strip("._") or "default"
    return vault_root() / provider / safe


def _decode_jwt_payload(token: str) -> dict:
    try:
        parts = token.split(".")
        if len(parts) < 2:
            return {}
        seg = parts[1] + "=" * (-len(parts[1]) % 4)
        data = json.loads(base64.urlsafe_b64decode(seg.encode("ascii")).decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _read_codex_identity(home_dir: Path, *, content: bytes | None = None) -> dict | None:
    try:
        content = (home_dir / "auth.json").read_bytes() if content is None else content
        raw = _parse_json_bytes(content)
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    tokens = raw.get("tokens") if isinstance(raw.get("tokens"), dict) else {}
    id_token = str(tokens.get("id_token") or "")
    api_key = str(raw.get("OPENAI_API_KEY") or "").strip()
    if not id_token and not api_key and not tokens.get("access_token"):
        return None
    claims = _decode_jwt_payload(id_token) if id_token else {}
    auth_claims = claims.get("https://api.openai.com/auth")
    if not isinstance(auth_claims, dict):
        auth_claims = {}
    email = str(claims.get("email") or "").strip()
    plan_type = str(auth_claims.get("chatgpt_plan_type") or "").strip()
    acct_id = str(
        tokens.get("account_id")
        or auth_claims.get("chatgpt_account_id")
        or claims.get("sub")
        or ""
    ).strip()
    if email and acct_id:
        uid = f"codex:{email.lower()}:{acct_id}"
    elif email:
        uid = f"codex:{email.lower()}"
    elif acct_id:
        uid = f"codex:{acct_id}"
    elif api_key:
        digest = hashlib.sha256(api_key.encode("utf-8")).hexdigest()[:12]
        uid = f"codex:apikey:{digest}"
        plan_type = plan_type or "api_key"
    else:
        digest = hashlib.sha256(content).hexdigest()[:12]
        uid = f"codex:local:{digest}"
    label = email or (f"API Key ({uid[-6:]})" if api_key else f"Codex 账号 ({uid[-6:]})")
    return dict(
        account_uid=uid,
        email=email,
        label=label,
        plan_type=plan_type,
    )


def _read_agy_identity(home_dir: Path, *, blob=None) -> dict | None:
    raw, data, source = blob if blob is not None else _read_agy_blob(home_dir)
    if not raw or not data:
        return None
    email = str(data.get("id_token_email") or "").strip()
    auth_method = str(data.get("auth_method") or "").strip()
    if not email:
        id_tok = data.get("id_token") or (
            data.get("token").get("id_token") if isinstance(data.get("token"), dict) else None
        )
        if id_tok:
            claims = _decode_jwt_payload(str(id_tok))
            email = str(claims.get("email") or "").strip()
    if not email and source in ("cli_file", "oauth_file"):
        accounts_file = home_dir / ".gemini/google_accounts.json"
        if accounts_file.is_file():
            with suppress(OSError, ValueError):
                gdata = json.loads(accounts_file.read_text(encoding="utf-8-sig"))
                if isinstance(gdata, dict):
                    email = str(gdata.get("active") or "").strip()
    if email:
        uid = f"antigravity:{email.lower()}"
    else:
        uid = f"antigravity:local:{hashlib.sha256(raw).hexdigest()[:12]}"
    return dict(
        account_uid=uid,
        email=email,
        label=email or f"Antigravity 账号 ({uid[-6:]})",
        plan_type=auth_method or "google_oauth",
        fingerprint=hashlib.sha256(raw).hexdigest()[:16],
    )


def _agy_profile_matches(ident: dict | None, uid: str, email: str = "") -> bool:
    if not ident:
        return False
    if ident["account_uid"] == uid:
        return True
    # Migrate older hash-based IDs only when the saved record already has this email.
    return uid.startswith("antigravity:local:") and bool(email) and ident["email"].casefold() == email.casefold()


def _agy_payload(home: Path, blob) -> dict | None:
    raw, data, _ = blob
    ident = _read_agy_identity(home, blob=blob)
    if not raw or not data or not ident:
        return None
    saved = dict(data)
    if ident["email"]:
        saved["id_token_email"] = ident["email"]
    if token := _extract_agy_token_dict(saved):
        client, secret = _agy_oauth_client(saved, token)
        if client:
            saved["oauth_client"] = {"client_id": client, **({"client_secret": secret} if secret else {})}
    return saved


def _put_agy_secret(db, account: CollaborationAccount, data: dict) -> None:
    row = db.get(CollaborationAccountSecret, account.id)
    can_initialize = row is None and db.scalar(select(CollaborationAccountSecret.account_id).limit(1)) is None
    sealed = account_secrets.seal(vault_root().parent, account.id, account.account_uid,
                                  json.dumps(data, ensure_ascii=False).encode("utf-8"), create_key=can_initialize)
    if row is None:
        db.add(CollaborationAccountSecret(account_id=account.id, ciphertext=sealed))
    else:
        row.ciphertext = sealed


def _read_or_migrate_agy_secret(db, account: CollaborationAccount) -> tuple[dict, bytes] | None:
    saved = db.get(CollaborationAccountSecret, account.id)
    if saved is None:
        profile = _profile_path("antigravity", account.profile_dir)
        blob = _read_agy_blob(profile)
        if not _agy_profile_matches(_read_agy_identity(profile, blob=blob), account.account_uid, account.email):
            for rel in (_AGY_TOKEN_REL, ".gemini/oauth_creds.json"):
                path = profile / rel
                with suppress(OSError):
                    raw = path.with_name(path.name + ".bak").read_bytes()
                    candidate = (raw, _parse_json_bytes(raw), "backup")
                    if _agy_profile_matches(_read_agy_identity(profile, blob=candidate), account.account_uid, account.email):
                        blob = candidate
                        break
            else:
                return None
        data = _agy_payload(profile, blob)
        if data is None:
            return None
        _put_agy_secret(db, account, data)
        db.flush()
        saved = db.get(CollaborationAccountSecret, account.id)
    try:
        raw = account_secrets.unseal(vault_root().parent, account.id, account.account_uid, saved.ciphertext)
        data = _parse_json_bytes(raw)
    except (OSError, InvalidTag, ValueError) as exc:
        raise HTTPException(409, "无法解密此账号的数据库凭据，请确认本机凭据密钥仍可用。") from exc
    return (data, saved.ciphertext) if data else None


def _codex_credential(profile: Path, uid: str, *, allow_backup: bool = False) -> bytes | None:
    for name in ("auth.json", "auth.json.bak") if allow_backup else ("auth.json",):
        with suppress(OSError):
            raw = (profile / name).read_bytes()
            ident = _read_codex_identity(profile, content=raw)
            if ident and ident["account_uid"] == uid:
                return raw
    return None


def _save_codex_credential(profile: Path, uid: str, raw: bytes) -> None:
    old = _codex_credential(profile, uid)
    if old != raw:
        _write_atomic_bytes(profile / "auth.json", raw, backup=old is not None)


def _restore_to_home(provider: str, dst_home: Path, *, agy_data: dict | None = None,
                     codex_data: bytes | None = None) -> bool:
    restored = False
    if provider == "codex":
        if codex_data is None:
            return False
        _write_atomic_bytes(dst_home / "auth.json", codex_data)
        restored = True
    else:
        if agy_data is None:
            return False
        raw = json.dumps(agy_data, ensure_ascii=False).encode("utf-8")
        if _use_os_keyring() and _is_live_agy_home(dst_home):
            slots = (False, True) if _agy_uses_unified(dst_home) else (False,)
            before = {slot: _os_keyring_read(unified=slot) for slot in slots}
            try:
                for slot in slots:
                    if not _os_keyring_write(unified=slot, payload=_prepare_agy_keyring_blob(raw, unified=slot)):
                        raise OSError("无法更新系统凭据")
                _write_atomic_bytes(dst_home / _AGY_TOKEN_REL, raw)
            except OSError:
                _restore_agy_slots(before)
                return False
        else:
            _write_atomic_bytes(dst_home / _AGY_TOKEN_REL, raw)
        restored = True
    return restored


def _base_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = os.environ.copy()
    proxy = get_proxy_url()
    if proxy:
        env.update(HTTPS_PROXY=proxy, HTTP_PROXY=proxy)
    for key in ("CODEX_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_MANAGED_BY_NPM"):
        env.pop(key, None)
    if extra:
        env.update(extra)
    return env


async def _kill_proc(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    if proc.stdin:
        with suppress(Exception):
            proc.stdin.close()
    try:
        await asyncio.wait_for(proc.wait(), 0.4)
        return
    except asyncio.TimeoutError:
        pass
    if os.name == "nt":
        await asyncio.to_thread(
            subprocess.run,
            [
                str(Path(os.environ["SYSTEMROOT"]) / "System32/taskkill.exe"),
                "/PID",
                str(proc.pid),
                "/T",
                "/F",
            ],
            capture_output=True,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    else:
        with suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
    if proc.returncode is None:
        with suppress(ProcessLookupError):
            proc.kill()
    with suppress(Exception):
        await asyncio.wait_for(proc.wait(), 2.0)


def _format_reset_epoch(epoch_sec: int | float | None) -> str:
    if not epoch_sec:
        return ""
    try:
        dt = datetime.fromtimestamp(float(epoch_sec), tz=timezone.utc)
        return dt.isoformat().replace("+00:00", "Z")
    except (OSError, ValueError, OverflowError):
        return ""


def _parse_iso_epoch(raw: str | None) -> int | None:
    if not raw:
        return None
    try:
        s = raw.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return int(datetime.fromisoformat(s).timestamp())
    except ValueError:
        return None


def _compute_status(buckets: list[dict], ordinary_allowed: bool | None = None) -> tuple[str, int | None]:
    pcts = [int(b["remaining_pct"]) for b in buckets if isinstance(b.get("remaining_pct"), (int, float))]
    min_pct = min(pcts) if pcts else None
    if ordinary_allowed is False or (min_pct is not None and min_pct <= 0):
        return "exhausted", min_pct
    if min_pct is not None and min_pct <= 15:
        return "low", min_pct
    return "ok", min_pct


def _window_label(mins: int | None, fallback: str) -> tuple[str, str]:
    if mins == 300:
        return "5h", "5 小时窗口"
    if mins == 10080:
        return "weekly", "7 天周限额"
    if mins and mins >= 1440:
        days = round(mins / 1440)
        return f"{days}d", f"{days} 天窗口"
    if mins and mins >= 60:
        hours = round(mins / 60)
        return f"{hours}h", f"{hours} 小时窗口"
    return fallback, fallback


def _normalize_codex_quota(account_resp: dict, rate_resp: dict) -> dict:
    account = account_resp.get("account") if isinstance(account_resp, dict) else None
    email = str((account or {}).get("email") or "").strip()
    plan_type = str(
        (account or {}).get("planType")
        or (rate_resp.get("rateLimits") or {}).get("planType")
        or ""
    ).strip()
    rl = rate_resp.get("rateLimits") if isinstance(rate_resp, dict) else {}
    if not isinstance(rl, dict):
        rl = {}
    ordinary_allowed = rate_resp.get("ordinaryUsageAllowed") if isinstance(rate_resp, dict) else None
    buckets: list[dict] = []
    for slot, default_id in (("primary", "5h"), ("secondary", "weekly")):
        item = rl.get(slot)
        if not isinstance(item, dict):
            continue
        used = item.get("usedPercent")
        if used is None:
            continue
        used_int = max(0, min(100, round(float(used))))
        rem_int = max(0, 100 - used_int)
        win_key, win_label = _window_label(item.get("windowDurationMins"), default_id)
        resets_at = item.get("resetsAt")
        buckets.append(
            dict(
                id=f"codex:{slot}",
                group="Codex",
                label=win_label,
                window=win_key,
                remaining_pct=rem_int,
                used_pct=used_int,
                reset_at=_format_reset_epoch(resets_at),
                reset_epoch=int(resets_at) if isinstance(resets_at, (int, float)) else None,
            )
        )
    # 补充额外按模型区分的限额组（若有）
    by_id = rate_resp.get("rateLimitsByLimitId") if isinstance(rate_resp, dict) else None
    if isinstance(by_id, dict):
        for limit_id, entry in by_id.items():
            if not isinstance(entry, dict) or limit_id == rl.get("limitId"):
                continue
            limit_name = str(entry.get("limitName") or limit_id)
            for slot in ("primary", "secondary"):
                item = entry.get(slot)
                if not isinstance(item, dict) or item.get("usedPercent") is None:
                    continue
                used_int = max(0, min(100, round(float(item["usedPercent"]))))
                rem_int = max(0, 100 - used_int)
                win_key, win_label = _window_label(item.get("windowDurationMins"), slot)
                resets_at = item.get("resetsAt")
                buckets.append(
                    dict(
                        id=f"codex:{limit_id}:{slot}",
                        group=limit_name,
                        label=f"{limit_name} · {win_label}",
                        window=win_key,
                        remaining_pct=rem_int,
                        used_pct=used_int,
                        reset_at=_format_reset_epoch(resets_at),
                        reset_epoch=int(resets_at) if isinstance(resets_at, (int, float)) else None,
                    )
                )
    status, min_pct = _compute_status(buckets, ordinary_allowed)
    return dict(
        status=status,
        min_remaining_pct=min_pct,
        ordinary_allowed=ordinary_allowed,
        plan_type=plan_type,
        email=email,
        buckets=buckets,
        credits=rl.get("credits"),
        rate_limit_reached_type=rate_resp.get("rateLimitReachedType") if isinstance(rate_resp, dict) else None,
        error="",
    )


def _normalize_agy_quota(usage_payload: dict, email: str = "") -> dict:
    command = usage_payload.get("command") if isinstance(usage_payload, dict) else None
    data = command.get("data") if isinstance(command, dict) else None
    groups = data.get("groups") if isinstance(data, dict) else []
    if not isinstance(groups, list):
        groups = []
    buckets: list[dict] = []
    for group in groups:
        if not isinstance(group, dict):
            continue
        gname = str(group.get("name") or "Antigravity")
        members = group.get("buckets")
        for b in members if isinstance(members, list) else []:
            if not isinstance(b, dict):
                continue
            frac = b.get("remaining_fraction")
            if not isinstance(frac, (int, float)) or isinstance(frac, bool) or not math.isfinite(frac):
                continue
            rem_int = max(0, min(100, round(frac * 100)))
            win = str(b.get("window") or "")
            win_cn = "5 小时窗口" if win == "5h" else "7 天周限额" if win == "weekly" else win
            reset_raw = str(b.get("reset_time") or "")
            buckets.append(
                dict(
                    id=str(b.get("id") or f"{gname}:{win}"),
                    group=gname,
                    label=f"{gname} · {win_cn}" if win_cn else gname,
                    window=win,
                    remaining_pct=rem_int,
                    used_pct=max(0, 100 - rem_int),
                    reset_at=reset_raw,
                    reset_epoch=_parse_iso_epoch(reset_raw),
                )
            )
    status, min_pct = _compute_status(buckets)
    return dict(
        status=status,
        min_remaining_pct=min_pct,
        ordinary_allowed=(min_pct is None or min_pct > 0),
        plan_type="google_oauth",
        email=email,
        buckets=buckets,
        credits=None,
        error="",
    )


async def probe_codex_profile(profile_dir: Path) -> dict:
    """在隔离 CODEX_HOME 下调用 codex app-server 读取账号与实时额度。"""
    if not (profile_dir / "auth.json").is_file():
        return dict(status="unauthorized", min_remaining_pct=None, buckets=[], error="未找到登录凭据")
    await asyncio.to_thread(cli.locate_codex)
    try:
        cmd = cli.executable("codex")
    except cli.AgentError as exc:
        return dict(status="error", min_remaining_pct=None, buckets=[], error=str(exc))

    flags = (
        {"creationflags": subprocess.CREATE_NO_WINDOW}
        if os.name == "nt"
        else {"start_new_session": True}
    )
    env = _base_env({"CODEX_HOME": str(profile_dir)})
    for key in ("OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_ACCESS_TOKEN"):
        env.pop(key, None)
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        "app-server",
        cwd=str(profile_dir),
        env=env,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        limit=8 * 1024 * 1024,
        **flags,
    )
    try:
        rpc = cli.Codex(proc)
        await asyncio.wait_for(rpc.init(), 8)
        acct = await asyncio.wait_for(rpc.request("account/read"), 8)
        if not acct.get("account") and acct.get("requiresOpenaiAuth"):
            return dict(status="unauthorized", min_remaining_pct=None, buckets=[], error="登录已失效，请重新登录")
        rate = await asyncio.wait_for(rpc.request("account/rateLimits/read"), 10)
        return _normalize_codex_quota(acct, rate)
    except asyncio.TimeoutError:
        return dict(status="error", min_remaining_pct=None, buckets=[], error="查询 Codex 额度超时")
    except Exception as exc:
        return dict(status="error", min_remaining_pct=None, buckets=[], error=preview(str(exc), 220))
    finally:
        await _kill_proc(proc)


def _agy_eligibility_error(message: str) -> bool:
    return any(needle in message.lower() for needle in (
        "eligibility check failed", "not eligible", "does not support google tos",
    ))


def _agy_client_terms_unsupported(message: str) -> bool:
    low = message.casefold()
    return "client does not support google tos" in low and not any(marker in low for marker in (
        "account suspended", "account has been suspended", "account is suspended", "access blocked",
        "organization policy", "account is not eligible", "account has not accepted", "access_denied",
    ))


def _agy_quota_failure(message: str) -> dict:
    if _agy_client_terms_unsupported(message):
        return _agy_token_problem(
            "Google 返回“当前查询客户端不支持服务条款流程”，不是账号不合格的判定。"
            "需切换到此账号，由官方 Antigravity CLI 核实额度。", code="client_terms_unsupported",
        )
    if _agy_eligibility_error(message):
        return _agy_token_problem(
            "Google 拒绝了此账号的额度资格检查。请在官方 Antigravity 中用该账号确认资格及服务条款。",
            code="provider_eligibility",
        )
    return _agy_token_problem("官方 Antigravity CLI 暂未返回可核实的额度。", code="official_unavailable")


def _extract_agy_token_dict(data: dict) -> dict | None:
    token = data.get("token")
    for candidate in (token, data):
        if not isinstance(candidate, dict):
            continue
        for snake, camel in (("access_token", "accessToken"), ("refresh_token", "refreshToken"),
                             ("id_token", "idToken"), ("expires_at", "expiresAt")):
            if not candidate.get(snake) and candidate.get(camel):
                candidate[snake] = candidate[camel]
        if candidate.get("access_token") or candidate.get("refresh_token"):
            return candidate
    return None


def _is_agy_token_expired(tok: dict) -> bool:
    exp = tok.get("expiry") or tok.get("expires_at") or tok.get("expiry_date") or tok.get("expires_at_ms")
    if isinstance(exp, str) and exp.strip():
        epoch = _parse_iso_epoch(exp)
        if epoch is not None:
            return epoch <= time.time() + 60
        with suppress(ValueError):
            exp = float(exp)
    if isinstance(exp, (int, float)) and not isinstance(exp, bool):
        return (exp / 1000 if exp > 10**11 else exp) <= time.time() + 60
    return False


def _agy_token_problem(message: str, *, status: str = "error", code: str | None = None) -> dict:
    return dict(status=status, min_remaining_pct=None, buckets=[], error=message, quota_error_code=code)


def _agy_oauth_client(data: dict, token: dict) -> tuple[str, str]:
    client = data.get("oauth_client") if isinstance(data.get("oauth_client"), dict) else {}
    claims = _decode_jwt_payload(str(token.get("id_token") or data.get("id_token") or ""))
    explicit_id = client.get("client_id") or data.get("client_id") or token.get("client_id") or data.get("oauthClientId")
    audience = claims.get("azp") or claims.get("aud")
    if not isinstance(audience, str):
        audience = ""
    bound = str(explicit_id or audience).strip()
    configured_id = settings.antigravity_client_id.strip()
    client_id = bound or configured_id
    # Reuse only the client that authorized this token, never guess another client/secret pair.
    secret = str(client.get("client_secret") or data.get("client_secret") or token.get("client_secret") or "").strip()
    if not secret and client_id == configured_id:
        secret = settings.antigravity_client_secret.strip()
    return client_id, secret


class _AgyRefreshError(Exception):
    def __init__(self, message: str, *, status: str = "error", code: str | None = None):
        super().__init__(message)
        self.status = status
        self.code = code


async def _refresh_agy_oauth_token(data: dict, tok: dict, client_kwargs: dict) -> str:
    refresh_tok = str(tok.get("refresh_token") or "").strip()
    if not refresh_tok:
        raise _AgyRefreshError("此账号没有离线刷新凭据，请在 ChatCoder 中重新授权。", status="unauthorized", code="offline_grant_missing")
    client_id, secret = _agy_oauth_client(data, tok)
    if not client_id:
        raise _AgyRefreshError("此账号的旧档案缺少 OAuth 客户端身份，不能自动续期。请重新授权该账号，或切换到它后使用官方 CLI 刷新。", code="oauth_client_missing")
    form = {"client_id": client_id, "refresh_token": refresh_tok, "grant_type": "refresh_token"}
    if secret:
        form["client_secret"] = secret
    try:
        async with httpx.AsyncClient(timeout=15.0, **client_kwargs) as client:
            response = await client.post(_agy_resolve_endpoints().token, data=form)
        result = response.json()
    except httpx.HTTPError as exc:
        raise _AgyRefreshError("无法连接 Google 刷新此账号凭据，请检查网络后重试。") from exc
    except ValueError as exc:
        raise _AgyRefreshError("Google 返回了无法识别的令牌响应。") from exc
    if not isinstance(result, dict):
        raise _AgyRefreshError("Google 返回了无法识别的令牌响应。")
    if response.status_code >= 400:
        reason = result.get("error")
        if reason == "invalid_grant":
            raise _AgyRefreshError("Google 拒绝了此账号的刷新令牌，请确认原授权客户端或重新授权。", status="unauthorized")
        if reason in ("invalid_client", "unauthorized_client") or (
            reason == "invalid_request" and "secret" in str(result.get("error_description") or "").lower()
        ):
            raise _AgyRefreshError("Google 不接受此账号的 OAuth 客户端。请配置与原授权匹配的客户端和密钥。", code="oauth_client_mismatch")
        raise _AgyRefreshError(f"Google 未能刷新此账号的令牌（HTTP {response.status_code}）。")
    access = str(result.get("access_token") or "").strip()
    if not access:
        raise _AgyRefreshError("Google 刷新响应中没有访问令牌。")
    # Verify the new identity when Google supplies one, before changing any persisted credentials.
    if result.get("id_token"):
        identity = _decode_jwt_payload(str(result["id_token"]))
        expected = str(data.get("id_token_email") or "").casefold()
        reported = str(identity.get("email") or "").casefold()
        if expected and reported and reported != expected:
            raise _AgyRefreshError("Google 返回的登录身份与此账号不一致，未更新凭据。", status="unauthorized")
        tok["id_token"] = result["id_token"]
    data["oauth_client"] = {"client_id": client_id, **({"client_secret": secret} if secret else {})}
    tok["access_token"] = access
    if result.get("refresh_token"):
        tok["refresh_token"] = result["refresh_token"]
    if isinstance(result.get("expires_in"), (int, float)):
        tok["expiry"] = datetime.fromtimestamp(time.time() + result["expires_in"], tz=timezone.utc).isoformat()
    return access


_AGY_OFFICIAL_FALLBACK = {"client_terms_unsupported", "oauth_client_missing", "oauth_client_mismatch", "offline_grant_missing"}


def _matching_live_agy_blob(home: Path, row: CollaborationAccount):
    raw, data, source = _read_agy_blob(home)
    if not raw or not data:
        return None
    # A shared sidecar name is not proof of the credential the CLI will actually use.
    ident = _read_agy_identity(home, blob=(raw, data, "official_usage"))
    if not _agy_profile_matches(ident, row.account_uid, row.email):
        return None
    if _use_os_keyring():
        # If both native slots disagree, don't attribute a nameless CLI result to either account.
        for slot in (False, True):
            other = _os_keyring_read(unified=slot)
            if not other:
                continue
            other_data = _parse_json_bytes(other)
            if not _agy_profile_matches(
                _read_agy_identity(home, blob=(other, other_data, "official_usage")), row.account_uid, row.email
            ):
                return None
    return raw, data, source


async def _run_official_agy_usage(home: Path, email: str) -> dict | None:
    """Official read-only quota command; never starts a login or changes keyring slots."""
    try:
        cmd = cli.executable("antigravity")
    except cli.AgentError:
        return None
    flags = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    env = _base_env({"HOME": str(home), "USERPROFILE": str(home)})
    for env_key in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY",
                    "AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_VERTEXAI",
                    "GOOGLE_GENAI_USE_ENTERPRISE"):
        env.pop(env_key, None)
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, "usage", "--json", env=env, cwd=str(home),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **flags,
        )
        out, err = await asyncio.wait_for(proc.communicate(), timeout=15)
        if proc.returncode:
            detail = (err or out).decode("utf-8", errors="replace")
            return _agy_quota_failure(detail) if _agy_eligibility_error(detail) else None
        payload = json.loads(out)
        if not isinstance(payload, dict):
            return None
        command = payload.get("command")
        info = command.get("data") if isinstance(command, dict) else None
        if not isinstance(info, dict):
            return None
        account = info.get("account")
        reported = info.get("email") or (account.get("email") if isinstance(account, dict) else None)
        if reported and (not isinstance(reported, str) or reported.casefold() != email.casefold()):
            return None
        result = _normalize_agy_quota(payload, email)
        return {**result, "quota_source": "official_cli"} if result["buckets"] else None
    except (OSError, ValueError, asyncio.TimeoutError):
        return None
    finally:
        await _kill_proc(proc)


async def _matching_official_agy_usage(row: CollaborationAccount, email: str) -> tuple[dict, dict] | None:
    if _agy_login_switching or not row.is_active or not email:
        return None
    home = _agy_live_home()
    async with _switch_lock:
        if _agy_login_switching or not await asyncio.to_thread(_matching_live_agy_blob, home, row):
            return None
        result = await _run_official_agy_usage(home, email)
        if not result:
            return None
        after = await asyncio.to_thread(_matching_live_agy_blob, home, row)
        if not after:
            return None
        return result, after[1]


def _merge_verified_agy_grant(data: dict, live: dict) -> None:
    """Enrich matched stored grants only; never swap a saved refresh token for another grant."""
    stored = _extract_agy_token_dict(data)
    fresh = _extract_agy_token_dict(live)
    if not stored or not fresh or not stored.get("refresh_token") or stored.get("refresh_token") != fresh.get("refresh_token"):
        return
    if not _agy_oauth_client(data, stored)[0]:
        cid, secret = _agy_oauth_client(live, fresh)
        if cid:
            data["oauth_client"] = {"client_id": cid, **({"client_secret": secret} if secret else {})}
    if not _is_agy_token_expired(fresh) and _is_agy_token_expired(stored) and fresh.get("access_token"):
        for field in ("access_token", "expiry", "expiry_date", "expires_at", "expires_at_ms"):
            if field in fresh:
                stored[field] = fresh[field]
            elif field != "access_token":
                stored.pop(field, None)


def _agy_response_error(payload: dict) -> str | None:
    error = payload.get("error")
    if not error:
        return None
    if isinstance(error, str):
        return error
    if isinstance(error, dict):
        return " ".join(str(error.get(field) or "") for field in ("code", "status", "message", "reason")).strip() or "Google RPC error"
    return "Google RPC error"


async def _probe_agy_direct_http(data: dict, email: str) -> dict:
    """Query only the authorized credential for this account, independent of desktop and CLI state."""
    tok = _extract_agy_token_dict(data)
    if not tok:
        return _agy_token_problem("此账号没有可用的 OAuth 凭据，请重新授权。", status="unauthorized")
    proxy = get_proxy_url()
    client_kwargs = {"proxy": proxy} if proxy else {}
    ep = _agy_resolve_endpoints()

    async def fetch(token: str) -> list[dict]:
        project = str(data.get("project") or tok.get("project") or "").strip()
        if not project:
            async with httpx.AsyncClient(timeout=15.0, **client_kwargs) as client:
                response = await client.post(f"{ep.gateway}/v1internal:loadCodeAssist",
                                             json={"metadata": _agy_client_metadata()}, headers=_agy_build_headers(token))
                if response.status_code == 200:
                    payload = response.json()
                    if not isinstance(payload, dict):
                        raise ValueError("Invalid Antigravity plan discovery response")
                    # An HTTP-200 plan catalog can contain BOTH allowed and ineligible
                    # tiers. A reasonMessage under ineligibleTiers is not an account-level refusal.
                    if detail := _agy_response_error(payload):
                        raise httpx.HTTPStatusError(detail, request=response.request, response=response)
                    project_info = payload.get("cloudaicompanionProject")
                    project = str(project_info.get("id") or "") if isinstance(project_info, dict) else str(project_info or "")
                elif response.status_code not in (404, 405, 501):
                    raise httpx.HTTPStatusError(response.text, request=response.request, response=response)
        async def read_quota(method: str) -> dict:
            payload = await _agy_post_rpc(f"{ep.gateway}/v1internal:{method}", token, project, client_kwargs)
            if detail := _agy_response_error(payload):
                raise ValueError(detail)
            return payload

        try:
            summary = _agy_normalize_summary(await read_quota("retrieveUserQuotaSummary"))
        except Exception as exc:
            if getattr(exc, "status_code", None) not in (404, 501):
                raise
            summary = {}
        buckets = []
        for group in summary.get("groups", []):
            label = group.get("display_name") or "Antigravity"
            for entry in group.get("buckets", []):
                value, window = entry["remaining_percent"], entry["window"]
                if value is None or not window or not math.isfinite(value):
                    continue
                remaining = round(min(100, max(0, value)))
                reset = str(entry.get("reset_time") or "")
                period = {"5h": "5 小时窗口", "weekly": "7 天周限额"}.get(window, window)
                buckets.append(dict(id=entry.get("bucket_id") or f"{label}:{window}", group=label,
                                    window=window, label=f"{label} · {period}", remaining_pct=remaining,
                                    used_pct=100 - remaining, reset_at=reset, reset_epoch=_parse_iso_epoch(reset)))
        if not buckets:
            models = _agy_normalize_models(await read_quota("retrieveUserQuota"))
            for item in models:
                value = item["remaining_percent"]
                if value is None or not math.isfinite(value):
                    continue
                remaining = round(min(100, max(0, value)))
                model, reset = item["model_id"], str(item.get("reset_time") or "")
                buckets.append(dict(id=f"model:{model}", group="逐模型额度", window="model",
                                    label=model, remaining_pct=remaining, used_pct=100 - remaining,
                                    reset_at=reset, reset_epoch=_parse_iso_epoch(reset)))
        if project and buckets:
            data["project"] = project
        return buckets

    try:
        token = str(tok.get("access_token") or "").strip()
        refreshed = not token or _is_agy_token_expired(tok)
        if refreshed:
            token = await _refresh_agy_oauth_token(data, tok, client_kwargs)
        try:
            buckets = await fetch(token)
        except Exception as exc:
            status_code = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
            if refreshed or status_code != 401 or _agy_eligibility_error(str(exc)):
                raise
            buckets = await fetch(await _refresh_agy_oauth_token(data, tok, client_kwargs))
    except _AgyRefreshError as exc:
        return _agy_token_problem(str(exc), status=exc.status, code=exc.code)
    except Exception as exc:
        if _agy_eligibility_error(str(exc)):
            return _agy_quota_failure(str(exc))
        status_code = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
        if status_code in (401, 403):
            return _agy_token_problem(f"Google 未授权此账号读取额度（HTTP {status_code}），请确认此账号的授权。")
        reason = f"（HTTP {status_code}）" if status_code else ""
        return _agy_token_problem(f"未能从 Google 获取此账号额度{reason}，请检查网络后重试。", code="quota_unavailable")

    if not buckets:
        return _agy_token_problem("Google 没有返回此账号的额度，未估算或复制其他账号的数字。", status="unknown")
    status, minimum = _compute_status(buckets)
    return dict(status=status, min_remaining_pct=minimum, ordinary_allowed=minimum is None or minimum > 0,
                plan_type=str(data.get("auth_method") or "google_oauth"), email=email, buckets=buckets,
                credits=None, error="", quota_source="direct")


async def sync_local_accounts(provider: str | None = None) -> None:
    """扫描已登录账号；只同步所请求的供应商，不触碰另一家的凭据。"""
    live_map: dict[str, tuple[Path, dict | None]] = {}
    agy_blob = None
    epoch = _agy_login_epoch
    if provider in (None, "codex"):
        codex_home = _codex_live_home()
        live_map["codex"] = (codex_home, await asyncio.to_thread(_read_codex_identity, codex_home))
    if provider in (None, "antigravity") and not _agy_login_switching:
        agy_home = _agy_live_home()
        agy_blob = await asyncio.to_thread(_read_agy_blob, agy_home)
        live_map["antigravity"] = (agy_home, _read_agy_identity(agy_home, blob=agy_blob))
    if not live_map:
        return

    def patch(db) -> list[str]:
        ts = now()
        changed_providers: list[str] = []
        for provider, (src_home, ident) in live_map.items():
            if provider == "antigravity" and (_agy_login_switching or epoch != _agy_login_epoch or agy_blob is None):
                continue
            rows = list(
                db.scalars(
                    select(CollaborationAccount).where(CollaborationAccount.provider == provider)
                )
            )
            if not ident:
                if any(r.is_active for r in rows):
                    for r in rows:
                        r.is_active = False
                    changed_providers.append(provider)
                continue

            uid = ident["account_uid"]
            prev_active = next((r for r in rows if r.is_active), None)
            existing = next((r for r in rows if r.account_uid == uid), None)
            if existing is None:
                slug = f"{provider}-{uuid.uuid4().hex[:10]}"
                existing = CollaborationAccount(
                    provider=provider,
                    account_uid=uid,
                    label=ident["label"][:120],
                    email=ident["email"][:200],
                    plan_type=ident["plan_type"][:60],
                    profile_dir=slug,
                    is_active=True,
                    created_at=ts,
                    updated_at=ts,
                )
                db.add(existing)
                db.flush()
                changed_providers.append(provider)
            else:
                if ident["email"] and not existing.email:
                    existing.email = ident["email"][:200]
                if ident["plan_type"] and not existing.plan_type:
                    existing.plan_type = ident["plan_type"][:60]
                if prev_active is None or prev_active.id != existing.id:
                    changed_providers.append(provider)
                existing.updated_at = ts
            if provider == "antigravity":
                # Desktop discovery can enroll a new account, but cannot roll a stored token back.
                if db.get(CollaborationAccountSecret, existing.id) is None:
                    data = _agy_payload(src_home, agy_blob)
                    if data is not None:
                        _put_agy_secret(db, existing, data)
            else:
                if raw := _codex_credential(src_home, uid):
                    _save_codex_credential(_profile_path(provider, existing.profile_dir), uid, raw)
            for r in rows:
                r.is_active = r.id == existing.id
            existing.is_active = True
        db.commit()
        return changed_providers

    changed = await run_write_locked(patch, label="collaboration.accounts.sync")
    for provider in set(changed):
        for key in list(_quota_cache):
            if key[0] == provider:
                _quota_cache.pop(key, None)
        catalog.invalidate(provider)


def _account_dto(row: CollaborationAccount, quota: dict | None = None) -> dict:
    q = quota if quota is not None else (row.quota or {})
    email = row.email or q.get("email") or ""
    label = row.label or email or f"{row.provider} #{row.id}"
    if row.provider == "antigravity":
        if not row.account_uid.startswith("antigravity:local:"):
            email = row.account_uid.removeprefix("antigravity:")
        else:
            email = row.email or ""
        if quota is None and q.get("account_uid") != row.account_uid:
            q = {}
        if email and re.fullmatch(r"[^\s@]+@[^\s@]+", label):
            label = email
    return dict(
        id=row.id,
        provider=row.provider,
        account_uid=row.account_uid,
        label=label,
        email=email,
        plan_type=q.get("plan_type") or row.plan_type or "",
        is_active=bool(row.is_active),
        status=q.get("status") or ("ok" if q else "unknown"),
        min_remaining_pct=q.get("min_remaining_pct"),
        ordinary_allowed=q.get("ordinary_allowed"),
        buckets=q.get("buckets") or [],
        credits=q.get("credits"),
        error=q.get("error") or "",
        quota_updated_at=row.quota_updated_at,
        quota_stale=bool(q.get("quota_stale")),
        quota_last_success_at=q.get("quota_last_success_at"),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _agy_profile_mismatch() -> dict:
    return dict(status="unauthorized", min_remaining_pct=None, buckets=[],
                error="保存的凭据缺失或不属于这个账号。请重新授权此账号；不会使用其他账号代替。")


def _quota_matches_row(row: CollaborationAccount, quota: dict) -> bool:
    return row.provider != "antigravity" or quota.get("account_uid") == row.account_uid


async def _probe_account_row(row: CollaborationAccount) -> dict:
    if row.provider == "codex":
        profile = _profile_path(row.provider, row.profile_dir)
        raw = await asyncio.to_thread(_codex_credential, profile, row.account_uid, allow_backup=True)
        if not raw:
            return _agy_token_problem("保存的 Codex 凭据缺失或不属于此账号，请重新授权。", status="unauthorized")
        await asyncio.to_thread(_save_codex_credential, profile, row.account_uid, raw)
        result = await probe_codex_profile(profile)
        after = await asyncio.to_thread(_codex_credential, profile, row.account_uid)
        if not after or (row.email and result.get("email") and row.email.casefold() != result["email"].casefold()):
            await asyncio.to_thread(_save_codex_credential, profile, row.account_uid, raw)
            return _agy_token_problem("Codex 返回了不匹配的账号，未使用其他账号的额度。", status="unauthorized")
        return result
    return await _probe_saved_agy_account(row)


async def _probe_saved_agy_account(row: CollaborationAccount) -> dict:
    def load_secret(db):
        current = db.get(CollaborationAccount, row.id)
        if not current or current.account_uid != row.account_uid:
            return None
        record = _read_or_migrate_agy_secret(db, current)
        db.commit()
        return record

    try:
        record = await run_write_locked(load_secret, label="collaboration.accounts.load_agy_secret")
    except HTTPException as exc:
        return {**_agy_token_problem(str(exc.detail)), "account_uid": row.account_uid}
    if record is None:
        return {**_agy_profile_mismatch(), "account_uid": row.account_uid}
    data, previous = record
    raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
    email = row.email if row.account_uid.startswith("antigravity:local:") else row.account_uid.removeprefix("antigravity:")
    result = await _probe_agy_direct_http(data, email)
    if result.get("quota_error_code") in _AGY_OFFICIAL_FALLBACK:
        official = await _matching_official_agy_usage(row, email)
        if official:
            check, live_data = official
            if check.get("buckets"):
                _merge_verified_agy_grant(data, live_data)
                result = {**check, "plan_type": str(data.get("auth_method") or row.plan_type or "google_oauth")}
            elif check.get("quota_error_code") in ("client_terms_unsupported", "provider_eligibility"):
                result = {**check, "error": "官方 Antigravity CLI 也未能读取该账号的额度。请使用此账号在官方客户端确认服务条款和授权。"}
    if email and result.get("email") and email.casefold() != str(result["email"]).casefold():
        return {**_agy_profile_mismatch(), "account_uid": row.account_uid}
    renewed = json.dumps(data, ensure_ascii=False).encode("utf-8")
    if renewed != raw:
        def save_secret(db):
            sealed = account_secrets.seal(vault_root().parent, row.id, row.account_uid, renewed, create_key=False)
            db.execute(update(CollaborationAccountSecret)
                       .where(CollaborationAccountSecret.account_id == row.id,
                              CollaborationAccountSecret.ciphertext == previous)
                       .values(ciphertext=sealed))
            db.commit()
        await run_write_locked(save_secret, label="collaboration.accounts.refresh_agy_secret")
    return {**result, "account_uid": row.account_uid}


def _apply_quota_to_row(row: CollaborationAccount, q: dict, ts: int) -> None:
    previous = row.quota or {}
    if row.provider == "antigravity" and q.get("buckets"):
        q = {**q, "quota_last_success_at": ts}
    elif (row.provider == "antigravity" and q.get("account_uid") == row.account_uid
          and previous.get("account_uid") == row.account_uid and previous.get("buckets")
          and q.get("quota_error_code") in (_AGY_OFFICIAL_FALLBACK | {"quota_unavailable"})):
        known_at = previous.get("quota_last_success_at") or row.quota_updated_at
        if known_at:
            cutoff = int(time.time())
            buckets = [item for item in previous["buckets"]
                       if not item.get("reset_epoch") or item["reset_epoch"] > cutoff]
            if buckets:
                q = {**q, "buckets": buckets, "quota_stale": True, "quota_last_success_at": known_at}
    row.quota = q
    row.quota_updated_at = ts
    if q.get("email") and not row.email:
        row.email = str(q["email"])[:200]
        if not row.label or row.label.startswith(("Codex 账号", "Antigravity 账号")):
            row.label = row.email[:120]
    if q.get("plan_type"):
        row.plan_type = str(q["plan_type"])[:60]
    row.updated_at = ts


async def _persist_probed_quotas(probed_map: dict[int, dict]) -> dict[int, dict]:
    """将探测结果原子落库并刷新内存缓存，返回以最新数据库行生成的账号 DTO 映射。"""
    if not probed_map:
        return {}
    ts = now()

    def save_quotas(db) -> dict[int, tuple[str, dict, dict]]:
        saved: dict[int, tuple[str, dict, dict]] = {}
        for acc_id, q in probed_map.items():
            r = db.get(CollaborationAccount, acc_id)
            if not r:
                continue
            _apply_quota_to_row(r, q, ts)
            saved[acc_id] = (r.provider, _account_dto(r, r.quota), r.quota)
        db.commit()
        return saved

    saved_entries = await run_write_locked(save_quotas, label="collaboration.accounts.quota_save")
    end_mono = time.monotonic()
    dtos: dict[int, dict] = {}
    for acc_id, (provider, dto, cached) in saved_entries.items():
        _quota_cache[(provider, acc_id)] = (end_mono, cached)
        dtos[acc_id] = dto
    return dtos


async def _probe_and_save_single(row: CollaborationAccount, *, swallow_unexpected: bool) -> dict | None:
    """按 account_id 串行探测并落库，防止同账号并发触碰凭据目录与缓存乱序覆写。"""
    async with _probe_lock(row.id):
        try:
            quota = await _probe_account_row(row)
        except Exception as exc:
            if swallow_unexpected:
                return None
            quota = dict(
                status="error",
                min_remaining_pct=None,
                buckets=[],
                error=preview(str(exc), 220) or "刷新额度失败",
            )
            if row.provider == "antigravity":
                quota["account_uid"] = row.account_uid
        dtos = await _persist_probed_quotas({row.id: quota})
        if row.id not in dtos:
            return None
        return dtos[row.id]


async def list_accounts(provider: str | None = None, refresh: bool = False) -> list[dict]:
    if provider and provider not in PROVIDERS:
        raise HTTPException(422, "仅支持 codex 或 antigravity 账号")
    await sync_local_accounts(provider)
    async with async_session_factory() as db:
        stmt = select(CollaborationAccount)
        if provider:
            stmt = stmt.where(CollaborationAccount.provider == provider)
        rows = list(
            await db.scalars(
                stmt.order_by(
                    CollaborationAccount.provider.asc(),
                    CollaborationAccount.is_active.desc(),
                    CollaborationAccount.id.asc(),
                )
            )
        )
    if not rows:
        return []

    mono = time.monotonic()
    to_probe: list[CollaborationAccount] = []
    cached_map: dict[int, dict] = {}
    for row in rows:
        key = (row.provider, row.id)
        hit = _quota_cache.get(key)
        if not refresh and hit and _quota_matches_row(row, hit[1]) and (mono - hit[0] < _QUOTA_CACHE_TTL):
            cached_map[row.id] = hit[1]
        elif not refresh and row.quota and _quota_matches_row(row, row.quota) and row.quota_updated_at and (now() - row.quota_updated_at < int(_QUOTA_CACHE_TTL * 1000)):
            cached_map[row.id] = row.quota
            _quota_cache[key] = (mono, row.quota)
        else:
            to_probe.append(row)

    probed_dtos: dict[int, dict] = {}
    if to_probe:
        results = await asyncio.gather(
            *(_probe_and_save_single(r, swallow_unexpected=True) for r in to_probe),
            return_exceptions=True,
        )
        for r, item in zip(to_probe, results, strict=True):
            if isinstance(item, dict):
                probed_dtos[r.id] = item

    return [probed_dtos.get(r.id) or _account_dto(r, cached_map.get(r.id)) for r in rows]


async def refresh_account(account_id: int) -> dict:
    """单独刷新账号；Antigravity 使用库内凭据，Codex 使用独立档案。"""
    async with async_session_factory() as db:
        row = await db.get(CollaborationAccount, account_id)
    if not row:
        raise HTTPException(404, "账号不存在")

    if row.provider != "antigravity":
        await sync_local_accounts(row.provider)

    async with async_session_factory() as db:
        row = await db.get(CollaborationAccount, account_id)
    if not row:
        raise HTTPException(404, "账号不存在")

    dto = await _probe_and_save_single(row, swallow_unexpected=False)
    if dto is None:
        raise HTTPException(404, "账号不存在")
    return dto


async def activate_account(account_id: int) -> dict:
    """原子切换指定账号为本机当前激活账号（切换前先备份旧账号已刷新的令牌）。"""
    async with _switch_lock:
        def patch(db):
            target = db.get(CollaborationAccount, account_id)
            if not target:
                raise HTTPException(404, "账号不存在")
            provider = target.provider
            target_dir = _profile_path(provider, target.profile_dir)
            if provider != "antigravity" and not target_dir.is_dir():
                raise HTTPException(409, "账号凭据文件缺失，请重新登录该账号")
            live_home = _codex_live_home() if provider == "codex" else _agy_live_home()
            siblings = list(
                db.scalars(
                    select(CollaborationAccount).where(CollaborationAccount.provider == provider)
                )
            )
            agy_data = None
            codex_data = None
            if provider == "antigravity":
                from . import runtime
                if any(any(m.get("agent") == provider for m in (run.room.members or [])) for run in runtime.active.values()):
                    raise HTTPException(409, "请先等待正在使用 Antigravity 的协作轮次结束，再切换账号")
                record = _read_or_migrate_agy_secret(db, target)
                if not record:
                    raise HTTPException(409, _agy_profile_mismatch()["error"])
                agy_data = record[0]
            else:
                codex_data = _codex_credential(target_dir, target.account_uid, allow_backup=True)
                if codex_data is None:
                    raise HTTPException(409, "保存的 Codex 凭据缺失或不属于目标账号，请重新授权。")
            current_active = next((s for s in siblings if s.is_active), None)
            if provider == "codex" and current_active and current_active.id != target.id:
                if raw := _codex_credential(live_home, current_active.account_uid):
                    _save_codex_credential(_profile_path(provider, current_active.profile_dir), current_active.account_uid, raw)
            ok = _restore_to_home(provider, live_home, agy_data=agy_data, codex_data=codex_data)
            if not ok:
                raise HTTPException(409, "无法切换账号，请在官方应用确认当前登录状态后重试")
            ts = now()
            for s in siblings:
                s.is_active = s.id == target.id
                if s.id == target.id:
                    s.updated_at = ts
            db.commit()
            return target.id, provider, _account_dto(target)

        _, provider, dto = await run_write_locked(patch, label="collaboration.accounts.activate")
        for key in list(_quota_cache):
            if key[0] == provider:
                _quota_cache.pop(key, None)
        catalog.invalidate(provider)
        return dto


async def rename_account(account_id: int, label: str) -> dict:
    clean = label.strip()[:120]
    if not clean:
        raise HTTPException(422, "账号备注不能为空")

    def patch(db):
        row = db.get(CollaborationAccount, account_id)
        if not row:
            raise HTTPException(404, "账号不存在")
        row.label = clean
        row.updated_at = now()
        db.commit()
        return _account_dto(row)

    return await run_write_locked(patch, label="collaboration.accounts.rename")


async def delete_account(account_id: int) -> bool:
    def patch(db):
        row = db.get(CollaborationAccount, account_id)
        if not row:
            raise HTTPException(404, "账号不存在")
        if row.is_active:
            raise HTTPException(409, "无法删除当前正在使用的账号，请先切换到其他账号")
        provider = row.provider
        pdir = _profile_path(provider, row.profile_dir)
        db.delete(row)
        db.commit()
        return provider, pdir

    provider, pdir = await run_write_locked(patch, label="collaboration.accounts.delete")
    _quota_cache.pop((provider, account_id), None)
    _account_probe_locks.pop(account_id, None)
    shutil.rmtree(pdir, ignore_errors=True)
    return True


# ── 隔离多账号登录会话 ──────────────────────────────────────────────

@dataclass
class LoginSession:
    login_id: str
    provider: str
    method: str
    label: str
    activate: bool
    temp_dir: Path
    status: str = "pending"  # pending | completed | failed | cancelled
    auth_url: str = ""
    verification_url: str = ""
    user_code: str = ""
    needs_code: bool = False
    error: str = ""
    account: dict | None = None
    created_mono: float = field(default_factory=time.monotonic)
    proc: asyncio.subprocess.Process | None = None
    task: asyncio.Task | None = None

    def to_dict(self) -> dict:
        return dict(
            login_id=self.login_id,
            provider=self.provider,
            method=self.method,
            status=self.status,
            auth_url=self.auth_url,
            verification_url=self.verification_url,
            user_code=self.user_code,
            needs_code=self.needs_code,
            error=self.error,
            account=self.account,
        )


_login_sessions: dict[str, LoginSession] = {}


def _prune_logins() -> None:
    cutoff = time.monotonic() - _LOGIN_TTL
    for lid, sess in list(_login_sessions.items()):
        if sess.created_mono < cutoff and sess.status != "pending":
            shutil.rmtree(sess.temp_dir, ignore_errors=True)
            _login_sessions.pop(lid, None)


async def _save_logged_in_profile(
    provider: str,
    src_home: Path,
    *,
    custom_label: str = "",
    activate: bool = False,
    quota: dict | None = None,
) -> dict:
    agy_blob = _read_agy_blob(src_home) if provider == "antigravity" else None
    ident = _read_codex_identity(src_home) if provider == "codex" else _read_agy_identity(src_home, blob=agy_blob)
    if not ident:
        raise RuntimeError("未检测到登录后的凭据文件")
    if quota and quota.get("email") and not ident["email"]:
        ident["email"] = str(quota["email"])
    if quota and quota.get("plan_type") and not ident["plan_type"]:
        ident["plan_type"] = str(quota["plan_type"])
    if quota and provider == "antigravity":
        quota = {**quota, "account_uid": ident["account_uid"]}

    def patch(db):
        ts = now()
        rows = list(
            db.scalars(
                select(CollaborationAccount).where(CollaborationAccount.provider == provider)
            )
        )
        existing = next((r for r in rows if r.account_uid == ident["account_uid"]), None)
        should_activate = activate or (not rows if provider == "antigravity" else not any(r.is_active for r in rows))
        if existing is None:
            slug = f"{provider}-{uuid.uuid4().hex[:10]}"
            existing = CollaborationAccount(
                provider=provider,
                account_uid=ident["account_uid"],
                label=(custom_label.strip() or ident["label"])[:120],
                email=ident["email"][:200],
                plan_type=ident["plan_type"][:60],
                profile_dir=slug,
                is_active=False,
                quota=quota,
                quota_updated_at=ts if quota else None,
                created_at=ts,
                updated_at=ts,
            )
            db.add(existing)
            db.flush()
        else:
            if custom_label.strip():
                existing.label = custom_label.strip()[:120]
            if ident["email"]:
                existing.email = ident["email"][:200]
            if ident["plan_type"]:
                existing.plan_type = ident["plan_type"][:60]
            if quota:
                existing.quota = quota
                existing.quota_updated_at = ts
            existing.updated_at = ts
        if provider == "antigravity":
            data = _agy_payload(src_home, agy_blob)
            if data is None:
                raise RuntimeError("未能保存此账号的凭据")
            _put_agy_secret(db, existing, data)
        else:
            raw = _codex_credential(src_home, existing.account_uid)
            if raw is None:
                raise RuntimeError("未能保存此账号的凭据")
            _save_codex_credential(_profile_path(provider, existing.profile_dir), existing.account_uid, raw)
        db.commit()
        return existing.id, should_activate, _account_dto(existing, quota)

    acc_id, should_activate, dto = await run_write_locked(patch, label="collaboration.accounts.add")
    if should_activate:
        dto = await activate_account(acc_id)
    return dto


async def start_login(
    provider: str,
    *,
    method: str = "browser",
    api_key: str = "",
    label: str = "",
    activate: bool = False,
) -> dict:
    """在独立隔离目录启动新账号登录，不干扰当前正在使用的主账号。"""
    if provider not in PROVIDERS:
        raise HTTPException(422, "仅支持 codex 或 antigravity")
    _prune_logins()
    temp_dir = Path(tempfile.mkdtemp(prefix=f"cc-login-{provider}-"))
    login_id = uuid.uuid4().hex[:14]
    session = LoginSession(
        login_id=login_id,
        provider=provider,
        method=method,
        label=label,
        activate=activate,
        temp_dir=temp_dir,
    )
    _login_sessions[login_id] = session

    try:
        if provider == "codex":
            await _start_codex_login(session, api_key=api_key)
        else:
            # Save the current app login, even if the account page has never been opened.
            await sync_local_accounts("antigravity")
            await _start_agy_login(session)
    except HTTPException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        _login_sessions.pop(login_id, None)
        raise
    except Exception as exc:
        session.status = "failed"
        session.error = preview(str(exc), 260)
        if session.proc:
            await _kill_proc(session.proc)
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise HTTPException(502, session.error) from exc
    return session.to_dict()


async def _start_codex_login(session: LoginSession, *, api_key: str = "") -> None:
    await asyncio.to_thread(cli.locate_codex)
    cmd = cli.executable("codex")
    flags = (
        {"creationflags": subprocess.CREATE_NO_WINDOW}
        if os.name == "nt"
        else {"start_new_session": True}
    )
    env = _base_env({"CODEX_HOME": str(session.temp_dir)})
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        "app-server",
        cwd=str(session.temp_dir),
        env=env,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        limit=8 * 1024 * 1024,
        **flags,
    )
    session.proc = proc
    rpc = cli.Codex(proc)
    await asyncio.wait_for(rpc.init(), 10)

    if session.method == "api_key":
        key = api_key.strip()
        if not key:
            raise HTTPException(422, "请输入 OpenAI API Key")
        await asyncio.wait_for(rpc.request("account/login/start", type="apiKey", apiKey=key), 12)
        await _kill_proc(proc)
        quota = await probe_codex_profile(session.temp_dir)
        session.account = await _save_logged_in_profile(
            "codex", session.temp_dir, custom_label=session.label, activate=session.activate, quota=quota
        )
        session.status = "completed"
        shutil.rmtree(session.temp_dir, ignore_errors=True)
        return

    login_type = "chatgptDeviceCode" if session.method == "device" else "chatgpt"
    res = await asyncio.wait_for(rpc.request("account/login/start", type=login_type), 15)
    session.auth_url = str(res.get("authUrl") or "")
    session.verification_url = str(res.get("verificationUrl") or "")
    session.user_code = str(res.get("userCode") or "")
    remote_login_id = str(res.get("loginId") or "")

    async def wait_codex() -> None:
        try:
            deadline = time.monotonic() + 300
            while time.monotonic() < deadline:
                remaining = max(1.0, deadline - time.monotonic())
                obj = await asyncio.wait_for(cli.read(proc), min(remaining, 30.0))
                if obj.get("method") == "account/login/completed":
                    params = obj.get("params") or {}
                    if remote_login_id and params.get("loginId") and params.get("loginId") != remote_login_id:
                        continue
                    if params.get("success"):
                        acct = await asyncio.wait_for(rpc.request("account/read"), 10)
                        rate = await asyncio.wait_for(rpc.request("account/rateLimits/read"), 10)
                        quota = _normalize_codex_quota(acct, rate)
                        await _kill_proc(proc)
                        session.account = await _save_logged_in_profile(
                            "codex",
                            session.temp_dir,
                            custom_label=session.label,
                            activate=session.activate,
                            quota=quota,
                        )
                        session.status = "completed"
                    else:
                        session.status = "failed"
                        session.error = str(params.get("error") or "Codex 登录失败")
                    return
            session.status = "failed"
            session.error = "登录等待超时，请重试"
        except asyncio.CancelledError:
            session.status = "cancelled"
        except Exception as exc:
            if session.status == "pending":
                session.status = "failed"
                session.error = preview(str(exc), 220)
        finally:
            await _kill_proc(proc)
            shutil.rmtree(session.temp_dir, ignore_errors=True)

    session.task = asyncio.create_task(wait_codex())


def _collect_agy_login_blob(home: Path, shared_before: dict[bool, bytes | None], auth_url: str = "") -> None:
    local = _read_agy_blob(home)
    candidates = [local] if local[1] else []
    for slot, before in shared_before.items():
        raw = _os_keyring_read(unified=slot)
        data = _parse_json_bytes(raw)
        if raw != before and raw and data:
            candidates.append((raw, data, "login_keyring"))
    if not candidates:
        raise RuntimeError("没有读取到本次登录的新凭据，请确认已在官方授权页选对账号")
    identities = [(blob, _read_agy_identity(home, blob=blob)) for blob in candidates]
    named_uids = {ident["account_uid"] for _, ident in identities if ident and ident["email"]}
    if len(named_uids) > 1 or (not named_uids and len({blob[0] for blob, _ in identities}) > 1):
        raise RuntimeError("检测到多个不同的登录身份，未保存任何账号；请只打开一个授权窗口重试")
    # Prefer the freshest shared token carrying a known identity; retain the local file when it's the only result.
    blob, ident = next(((blob, ident) for blob, ident in reversed(identities) if ident and ident["email"]),
                       identities[0])
    raw, data, _ = blob
    if ident and ident["email"] and not _read_agy_identity(home, blob=(raw, data, "canonical"))["email"]:
        raw = json.dumps({**data, "id_token_email": ident["email"]}, ensure_ascii=False).encode("utf-8")
    auth = urlsplit(auth_url)
    authorize = urlsplit(_agy_resolve_endpoints().authorize)
    client_id = parse_qs(auth.query).get("client_id", [""])[0]
    if client_id and auth.scheme == "https" and auth.netloc == authorize.netloc and auth.path == authorize.path:
        saved = _parse_json_bytes(raw)
        if saved and not saved.get("client_id") and not saved.get("oauth_client"):
            raw = json.dumps({**saved, "client_id": client_id}, ensure_ascii=False).encode("utf-8")
    _write_atomic_bytes(home / _AGY_TOKEN_REL, raw)


async def _start_agy_login(session: LoginSession) -> None:
    global _agy_login_switching, _agy_login_epoch
    cmd = cli.executable("antigravity")
    flags = (
        {"creationflags": subprocess.CREATE_NO_WINDOW}
        if os.name == "nt"
        else {"start_new_session": True}
    )
    use_keyring = _use_os_keyring()
    if use_keyring and _agy_login_switching:
        raise HTTPException(409, "已有 Antigravity 登录正在进行，请先完成或取消")
    if use_keyring:
        _agy_login_switching = True
        _agy_login_epoch += 1

    owns_lock = False
    before: dict[bool, bytes | None] = {}

    def release_login_lock():
        global _agy_login_switching, _agy_login_epoch
        nonlocal owns_lock
        if owns_lock:
            owns_lock = False
            _switch_lock.release()
        if use_keyring:
            _agy_login_switching = False
            _agy_login_epoch += 1

    try:
        if use_keyring:
            await _switch_lock.acquire()
            owns_lock = True
            before = {slot: await asyncio.to_thread(_os_keyring_read, unified=slot) for slot in (False, True)}
        env = _base_env({"USERPROFILE": str(session.temp_dir), "HOME": str(session.temp_dir)})
        use_no_browser = session.method == "no_browser"
        args = ["login", "--no-browser"] if use_no_browser else ["login"]
        proc = await asyncio.create_subprocess_exec(
            *cmd, *args, cwd=str(session.temp_dir), env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT, **flags,
        )
    except BaseException:
        release_login_lock()
        raise

    session.proc = proc
    session.needs_code = use_no_browser
    url_found = asyncio.Event()
    output_lines: list[str] = []

    async def capture_login() -> None:
        assert proc.stdout is not None
        while True:
            line_bytes = await proc.stdout.readline()
            if not line_bytes:
                break
            line = line_bytes.decode("utf-8", errors="replace").strip()
            if line:
                output_lines.append(line)
                if len(output_lines) > 8:
                    output_lines.pop(0)
                if not session.auth_url and (match := _URL_RE.search(line)):
                    session.auth_url = match.group(0).rstrip(").,]")
                    url_found.set()
        if await proc.wait():
            raise RuntimeError(_agy_quota_failure("\n".join(output_lines[-4:]) or "Antigravity 登录未完成")["error"])
        await asyncio.to_thread(_collect_agy_login_blob, session.temp_dir, before, session.auth_url)

    async def wait_agy() -> None:
        try:
            try:
                await asyncio.wait_for(capture_login(), 300)
            finally:
                try:
                    await _kill_proc(proc)
                finally:
                    try:
                        if use_keyring:
                            await asyncio.to_thread(_restore_agy_slots, before)
                    finally:
                        release_login_lock()
            # Credentials are restored before persisting or probing. No CLI probing with a staged login.
            ident = _read_agy_identity(session.temp_dir)
            if not ident:
                raise RuntimeError("未检测到本次登录的凭据")
            session.account = await _save_logged_in_profile(
                "antigravity", session.temp_dir, custom_label=session.label, activate=session.activate,
            )
            session.status = "completed"
        except asyncio.CancelledError:
            session.status = "cancelled"
        except asyncio.TimeoutError:
            session.status = "failed"
            session.error = "Antigravity 登录等待超时"
        except Exception as exc:
            session.status = "failed"
            session.error = preview(str(exc), 220)
        finally:
            url_found.set()
            shutil.rmtree(session.temp_dir, ignore_errors=True)

    session.task = asyncio.create_task(wait_agy())
    with suppress(asyncio.TimeoutError):
        await asyncio.wait_for(url_found.wait(), 5.0)
    if session.status == "failed":
        raise RuntimeError(session.error or "启动 Antigravity 登录失败")


def get_login_status(login_id: str) -> dict:
    session = _login_sessions.get(login_id)
    if not session:
        raise HTTPException(404, "登录会话不存在或已过期")
    return session.to_dict()


async def complete_login(login_id: str, code: str) -> dict:
    """为 Antigravity --no-browser 模式提交授权码（支持粘贴完整回调 URL 自动提取 code）。"""
    session = _login_sessions.get(login_id)
    if not session:
        raise HTTPException(404, "登录会话不存在或已过期")
    if session.status != "pending" or not session.proc or not session.proc.stdin:
        return session.to_dict()
    raw = code.strip()
    if raw.startswith(("http://", "https://")):
        qs = parse_qs(urlsplit(raw).query)
        if qs.get("code"):
            raw = qs["code"][0].strip()
    if not raw:
        raise HTTPException(422, "请粘贴授权码或回调链接")
    try:
        session.proc.stdin.write((raw + "\n").encode("utf-8"))
        await session.proc.stdin.drain()
    except OSError as exc:
        raise HTTPException(409, f"写入授权码失败：{exc}") from exc
    if session.task:
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(asyncio.shield(session.task), 15.0)
    return session.to_dict()


async def cancel_login(login_id: str) -> bool:
    session = _login_sessions.get(login_id)
    if not session or session.status != "pending":
        return True
    session.status = "cancelled"
    if session.task and not session.task.done():
        session.task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await session.task
    if session.proc:
        await _kill_proc(session.proc)
    shutil.rmtree(session.temp_dir, ignore_errors=True)
    return True


# ── 双模式续接摘要构造 ──────────────────────────────────────────────

def build_resume_summary(
    room: Room,
    rounds: list[Round],
    agent: str,
    *,
    round_id: int | None = None,
) -> dict:
    """plan-20261213-collab-v2：生成新对话续接的结构化任务执行摘要，尽量压缩上下文以降低新账号额度消耗。"""
    ordered = sorted(rounds, key=lambda r: r.id)
    target_round = (
        next((r for r in ordered if r.id == round_id), None)
        if round_id is not None
        else (ordered[-1] if ordered else None)
    )
    has_original_context = bool((room.contexts or {}).get(agent))
    if not target_round:
        return dict(
            has_original_context=has_original_context,
            context_id=(room.contexts or {}).get(agent) or "",
            round_id=None,
            summary="请继续完成本协作会话中的当前任务。",
            resume_prompt="账号已切换，请从上次中断处继续完成上述任务。",
        )

    parts: list[str] = [
        "【任务续接摘要（已切换账号并在新对话中继续）】",
        f"原始任务：\n{preview(target_round.prompt, 1200)}",
    ]

    # 若有前置历史轮次，压缩最近 2 轮目标与进展（包含曾因额度中断的原始任务）
    earlier = [r for r in ordered if r.id < target_round.id][-2:]
    if earlier:
        hist_lines: list[str] = []
        for r in earlier:
            replies = [
                f"{catalog.NAMES.get(j.get('agent', ''), j.get('agent', ''))}({j.get('state', '')})：{preview(j.get('text', ''), 240)}"
                for j in (r.jobs or [])
                if j.get("text")
            ]
            suffix = "；".join(replies) if replies else "无文本产出"
            hist_lines.append(f"- 历史轮 #{r.id}（{preview(r.prompt, 200)}）：{suffix}")
        if hist_lines:
            parts.append("前期任务与背景：\n" + "\n".join(hist_lines))

    # 若本轮是规划编排模式，附带计划进度
    plan = getattr(target_round, "plan", None)
    if isinstance(plan, dict) and plan.get("steps"):
        step_lines: list[str] = []
        for idx, step in enumerate(plan["steps"], 1):
            st = step.get("status") or "pending"
            role_label = step.get("role_name") or step.get("role_key") or ""
            ag_name = catalog.NAMES.get(step.get("agent", ""), step.get("agent", ""))
            step_lines.append(
                f"{idx}. [{st}] {step.get('title', '')}（{role_label} · {ag_name}）"
            )
        parts.append("协作执行计划进度：\n" + "\n".join(step_lines))

    # 汇总本轮已完成与中断进展、改动文件
    completed_notes: list[str] = []
    interrupted_notes: list[str] = []
    touched_files: dict[str, None] = {}
    for j in target_round.jobs or []:
        ag = j.get("agent", "")
        ag_label = catalog.NAMES.get(ag, ag)
        role_tag = f"（{j['role_name']}）" if j.get("role_name") else ""
        for fc in j.get("file_changes") or []:
            p = fc.get("path") if isinstance(fc, dict) else None
            if p:
                touched_files[str(p)] = None
        for p in j.get("files") or []:
            if p:
                touched_files[str(p)] = None
        if j.get("state") == "done":
            completed_notes.append(f"- {ag_label}{role_tag} 已完成：{preview(j.get('text', ''), 600)}")
        elif ag == agent or j.get("state") in ("failed", "stopped", "queued"):
            tool_count = len(j.get("tools") or [])
            partial = preview(j.get("text", ""), 500)
            err = preview(j.get("error", ""), 200)
            detail = f"已执行 {tool_count} 次工具"
            if err:
                detail += f"，中断原因：{err}"
            if partial:
                detail += f"\n  已产出内容：{partial}"
            interrupted_notes.append(f"- {ag_label}{role_tag}（状态：{j.get('state')}）：{detail}")

    if completed_notes:
        parts.append("本轮已完成阶段：\n" + "\n".join(completed_notes))
    if touched_files:
        parts.append("工作区已涉及文件：\n" + "\n".join(f"- {p}" for p in list(touched_files)[:24]))
    if interrupted_notes:
        parts.append("中断位置与待续接情况：\n" + "\n".join(interrupted_notes))

    parts.append(
        "续接要求：\n请先快速核实当前工作区已落盘的文件状态，避免重复已完成的工作，接着从中断处完成剩余开发、验证并汇总最终结果。"
    )
    return dict(
        has_original_context=has_original_context,
        context_id=(room.contexts or {}).get(agent) or "",
        round_id=target_round.id,
        summary="\n\n".join(parts),
        resume_prompt="账号已切换，请核实当前状态并从上次中断处继续完成上述任务。",
    )
