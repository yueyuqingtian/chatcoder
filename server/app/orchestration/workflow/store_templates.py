"""用户工作流模板的读取与更新。"""
from __future__ import annotations

from typing import Any
from sqlalchemy import select
from app.persistence.database import async_session_factory, run_write_locked
from app.persistence.models.workflow import WorkflowTemplate

from .store_view import now_iso


def _template_dict(row: WorkflowTemplate) -> dict[str, Any]:
    return {
        "key": row.key,
        "name": row.name or row.key,
        "description": row.description or "",
        "source": "user",
        "enabled": bool(row.enabled),
        "plan": row.graph_json or {},
        "updated_at": row.updated_at,
    }


async def list_user_templates() -> list[dict[str, Any]]:
    async with async_session_factory() as s:
        rows = (
            (await s.execute(select(WorkflowTemplate).order_by(WorkflowTemplate.id.desc())))
            .scalars()
            .all()
        )
        return [_template_dict(r) for r in rows]


async def get_user_template(key: str) -> dict[str, Any] | None:
    async with async_session_factory() as s:
        row = (
            await s.execute(select(WorkflowTemplate).where(WorkflowTemplate.key == key))
        ).scalar_one_or_none()
        return _template_dict(row) if row is not None else None


def _slug(name: str) -> str:
    import re
    import secrets

    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:28] or "template"
    return f"{base}-{secrets.token_hex(2)}"


async def save_template(
    plan: dict[str, Any], *, name: str, description: str = ""
) -> dict[str, Any]:
    """把一个计划保存为用户模板（key 由名称生成，写入时校验唯一）。"""

    def _op(s):
        key = _slug(name)
        while s.query(WorkflowTemplate).filter(WorkflowTemplate.key == key).first() is not None:
            key = _slug(name)
        row = WorkflowTemplate(
            key=key,
            name=name[:80],
            description=description[:300],
            graph_json=plan,
            enabled=True,
            updated_at=now_iso(),
        )
        s.add(row)
        s.commit()
        return _template_dict(row)

    return await run_write_locked(_op, label="workflow.template.save")


async def update_user_template(
    key: str,
    *,
    name: str | None = None,
    description: str | None = None,
    enabled: bool | None = None,
    plan: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """更新用户模板；plan 为已通过校验的模板计划（调用方负责校验）。"""

    def _op(s):
        row = s.query(WorkflowTemplate).filter(WorkflowTemplate.key == key).first()
        if row is None:
            return None
        if name is not None:
            row.name = name[:80]
        if description is not None:
            row.description = description[:300]
        if enabled is not None:
            row.enabled = bool(enabled)
        if plan is not None:
            row.graph_json = plan
        row.updated_at = now_iso()
        s.commit()
        return _template_dict(row)

    return await run_write_locked(_op, label="workflow.template.update")


async def delete_user_template(key: str) -> bool:
    def _op(s):
        row = s.query(WorkflowTemplate).filter(WorkflowTemplate.key == key).first()
        if row is None:
            return False
        s.delete(row)
        s.commit()
        return True

    return await run_write_locked(_op, label="workflow.template.delete")
