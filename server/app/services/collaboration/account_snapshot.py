"""plan-20261216-87：侧栏只取已登记的额度快照，不能在 GET 中发起外部刷新。"""
import re

from fastapi import HTTPException
from sqlalchemy import select

from app.persistence.database import async_session_factory, engine
from app.persistence.models.collaboration import CollaborationAccount as Account

from .job import now


_BUCKET = ("id", "group", "label", "window", "remaining_pct", "used_pct", "reset_at", "reset_epoch")
_CREDITS = ("hasCredits", "has_credits", "unlimited", "balance", "currency", "amount")


def _public(data: dict, names: tuple[str, ...]) -> dict:
    return {name: data[name] for name in names if name in data and not isinstance(data[name], (dict, list))}


def snapshot(row, at: int) -> dict:
    q = row.quota if isinstance(row.quota, dict) else {}
    # 另一账号的旧额度不得混进当前卡片，包括邮箱和到期时间。
    if row.provider == "antigravity" and q.get("account_uid") != row.account_uid:
        q = {}
    has_quota = bool(q)
    q = _public(q, ("email", "plan_type", "status", "min_remaining_pct", "ordinary_allowed",
                    "error", "quota_stale", "quota_last_success_at")) | {
        key: q[key] for key in ("buckets", "credits") if key in q
    }
    for field in ("email", "plan_type", "status", "error"):
        if not isinstance(q.get(field), str):
            q.pop(field, None)
    email = row.email or q.get("email") or ""
    label = row.label or email or f"{row.provider} #{row.id}"
    if row.provider == "antigravity":
        email = row.email if row.account_uid.startswith("antigravity:local:") else row.account_uid.removeprefix("antigravity:")
        if email and re.fullmatch(r"[^\s@]+@[^\s@]+", label):
            label = email
    valid_at = row.quota_updated_at if has_quota else None
    stale = not valid_at or not 0 <= at - valid_at < 30_000 or q.get("quota_stale") is True
    buckets = q.get("buckets")
    credits = q.get("credits")
    return dict(
        id=row.id, provider=row.provider, account_uid=row.account_uid, label=label, email=email,
        plan_type=q.get("plan_type") or row.plan_type or "", is_active=bool(row.is_active),
        status=q.get("status") or ("ok" if has_quota else "unknown"),
        min_remaining_pct=q.get("min_remaining_pct"), ordinary_allowed=q.get("ordinary_allowed"),
        buckets=[_public(b, _BUCKET) for b in buckets if isinstance(b, dict)] if isinstance(buckets, list) else [],
        credits=_public(credits, _CREDITS) if isinstance(credits, dict) else None,
        error="额度读取失败，请手动刷新" if q.get("error") else "",
        quota_updated_at=valid_at, quota_stale=stale,
        quota_last_success_at=q.get("quota_last_success_at"),
        created_at=row.created_at, updated_at=row.updated_at,
    )


async def list_saved(provider: str | None) -> list[dict]:
    stmt = select(Account.id, Account.provider, Account.account_uid, Account.label, Account.email,
                  Account.plan_type, Account.is_active, Account.quota, Account.quota_updated_at,
                  Account.created_at, Account.updated_at)
    if provider:
        stmt = stmt.where(Account.provider == provider)
    stmt = stmt.order_by(Account.provider, Account.is_active.desc(), Account.id).limit(4097)
    # 快照只有一条短查询，不借用长 IO 的 NullPool，也不跨网络持有连接。
    async with async_session_factory(bind=engine) as db:
        rows = (await db.execute(stmt)).all()
    if len(rows) > 4096:
        raise HTTPException(413, "账号过多，请按供应商筛选")
    stamp = now()
    return [snapshot(row, stamp) for row in rows]
