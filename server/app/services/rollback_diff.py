"""文本差异窗口、统计和未登记的新建文件检测。"""
from __future__ import annotations

import asyncio
import difflib
import os
from pathlib import Path
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from app.persistence.models.rollback import RollbackWrite

from .rollback_files import (
    OP_DELETE,
    _DIFF_TEXT_MAX_BYTES,
    _MAX_DIFF_WINDOW_CHARS,
    _workspace_path_key,
    write_path_key,
)
from .rollback_checkpoints import (
    _checkpoint_for_path,
    _snapshot_for_turn,
)


# ── 变更审核（v11）：以 RollbackWrite 为数据源的聚合 + FileReview 审核状态 ──

_MAX_DIFF_CHANGE_LINES = 2000  # 单文件 diff 变更行数上限，超出截断提示
# 单次响应渲染的行数上限（含上下文）：超出只返回前 N 行并标记 truncated，
# 统计仍是全量——避免超大 diff 把前端渲染拖垮。
_MAX_DIFF_LINES_RENDER = 4000
# 大文本启用 autojunk：避免重复空行过多时 SequenceMatcher 退化卡顿。
# 统计、取行、窗口三处共用同一匹配器，保证「摘要 +N -M」与展开的行完全一致。
_JUNK_THRESHOLD_LINES = 6000


def _matcher(a: list[str], b: list[str]) -> difflib.SequenceMatcher:
    return difflib.SequenceMatcher(None, a, b, autojunk=len(a) + len(b) > _JUNK_THRESHOLD_LINES)


def diff_stats(before: str | None, after: str | None) -> tuple[int, int]:
    """行级增删统计（SequenceMatcher opcodes，与 _diff_lines 同源）。

    旧实现走 unified_diff，和展开行用的 opcodes 是两套口径；遇到""空行/重复行时
    摘要与展开行数可能对不上。统一为同一匹配器后，摘要 +N -M 恒等于展开的 add/del 行数。
    """
    b = (before or "").splitlines()
    a = (after or "").splitlines()
    if b == a:
        return 0, 0
    additions = deletions = 0
    for tag, i1, i2, j1, j2 in _matcher(b, a).get_opcodes():
        if tag in ("insert", "replace"):
            additions += j2 - j1
        if tag in ("delete", "replace"):
            deletions += i2 - i1
    return additions, deletions


# 兼容旧调用名（agent_loop / 测试此前使用私有名）
_diff_stats = diff_stats


def _truncate_lines(text: str | None, limit: int = _MAX_DIFF_CHANGE_LINES) -> str | None:
    """按行截断长文本（保留足够上下文用于 diff 展示），返回 None 表示原本无内容。"""
    if text is None:
        return None
    lines = text.splitlines()
    if len(lines) <= limit:
        return text
    return "\n".join(lines[:limit]) + "\n…(内容过长，已截断)"


def _diff_lines(before: str | None, after: str | None, context: int = 3) -> list[dict]:
    """行级 diff（SequenceMatcher opcodes，与 _diff_stats / _line_change_stat 同源算法）。

    仅保留变更块与其前后各 context 行，返回 [{type, text, old_no, new_no}]：
    - type: "add"（新增）/ "del"（删除）/ "ctx"（上下文）
    - old_no / new_no 为 1-based 行号（add 无 old_no，del 无 new_no，ctx 两值相同）
    全量替换/新增/删除文件（a 或 b 为空）时同样适用。
    """
    b = (before or "").splitlines()
    a = (after or "").splitlines()
    sm = _matcher(b, a)
    opcodes = sm.get_opcodes()
    n = len(opcodes)
    out: list[dict] = []
    for k, (tag, i1, i2, j1, j2) in enumerate(opcodes):
        if tag == "equal":
            continue
        # 前置上下文：取前一个 equal 块尾部 context 行
        if k > 0 and opcodes[k - 1][0] == "equal":
            _pi1, _pi2 = opcodes[k - 1][1], opcodes[k - 1][2]
            start = max(_pi1, _pi2 - context)
            for t in range(start, _pi2):
                out.append({"type": "ctx", "text": b[t], "old_no": t + 1, "new_no": t + 1})
        # 变更行
        if tag == "replace":
            for t in range(i1, i2):
                out.append({"type": "del", "text": b[t], "old_no": t + 1, "new_no": None})
            for t in range(j1, j2):
                out.append({"type": "add", "text": a[t], "old_no": None, "new_no": t + 1})
        elif tag == "delete":
            for t in range(i1, i2):
                out.append({"type": "del", "text": b[t], "old_no": t + 1, "new_no": None})
        elif tag == "insert":
            for t in range(j1, j2):
                out.append({"type": "add", "text": a[t], "old_no": None, "new_no": t + 1})
        # 后置上下文：取后一个 equal 块头部 context 行
        if k + 1 < n and opcodes[k + 1][0] == "equal":
            _ni1, _ni2 = opcodes[k + 1][1], opcodes[k + 1][2]
            end = min(_ni2, _ni1 + context)
            for t in range(_ni1, end):
                out.append({"type": "ctx", "text": b[t], "old_no": t + 1, "new_no": t + 1})
    return out


def _truncate_window(before: str | None, after: str | None, context: int = 50) -> tuple[str | None, str | None]:
    """按变更窗口截断 before/after（覆盖全部变更区，前后各 context 行）。

    用于大文本 diff 展示（Monaco DiffEditor 直接吃 before/after），避免整文件下发
    导致前端前端 simpleLineDiff 命中 1600 行阈值退化为全量 -/+。
    窗口覆盖全文件或前后相同（无变更）时返回原文本。
    """
    b = (before or "").splitlines()
    a = (after or "").splitlines()
    if b == a:
        return before, after
    sm = _matcher(b, a)
    changes = [(i1, i2, j1, j2) for tag, i1, i2, j1, j2 in sm.get_opcodes() if tag != "equal"]
    if not changes:
        return before, after
    b_lo = max(0, min(c[0] for c in changes) - context)
    b_hi = min(len(b), max(c[1] for c in changes) + context)
    a_lo = max(0, min(c[2] for c in changes) - context)
    a_hi = min(len(a), max(c[3] for c in changes) + context)
    # 完整覆盖 → 原样返回
    if b_lo <= 0 and b_hi >= len(b) and a_lo <= 0 and a_hi >= len(a):
        return before, after
    b_slice = "\n".join(b[b_lo:b_hi])
    a_slice = "\n".join(a[a_lo:a_hi])
    return b_slice, a_slice


def _cap_window_text(text: str | None) -> str | None:
    """窗口文本按字符上限截断（UI 只渲染有限内容，避免超大 diff 拖垮前端）。"""
    if text is None:
        return None
    if len(text) <= _MAX_DIFF_WINDOW_CHARS:
        return text
    return text[:_MAX_DIFF_WINDOW_CHARS] + "\n…(内容过长，已截断)"


def _head_tail_excerpt(text: str, max_chars: int = _MAX_DIFF_WINDOW_CHARS // 2) -> str:
    """超巨文本的降级摘录：保留头尾各一半，避免对超大内容做全量 diff。"""
    if len(text) <= max_chars:
        return text
    half = max_chars // 2
    return text[:half] + "\n…(内容过长，已截断)\n" + text[-half:]


def build_diff_window(before: str | None, after: str | None) -> tuple[str | None, str | None]:
    """为超限文本生成 UI diff 展示窗口（写盘前后各自裁到变更区周边）。

    仅用于展示：全文不落库，回滚仍按写盘前 checkpoint 恢复。
    真二进制（前后都无文本）返回 (None, None)，调用方保留「二进制」提示。
    超巨文本（> _DIFF_TEXT_MAX_BYTES 字符）不做精确窗口定位，退化为头尾摘录，
    避免为展示对几十 MB 内容跑 SequenceMatcher 卡住事件循环。
    """
    if before is None and after is None:
        return None, None
    b_raw, a_raw = before or "", after or ""
    if b_raw == a_raw:
        return _cap_window_text(b_raw), _cap_window_text(a_raw)
    if len(b_raw) > _DIFF_TEXT_MAX_BYTES or len(a_raw) > _DIFF_TEXT_MAX_BYTES:
        return _cap_window_text(_head_tail_excerpt(b_raw)), _cap_window_text(_head_tail_excerpt(a_raw))
    b_disp, a_disp = _truncate_window(b_raw, a_raw, context=50)
    return _cap_window_text(b_disp), _cap_window_text(a_disp)


def read_diff_text(workspace: str, rel: str, limit: int = _DIFF_TEXT_MAX_BYTES) -> str | None:
    """读取用于展示的文本内容（超过 limit 字节不读，避免为展示耗内存）。"""
    from .rollback_service import _read_file_text

    return _read_file_text(workspace, rel, max_bytes=limit)


# ── 「本轮由未登记途径新建、又被删除」的文件（plan-20261020-born-in-turn）──
# 浏览器截图、构建脚本等产出的文件不经写盘工具，也解析不出写路径，所以本轮没有「新建」记录；
# 随后用命令把它们删掉时，删除记录会把它们当成「本轮之前就存在」——变更卡片出现「已删除」行、
# 撤销时又从删除前的备份把它们还原出来（本轮开始前根本没有这些文件）。
# 判据：文件（或其删除前备份）的创建 / 修改时间不早于本轮开始，且本轮没有更早的写盘记录。

_BORN_SLACK_S = 0.5


def _started_epoch(turn) -> float | None:
    """完整 Turn 与只读 started_at 投影共用原时区和异常语义。"""
    from datetime import datetime, timezone

    try:
        raw = str(getattr(turn, "started_at", "") or "").strip()
        if not raw:
            return None
        at = datetime.fromisoformat(raw.replace(" ", "T"))
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        return at.timestamp()
    except (ValueError, TypeError, OSError):
        return None


async def turn_started_epoch(db: AsyncSession, turn_id: int) -> float | None:
    """本轮开始时刻（epoch 秒）；取不到返回 None。"""
    from app.persistence.models.turn import Turn

    try:
        return _started_epoch(await db.get(Turn, turn_id))
    except (ValueError, TypeError, OSError):
        return None


def file_born_after(path: Path, since: float | None) -> bool:
    """文件是否创建于 since 之后（优先用创建时间；Windows 的 st_ctime 即创建时间）。

    取不到创建时间（非 Windows 且无 st_birthtime）时返回 False——宁可保留记录，也不误判。
    """
    if since is None:
        return False
    try:
        st = path.stat()
    except OSError:
        return False
    birth = getattr(st, "st_birthtime", None)
    if birth is None and os.name == "nt":
        birth = st.st_ctime
    return birth is not None and birth >= since - _BORN_SLACK_S


def file_mtime_after(path: Path, since: float | None) -> bool:
    """文件修改时间是否不早于 since（用于旧记录：删除前备份保留了源文件的修改时间）。"""
    if since is None:
        return False
    try:
        return path.stat().st_mtime >= since - _BORN_SLACK_S
    except OSError:
        return False


async def has_turn_write(db: AsyncSession, turn_id: int, path: str) -> bool:
    """本轮是否已有该路径的写盘记录（正 / 反斜杠写法视为同一文件）。"""
    res = await db.execute(
        select(RollbackWrite.path).where(RollbackWrite.turn_id == turn_id)
    )
    target = write_path_key(path)
    return any(write_path_key(row[0]) == target for row in res.all())


async def unrecorded_birth_paths(db: AsyncSession, turn_id: int,
                                 by_path: dict[str, list[RollbackWrite]], workspace: str = "") -> set[str]:
    """旧记录兜底：首条记录就是「删除」、且删除前备份的修改时间不早于本轮开始的路径。

    这类文件是本轮新建（未登记）又被删掉的，对本轮零净变更：不进变更清单，撤销时也不能还原。
    """
    cands = [p for p, recs in by_path.items()
             if recs and getattr(recs[0], "op", None) == OP_DELETE]
    if not cands:
        return set()
    snap = await _snapshot_for_turn(db, turn_id)
    t0 = await turn_started_epoch(db, turn_id)
    if snap is None or t0 is None:
        return set()
    out: set[str] = set()
    for p in cands:
        ckpt = _checkpoint_for_path(snap, p, workspace)
        if ckpt and file_mtime_after(Path(ckpt), t0):
            out.add(p)
    return out


def _unrecorded_paths(rows, candidates, workspace):
    """仅供只读卡片。每轮按规范化后的键匹配一次，仍以首个匹配项为准，空备份不后探。"""
    omitted = set()
    for row in rows:
        started = _started_epoch(row)
        if started is None or not row.file_list:
            continue
        targets: dict[str, list[str]] = {}
        for path in candidates[row.turn_id]:
            targets.setdefault(_workspace_path_key(workspace, path), []).append(path)
        for item in row.file_list:
            if not targets:
                break
            if not isinstance(item, dict):
                continue
            key = _workspace_path_key(workspace, str(item.get("path") or ""))
            hits = targets.pop(key, None)
            if hits and item.get("ckpt") and file_mtime_after(Path(item["ckpt"]), started):
                omitted.update(hits)
    return omitted


async def unrecorded_product_paths(
    db: AsyncSession, candidates: dict[int, list[str]], workspace: str,
) -> set[str]:
    """只供变更和产物摘要：首笔就是删除的旧记录按轮批查。缺开始时间或快照时不抑制。"""
    from app.persistence.models.rollback import TurnSnapshot
    from app.persistence.models.turn import Turn

    omitted: set[str] = set()
    ids = list(candidates)
    for index in range(0, len(ids), 256):
        rows = (await db.execute(
            select(TurnSnapshot.turn_id, TurnSnapshot.file_list, Turn.started_at)
            .select_from(TurnSnapshot)
            .join(Turn, Turn.id == TurnSnapshot.turn_id)
            .where(TurnSnapshot.turn_id.in_(ids[index:index + 256]))
        )).all()
        if any(row.file_list for row in rows):
            # 只传物化后的投影行，没有 ORM 懒加载或会话跨线程。
            omitted.update(await asyncio.to_thread(_unrecorded_paths, rows, candidates, workspace))
    return omitted
