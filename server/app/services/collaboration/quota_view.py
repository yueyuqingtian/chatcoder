"""协作配额界面字段规范化。仅格式化传入数据，不查询账户或外部服务。"""
from __future__ import annotations

import math
from datetime import datetime, timezone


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
