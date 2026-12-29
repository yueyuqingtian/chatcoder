"""Market card projections. No document bodies, connector transport or environment needed."""
from __future__ import annotations

import asyncio
import logging

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger("app.services.market_service")


async def installed_plugins() -> list[dict]:
    from app.services import plugin_service
    return await asyncio.to_thread(plugin_service.list_installed)


def _skill_enabled(active, auto_load) -> bool:
    """Match skill_service.get_global_skills, including the legacy NULL default."""
    return bool(active) and auto_load is not False


class _InstalledIndex(dict[str, dict]):
    """Preserve the mapping API while remembering aliases shared by different records."""

    def __init__(self):
        super().__init__()
        self.conflicts: set[str] = set()

    def bind(self, key: str, entry: dict) -> None:
        if key in self and self[key] is not entry:
            self.conflicts.add(key)
        self[key] = entry


def market_target(index: dict[str, dict], *keys: str) -> tuple[dict | None, dict]:
    """No mutation target unless every known key agrees on a single installation."""
    hit = None
    for key in keys:
        if not key:
            continue
        row = index.get(key)
        if key in getattr(index, "conflicts", ()) or (row is not None and hit is not None and hit is not row):
            return None, {
                "installed": True, "enabled": False, "installKind": "installed",
                "localId": None, "localName": None, "localConflict": True,
            }
        if row is not None:
            hit = row
    target = {
        "installed": hit is not None, "enabled": bool(hit and hit.get("enabled")),
        "installKind": "installed" if hit else "remote",
        "localId": (hit or {}).get("localId"),
    }
    if hit and hit.get("name"):
        target["localName"] = hit["name"]
    return hit, target


async def _installed_names(db: AsyncSession, kind: str) -> dict[str, dict]:
    """已安装项索引：name → {enabled, source}。插件读注册表，技能/连接器读库表。"""
    index = _InstalledIndex()
    try:
        if kind == "plugin":
            # 复用 plugin_service.list_installed()（已封装「读注册表 + 各目录 manifest」
            # 并输出标准字段），避免在服务层重复解析 name@market 注册表结构
            for it in await installed_plugins():
                name = str(it.get("name") or "")
                if name:
                    entry = {
                        "name": name,
                        "enabled": bool(it.get("enabled")),
                        "source": str(it.get("marketplaceName") or "installed"),
                        "iconUrl": str(it.get("logo") or ""),
                    }
                    index.bind(name, entry)
                    market_id = str(it.get("marketId") or "")
                    if market_id:
                        index.bind(market_id, entry)
        elif kind == "skill":
            from app.persistence.models.skill import Skill
            rows = (await db.execute(
                select(Skill.id, Skill.name, Skill.is_active, Skill.auto_load, Skill.source, Skill.meta)
            )).all()
            for sid, name, active, auto_load, src, meta in rows:
                entry = {
                    "name": str(name),
                    "enabled": _skill_enabled(active, auto_load), "source": str(src or ""),
                    "iconUrl": str((meta or {}).get("market_icon_url") or ""),
                    # plan-284-1451：市场行内的启停/删除要落到本机记录上，故带上库内 id
                    "localId": int(sid),
                }
                index.bind(str(name), entry)
                market_id = str((meta or {}).get("market_id") or "")
                if market_id:
                    index.bind(market_id, entry)
        elif kind == "connector":
            from app.persistence.models.skill import McpServer
            rows = (await db.execute(
                select(McpServer.id, McpServer.name, McpServer.is_active, McpServer.source, McpServer.meta)
            )).all()
            for mid, name, active, src, meta in rows:
                entry = {
                    "name": str(name),
                    "enabled": bool(active), "source": str(src or ""),
                    "iconUrl": str((meta or {}).get("market_icon_url") or ""),
                    "localId": int(mid),
                }
                index.bind(str(name), entry)
                market_id = str((meta or {}).get("market_id") or "")
                if market_id:
                    index.bind(market_id, entry)
    except Exception:
        logger.debug("[market] 读取已安装索引失败（按未安装处理）", exc_info=True)
    return index


async def _local_group_items(db: AsyncSession, kind: str,
                             remote_names: set[str], limit: int = 40) -> list[dict]:
    """本机项（内置 / 已安装，且不在当前远端结果里），供市场页分组展示与启停。

    用户反馈：连接器页看不到系统内置的两个（数据库连接 / 开发调试），技能页已安装的
    技能也没有启停入口 —— 它们都不在远端市场列表里，而市场页此前只渲染远端结果。
    这里把它们组装成与远面条目同构的结构，并标 `group` 供前端分组：
      · builtin  应用内置（连接器的 database / debugger）
      · local    本机已导入 / 已安装

    category 留空：本机项不应污染分类条（分类聚合只看市场条目）。
    """
    out: list[dict] = []
    try:
        if kind == "connector":
            from app.persistence.models.skill import McpServer
            rows = (await db.execute(
                select(
                    McpServer.id, McpServer.name, McpServer.display_name, McpServer.description,
                    McpServer.source, McpServer.is_active, McpServer.meta,
                ).order_by(McpServer.source, McpServer.name)
            )).all()
            for m in rows:
                name = str(m.name or "")
                if not name or name in remote_names:
                    continue
                src = str(m.source or "")
                out.append({
                    "id": f"connector:local:{m.id}",
                    "kind": kind,
                    "name": name,
                    "displayName": str(m.display_name or name),
                    "description": str(m.description or ""),
                    "category": "",
                    "tags": [],
                    "featured": False,
                    "installKind": "installed",
                    "installed": True,
                    "enabled": bool(m.is_active),
                    "localId": int(m.id),
                    "source": src or "local",
                    "group": "builtin" if src == "builtin" else "local",
                    "iconUrl": str((m.meta or {}).get("market_icon_url") or ""),
                })
        elif kind == "skill":
            from app.persistence.models.skill import Skill
            rows = (await db.execute(select(
                Skill.id, Skill.name, Skill.display_name, Skill.description,
                Skill.source, Skill.is_active, Skill.auto_load, Skill.meta,
            ))).all()
            # 市场安装的排前面（用户更可能在这里管理它们），其余按名称
            rows = sorted(rows, key=lambda s: (
                0 if (s.meta or {}).get("market_id") else 1, str(s.name)))
            for s in rows:
                name = str(s.name or "")
                if not name or name in remote_names:
                    continue
                out.append({
                    "id": f"skill:local:{s.id}",
                    "kind": kind,
                    "name": name,
                    "displayName": str(s.display_name or name),
                    "description": str(s.description or ""),
                    "category": "",
                    "tags": [],
                    "featured": False,
                    "installKind": "installed",
                    "installed": True,
                    "enabled": _skill_enabled(s.is_active, s.auto_load),
                    "localId": int(s.id),
                    "source": str(s.source or "local"),
                    "group": "local",
                    "iconUrl": str((s.meta or {}).get("market_icon_url") or ""),
                })
        elif kind == "plugin":
            for p in await installed_plugins():
                name = str(p.get("name") or "")
                if not name or name in remote_names:
                    continue
                out.append({
                    "id": f"plugin:local:{name}",
                    "kind": kind,
                    "name": name,
                    "displayName": str(p.get("displayName") or name),
                    "description": str(p.get("descriptionZh") or p.get("description") or ""),
                    "category": "",
                    "tags": [],
                    "featured": False,
                    "installKind": "installed",
                    "installed": True,
                    "enabled": bool(p.get("enabled")),
                    "source": str(p.get("marketplaceName") or "local"),
                    "path": str(p.get("path") or ""),
                    "group": "local",
                    "iconUrl": str(p.get("logo") or ""),
                })
    except Exception:
        logger.debug("[market] 组装本机项失败（不影响远端列表）", exc_info=True)
    return out[:limit]
