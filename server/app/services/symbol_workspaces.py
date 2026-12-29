"""Read-only index inventory. Never create the workspace or migrate an index on GET."""

from __future__ import annotations

import math
import sqlite3
from contextlib import closing
from itertools import chain
from pathlib import Path

_FIELDS = (
    "enabled",
    "status",
    "files",
    "symbols",
    "last_updated",
    "progress",
    "error",
    "files_scanned",
    "files_total",
)
_PROBE = "SELECT key, value FROM index_state WHERE key IN (" + ",".join("?" for _ in _FIELDS) + ")"


async def active_projects(db):
    """Same filter and ordering as list_projects, without rules or ORM hydration."""
    from sqlalchemy import false, select

    from app.persistence.models.project import Project

    stmt = (
        select(Project.path, Project.name)
        .where(Project.archived == false())
        .order_by(Project.pinned.desc(), Project.updated_at.desc())
    )
    return [(path, name) for path, name in await db.execute(stmt)]


def _snapshot(path: Path) -> dict | None:
    """None means unreadable: don't silently resurrect an older, possibly stale index."""
    try:
        if not path.is_file():
            return {}
        # mode=ro is enforced by SQLite even if another task removes the file after is_file.
        # Never mark a live workspace immutable: committed WAL progress must remain visible.
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.5)) as db:
            if not db.execute(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='index_state'"
            ).fetchone():
                return {}
            values = dict(db.execute(_PROBE, _FIELDS))
            if not values and db.execute("SELECT 1 FROM index_state LIMIT 1").fetchone():
                # A state DB with only internal job fields is not empty for migration purposes.
                return {"_present": True}
            return values
    except (OSError, ValueError, sqlite3.Error):
        return None


def _existing(ws: str, migrated: frozenset[str]) -> dict:
    from app.services.symbol_index_service import _db_path

    legacy = _db_path(ws)
    current = legacy.with_name("index_state.db")
    state = _snapshot(current)
    if state == {} and str(current) not in migrated:
        state = _snapshot(legacy)
    return state or {}


def describe(ws: str, s: dict) -> dict:
    """Shared status shape for the explicit control API and the read-only inventory."""
    enabled = s.get("enabled") == "1"
    status = s.get("status") or ("ready" if enabled else "off")
    # 进行中的实时计数（UI 展示“已扫描 x / 共 y 个文件”）；非索引期间归零，
    # 避免完成/关闭后残留上轮扫描计数。
    in_progress = status in ("queued", "scanning", "parsing")
    return {
        "workspace": ws,
        "enabled": enabled,
        "status": status,
        "files": int(s.get("files") or 0),
        "symbols": int(s.get("symbols") or 0),
        "last_updated": float(s["last_updated"]) if s.get("last_updated") else None,
        "progress": int(s.get("progress") or 0),
        "error": s.get("error") or None,
        "files_scanned": int(s.get("files_scanned") or 0) if in_progress else 0,
        "files_total": int(s.get("files_total") or 0) if in_progress else 0,
    }


def _safe_display(state: dict) -> dict:
    """A damaged counter in one workspace must not suppress subsequent entries."""
    for key in ("files", "symbols", "progress", "files_scanned", "files_total"):
        if key in state:
            try:
                state[key] = int(state[key] or 0)
            except (ValueError, TypeError, OverflowError):
                state[key] = 0
    for key in ("enabled", "status", "error"):
        if key in state and not isinstance(state[key], str):
            state.pop(key)
    if state.get("last_updated"):
        try:
            if not math.isfinite(float(state["last_updated"])):
                state.pop("last_updated")
        except (ValueError, TypeError, OverflowError):
            state.pop("last_updated")
    return state


def inventory(projects, registered, migrated, normalize):
    """Run as one thread job, not one task per project; keep stable order and duplicates policy."""
    rows = []
    seen = set()
    for path, name in chain(projects, ((p, None) for p in registered)):
        if not path:
            continue
        try:
            ws = normalize(path)
            if ws in seen:
                continue
            seen.add(ws)
            exists = Path(ws).is_dir()
            data = _existing(ws, migrated) if exists else {}
            status = describe(ws, _safe_display(data))
            rows.append({**status, "name": name or Path(ws).name, "exists": exists})
        except (OSError, ValueError, RuntimeError):
            # Broken links or malformed path data affect only the current row.
            continue
    return rows
