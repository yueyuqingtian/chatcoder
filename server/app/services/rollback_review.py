"""按轮次的文件净变更、差异详情与评审状态。"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from functools import lru_cache
from types import SimpleNamespace
from typing import Any, Sequence
from sqlalchemy import bindparam, case, func, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession
from app.persistence.models.review import FileReview
from app.persistence.models.rollback import RollbackWrite

from .rollback_files import (
    _MAX_DIFF_WINDOW_CHARS,
    _is_safe_rel_path,
    _workspace_path_key,
    OP_DELETE,
    logger,
    path_exists,
    rec_existed_before,
    rec_exists_after,
    round_turn_ids,
    write_path_key,
)
from .rollback_scan import (
    _CHANGES_MAX_ITEMS,
    is_artifact_path,
)
from .rollback_diff import (
    _MAX_DIFF_CHANGE_LINES,
    _MAX_DIFF_LINES_RENDER,
    _cap_window_text,
    _diff_lines,
    _truncate_window,
    diff_stats,
    read_diff_text,
    unrecorded_birth_paths,
    unrecorded_product_paths,
)


@lru_cache(maxsize=4)
def _summary_query(sqlite: bool, check_flags: bool = False):
    """只读净变更需首条写前和末条写后。分组前保留所有行的序号、轮次、类型和二进制标记。"""
    w = RollbackWrite
    fields = (w.id, w.turn_id, w.path, w.op, w.binary)
    # 只复用无参值的 SQL 结构；每次执行单独绑定用户范围，不缓存任何路径或内容。
    if check_flags:
        # 未做过审核的普通轮无需另取路径。此处只检查存在性，不与写入表作多对多连接。
        seen = FileReview.__table__.alias("review_presence")
        has_flags = select(seen.c.id).where(
            seen.c.turn_id.in_(bindparam("tids", expanding=True))
        ).exists()
        fields += (has_flags.label("has_flags"),)
    scope = (w.session_id == bindparam("sid"), w.turn_id.in_(bindparam("tids", expanding=True)))
    if not sqlite:
        return (select(*fields, w.old_content, w.new_content, w.diff_before, w.diff_after)
                .where(*scope).order_by(w.id))
    # 相同原始路径一定归为同组；别名稍后只会合并、不会拆分。BINARY 避免受旧库排序规则影响。
    # 子查询不带正文，排序时不会将每次编辑前后的大文件写入临时表。一次查询读取同一快照。
    raw = w.path.collate("BINARY")
    edges = select(
        w.id, func.min(w.id).over(partition_by=raw).label("first_id"),
        func.max(w.id).over(partition_by=raw).label("last_id"),
    ).where(*scope).subquery()
    first, last = w.id == edges.c.first_id, w.id == edges.c.last_id
    return select(
        *fields,
        # 旧记录末次没有 op，rec_exists_after 还需要区分写前为空串与从未存在。
        case((first, w.old_content), (last & w.old_content.is_not(None), "")).label("old_content"),
        case((last, w.new_content)).label("new_content"),
        case((first, w.diff_before)).label("diff_before"),
        case((last, w.diff_after)).label("diff_after"),
    ).join(edges, edges.c.id == w.id).order_by(w.id)


def _summary_groups(workspace: str, rows):
    """按请求复用原始路径的规范化结果。磁盘查询只在工作线程，不缓存文件内容。"""
    aliases: dict[str, str | None] = {}
    by_path: dict[str, list] = {}
    candidates: dict[int, list[str]] = {}
    seen: set[tuple[int, str]] = set()
    for row in rows:
        if row.path not in aliases:
            key = write_path_key(row.path)
            if _is_safe_rel_path(key) and is_artifact_path(key):
                aliases[row.path] = None
                continue
            key = write_path_key(_workspace_path_key(workspace, row.path))
            aliases[row.path] = None if is_artifact_path(key) else key
        path = aliases[row.path]
        if path is None:
            continue
        by_path.setdefault(path, []).append(row)
        if row.turn_id is not None and (row.turn_id, path) not in seen:
            seen.add((row.turn_id, path))
            if row.op == OP_DELETE:
                candidates.setdefault(row.turn_id, []).append(path)
    return by_path, candidates


async def list_turn_changes(db: AsyncSession, *, session_id: int, turn_id: int,
                            workspace: str,
                            extra_turn_ids: Sequence[int] | None = None) -> list[dict]:
    """聚合该 turn 的全部写盘记录为变更清单（不含文件全文）。

    主/子代理写盘同 turn_id，一并聚合；按 path 分组：
    - before = 首条写盘的 old_content，after = 本轮**末条**写盘记录的 new_content
      （plan-89-387：原先直接读当前磁盘，会把该轮之后的编辑并入本轮统计，
      表现为审核清单行数偏大；plan-20261018-turn-changes：末条写盘是删除时
      after 保持 None，只有老记录没有存写盘后内容才回退磁盘）
    - action：写前不存在 → added；本轮把文件删掉 → deleted；否则 modified；
      净效果为零（新建后又删除、改了又改回）的文件不进清单（见 _net_state）
    - difflib.unified_diff 统计增删行数（与 get_file_diff 同源）
    - reviewed 来自 FileReview（turn_id+path 唯一键），与实际磁盘内容无关

    plan-20261026-round-changes：`extra_turn_ids` 为并入本轮的续跑轮。它们与本轮
    共用一张变更卡，按整轮口径聚合——写盘记录跨轮按 id 升序合并，同一文件仍取
    「整轮首条写前 / 整轮末条写后」，而不是把各轮的统计相加（否则中途改回的部分
    会被重复计数）。
    """
    turn_ids = round_turn_ids(turn_id, extra_turn_ids)
    # 两处引用 tids；超长续跑列表避免对旧 SQLite 重复绑定大量变量。
    check_flags = len(turn_ids) <= 256
    stmt = _summary_query(db.get_bind().dialect.name == "sqlite", check_flags)
    rows = (await db.execute(stmt, {"sid": session_id, "tids": turn_ids})).all()
    if not rows:
        return []
    by_path, candidates = await asyncio.to_thread(_summary_groups, workspace, rows)
    if not by_path:
        return []

    # 审核状态按整轮合并：任一轮标记已审即视为已审（与 reviewed_paths 的路径合并口径一致）
    # 单次按全部关联轮次读取两个展示字段，归一路径先合并，避免每个轮次都查一次。
    reviews: dict[str, bool] = {}
    if not check_flags or rows[0].has_flags:
        scope = FileReview.turn_id.in_(turn_ids)
        flags = (await db.execute(select(FileReview.path, FileReview.reviewed).where(scope))).all()
        for raw, done in flags:
            key = write_path_key(raw)
            reviews[key] = reviews.get(key, False) or bool(done)
    # 首条即删除的旧记录按轮批量核对快照，不因其他续跑轮的首条记录而漏掉。
    bogus = await unrecorded_product_paths(db, candidates, workspace)

    def _build_changes() -> list[dict]:
        """逐文件算净变更与增删行数。

        plan-20261121-build-artifact-filter：SequenceMatcher 与磁盘回读都是同步重活，
        打包产物登记上千条时会把事件循环占满（实测该接口两次调用间隔 58 秒），
        所以整体丢到线程池执行。
        """
        reviewed: dict[str, bool] = {}
        for p, done in reviews.items():
            key = _workspace_path_key(workspace, p)
            reviewed[key] = reviewed.get(key, False) or done
        out: list[dict] = []
        for path, recs in by_path.items():
            if path in bogus:
                continue  # 本轮新建（未登记）又被删除：零净变更
            net = _net_state(workspace, path, recs)
            if net is None:
                continue  # 净效果为零（本轮新建又被删除、改了又改回）：不展示
            additions, deletions = (
                (0, 0) if net.binary and not net.has_window else diff_stats(net.before, net.after)
            )
            out.append({
                "path": path,
                "action": net.action,
                "additions": additions,
                "deletions": deletions,
                "reviewed": reviewed.get(path, False),
            })
        out.sort(key=lambda c: c["path"])
        return out

    changes = await asyncio.to_thread(_build_changes)
    if len(changes) > _CHANGES_MAX_ITEMS:
        logger.warning("[review] 变更清单超上限截断: turn=%s 总数=%s 上限=%s",
                       turn_id, len(changes), _CHANGES_MAX_ITEMS)
        changes = changes[:_CHANGES_MAX_ITEMS]
    return changes


def _action_of(existed_before: bool, exists_after: bool) -> str:
    return "added" if not existed_before else ("modified" if exists_after else "deleted")


@dataclass
class _NetState:
    """同一路径在一个 turn 内的「净变更」：写前是否存在、写后是否还在，以及用于统计 / 展示的前后内容。"""
    existed_before: bool
    exists_after: bool
    before: str | None
    after: str | None
    binary: bool
    has_window: bool

    @property
    def action(self) -> str:
        return _action_of(self.existed_before, self.exists_after)


def _net_state(workspace: str, path: str, recs: list[RollbackWrite]) -> _NetState | None:
    """把同一路径在本轮的全部写盘记录折成净变更；None = 净效果为零，不应出现在清单里。

    plan-20261019-toolcard-v2：此前用「任一记录的 old_content 非空」判定「写前是否存在」，
    「新建 → 删除」序列里删除那条的 old_content 有值，会把本轮新建的文件误判成「之前就存在」。
    现在只看**首条**记录的写前状态与**末条**记录的写后状态：
      · 写前不存在、写后也不在 → 零净变更（新建后又删除），不展示；
      · 写前存在、写后不在 → deleted；写前不存在、写后在 → added。
    """
    from .rollback_service import _read_file_text

    first, last = recs[0], recs[-1]
    binary = all(getattr(r, "binary", False) for r in recs)
    # plan-20261019-diff: 超限文本带展示窗口时按窗口统计，不再固定 +0 -0
    window_before = getattr(first, "diff_before", None)
    window_after = getattr(last, "diff_after", None)
    has_window = window_before is not None or window_after is not None
    existed_before = rec_existed_before(first)
    exists_after = rec_exists_after(last)
    if has_window:
        before, after = window_before, window_after
    else:
        before = first.old_content
        if last.new_content is not None:
            after = last.new_content
        elif exists_after is False:
            # 本轮最后一次写盘把文件删掉了。不能回退磁盘（后续轮次可能重建了同名文件），
            # 否则会被误判成 modified，且与 get_file_diff 的删除口径不一致。
            after = None
        elif binary:
            # plan-20261122-message-send：二进制记录已能判定文件存在，读整包并按文本
            # 拆行会耗尽内存和请求处理时间，且得不到有意义的行数。
            after = None
        else:
            # 旧记录没存写后内容，只能回退磁盘现状（唯一无法规避的兼容分支）
            after = _read_file_text(workspace, path)
    if exists_after is None:
        exists_after = after is not None
    if not existed_before and not exists_after:
        return None
    return _NetState(existed_before, exists_after, before, after, binary, has_window)


async def session_product_paths(db: AsyncSession, session_id: int, workspace: str) -> list[str]:
    """会话「产物」：本会话写过、且**现在仍然存在**的文件（按首次写入先后）。

    摘要面板的产物列以此为准，与变更卡片同一口径——被删除的文件（含本轮新建又删除的临时文件）
    不是产物。按路径取全会话最后一条记录判断写后是否还在；旧记录没存写后状态时读磁盘兜底。
    本轮新建（未登记）又被删除的文件（旧记录）同样排除。
    """
    # 只传存在标记：空的 old/new_content 和 NULL 含义不同，但空的 diff_after 应视为假。
    statement = (
        select(
            RollbackWrite.turn_id, RollbackWrite.path, RollbackWrite.op, RollbackWrite.binary,
            RollbackWrite.old_content.is_not(None).label("has_old"),
            RollbackWrite.new_content.is_not(None).label("has_new"),
            func.nullif(RollbackWrite.diff_after, "").is_not(None).label("has_after_window"),
        )
        .where(RollbackWrite.session_id == session_id)
        .order_by(RollbackWrite.id.asc())
    )
    first: set[tuple[int, str]] = set()
    candidates: dict[int, list[str]] = {}
    last_of = {}
    rows = await db.stream(statement)
    try:
        async for batch in rows.partitions(1024):
            for row in batch:
                key = write_path_key(row.path)
                last_of[key] = row  # 重赋值不改变首次出现顺序。
                if row.turn_id is not None and (row.turn_id, key) not in first:
                    first.add((row.turn_id, key))
                    if row.op == OP_DELETE:
                        candidates.setdefault(row.turn_id, []).append(key)
    finally:
        await rows.close()
    bogus = await unrecorded_product_paths(db, candidates, workspace)
    out: list[str] = []
    for path, row in last_of.items():
        if path in bogus:
            continue
        alive = rec_exists_after(SimpleNamespace(
            op=row.op, binary=row.binary, old_content="x" if row.has_old else None,
            new_content="x" if row.has_new else None, diff_after="x" if row.has_after_window else None,
        ))
        if alive is None:
            alive = path_exists(workspace, path)
        if alive:
            out.append(path)
    return out


async def visible_change_turns(db: AsyncSession, session_id: int) -> list[int]:
    """有「净变更」的轮次 id（升序）。撤销顺序锁据此判定——只留下零净变更记录的轮次
    （例如只新建又删除了临时文件）既不会出现变更卡片，也不应该拦住更早一轮的撤销。

    判定口径与 _net_state 一致（写前是否存在 / 写后是否还在），但只取「是否有内容」的轻量列，
    不把每条记录的前后全文载入内存——撤销锁在每轮结束、每次切会话时都会被查询。
    旧记录没存写后内容时 _net_state 会读磁盘兜底，这里保守地视为有变更。
    """
    res = await db.execute(
        select(
            RollbackWrite.turn_id, RollbackWrite.path, RollbackWrite.op, RollbackWrite.binary,
            RollbackWrite.old_content.is_not(None).label("has_old"),
            RollbackWrite.new_content.is_not(None).label("has_new"),
            RollbackWrite.diff_before.is_not(None).label("has_dbefore"),
            RollbackWrite.diff_after.is_not(None).label("has_dafter"),
        ).where(RollbackWrite.session_id == session_id).order_by(RollbackWrite.id.asc())
    )
    by_turn: dict[int, dict[str, list[Any]]] = {}
    for row in res.all():
        if row.turn_id is None:
            continue
        # 用占位字符串顶替内容（只关心「有没有」），复用 rec_existed_before / rec_exists_after 的判定
        light = SimpleNamespace(
            op=row.op, binary=bool(row.binary),
            old_content="x" if row.has_old else None, new_content="x" if row.has_new else None,
            diff_before="x" if row.has_dbefore else None, diff_after="x" if row.has_dafter else None,
        )
        by_turn.setdefault(int(row.turn_id), {}).setdefault(write_path_key(row.path), []).append(light)
    visible: list[int] = []
    for tid in sorted(by_turn):
        for recs in by_turn[tid].values():
            existed_before = rec_existed_before(recs[0])
            exists_after = rec_exists_after(recs[-1])
            if existed_before or exists_after is not False:
                visible.append(tid)
                break
    return visible


def _group_visible_edges(rows) -> list[int]:
    # 原始路径可能有正反斜杠、空白、./ 等变体。按写入 id 顺序归一，
    # 同一轮、同一路径只需第一条与最后一条，不存放全部中间态。
    aliases = {}
    pairs = {}
    for row in rows:
        if row.path not in aliases:
            aliases[row.path] = write_path_key(row.path)
        key = (int(row.turn_id), aliases[row.path])
        if key in pairs:
            pairs[key][1] = row
        else:
            pairs[key] = [row, row]
    return sorted({tid for (tid, _), (first, last) in pairs.items()
                   if rec_existed_before(first) or rec_exists_after(last) is not False})


@lru_cache(maxsize=1)
def _visibility_edges_query():
    """只缓存语句结构，具体会话每次调用独立绑定。"""
    w = RollbackWrite
    # 先按原始 BINARY 字符串分组。相同原路径归一后只可能合并，不会拆分。
    bounds = (select(func.min(w.id).label("lo"), func.max(w.id).label("hi"))
              .where(w.session_id == bindparam("sid"), w.turn_id.is_not(None))
              .group_by(w.turn_id, w.path.collate("BINARY")).cte("bounds"))
    ids = select(bounds.c.lo).union(select(bounds.c.hi))
    # 与 visible_change_turns 的轻量投影一致。空串也保留非 NULL 标记，
    # 让现有 rec_existed_before / rec_exists_after 判断旧记录及二进制字段。
    markers = [case((col.is_not(None), "x")).label(col.key)
               for col in (w.old_content, w.new_content, w.diff_before, w.diff_after)]
    stmt = (select(w.turn_id, w.path, w.op, w.binary, *markers)
            .where(w.id.in_(ids)).order_by(w.id))
    return stmt


async def visible_change_summary(db: AsyncSession, session_id: int) -> list[int]:
    """仅对 SQLite 撤销顺序卡压缩重复写入；实际撤销仍独立查原始判定行。"""
    if db.get_bind().dialect.name != "sqlite":
        return await visible_change_turns(db, session_id)
    rows = (await db.execute(_visibility_edges_query(), {"sid": session_id})).all()
    if len(rows) > 128:
        return await asyncio.to_thread(_group_visible_edges, rows)
    return _group_visible_edges(rows)


async def get_file_diff(db: AsyncSession, *, session_id: int, turn_id: int,
                        workspace: str, path: str, call_key: str | None = None,
                        extra_turn_ids: Sequence[int] | None = None, full_file: bool = False) -> dict | None:
    """单文件 diff。

    plan-89-387: 传 call_key 时按「这一次写盘」返回——before/after 取该条记录自身的
    old_content / new_content（写盘后内容缺失时回退当前磁盘），同一轮内同一文件
    被多次编辑时，每次展开只展示本次变更，行数与工具卡 +N -M 同源一致。
    plan-20261018-turn-changes: 未传 call_key 时按「整轮口径」返回——
    before=该轮首条写盘前内容，after=该轮末条写盘后的内容（删除则为 None）。
    旧实现 after 读当前磁盘，会把该轮之后的编辑并入本轮，导致上一轮审查里
    出现更新轮次的改动；现按写盘记录边界取值，任意一轮都只展示自己的改动。
    plan-20261026-round-changes: `extra_turn_ids` 为并入本轮的续跑轮——整轮一张
    变更卡时，diff 也必须是整轮累积口径（首条写前 → 末条写后），否则同一文件
    跨轮改动会被拆成两段、只看到其中一段。

    返回 None 表示该组 turn 无此文件写盘记录。
    兼容正反斜杠与工作区相对/绝对路径归一化匹配。
    """
    turn_ids = round_turn_ids(turn_id, extra_turn_ids)
    res = await db.execute(
        select(RollbackWrite).where(
            RollbackWrite.session_id == session_id,
            RollbackWrite.turn_id.in_(turn_ids),
        ).order_by(RollbackWrite.id.asc())
    )
    all_writes = list(res.scalars().all())
    if not all_writes:
        return None

    def _norm(p: str) -> str:
        s = (p or "").replace("\\", "/").strip()
        while s.startswith("./"):
            s = s[2:]
        return s.rstrip("/").casefold()

    target_norm = _norm(path)
    writes = [w for w in all_writes if _norm(w.path) == target_norm]
    if not writes and target_norm:
        # 兼容尾部子路径匹配（如相对路径匹配绝对路径记录）；带 / 边界，避免
        # 「IconButton.tsx」误配到「MyIconButton.tsx」这类同后缀不同文件。
        writes = [w for w in all_writes
                  if _norm(w.path).endswith("/" + target_norm)
                  or target_norm.endswith("/" + _norm(w.path))]
    if not writes and target_norm:
        # 最后兜底：文件名唯一时按 basename 匹配（工作区前缀/绝对相对写法不一致）。
        # 同名文件出现多处时不做猜测，避免展示错文件的 diff。
        base = target_norm.rsplit("/", 1)[-1]
        cands = [w for w in all_writes if _norm(w.path).rsplit("/", 1)[-1] == base]
        if len({_norm(w.path) for w in cands}) == 1:
            writes = cands
    if not writes:
        return None

    # plan-89-387: 单次编辑口径（命中该 call_key 的写盘记录）
    # plan-20261019-diff: 一次调用可能对同一文件产生多条记录（multi_file_edit 多处编辑），
    # 必须按整次调用合并：before=首条写盘前内容，after=末条写盘后内容。
    if call_key:
        hits = [w for w in writes if (getattr(w, "call_key", None) or "") == call_key]
        if hits:
            return _single_write_diff(workspace, path, hits)
        # 该文件记录都带 call_key 却都不匹配：说明消息上的 key 与记录不一致。
        # 回退整轮会把同文件其它编辑并进来（展开第一次看到第二次的改动），
        # 返回 None 让前端用调用参数兜底，保证每次展开只显示自己的改动。
        if all((getattr(w, "call_key", None) or "") for w in writes):
            return None

    # plan-20261019-toolcard-v2：整轮口径先折成净变更——新建后又删除、改了又改回的文件没有可展示的变更
    # plan-20261026-round-changes：按记录所属轮分别判定（某轮新建又删除的文件只在那一轮的快照里能识别）
    _diff_by_turn: dict[int, list[RollbackWrite]] = {}
    for w in writes:
        if w.turn_id is not None:
            _diff_by_turn.setdefault(int(w.turn_id), []).append(w)
    for tid, recs in _diff_by_turn.items():
        if await unrecorded_birth_paths(db, tid, {writes[0].path: recs}):
            return None
    net = _net_state(workspace, path, writes)
    if net is None:
        return None

    # plan-20261019-diff: 超限文本的展示窗口优先（全文不落库，回滚仍按 checkpoint）
    if net.has_window:
        return _build_diff_payload(
            path, net.before, net.after, single_edit=False, action=net.action,
            reason="文件较大，仅展示变更窗口；完整内容按写盘前备份恢复",
        )

    if writes[0].binary:
        # plan-1085: 历史污染轮降级——同 turn 同文件存在带内容的 bin=0 记录时，
        # 用其 old_content 作 before、当前磁盘作 after 返回文本 diff，避免瞬时
        # 读取失败误判导致整轮展示丢失；真二进制文件仍走原 reason 分支。
        _fb = next((w for w in writes if not w.binary and w.old_content is not None), None)
        if _fb is not None:
            _after_now = await asyncio.to_thread(read_diff_text, workspace, path)
            if _after_now is not None:
                return _build_diff_payload(
                    path, _fb.old_content, _after_now, single_edit=False, action=net.action,
                    reason="该轮部分编辑文件读取失败，已降级展示最近可用版本 diff", full_file=full_file,
                )
        # 二进制/大文件：不展示文本 diff，提示按写盘前备份恢复
        return _binary_diff_payload(path, single_edit=False, action=net.action)

    # plan-20261018-turn-changes: 无 call_key 时按「该轮最后一次写盘」的边界取 after
    # （由 _net_state 折算）。旧实现 after 直接读当前磁盘，会把该轮之后其它轮次对同一文件的编辑
    # 并入本轮 diff（表现为点上一轮的审查，内容里出现更新轮次的改动，且与卡片 +N -M 不一致）。
    return _build_diff_payload(path, net.before, net.after, single_edit=False, action=net.action, full_file=full_file)


def _binary_diff_payload(path: str, *, single_edit: bool, action: str | None = None) -> dict:
    """真二进制/无任何文本证据：不展示文本 diff。"""
    reason = "二进制/大文件，不展示文本 diff，回滚按写盘前备份恢复"
    if action == "deleted":
        reason = "二进制/大文件，本轮已删除，不展示文本 diff，撤销时按写盘前备份恢复"
    return {
        "path": path,
        "before": None,
        "after": None,
        "truncated": False,
        "reason": reason,
        "lines": None,
        "additions": 0,
        "deletions": 0,
        "single_edit": single_edit,
        "action": action,
    }


def _build_diff_payload(path: str, before: str | None, after: str | None, *,
                        single_edit: bool, reason: str | None = None,
                        action: str | None = None, full_file: bool = False) -> dict:
    """统一生成 diff 响应：统计 / 行级 diff / 展示窗口同源，保证摘要与展开一致。

    action（added / modified / deleted）供前端区分「文件已被删除」——删除后没有「当前内容」可看。
    未显式给出时按前后内容是否为空推断。"""
    add, dele = diff_stats(before, after)
    lines = _diff_lines(before, after)
    truncated = (add + dele) > _MAX_DIFF_CHANGE_LINES
    if len(lines) > _MAX_DIFF_LINES_RENDER:
        lines = lines[:_MAX_DIFF_LINES_RENDER]
        truncated = True
    # plan-20261105-file-review：审查编辑器需要完整上下文；保留旧工具卡窗口口径并限制全文响应。
    if full_file and max(len(before or ""), len(after or "")) <= _MAX_DIFF_WINDOW_CHARS:
        b_disp, a_disp = before, after
        truncated = False
    else:
        b_disp, a_disp = _truncate_window(before, after)
        if full_file:
            b_disp, a_disp = _cap_window_text(b_disp), _cap_window_text(a_disp)
            truncated = True
    if action is None:
        action = _action_of(before is not None, after is not None)
    return {
        "path": path,
        "before": b_disp,
        "after": a_disp,
        "truncated": truncated,
        "reason": reason,
        "lines": lines,
        "additions": add,
        "deletions": dele,
        "single_edit": single_edit,
        "action": action,
    }


def _single_write_diff(workspace: str, path: str, recs: list[RollbackWrite]) -> dict:
    """plan-89-387: 单次工具调用的「本次变更」diff。

    plan-20261019-diff: 同一次调用对同一文件的多次编辑（multi_file_edit）合并为
    一次变更：before=首条 old_content，after=末条 new_content，避免只取第一条丢失
    后续编辑；超限文本用 diff 窗口展示（全文按写盘前备份回滚）。
    """
    from .rollback_service import _read_file_text

    window_before = getattr(recs[0], "diff_before", None)
    window_after = getattr(recs[-1], "diff_after", None)
    existed_before = rec_existed_before(recs[0])
    exists_after = rec_exists_after(recs[-1])
    if window_before is not None or window_after is not None:
        return _build_diff_payload(
            path, window_before, window_after, single_edit=True,
            action=_action_of(existed_before, exists_after is not False),
            reason="文件较大，仅展示变更窗口；完整内容按写盘前备份恢复",
        )
    if all(getattr(r, "binary", False) for r in recs):
        return _binary_diff_payload(
            path, single_edit=True, action=_action_of(existed_before, exists_after is not False))
    before = recs[0].old_content
    after = recs[-1].new_content
    if after is None and exists_after is not False:
        # 写后内容缺失且并非「这次把文件删了」：旧记录兜底读磁盘
        after = _read_file_text(workspace, path)
    return _build_diff_payload(
        path, before, after, single_edit=True,
        action=_action_of(existed_before, after is not None))


async def reviewed_paths(db: AsyncSession, turn_id: int) -> dict[str, bool]:
    """查询该 turn 的全部审核记录（归一 path -> reviewed）。"""
    res = await db.execute(select(FileReview).where(FileReview.turn_id == turn_id))
    out: dict[str, bool] = {}
    for r in res.scalars().all():
        # 历史记录可能用反斜杠；同一文件的审核状态合并成一条，任一已审即视为已审
        key = write_path_key(r.path)
        out[key] = out.get(key, False) or bool(r.reviewed)
    return out


async def upsert_file_reviews(db: AsyncSession, *, turn_id: int,
                              paths: list[str], reviewed: bool) -> int:
    """幂等写入审核记录（turn_id+path 唯一键原子 upsert），返回变更条数。

    reviewed=False 时仅更新已存在记录为未审，不删除记录（保证状态可追溯）。
    必须用 ON CONFLICT 原子 upsert 而非先查后插：前端对同一 turn 的重复/并发
    请求会在"查不到→INSERT"窗口内双双判不存在，触发 uq_file_review_turn_path
    唯一约束冲突（server.log 2026-08-31 turn=631/632 实例）。
    """
    # 保序去重：批内重复路径会在同一条多行 INSERT 内自撞唯一键；
    # 同时统一路径写法，保证审核状态与变更清单（已归一）使用同一个键
    unique_paths = list(dict.fromkeys(
        write_path_key(p) for p in (paths or []) if isinstance(p, str) and p.strip()
    ))
    if not unique_paths:
        return 0

    from app.persistence.database import run_write_locked

    def _persist(s):
        from sqlalchemy import update as _update
        # 历史记录可能用了另一种斜杠写法：归一后属于同一文件的旧行一起更新，
        # 否则「取消审核」只改新写法行，归一读取时仍被旧行的 True 掩盖（plan-20261020-path-dedupe）
        keys = set(unique_paths)
        legacy_changed = 0
        existing = s.execute(select(FileReview).where(FileReview.turn_id == turn_id)).scalars().all()
        for r in existing:
            if r.path in keys or write_path_key(r.path) not in keys:
                continue
            if bool(r.reviewed) != reviewed:
                s.execute(_update(FileReview).where(FileReview.id == r.id).values(reviewed=reviewed))
                legacy_changed += 1
        stmt = sqlite_insert(FileReview).values(
            [{"turn_id": turn_id, "path": p, "reviewed": reviewed} for p in unique_paths]
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=[FileReview.turn_id, FileReview.path],
            set_={"reviewed": stmt.excluded.reviewed},
            # reviewed 未变化的行不更新也不返回，保持"变更条数"语义与幂等性
            where=FileReview.reviewed != stmt.excluded.reviewed,
        ).returning(FileReview.id)
        rows = s.execute(stmt).all()  # 先消费结果再 commit（SQLite 不允许有未读结果时提交）
        s.commit()
        return len(rows) + legacy_changed

    return await run_write_locked(_persist, label="review.upsert")
