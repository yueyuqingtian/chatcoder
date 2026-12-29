"""工作流漂移的窄读模型：先读授权范围再访问工作区，不加载运行历史和完整流程图。"""
from __future__ import annotations

from contextlib import nullcontext
import asyncio
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from app.orchestration.workflow import drift, isolation
from app.persistence.database import async_session_factory
from app.persistence.models.workflow import WorkflowNode, WorkflowRun

_NO_RECORD = "没有暂停时的记录，无法比较"
_OUTSIDE = "该文件不在本次改动清单中"
_TOO_LARGE = "文件较大或不是 UTF-8 文本，无法展示差异"


@dataclass(frozen=True)
class Scope:
    workspace: str
    record: dict[str, Any]
    patterns: tuple[str, ...]


async def load_scope(program_id: int, *, session: AsyncSession | None = None) -> Scope | None:
    """等价于 load_program 的根检查与 execute.write_scope 并集，避免读取所有节点字段。"""
    async with (nullcontext(session) if session is not None else async_session_factory()) as db:
        root = (await db.execute(
            select(WorkflowRun.workspace, WorkflowRun.fingerprint_json)
            .where(WorkflowRun.id == program_id, WorkflowRun.kind == "program")
        )).one_or_none()
        if root is None:
            return None
        workspace, record = root
        if not workspace or not record:
            return Scope(workspace or "", {}, ())
        scopes = await db.scalars(
            select(WorkflowNode.write_scope_json)
            .join(WorkflowRun, WorkflowRun.id == WorkflowNode.run_id)
            .where(WorkflowRun.parent_run_id == program_id, WorkflowNode.kind == "execute")
        )
        patterns = tuple(sorted({p for values in scopes for p in (values or ())}))
        return Scope(workspace, record, patterns)


async def changed(scope: Scope | None) -> list[str]:
    if not scope or not scope.record or not scope.patterns:
        return []
    current = await asyncio.to_thread(drift.snapshot_fingerprint, scope.workspace, list(scope.patterns))
    return drift.diff_fingerprints(drift.files_of(scope.record), current)


async def report(scope: Scope | None) -> dict[str, Any]:
    files = await changed(scope)
    head = None
    if scope and scope.record and (then := drift.head_of_record(scope.record)):
        now = await isolation.head_of(scope.workspace)
        if now and then != now:
            head = {"from": then, "to": now}
    return {"files": files, "head": head}


def _compare(scope: Scope, rel: str) -> dict[str, Any]:
    # 不以调用方的字符串直接打开文件。即使暂停后目录发生变化也要重新确认范围。
    if not scope.patterns or not rel or "\x00" in rel:
        raise ValueError(_OUTSIDE)
    try:
        root = Path(scope.workspace).resolve()
        target = (root / rel).resolve()
        if target.relative_to(root).as_posix() != rel:
            raise ValueError(_OUTSIDE)
    except (OSError, ValueError, RuntimeError) as exc:
        raise ValueError(_OUTSIDE) from exc
    original = drift.files_of(scope.record).get(rel, drift.ABSENT)
    current = drift.file_fingerprint(scope.workspace, list(scope.patterns), rel)
    if original == current:
        raise ValueError(_OUTSIDE)

    existed = original != drift.ABSENT
    exists_now = target.is_file()
    status = "added" if not existed else ("modified" if exists_now else "deleted")
    previous = drift.contents_of(scope.record)
    before = previous.get(rel, "")
    if existed and rel not in previous:
        return {"path": rel, "status": status, "diff": None, "reason": _TOO_LARGE}
    after = drift.read_text_for_diff(target) if exists_now else ""
    if after is None:
        return {"path": rel, "status": status, "diff": None, "reason": _TOO_LARGE}
    return {
        "path": rel,
        "status": status,
        "diff": drift.unified_diff(rel, before, after),
        "reason": None,
    }


async def compare(scope: Scope | None, rel: str) -> dict[str, Any]:
    if not scope or not scope.record:
        raise ValueError(_NO_RECORD)
    # 比较不使用 HEAD；哈希、读取和 difflib 不在事件循环上执行。
    return await asyncio.to_thread(_compare, scope, rel)
